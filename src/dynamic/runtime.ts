import { AsyncLocalStorage } from 'node:async_hooks'
import type { ClientContract } from '@zenstackhq/orm'
import type { SchemaDef } from '@zenstackhq/orm/schema'
import { Kysely, type DatabaseConnection, type Dialect as KyselyDialect, type Driver } from 'kysely'
import type { Dialect, Environment } from '../types'
import { canAccess } from './definition'
import { missingDependency } from '../optional'
import { compileDynamicSchema } from './schema'
import type {
  DynamicActor,
  DynamicClient,
  DynamicDefinition,
  DynamicDelegate,
  DynamicModelKey,
  DynamicModelsConfig,
} from './types'

interface Snapshot {
  readonly revision: number
  readonly definitions: readonly DynamicDefinition[]
  readonly namespace?: string
  readonly tableNamespaces?: Readonly<Record<string, string>>
}

interface RuntimeOptions {
  readonly env: Environment
  readonly config: DynamicModelsConfig
  readonly dialect: Dialect
  readonly snapshot: () => Promise<Snapshot>
  readonly pin: (db: Kysely<any>, revision: number) => Promise<void>
}

interface Request {
  readonly revision: number
  readonly auth: unknown
}

interface RuntimeEntry {
  readonly client: ClientContract<SchemaDef>
  readonly schema: SchemaDef
  readonly definitions: readonly DynamicDefinition[]
}

interface RuntimeSlot {
  readonly ready: Promise<RuntimeEntry>
  users: number
}

interface RequestLease {
  active: boolean
  readonly running: Set<Promise<unknown>>
  readonly failures: unknown[]
}

function requireActive(lease: RequestLease): void {
  if (!lease.active) throw new Error('Dynamic client is outside its request transaction')
}

const operations = ['findMany', 'findFirst', 'findUnique', 'create', 'update', 'delete'] as const

function sameKey(left: DynamicModelKey, right: DynamicModelKey): boolean {
  return (
    left.name === right.name &&
    left.scope.kind === right.scope.kind &&
    (left.scope.kind === 'shared' ||
      (right.scope.kind === 'tenant' && left.scope.owner === right.scope.owner))
  )
}

/** Bind trusted setup queries to the connection already owned by the ORM transaction. */
function connectionDatabase(dialect: KyselyDialect, connection: DatabaseConnection): Kysely<any> {
  const rejectTransaction = async () => {
    throw new Error('Dynamic request setup cannot control the request transaction')
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    beginTransaction: rejectTransaction,
    commitTransaction: rejectTransaction,
    rollbackTransaction: rejectTransaction,
    async releaseConnection() {},
    async destroy() {},
  }
  return new Kysely({
    dialect: {
      createDriver: () => driver,
      createAdapter: () => dialect.createAdapter(),
      createQueryCompiler: () => dialect.createQueryCompiler(),
      createIntrospector: (db) => dialect.createIntrospector(db),
    },
  })
}

function requestDialect(
  dialect: KyselyDialect,
  requests: AsyncLocalStorage<Request>,
  options: RuntimeOptions,
): KyselyDialect {
  return {
    createAdapter: () => dialect.createAdapter(),
    createQueryCompiler: () => dialect.createQueryCompiler(),
    createIntrospector: (db) => dialect.createIntrospector(db),
    createDriver() {
      const driver = dialect.createDriver()
      return new Proxy(driver, {
        get(target, property) {
          if (property === 'beginTransaction') {
            return async (...args: Parameters<Driver['beginTransaction']>) => {
              const request = requests.getStore()
              if (!request) throw new Error('Dynamic transactions require a request context')
              await target.beginTransaction(...args)
              const db = connectionDatabase(dialect, args[0])
              try {
                await options.pin(db, request.revision)
                if (options.dialect === 'postgresql') {
                  await options.config.postgresRls?.bind?.(db, request.auth)
                }
              } catch (error) {
                await target.rollbackTransaction(args[0])
                throw error
              } finally {
                await db.destroy()
              }
            }
          }
          const value: unknown = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }
}

function checkRelationWrites(schema: SchemaDef, model: string, args: unknown): void {
  if (!args || typeof args !== 'object' || !('data' in args)) return
  const data = args.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return
  for (const [name, value] of Object.entries(data)) {
    const field = schema.models[model]?.fields[name]
    if (!field?.relation || value == null) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError('Dynamic relation writes require an existing row connection')
    }
    if (
      Object.keys(value).some((operation) => operation !== 'connect' && operation !== 'disconnect')
    ) {
      throw new TypeError('Nested writes are not supported by dynamic clients')
    }
  }
}

function restrictedModels(
  entry: RuntimeEntry,
  actor: DynamicActor | undefined,
): ReadonlySet<string> {
  const restricted = new Set<string>()
  for (const definition of entry.definitions) {
    if (canAccess(actor, definition.key)) continue
    // ZenStack routes base queries to concrete delegates using the row discriminator.
    for (
      let name: string | undefined = definition.modelName;
      name && !restricted.has(name);
      name = entry.schema.models[name]?.baseModel
    ) {
      restricted.add(name)
    }
  }
  return restricted
}

const queryContainers = new Set([
  'where',
  'select',
  'include',
  'orderBy',
  'cursor',
  'data',
  '_count',
  'AND',
  'OR',
  'NOT',
  'some',
  'every',
  'none',
  'is',
  'isNot',
])

function snapshotQuery(value: unknown, seen = new WeakMap<object, object>()): unknown {
  if (!value || typeof value !== 'object') return value
  const prototype = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== null && prototype !== Object.prototype) return value
  const previous = seen.get(value)
  if (previous) return previous
  const copy = Array.isArray(value) ? Array.from({ length: value.length }) : {}
  seen.set(value, copy)
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(copy, key, {
      value: snapshotQuery(item, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return copy
}

function checkQueryScope(
  schema: SchemaDef,
  restricted: ReadonlySet<string>,
  model: string,
  args: unknown,
  seen = new Map<string, WeakSet<object>>(),
): void {
  if (restricted.has(model)) throw new Error('Dynamic query can reach a model outside this scope')
  if (!args || typeof args !== 'object') return
  let visited = seen.get(model)
  if (!visited) seen.set(model, (visited = new WeakSet()))
  if (visited.has(args)) return
  visited.add(args)
  for (const [name, value] of Object.entries(args)) {
    if (value === false || value == null) continue
    if (name === '_count' && value === true) {
      for (const field of Object.values(schema.models[model]?.fields ?? {})) {
        if (field.relation && field.array)
          checkQueryScope(schema, restricted, field.type, true, seen)
      }
    }
    const field = schema.models[model]?.fields[name]
    if (field?.relation) checkQueryScope(schema, restricted, field.type, value, seen)
    if (!field || queryContainers.has(name)) checkQueryScope(schema, restricted, model, value, seen)
  }
}

function delegate(
  client: object,
  schema: SchemaDef,
  model: string,
  lease: RequestLease,
  restricted: ReadonlySet<string>,
): DynamicDelegate {
  const name = model[0]!.toLowerCase() + model.slice(1)
  const native = Reflect.get(client, name) as Record<string, (args: unknown) => Promise<unknown>>
  const result: Record<string, (args?: unknown) => Promise<unknown>> = Object.create(null)
  for (const operation of operations) {
    result[operation] = (args) => {
      const work = (async () => {
        requireActive(lease)
        const write = operation === 'create' || operation === 'update'
        // ZenStack executes lazily; check the same argument snapshot that it receives.
        const query = restricted.size || write ? snapshotQuery(args) : args
        if (restricted.size) checkQueryScope(schema, restricted, model, query)
        if (write) checkRelationWrites(schema, model, query)
        try {
          return await native[operation]!(query)
        } catch (error) {
          lease.failures.push(error)
          throw error
        }
      })()
      lease.running.add(work)
      void work.then(
        () => lease.running.delete(work),
        () => lease.running.delete(work),
      )
      return work
    }
  }
  return Object.freeze(result) as unknown as DynamicDelegate
}

function clientView(
  entry: RuntimeEntry,
  client: object,
  actor: DynamicActor | undefined,
  lease: RequestLease,
): DynamicClient {
  const result: Record<string, unknown> = Object.create(null)
  const dynamicNames = new Set(entry.definitions.map(({ modelName }) => modelName))
  const restricted = restrictedModels(entry, actor)
  for (const model of Object.keys(entry.schema.models)) {
    if (dynamicNames.has(model)) continue
    const name = model[0]!.toLowerCase() + model.slice(1)
    if (name === 'getDynamicModel') throw new Error('Static model collides with getDynamicModel')
    result[name] = delegate(client, entry.schema, model, lease, restricted)
  }
  result.getDynamicModel = (key: DynamicModelKey) => {
    requireActive(lease)
    const definition = entry.definitions.find((item) => sameKey(item.key, key))
    if (!definition || !canAccess(actor, definition.key)) {
      throw new Error('Dynamic model is not available in this scope')
    }
    return delegate(client, entry.schema, definition.modelName, lease, restricted)
  }
  return Object.freeze(result) as DynamicClient
}

/** Own the clients produced by clientOptions; ordinary migration clients remain borrowed. */
export function createDynamicRuntime(options: RuntimeOptions) {
  const requests = new AsyncLocalStorage<Request>()
  const entries = new Map<number, RuntimeSlot>()
  const dialects = new WeakSet<KyselyDialect>()
  const running = new Set<Promise<unknown>>()
  let closed: Promise<void> | undefined

  function load(snapshot: Snapshot): RuntimeSlot {
    let entry = entries.get(snapshot.revision)
    if (!entry) {
      const ready = (async () => {
        if (!options.config.clientOptions) {
          throw new Error('Configure dynamicModels.clientOptions to query dynamic models')
        }
        const { schema: compiled } = await compileDynamicSchema({
          cwd: options.env.cwd,
          config: options.config,
          definitions: snapshot.definitions,
          dialect: options.dialect,
        })
        const schema =
          compiled.provider.type === 'postgresql' &&
          snapshot.namespace &&
          !compiled.provider.defaultSchema
            ? { ...compiled, provider: { ...compiled.provider, defaultSchema: snapshot.namespace } }
            : compiled
        if (
          options.dialect === 'postgresql' &&
          snapshot.definitions.some((definition) => {
            const recorded = snapshot.tableNamespaces?.[definition.tableName]
            return recorded !== undefined && recorded !== schema.provider.defaultSchema
          })
        )
          throw new Error(
            'Dynamic table namespace changed; reconcile the recorded physical identity before querying',
          )
        const configured = options.config.clientOptions(schema, options.env)
        if (dialects.has(configured.dialect)) {
          throw new Error(
            'dynamicModels.clientOptions must create a fresh dialect and connection pool for each revision',
          )
        }
        dialects.add(configured.dialect)
        const { ZenStackClient } = await import('@zenstackhq/orm').catch(
          missingDependency('@zenstackhq/orm', 'Querying dynamic models'),
        )
        const client = new ZenStackClient(schema, {
          ...configured,
          dialect: requestDialect(configured.dialect, requests, options),
        })
        return { client, schema, definitions: snapshot.definitions }
      })()
      entry = { ready, users: 0 }
      entries.set(snapshot.revision, entry)
      void ready.catch(() => entries.delete(snapshot.revision))
    }
    return entry
  }

  async function query<T>(
    auth: unknown,
    run: (client: DynamicClient) => PromiseLike<T> | T,
    actor?: DynamicActor,
  ): Promise<T> {
    const snapshot = await options.snapshot()
    const slot = load(snapshot)
    slot.users++
    try {
      const entry = await slot.ready
      for (const [revision, pending] of entries) {
        if (revision >= snapshot.revision) continue
        const previous = await pending.ready.catch(() => undefined)
        if (previous && pending.users === 0 && entries.get(revision) === pending) {
          entries.delete(revision)
          await previous.client.$disconnect()
        }
      }
      const nativeAuth = auth !== null && typeof auth === 'object' && !Array.isArray(auth)
      const hasPolicy = entry.client.$options.plugins?.some(({ id }) => id === 'policy')
      const client = nativeAuth || hasPolicy ? entry.client.$setAuth(auth as never) : entry.client
      return await requests.run({ revision: snapshot.revision, auth }, () =>
        client.$transaction(async (transaction) => {
          const lease: RequestLease = { active: true, running: new Set(), failures: [] }
          let result: T
          try {
            result = await run(clientView(entry, transaction, actor, lease))
          } finally {
            lease.active = false
            await Promise.allSettled(lease.running)
          }
          if (lease.failures.length) throw lease.failures[0]
          return result
        }),
      )
    } finally {
      slot.users--
    }
  }

  return {
    withClient<T>(
      auth: unknown,
      run: (client: DynamicClient) => PromiseLike<T> | T,
      actor?: DynamicActor,
    ): Promise<T> {
      if (closed) return Promise.reject(new Error('Dynamic runtime is closed'))
      const work = query(auth, run, actor)
      running.add(work)
      void work.then(
        () => running.delete(work),
        () => running.delete(work),
      )
      return work
    },
    close(): Promise<void> {
      return (closed ??= Promise.allSettled(running).then(async () => {
        const clients = await Promise.allSettled([...entries.values()].map(({ ready }) => ready))
        entries.clear()
        await Promise.all(
          clients.map((entry) =>
            entry.status === 'fulfilled' ? entry.value.client.$disconnect() : undefined,
          ),
        )
      }))
    },
  }
}

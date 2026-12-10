import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { CommandContext } from '../engine'
import { applyRegistryMigration, database } from '../migrate/execution'
import { createStore } from '../migrate/store'
import type { WriteDiagnostic } from '../plugins'
import { readCatalog, tableKey } from '../schema/catalog'
import { tableNameKey } from '../schema/catalog/shared'
import { compare } from '../schema/diff/comparison'
import { qualified } from '../schema/diff/sql'
import type { DatabaseSession, Dialect, MigrationCtx } from '../types'
import {
  assertMysqlDelegateDeletion,
  checkDynamicStep,
  executeDynamicStep,
  inspectDynamicStorage,
  mysqlDelegateReferences,
  planDynamicDdl,
  verifyDynamicOutcome,
  type MysqlDelegateDeletion,
  type TableName,
} from './ddl'
import {
  canAccess,
  canManage,
  defaultDynamicNamespace,
  defaultRegistryName,
  defineDynamicModel,
  digest,
  keyOf,
  normalizeKey,
  validateRetention,
} from './definition'
import {
  assertEvolution,
  createPublisher,
  orderPublications,
  sameDefinition,
  type DesiredDynamicModel,
  type PublicationEdit,
} from './publication'
import {
  createRegistry,
  type DynamicJournal,
  type DynamicState,
  type StoredDynamicPlan,
} from './registry'
import { allocateDynamicNames } from './naming'
import { createDynamicRuntime } from './runtime'
import { compileDynamicSchema, loadDynamicSchemaSource } from './schema'
import type {
  DynamicActor,
  DynamicClient,
  DynamicDefinition,
  DynamicModelAdmin,
  DynamicModelKey,
  DynamicModelPlan,
  DynamicModelSpec,
  DynamicModels,
  DynamicModelsConfig,
  DynamicMutationOptions,
  DynamicPublication,
  DynamicRecovery,
  DynamicSyncResult,
  DynamicRevision,
} from './types'

type Dispatch = <T>(
  name: string,
  options: object,
  command: (context: CommandContext) => Promise<T>,
) => Promise<T>

function canPublish(actor: DynamicActor | undefined, key: DynamicModelKey): boolean {
  return actor === undefined || canManage(actor, key)
}

function published(state: DynamicState, env: string, key: DynamicModelKey) {
  return state.saved?.find((entry) => entry.environment === env && keyOf(entry.key) === keyOf(key))
}

function matches(state: DynamicState, operation: StoredDynamicPlan): void {
  const { id, revision, migrationId } = operation.plan
  if (state.databaseId !== operation.databaseId)
    throw new Error('Dynamic plan belongs to another database')
  if (state.fence !== undefined && state.fence !== id)
    throw new Error('Another dynamic migration requires recovery')
  if (state.revision + 1 !== revision && state.lastMigrationId !== migrationId) {
    throw new Error('Stale dynamic migration revision; preview the change again')
  }
  if (
    !operation.repair &&
    state.lastMigrationId !== migrationId &&
    published(state, operation.plan.environment, operation.key)?.id !== operation.publicationId
  ) {
    throw new Error('Saved dynamic definition changed after preview')
  }
}

function checkReady(state: DynamicState): void {
  if (state.fence !== undefined)
    throw new Error('Dynamic models are fenced pending migration recovery')
}

function registryOf(context: CommandContext) {
  const settings = context.config.dynamicModels
  if (!settings) throw new Error('Dynamic models are not enabled')
  const adapter = database(context)
  const config =
    !settings.schema && context.config.schema
      ? { ...settings, schema: context.config.schema }
      : settings
  return {
    config,
    adapter,
    registry: createRegistry(config, adapter.dialect),
    store: createStore(adapter, context.config.store),
  }
}

function physicalNamespaces(
  state: DynamicState,
  plans: readonly StoredDynamicPlan[],
): Record<string, string> {
  const recorded = { ...state.tableNamespaces }
  // Legacy revisions stored their qualified identities in catalog checks.
  const byId = new Map(plans.map((plan) => [plan.plan.migrationId, plan]))
  let migrationId = state.lastMigrationId
  for (let revision = state.revision; revision > 0 && migrationId; revision--) {
    const plan = byId.get(migrationId)
    if (!plan) break
    for (const [name, namespace] of Object.entries(plan.tableNamespaces ?? {})) {
      recorded[name] ??= namespace
    }
    for (const {
      check: { table },
    } of plan.steps) {
      if (table.namespace) recorded[table.name] ??= table.namespace
    }
    migrationId = plan.dependencies.find((id) => byId.get(id)?.plan.revision === revision - 1)
  }
  return recorded
}

function needsNamespaces(state: DynamicState, names: Iterable<string>): boolean {
  return [...names].some((name) => state.tableNamespaces?.[name] === undefined)
}

async function readNamespaces(
  registry: ReturnType<typeof createRegistry>,
  db: Kysely<any>,
  dialect: Dialect,
  state: DynamicState,
  names: Iterable<string>,
) {
  return dialect !== 'sqlite' && needsNamespaces(state, names)
    ? physicalNamespaces(state, await registry.plans(db))
    : (state.tableNamespaces ?? {})
}

async function stage(
  context: CommandContext,
  actor: DynamicActor | undefined,
  change: 'create' | 'update' | 'delete',
  inputKey: DynamicModelKey,
  spec: DynamicModelSpec | undefined,
  options: DynamicMutationOptions = {},
  publicationId?: string,
  repairOf?: DynamicDefinition,
) {
  const repair = repairOf !== undefined
  if (change !== 'create' && change !== 'update' && change !== 'delete')
    throw new TypeError('Invalid dynamic model change kind')
  if (change !== 'delete' && !spec)
    throw new TypeError('A dynamic model create or update requires a specification')
  const { config, adapter, registry, store } = registryOf(context)
  const key = normalizeKey(inputKey)
  if (!canPublish(actor, key)) throw new Error('Actor cannot manage this dynamic model scope')
  validateRetention(options.retention)
  return store.withLock(async () => {
    const db = adapter.root.physical
    const state = await registry.state(db)
    checkReady(state)
    const previous = state.definitions.find((item) => keyOf(item.key) === keyOf(key))
    if ((change === 'create') === Boolean(previous)) {
      throw new Error(previous ? 'Dynamic model already exists' : 'Dynamic model does not exist')
    }
    if (repairOf && !sameDefinition(previous, repairOf))
      throw new Error('Active dynamic definition changed before repair preview')
    const entry = published(state, context.env.name, key)
    if (!repair && entry?.id !== publicationId)
      throw new Error('Saved dynamic definition changed before preview')
    if (entry && publicationId && entry.baseHash !== digest(previous ?? null))
      throw new Error('Active dynamic definition changed after publication')
    const proposed = repair
      ? previous
      : publicationId
        ? entry?.next
        : spec && defineDynamicModel(key, spec, config)
    const allocationResult =
      !proposed || repair || publicationId
        ? undefined
        : (
            await nameDefinitions(context, db, state.definitions, [
              { definition: proposed, previous: previous ? [previous] : [] },
            ])
          )[0]!
    const next = allocationResult?.definition ?? proposed
    const diagnostics = publicationId ? entry?.diagnostics : allocationResult?.diagnostics
    if (previous && next && !repair) {
      assertEvolution(previous.spec, next.spec)
      if (sameDefinition(previous, next)) throw new Error('Dynamic model is unchanged')
    }
    const definitions = state.definitions.filter((item) => keyOf(item.key) !== keyOf(key))
    if (next) definitions.push(next)
    definitions.sort((left, right) => compare(left.modelName, right.modelName))
    const id = randomUUID()
    const base = { cwd: context.env.cwd, config, dialect: adapter.dialect }
    // Compare both projections against the same source snapshot. Repairs normally keep the
    // exact definition list, so compiling the same ZModel twice adds no validation.
    const source = await loadDynamicSchemaSource(base)
    const desiredSchema = compileDynamicSchema({ ...base, definitions }, source)
    const actualSchema =
      repair && digest(state.definitions) === digest(definitions)
        ? desiredSchema
        : compileDynamicSchema({ ...base, definitions: state.definitions }, source)
    const [actual, desired] = await Promise.all([actualSchema, desiredSchema])
    const recorded = await readNamespaces(
      registry,
      db,
      adapter.dialect,
      state,
      state.definitions.map(({ tableName }) => tableName),
    )
    const allocation = Object.keys(recorded).length
      ? await registry.allocationNamespace(db)
      : undefined
    const misplaced = actual.tables.find(
      ({ name, namespace }) =>
        recorded[name] !== undefined && recorded[name] !== (namespace ?? allocation),
    )
    if (misplaced) {
      throw new Error('Dynamic table namespace changed after activation: ' + misplaced.name)
    }
    const ddl = await planDynamicDdl({
      db,
      dialect: adapter.dialect,
      id,
      actual,
      desired,
      ...(previous ? { previous } : {}),
      ...(next ? { next } : {}),
      defaultRetention: config.retention,
      ...(repair ? { repair } : {}),
      retention: options.retention,
    })
    const archiveNamespace = ddl.archives.length
      ? await registry.allocationNamespace(db)
      : undefined
    const tableNamespaces = {
      ...(ddl.table.namespace ? { [ddl.table.name]: ddl.table.namespace } : {}),
      ...(archiveNamespace
        ? Object.fromEntries(ddl.archives.map((name) => [name, archiveNamespace]))
        : {}),
    }
    const plan = {
      id,
      revision: state.revision + 1,
      migrationId: 'dynamic_' + id.replaceAll('-', ''),
      namespace: config.namespace ?? defaultDynamicNamespace,
      environment: context.env.name,
      changes: repair
        ? ddl.changes.map((item) =>
            item.kind === 'create-table' ? { ...item, kind: 'recreate-empty-table' } : item,
          )
        : ddl.changes,
      ...(diagnostics?.length ? { diagnostics } : {}),
    }
    const operation = {
      plan,
      key,
      databaseId: state.databaseId,
      createdAt: new Date().toISOString(),
      dependencies: [
        ...new Set([
          ...(config.dependsOn ?? []),
          ...(state.lastMigrationId ? [state.lastMigrationId] : []),
        ]),
      ],
      definitions,
      archives: ddl.archives,
      steps: ddl.steps,
      schemaHash: digest(desired),
      ...(Object.keys(tableNamespaces).length ? { tableNamespaces } : {}),
      ...(publicationId ? { publicationId } : {}),
      ...(repair ? { repair: true as const } : {}),
      ...(options.retention ? { retention: options.retention } : {}),
      ...(previous ? { previous } : {}),
      ...(next ? { next } : {}),
    }
    await registry.addPlan(db, operation)
    return plan
  })
}

async function loadOperation(
  context: CommandContext,
  actor: DynamicActor | undefined,
  revision: DynamicRevision,
) {
  const { adapter, registry } = registryOf(context)
  const op = await registry.plan(adapter.root.physical, revision.id)
  if (
    !op ||
    op.plan.revision !== revision.revision ||
    op.plan.environment !== context.env.name ||
    !canPublish(actor, op.key)
  ) {
    throw new Error('Dynamic migration revision is unknown or unavailable')
  }
  return op
}

function activate(state: DynamicState, operation: StoredDynamicPlan): DynamicState {
  const archives = [...state.archives, ...operation.archives]
  const known = { ...state.tableNamespaces, ...operation.tableNamespaces }
  const tableNamespaces = Object.fromEntries(
    [...archives, ...operation.definitions.map(({ tableName }) => tableName)]
      .filter((name) => known[name] !== undefined)
      .map((name) => [name, known[name]!]),
  )
  return {
    version: 1,
    databaseId: state.databaseId,
    revision: operation.plan.revision,
    definitions: operation.definitions,
    archives,
    ...(Object.keys(tableNamespaces).length ? { tableNamespaces } : {}),
    lastMigrationId: operation.plan.migrationId,
    ...(state.saved
      ? { saved: state.saved.filter(({ id }) => id !== operation.publicationId) }
      : {}),
  }
}

function mysqlArchives(operation: StoredDynamicPlan) {
  const prep = operation.steps.slice(0, operation.archives.length)
  return prep.map(({ check, mysqlArchive }) => {
    if (!mysqlArchive)
      throw new Error('The MySQL archive has no write barrier; preview the change again')
    return { table: check.table, ...mysqlArchive }
  })
}

function assertMysqlArchiveResume(
  operation: StoredDynamicPlan,
  journal: DynamicJournal | undefined,
) {
  if (!journal || (journal.next === operation.steps.length && !journal.started)) return
  const firstChange = operation.archives.length
  if (journal.next > firstChange || (journal.next === firstChange && journal.started)) {
    throw new Error(
      'An interrupted MySQL retention change requires manual recovery of the source and archive',
    )
  }
}

async function executeMysqlDestruction(
  db: Kysely<any>,
  registry: string,
  archives: ReturnType<typeof mysqlArchives>,
  foreignTargets: readonly TableName[],
  delegate: MysqlDelegateDeletion | undefined,
  run: (connection: Kysely<any>, checkpoint: () => Promise<unknown>) => Promise<void>,
) {
  await db.connection().execute(async (connection) => {
    const { rows } = await sql<{
      name: string | null
      autocommit: number
    }>`SELECT DATABASE() AS name,
      @@SESSION.autocommit AS autocommit`.execute(connection)
    const namespace = rows[0]?.name
    if (
      !namespace ||
      archives.some(({ table }) => table.namespace !== namespace) ||
      (delegate && delegate.child.namespace !== namespace)
    ) {
      throw new Error('The MySQL migration connection selected a different database')
    }
    const lockTables = new Map<string, { table: TableName; mode: 'read' | 'write' }>()
    const lock = (entry: TableName, mode: 'read' | 'write') => {
      const table = { name: entry.name, namespace: entry.namespace ?? namespace }
      lockTables.set(tableKey(table), { table, mode })
    }
    for (const table of foreignTargets) lock(table, 'read')
    for (const { table, source } of archives) {
      lock(table, 'write')
      lock(source, 'write')
    }
    // The registry journal must use the same connection while these MySQL locks are held.
    lock({ name: registry }, 'write')
    if (delegate) {
      lock(delegate.base, 'write')
      if (delegate.lockChild) lock(delegate.child, 'write')
      for (const { table } of await mysqlDelegateReferences(connection, delegate)) {
        lock(table, 'write')
      }
    }
    const restoreAutocommit = Number(rows[0]!.autocommit) === 1
    const checkpoint = () => sql`COMMIT`.execute(connection)
    try {
      // Keep InnoDB's transaction context while the explicit MySQL table locks are held.
      if (restoreAutocommit) await sql`SET SESSION autocommit = 0`.execute(connection)
      await sql`LOCK TABLES ${sql.join(
        [...lockTables.values()].map(({ table, mode }) =>
          mode === 'write' ? sql`${qualified(table)} WRITE` : sql`${qualified(table)} READ`,
        ),
      )}`.execute(connection)
      if (delegate)
        await assertMysqlDelegateDeletion(connection, delegate, new Set(lockTables.keys()))
      for (const { refresh } of archives) {
        // Before destructive work starts, a resumed attempt can safely replace its snapshot.
        for (const statement of refresh) await executeDynamicStep(connection, { statement })
      }
      await run(connection, checkpoint)
      await checkpoint()
    } finally {
      try {
        await sql`ROLLBACK`.execute(connection)
      } finally {
        try {
          await sql`UNLOCK TABLES`.execute(connection)
        } finally {
          if (restoreAutocommit) await sql`SET SESSION autocommit = 1`.execute(connection)
        }
      }
    }
  })
}

function assertInterruptedMysqlDeletionComplete(observed: boolean | undefined) {
  if (observed !== true) {
    throw new Error(
      'Cannot replay interrupted MySQL deletion while its target still exists; reconcile it before retrying',
    )
  }
}

async function apply(
  context: CommandContext,
  actor: DynamicActor | undefined,
  revision: DynamicRevision,
) {
  const { config, adapter, registry } = registryOf(context)
  return applyRegistryMigration(context, async (root) => {
    const op = await loadOperation(context, actor, revision)
    const mysqlRetention = adapter.dialect === 'mysql' ? mysqlArchives(op) : []
    const hash = digest(op)
    const state = await registry.state(root.physical)
    matches(state, op)
    const desired = await compileDynamicSchema({
      cwd: context.env.cwd,
      config,
      dialect: adapter.dialect,
      definitions: op.definitions,
    })
    if (digest(desired) !== op.schemaHash)
      throw new Error('Dynamic migration schema changed after preview')
    const tableName = (op.next ?? op.previous)!.tableName
    const verifyCatalog = async (db: Kysely<any>, current: DynamicState) => {
      if (
        adapter.dialect === 'postgresql' &&
        op.archives.some((name) => op.tableNamespaces?.[name] === undefined)
      ) {
        throw new Error(
          'The PostgreSQL archive namespace was not recorded; preview the change again',
        )
      }
      const actual = await compileDynamicSchema({
        cwd: context.env.cwd,
        config,
        dialect: adapter.dialect,
        definitions: current.definitions,
      })
      const operations = await planDynamicDdl({
        db,
        dialect: adapter.dialect,
        id: op.plan.id,
        actual,
        desired,
        ...(op.previous ? { previous: op.previous } : {}),
        ...(op.next ? { next: op.next } : {}),
        defaultRetention: config.retention,
        retention: op.retention,
        applying: true,
        ...(op.repair ? { repair: true } : {}),
      })
      if (digest(operations.steps) !== digest(op.steps))
        throw new Error('Dynamic migration catalog changed after preview')
      const allocation = op.archives.length ? await registry.allocationNamespace(db) : undefined
      if (
        op.tableNamespaces &&
        (op.tableNamespaces[tableName] !== operations.table.namespace ||
          (op.archives.length > 0 &&
            op.archives.some((name) => op.tableNamespaces?.[name] !== allocation)))
      )
        throw new Error('Dynamic migration physical namespace changed after preview')
    }
    return {
      ...(op.plan.diagnostics ? { diagnostics: op.plan.diagnostics } : {}),
      migration: {
        id: op.plan.migrationId,
        namespace: op.plan.namespace,
        name: op.key.name,
        createdAt: op.createdAt,
        dependsOn: op.dependencies,
        hash,
        custom: { zenlevDynamic: true, ...(op.repair ? { zenlevDynamicRepair: true } : {}) },
        filePath: 'registry:' + op.plan.migrationId,
        up() {
          throw new Error('Registry migrations require the registry execution session')
        },
      },
      writePlan: {
        command: 'db push',
        registryNames: true,
        statements: op.steps.flatMap(({ statement, mysqlArchive }) => [
          statement.sql,
          ...(mysqlArchive?.refresh.map(({ sql }) => sql) ?? []),
        ]),
        desired: {
          dialect: adapter.dialect,
          sourcePath: 'dynamicModels',
          namespaces: [],
          tables: desired.tables,
          enums: desired.enums,
          unsupported: [],
          warnings: [],
        },
        affected: [tableName],
      },
      async verify(session: DatabaseSession) {
        const current = await registry.plan(session.physical, op.plan.id)
        if (digest(current ?? null) !== hash)
          throw new Error('Dynamic migration changed after preview')
        matches(await registry.state(session.physical), op)
      },
      async up(_migration: MigrationCtx, session: DatabaseSession) {
        const db = session.physical
        if (adapter.transactionalDdl) {
          const current = await registry.state(db, 'update')
          matches(current, op)
          await verifyCatalog(db, current)
          for (const step of op.steps) await executeDynamicStep(db, step)
          if (adapter.dialect === 'postgresql') {
            await config.postgresRls?.migrate({
              db,
              env: context.env,
              changes: op.repair
                ? op.plan.changes.map((change) =>
                    change.kind === 'recreate-empty-table'
                      ? { ...change, kind: 'create-table' }
                      : change,
                  )
                : op.plan.changes,
              ...(op.repair ? { repair: true } : {}),
              ...(!op.repair && op.previous ? { previous: op.previous } : {}),
              ...(op.next ? { next: op.next } : {}),
            })
          }
          return
        }
        await adapter.transaction(async ({ physical }) => {
          const current = await registry.state(physical, 'update')
          matches(current, op)
          if (!current.fence) {
            await verifyCatalog(physical, current)
            await registry.writeState(physical, { ...current, fence: op.plan.id })
          }
        })
        const journal = await registry.journal(db, op.plan.id)
        if (journal?.started)
          throw new Error('An interrupted dynamic migration step requires recovery')
        const run = async (
          connection: Kysely<any>,
          from: number,
          end: number,
          checkpoint?: () => Promise<unknown>,
        ) => {
          for (let index = from; index < end; index += 1) {
            const step = op.steps[index]!
            await registry.writeJournal(connection, op.plan.id, { next: index, started: true })
            // Persist DDL intent and archive refresh first. The row delete commits with its intent.
            if (step.check.kind !== 'rows') await checkpoint?.()
            await executeDynamicStep(connection, step)
            if (step.check.kind === 'rows') await checkpoint?.()
            const observed = await checkDynamicStep(connection, adapter.dialect, step)
            if (observed === false || (step.additionalChecks && observed !== true)) {
              throw new Error('Dynamic migration step did not reach its expected catalog state')
            }
            await registry.writeJournal(connection, op.plan.id, { next: index + 1 })
          }
        }
        const next = journal?.next ?? 0
        if (next === op.steps.length) return
        if (mysqlRetention.length) {
          assertMysqlArchiveResume(op, journal)
          if (op.steps.length !== mysqlRetention.length + 1 && op.previous && op.next) {
            throw new Error('This MySQL retention plan requires one table alteration')
          }
          await run(db, next, mysqlRetention.length)
        }
        const deletion = op.steps.at(-1)?.check
        const delegate =
          deletion?.kind === 'rows'
            ? {
                base: deletion.table,
                child: op.steps.at(-2)!.check.table,
                column: deletion.column!,
                value: deletion.value!,
                lockChild: next < op.steps.length - 1,
              }
            : undefined
        if (mysqlRetention.length || delegate) {
          await executeMysqlDestruction(
            db,
            registry.table,
            mysqlRetention,
            op.steps.flatMap(({ mysqlForeignTargets }) => mysqlForeignTargets ?? []),
            delegate,
            async (connection, checkpoint) => {
              if (delegate && !delegate.lockChild) {
                // No write lock covered the gap since the child was dropped. Never delete these rows.
                assertInterruptedMysqlDeletionComplete(
                  await checkDynamicStep(connection, 'mysql', op.steps[next]!),
                )
                await registry.writeJournal(connection, op.plan.id, { next: op.steps.length })
                return
              }
              await run(
                connection,
                Math.max(next, mysqlRetention.length),
                op.steps.length,
                checkpoint,
              )
            },
          )
        } else {
          await run(db, next, op.steps.length)
        }
      },
      async finalize({ physical }: DatabaseSession) {
        const current = await registry.state(physical, 'update')
        matches(current, op)
        if (adapter.dialect === 'mysql') {
          await verifyDynamicOutcome(
            physical,
            desired.tables.find(({ name }) => name === tableName),
            op.steps,
          )
        }
        await registry.writeState(physical, activate(current, op))
      },
    }
  })
}

export async function dynamicCatalogExclusions(context: CommandContext) {
  if (!context.config.dynamicModels) return []
  const { adapter, registry } = registryOf(context)
  const db = adapter.root.physical
  if (!(await registry.exists(db))) return []
  const state = await registry.state(db)
  const names = new Set(state.definitions.map(({ tableName }) => tableName))
  const archives = new Set(state.archives)
  const recorded = {
    ...(await readNamespaces(registry, db, adapter.dialect, state, [...names, ...archives])),
  }
  if (state.fence) {
    const plan = await registry.plan(db, state.fence)
    for (const { tableName } of plan?.definitions ?? []) names.add(tableName)
    for (const archive of plan?.archives ?? []) archives.add(archive)
    for (const {
      check: { table },
    } of plan?.steps ?? []) {
      if (table.namespace) recorded[table.name] ??= table.namespace
    }
    Object.assign(recorded, plan?.tableNamespaces)
  }
  const namespace = await registry.namespace(db)
  const unresolved = [...archives].filter((name) => recorded[name] === undefined)
  if (adapter.dialect === 'postgresql' && unresolved.length) {
    const { rows } = await sql<{ name: string; namespace: string }>`
      SELECT c.relname AS name, n.nspname AS namespace
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname IN (${sql.join(unresolved)}) AND c.relkind IN ('r', 'p')
      ORDER BY n.nspname, c.relname
    `.execute(db)
    for (const name of unresolved) {
      const matches = rows.filter((table) => table.name === name).map(tableKey)
      if (matches.length > 1) {
        throw new Error(
          'Cannot identify the legacy dynamic archive. Inspect these tables before applying static changes: ' +
            matches.join(', '),
        )
      }
    }
  }
  const preserve = (name: string) => {
    // Legacy archive checks did not record a namespace. Never guess where they were written.
    const namespace = recorded[name]
    return { name, ...(namespace === undefined ? {} : { namespace }), preserve: true as const }
  }
  return [{ name: registry.table, namespace }, ...[...names, ...archives].map(preserve)]
}

async function recover(
  context: CommandContext,
  actor: DynamicActor | undefined,
  options: DynamicRecovery,
) {
  const { adapter, config, registry, store } = registryOf(context)
  const op = await loadOperation(context, actor, options)
  const mysqlRetention = adapter.dialect === 'mysql' ? mysqlArchives(op) : []
  if (
    options.mode !== undefined &&
    options.mode !== 'retry' &&
    options.mode !== 'complete-retention'
  ) {
    throw new TypeError('Unknown dynamic recovery mode')
  }
  const complete = options.mode === 'complete-retention'
  const hash = digest(op)
  await store.recover(
    {
      action: 'retry',
      id: op.plan.migrationId,
      attemptId: options.attemptId,
      actor: actor?.id ?? 'zenlev-service',
      reason: complete
        ? 'Complete manually reconciled MySQL retention without rewriting the archive'
        : 'Resume dynamic migration after catalog reconciliation',
      evidence: options.evidence,
    },
    async ({ physical }, recordedHash) => {
      const current = await registry.plan(physical, op.plan.id)
      if (recordedHash !== hash || digest(current ?? null) !== hash)
        throw new Error('Recorded dynamic migration does not match the reviewed revision')
      const state = await registry.state(physical, 'update')
      matches(state, op)
      const journal = await registry.journal(physical, op.plan.id)
      if (complete) {
        // The journal must establish that Zenlev finished copying every archive.
        if (
          !mysqlRetention.length ||
          state.fence !== op.plan.id ||
          !journal ||
          journal.next < mysqlRetention.length ||
          (journal.next === mysqlRetention.length && !journal.started)
        ) {
          throw new Error('Retention completion requires an interrupted MySQL retention change')
        }
        const namespace = await registry.allocationNamespace(physical)
        if (
          !namespace ||
          mysqlRetention.some(
            ({ table }, index) =>
              table.name !== op.archives[index] || table.namespace !== namespace,
          )
        ) {
          throw new Error('MySQL archive identity does not match the reviewed revision')
        }
        const desired = await compileDynamicSchema({
          cwd: context.env.cwd,
          config,
          dialect: adapter.dialect,
          definitions: op.definitions,
        })
        if (digest(desired) !== op.schemaHash)
          throw new Error('Dynamic migration schema changed after preview')
        await verifyDynamicOutcome(
          physical,
          desired.tables.find(({ name }) => name === op.next?.tableName),
          op.steps,
        )
        // The exact apply path still verifies and activates the revision. No DDL or copy is retried.
        await registry.writeJournal(physical, op.plan.id, { next: op.steps.length })
        return
      }
      if (mysqlRetention.length) assertMysqlArchiveResume(op, journal)
      let next = journal?.next ?? 0
      if (journal?.started) {
        const step = op.steps[next]!
        const observed = await checkDynamicStep(physical, adapter.dialect, step)
        if (observed === undefined)
          throw new Error('Cannot reconcile dynamic migration step from the catalog')
        if (mysqlRetention.length && observed) {
          throw new Error('Confirm ownership of the interrupted MySQL archive before recovering it')
        }
        const { kind, exists } = step.check
        if (
          adapter.dialect === 'mysql' &&
          !exists &&
          (kind === 'table' || kind === 'column' || kind === 'rows')
        ) {
          assertInterruptedMysqlDeletionComplete(observed)
        }
        next += Number(observed)
      }
      const step = op.steps[next]
      if (adapter.dialect === 'mysql' && step?.check.kind === 'rows') {
        assertInterruptedMysqlDeletionComplete(await checkDynamicStep(physical, 'mysql', step))
      }
      if (journal?.started) {
        await registry.writeJournal(physical, op.plan.id, { next })
      }
    },
  )
  return apply(context, actor, options)
}

function publication({ id, key, environment }: DynamicPublication): DynamicPublication {
  return { id, key, environment }
}

function isPending(state: DynamicState, env: string, operation: StoredDynamicPlan): boolean {
  return (
    operation.plan.environment === env &&
    operation.plan.revision > state.revision &&
    (!operation.publicationId ||
      operation.publicationId === published(state, env, operation.key)?.id)
  )
}

async function inspect(context: CommandContext) {
  const { adapter, config, registry, store } = registryOf(context)
  return adapter.transaction(async (session) => {
    const db = session.physical
    const state = await registry.state(db, 'share')
    const plans = await registry.plans(db)
    const pending = plans
      .filter((operation) => isPending(state, context.env.name, operation))
      .map(({ plan }) => plan)
    const history = new Map((await store.read(session)).map((record) => [record.meta.id, record]))
    const byId = new Map(plans.map((operation) => [operation.plan.migrationId, operation]))
    const ledgerIssues = []
    const seen = new Set<string>()
    let id = state.lastMigrationId
    for (let revision = state.revision; revision > 0; revision--) {
      const operation = id && byId.get(id)
      const record = id && history.get(id)
      if (
        !id ||
        !operation ||
        operation.plan.revision !== revision ||
        (revision === state.revision &&
          digest(operation.definitions) !== digest(state.definitions)) ||
        !record ||
        record.status !== 'applied' ||
        record.meta.custom?.zenlevDynamic !== true ||
        record.hash !== digest(operation)
      ) {
        ledgerIssues.push({ migrationId: id ?? `revision ${revision}` })
      }
      if (id) seen.add(id)
      id = operation
        ? operation.dependencies.find(
            (dependency) => byId.get(dependency)?.plan.revision === revision - 1,
          )
        : undefined
    }
    for (const [migrationId, record] of history) {
      if (!byId.has(migrationId)) continue
      if (record.unresolvedAttempt || (record.status === 'applied' && !seen.has(migrationId))) {
        ledgerIssues.push({
          migrationId,
          ...(record.attemptId ? { attemptId: record.attemptId } : {}),
        })
      }
    }
    const { tables } = await compileDynamicSchema({
      cwd: context.env.cwd,
      config,
      dialect: adapter.dialect,
      definitions: state.definitions,
    })
    const recorded =
      adapter.dialect !== 'sqlite' &&
      needsNamespaces(
        state,
        tables.map(({ name }) => name),
      )
        ? physicalNamespaces(state, plans)
        : (state.tableNamespaces ?? {})
    const allocation = tables.length ? await registry.allocationNamespace(db) : undefined
    const misplaced = tables.filter(
      ({ name, namespace }) =>
        recorded[name] !== undefined && recorded[name] !== (namespace ?? allocation),
    )
    const drift = [
      ...misplaced.map(({ name, model }) => ({
        model,
        table: recorded[name] + '.' + name,
        reason: 'shape-mismatch' as const,
      })),
      ...(await inspectDynamicStorage(
        db,
        adapter.dialect,
        tables.filter((table) => !misplaced.includes(table)),
      )),
    ]
    const saved = (state.saved ?? []).filter(({ environment }) => environment === context.env.name)
    return {
      ready:
        pending.length === 0 &&
        saved.length === 0 &&
        !state.fence &&
        ledgerIssues.length === 0 &&
        drift.length === 0,
      definitions: state.definitions,
      saved,
      revision: state.revision,
      pending,
      drift,
      ledgerIssues,
      ...(state.fence ? { fenced: state.fence } : {}),
    }
  })
}

async function save(
  context: CommandContext,
  actor: DynamicActor | undefined,
  edits: readonly PublicationEdit[],
): Promise<readonly DesiredDynamicModel[]> {
  const { adapter, config, registry, store } = registryOf(context)
  const environment = context.env.name
  return store.withLock(() =>
    adapter.transaction(async ({ physical }) => {
      const state = await registry.state(physical, 'update')
      checkReady(state)
      const saved = new Map(
        (state.saved ?? [])
          .filter((entry) => entry.environment === environment)
          .map((entry) => [keyOf(entry.key), entry]),
      )
      const definitions = new Map(state.definitions.map((item) => [keyOf(item.key), item]))
      const seen = new Set<string>()
      const selected: DesiredDynamicModel[] = []
      const pending: {
        key: DynamicModelKey
        next?: DynamicDefinition
        previous: readonly DynamicDefinition[]
        diagnostics?: readonly WriteDiagnostic[]
        retention?: DynamicMutationOptions['retention']
      }[] = []
      for (const { key, resolve, options, replaceSnapshot } of edits) {
        if (!canPublish(actor, key)) throw new Error('Actor cannot manage this dynamic model scope')
        validateRetention(options?.retention)
        const name = keyOf(key)
        if (seen.has(name)) throw new Error('Duplicate dynamic model definition: ' + key.name)
        seen.add(name)
        const active = definitions.get(name)
        const queued = saved.get(name)
        const baseHash = digest(active ?? null)
        const stale = queued !== undefined && queued.baseHash !== baseHash
        if (stale && !replaceSnapshot)
          throw new Error(
            'Active dynamic definition changed after publication; publish a complete replacement',
          )
        const current = queued && !stale ? queued.next : active
        const spec = resolve(current?.spec)
        const next = spec && defineDynamicModel(key, spec, config)
        if (current && next) assertEvolution(current.spec, next.spec)
        if (active && next) assertEvolution(active.spec, next.spec)
        const retention = options?.retention ?? (stale ? undefined : queued?.retention)
        const previous = [active, current].filter(
          (definition): definition is DynamicDefinition => definition !== undefined,
        )
        pending.push({
          key,
          previous,
          ...(queued?.diagnostics && !stale ? { diagnostics: queued.diagnostics } : {}),
          ...(next ? { next } : {}),
          ...(retention ? { retention } : {}),
        })
      }
      const named = await nameDefinitions(
        context,
        physical,
        [
          ...definitions.values(),
          ...[...saved.values()].flatMap(({ next }) => (next ? [next] : [])),
        ],
        pending.flatMap(({ next, previous, diagnostics }) =>
          next ? [{ definition: next, previous, ...(diagnostics ? { diagnostics } : {}) }] : [],
        ),
      )
      const byKey = new Map(named.map((item) => [keyOf(item.definition.key), item]))
      for (const { key, retention } of pending) {
        const name = keyOf(key)
        const active = definitions.get(name)
        const queued = saved.get(name)
        const { definition: next, diagnostics } = byKey.get(name) ?? {}
        const baseHash = digest(active ?? null)
        if (sameDefinition(active, next)) {
          saved.delete(name)
          continue
        }
        const entry =
          queued &&
          queued.baseHash === baseHash &&
          sameDefinition(queued.next, next) &&
          digest(queued.retention ?? null) === digest(retention ?? null)
            ? queued
            : {
                id: randomUUID(),
                key,
                environment,
                baseHash,
                ...(next ? { next } : {}),
                ...(retention ? { retention } : {}),
                ...(diagnostics?.length ? { diagnostics } : {}),
              }
        saved.set(name, entry)
        selected.push(entry)
      }
      for (const [name, entry] of saved) {
        if (entry.next) definitions.set(name, entry.next)
        else definitions.delete(name)
      }
      await compileDynamicSchema({
        cwd: context.env.cwd,
        config,
        dialect: adapter.dialect,
        definitions: [...definitions.values()],
      })
      await registry.writeState(physical, {
        ...state,
        saved: [
          ...(state.saved ?? []).filter((entry) => entry.environment !== environment),
          ...saved.values(),
        ],
      })
      return selected
    }),
  )
}

async function nameDefinitions(
  context: CommandContext,
  db: Kysely<any>,
  definitions: readonly DynamicDefinition[],
  candidates: Parameters<typeof allocateDynamicNames>[0]['candidates'],
) {
  const { adapter, config, registry } = registryOf(context)
  const lint =
    context.config.lint ??
    (context.config.plugins?.some(({ name }) => name === 'zenlev-lint') ? {} : undefined)
  const namespace =
    candidates.length && (lint || candidates.some(({ diagnostics }) => diagnostics?.length))
      ? adapter.dialect === 'sqlite'
        ? 'main'
        : await registry.allocationNamespace(db)
      : undefined
  return allocateDynamicNames({
    cwd: context.env.cwd,
    config,
    lint,
    ...(context.config.lintPluginBase ? { lintPluginBase: context.config.lintPluginBase } : {}),
    dialect: adapter.dialect,
    namespace,
    definitions,
    candidates,
  })
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function checkStaticPrerequisites(
  context: CommandContext,
  active: readonly DynamicDefinition[],
  ordered: readonly Pick<DesiredDynamicModel, 'key' | 'next'>[],
) {
  const changed = ordered.flatMap(({ next }) => (next ? [next] : []))
  if (
    !changed.some(
      ({ spec }) =>
        spec.kind === 'delegate' || spec.relations?.some(({ target }) => target.kind === 'static'),
    )
  )
    return
  const { adapter, config, registry } = registryOf(context)
  const definitions = new Map(active.map((definition) => [keyOf(definition.key), definition]))
  for (const { key, next } of ordered) {
    if (next) definitions.set(keyOf(key), next)
    else definitions.delete(keyOf(key))
  }
  const projection = await compileDynamicSchema({
    cwd: context.env.cwd,
    config,
    dialect: adapter.dialect,
    definitions: [...definitions.values()],
  })
  const db = adapter.root.physical
  const allocation = await registry.allocationNamespace(db)
  const changedTables = new Set(changed.map(({ tableName }) => tableName))
  const qualify = (name: string, namespace = allocation) => ({
    name,
    ...(namespace ? { namespace } : {}),
  })
  const catalogKey = ({ name, namespace }: ReturnType<typeof qualify>) =>
    tableKey(qualify(tableNameKey(adapter.dialect, name), namespace))
  const dynamicTables = new Set(projection.tables.map((table) => catalogKey(table)))
  const targets = projection.tables
    .filter(({ name }) => changedTables.has(name))
    .flatMap(({ foreignKeys }) =>
      foreignKeys
        .map(({ targetTable, targetNamespace }) => qualify(targetTable, targetNamespace))
        .filter((target) => !dynamicTables.has(catalogKey(target))),
    )
  if (targets.length === 0) return
  const namespaces = [
    ...new Set(targets.flatMap(({ namespace }) => (namespace ? [namespace] : []))),
  ]
  const live = await readCatalog(
    db,
    {
      dialect: adapter.dialect,
      sourcePath: 'dynamicModels',
      namespaces,
      tables: [],
      enums: [],
      unsupported: [],
      warnings: [],
    },
    [],
    true,
    [],
    targets,
  )
  const present = new Set(live.tables.map(catalogKey))
  const missing = targets.find((target) => !present.has(catalogKey(target)))
  if (missing)
    throw new Error('Dynamic model requires a missing static table: ' + tableKey(missing))
}

async function reconcile(
  context: CommandContext,
  actor: DynamicActor | undefined,
  repair: boolean,
  edits?: readonly PublicationEdit[],
): Promise<DynamicSyncResult> {
  const requested = edits && (await save(context, actor, edits))
  const selected = requested && new Set(requested.map(({ id }) => id))
  const check = await inspect(context)
  const applied: DynamicModelPlan[] = []
  const recreated: DynamicModelKey[] = []
  const issues: DynamicSyncResult['issues'][number][] = []
  const saved = check.saved.filter(
    ({ id, key }) => (!selected || selected.has(id)) && canPublish(actor, key),
  )
  const remaining = new Map(saved.map((entry) => [entry.id, publication(entry)]))
  const result = (status: DynamicSyncResult['status']): DynamicSyncResult => ({
    status,
    applied,
    recreated,
    remaining: [...remaining.values()],
    issues,
  })
  for (const entry of requested ?? []) {
    if (
      !remaining.has(entry.id) &&
      !sameDefinition(
        check.definitions.find(({ key }) => keyOf(key) === keyOf(entry.key)),
        entry.next,
      )
    )
      issues.push({
        key: entry.key,
        message: 'Saved dynamic definition changed before reconciliation',
      })
  }
  const definitions = new Map(check.definitions.map((item) => [item.modelName, item]))
  const drift = check.drift.filter(({ model }) => {
    const definition = definitions.get(model)!
    return (
      canPublish(actor, definition.key) &&
      (!edits || saved.some(({ key }) => keyOf(key) === keyOf(definition.key)))
    )
  })
  const repairs: { key: DynamicModelKey; next: DynamicDefinition }[] = []
  for (const { model, table, reason } of drift) {
    const next = definitions.get(model)!
    if (repair && reason === 'missing') repairs.push({ key: next.key, next })
    else issues.push({ key: next.key, message: 'Dynamic table ' + reason + ': ' + table })
  }
  if (
    repairs.length &&
    check.drift.some(
      ({ model, reason }) =>
        reason === 'shape-mismatch' && !canPublish(actor, definitions.get(model)!.key),
    )
  ) {
    issues.push({
      message: 'Other dynamic storage has incompatible drift; use an environment operator',
    })
  }
  if (check.fenced)
    issues.push({
      message: 'Dynamic models are fenced pending migration recovery: ' + check.fenced,
    })
  for (const { migrationId, attemptId } of check.ledgerIssues) {
    issues.push({
      message:
        'Dynamic migration history requires reconciliation: ' +
        migrationId +
        (attemptId ? ' attempt ' + attemptId : ''),
    })
  }
  if (issues.length) return result('blocked')
  let ordered: DesiredDynamicModel[]
  let orderedRepairs: typeof repairs
  try {
    const missing = new Set(
      check.drift
        .filter(({ reason }) => reason === 'missing')
        .map(({ model }) => keyOf(definitions.get(model)!.key)),
    )
    orderedRepairs = orderPublications(check.definitions, repairs, missing)
    for (const { key } of orderedRepairs) missing.delete(keyOf(key))
    ordered = orderPublications(check.definitions, saved, missing)
    await checkStaticPrerequisites(context, check.definitions, orderedRepairs)
    await checkStaticPrerequisites(context, check.definitions, ordered)
  } catch (error) {
    issues.push({ message: message(error) })
    return result('blocked')
  }
  const active = new Set(check.definitions.map(({ key }) => keyOf(key)))
  for (const entry of [...orderedRepairs, ...ordered]) {
    const { key, next } = entry
    const savedEntry = 'id' in entry ? entry : undefined
    const retention = savedEntry?.retention
    let plan: DynamicModelPlan | undefined
    try {
      const change = next ? (active.has(keyOf(key)) ? 'update' : 'create') : 'delete'
      plan = await stage(
        context,
        actor,
        change,
        key,
        next?.spec,
        retention ? { retention } : {},
        savedEntry?.id,
        savedEntry ? undefined : next,
      )
      const execution = await apply(context, actor, plan)
      if (execution.status !== 'ok') {
        issues.push({ key, plan, result: execution, message: 'Dynamic migration did not complete' })
        break
      }
      applied.push(plan)
      if (savedEntry) remaining.delete(savedEntry.id)
      else recreated.push(key)
    } catch (error) {
      issues.push({ key, ...(plan ? { plan } : {}), message: message(error) })
      break
    }
  }
  return result(issues.length === 0 ? 'ok' : applied.length > 0 ? 'partial' : 'failed')
}

export function createDynamicModels(dispatch: Dispatch, config: DynamicModelsConfig | undefined) {
  let runtime: ReturnType<typeof createDynamicRuntime> | undefined
  const status = (actor?: DynamicActor) =>
    dispatch('dynamic status', {}, async (context) => {
      const { adapter, registry } = registryOf(context)
      return adapter.transaction(async ({ physical: db }) => {
        const state = await registry.state(db, 'share')
        const plans = await registry.plans(db)
        return {
          revision: state.revision,
          definitions: state.definitions.filter(({ key }) => !actor || canAccess(actor, key)),
          pending: plans
            .filter(
              (operation) =>
                isPending(state, context.env.name, operation) && canPublish(actor, operation.key),
            )
            .map(({ plan }) => plan),
          saved: (state.saved ?? [])
            .filter(
              ({ environment, key }) => environment === context.env.name && canPublish(actor, key),
            )
            .map(publication),
          ...(state.fence ? { fenced: state.fence } : {}),
        }
      })
    })
  const withClient = async <T>(
    auth: unknown,
    run: (client: DynamicClient) => PromiseLike<T> | T,
    actor?: DynamicActor,
  ) => {
    const { value } = await dispatch('dynamic with client', {}, async (context) => {
      const { config: resolved, registry, adapter } = registryOf(context)
      let databaseId: string | undefined
      runtime ??= createDynamicRuntime({
        env: context.env,
        config: resolved,
        dialect: adapter.dialect,
        async snapshot() {
          const state = await registry.state(adapter.root.physical)
          checkReady(state)
          if (databaseId && databaseId !== state.databaseId)
            throw new Error('Dynamic registry identity changed')
          databaseId = state.databaseId
          const db = adapter.root.physical
          const namespace = await registry.allocationNamespace(db)
          const tableNamespaces = await readNamespaces(
            registry,
            db,
            adapter.dialect,
            state,
            state.definitions.map(({ tableName }) => tableName),
          )
          return { ...state, tableNamespaces, ...(namespace ? { namespace } : {}) }
        },
        async pin(db: Kysely<any>, revision: number) {
          const state = await registry.state(db, 'share')
          checkReady(state)
          if (revision !== state.revision || databaseId !== state.databaseId)
            throw new Error('Dynamic schema revision changed; retry the request')
        },
      })
      return { value: await runtime.withClient(auth, run, actor) }
    })
    return value
  }
  const admin = (actor?: DynamicActor): DynamicModelAdmin => ({
    ...createPublisher({
      save: (edits) =>
        dispatch('dynamic save', {}, async (context) =>
          (await save(context, actor, edits)).map(publication),
        ),
      reconcile: (repair, edits) =>
        dispatch(repair ? 'dynamic push' : 'dynamic sync', {}, (context) =>
          reconcile(context, actor, repair, edits),
        ),
    }),
    createDynamicModel: (key, spec) =>
      dispatch('dynamic create', {}, (context) => stage(context, actor, 'create', key, spec)),
    updateDynamicModel: (key, spec, options) =>
      dispatch('dynamic update', {}, (context) =>
        stage(context, actor, 'update', key, spec, options),
      ),
    deleteDynamicModel: (key, options) =>
      dispatch('dynamic delete', {}, (context) =>
        stage(context, actor, 'delete', key, undefined, options),
      ),
    apply: (revision) =>
      dispatch('dynamic apply', {}, (context) => apply(context, actor, revision)),
    recover: (options) =>
      dispatch('dynamic recover', {}, (context) => recover(context, actor, options)),
    status: () => status(actor),
    withClient: (auth, run) => withClient(auth, run, actor),
  })
  const models: DynamicModels = {
    ...admin(),
    async init() {
      await dispatch('dynamic init', {}, async (context) => {
        const { adapter, registry, store } = registryOf(context)
        if (store.tables.some(({ name }) => name === (config?.tableName ?? defaultRegistryName))) {
          throw new Error('Dynamic registry table conflicts with migration ledger')
        }
        await store.withLock(async () => {
          const identity = randomUUID()
          if (adapter.transactionalDdl)
            await adapter.transaction(({ physical }) => registry.init(physical, identity))
          else await registry.init(adapter.root.physical, identity)
        })
      })
    },
    status: () => status(),
    verify: () =>
      dispatch('dynamic verify', {}, async (context) => {
        const { saved, drift, definitions: _definitions, ...result } = await inspect(context)
        return {
          ...result,
          saved: saved.map(publication),
          drift: drift.map(({ table, reason }) => ({ table, reason })),
        }
      }),
    forActor(input): DynamicModelAdmin {
      const actor = structuredClone(input)
      if (
        typeof actor?.id !== 'string' ||
        !actor.id.trim() ||
        (actor.shared !== undefined && typeof actor.shared !== 'boolean') ||
        (actor.owners !== undefined &&
          (!Array.isArray(actor.owners) || actor.owners.some((owner) => typeof owner !== 'string')))
      )
        throw new TypeError('Invalid dynamic model actor')
      return admin(actor)
    },
  }
  return { models, close: () => runtime?.close() }
}

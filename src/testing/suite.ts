import type { SchemaDef } from '@zenstackhq/schema'
import type { Dialect as KyselyDialect, Kysely } from 'kysely'
import type { ZenStackClientLike, ZenStackTransactionClient } from '../database'
import { bootstrapTestDatabase, testStoreConfig } from './bootstrap'
import type { ProvisionedDatabase } from './backends/native'
import { TestBackendSetupError } from './backends/errors'
import type { ProvisionedMysql } from './backends/mysql'
import type { TestBootstrap } from './types'
import { createTestIsolation, type TestIsolation } from './isolation'

export interface OwnedTestClient<Client> {
  readonly client: Client
  dispose(): void | Promise<void>
}

export interface TestDatabase<Client> extends TestIsolation<Client> {
  readonly client: Client
  close(): Promise<void>
}

export interface TestSuite<Client> {
  open(): Promise<TestDatabase<Client>>
  close(): Promise<void>
}

interface SuiteSettings<S extends SchemaDef, Client extends ZenStackClientLike> {
  readonly schema: S
  readonly bootstrap: TestBootstrap
  readonly createClient: (input: {
    readonly schema: S
    readonly dialect: KyselyDialect
    readonly purpose: 'bootstrap' | 'test'
  }) => OwnedTestClient<Client> | Promise<OwnedTestClient<Client>>
  readonly beforeBootstrap?: (db: Kysely<unknown>) => void | Promise<void>
  readonly seed?: (client: ZenStackTransactionClient<Client>) => void | Promise<void>
}

export type TestSuiteOptions<
  S extends SchemaDef,
  Client extends ZenStackClientLike,
> = SuiteSettings<S, Client> &
  (
    | { readonly backend: 'sqlite' }
    | { readonly backend: 'postgresql'; readonly provision: () => Promise<ProvisionedDatabase> }
    | { readonly backend: 'mysql'; readonly provision: () => Promise<ProvisionedMysql> }
    | {
        readonly backend: 'pglite'
        readonly extensions?: Readonly<Record<string, object | URL>>
        readonly snapshot?: boolean
      }
  )

/** Internal physical lifetime contract; logical client disposers must not own this resource. */
export interface OwnedTestBackend {
  readonly dialect: KyselyDialect
  close(): Promise<void>
  snapshot?(): Promise<Blob>
}

/** Dependency seam for deterministic lifecycle tests, not part of the published testing exports. */
export interface TestSuiteRuntime {
  openBackend(snapshot?: Blob): OwnedTestBackend | Promise<OwnedTestBackend>
  bootstrap(client: ZenStackClientLike, bootstrap: TestBootstrap): Promise<string | void>
}

function once(dispose: () => void | Promise<void>): () => Promise<void> {
  let closed: Promise<void> | undefined
  return () => (closed ??= Promise.resolve().then(dispose))
}

async function disposeAll(disposers: readonly (() => Promise<void>)[]): Promise<unknown[]> {
  const failures: unknown[] = []
  for (const dispose of disposers) {
    try {
      await dispose()
    } catch (error) {
      failures.push(error)
    }
  }
  return failures
}

function throwCleanup(failures: readonly unknown[], message: string): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length) throw new AggregateError(failures, message)
}

/** Create an isolated suite without acquiring any physical database until open. */
export async function createZenStackTestSuite<
  const S extends SchemaDef,
  Client extends ZenStackClientLike,
>(options: TestSuiteOptions<S, Client>): Promise<TestSuite<Client>> {
  const backend = options.backend
  const provisionPostgres = options.backend === 'postgresql' ? options.provision : undefined
  const provisionMysql = options.backend === 'mysql' ? options.provision : undefined
  const extensions = options.backend === 'pglite' ? options.extensions : undefined
  return createTestSuite(options, {
    bootstrap: bootstrapTestDatabase,
    async openBackend(snapshot) {
      if (backend === 'sqlite') {
        const { openSqlite } = await import('./backends/sqlite')
        return openSqlite()
      }
      if (backend === 'postgresql') {
        const { openPostgres } = await import('./backends/postgresql')
        return openPostgres(provisionPostgres!)
      }
      if (backend === 'mysql') {
        const { openMysql } = await import('./backends/mysql')
        return openMysql(provisionMysql!)
      }
      const { openPGlite } = await import('./backends/pglite')
      return openPGlite({
        ...(extensions === undefined ? {} : { extensions }),
        ...(snapshot === undefined ? {} : { snapshot }),
      })
    },
  })
}

export function createTestSuite<S extends SchemaDef, Client extends ZenStackClientLike>(
  options: TestSuiteOptions<S, Client>,
  runtime: TestSuiteRuntime,
): TestSuite<Client> {
  const backendName: string = options.backend
  if (!['sqlite', 'pglite', 'postgresql', 'mysql'].includes(backendName)) {
    throw new TypeError('Unsupported test backend: ' + backendName)
  }
  const provider = options.backend === 'pglite' ? 'postgresql' : options.backend
  const { schema, bootstrap, beforeBootstrap, seed } = options
  const createClientOption = options.createClient
  const snapshotOption = options.backend === 'pglite' ? options.snapshot : undefined
  testStoreConfig(provider, bootstrap.mode === 'migrations' ? bootstrap.config.store : undefined)
  if (schema.provider.type !== provider) {
    throw new TypeError(
      'Test backend ' + backendName + ' does not match the generated schema provider',
    )
  }
  const handles = new Set<TestDatabase<Client>>()
  const opening = new Set<Promise<TestDatabase<Client>>>()
  let closing = false
  let closed: Promise<void> | undefined
  let template: Promise<{ snapshot: Blob; ledgerSchema: string | void }> | undefined
  const openingCleanupFailures: unknown[] = []

  async function openBackend(snapshot?: Blob): Promise<OwnedTestBackend> {
    try {
      return await runtime.openBackend(snapshot)
    } catch (error) {
      if (closing && error instanceof TestBackendSetupError)
        openingCleanupFailures.push(...error.cleanupErrors)
      throw error
    }
  }

  async function disposeDuringOpen(disposers: readonly (() => Promise<void>)[]) {
    const failures = await disposeAll(disposers)
    if (closing) openingCleanupFailures.push(...failures)
    return failures
  }

  async function createClient(
    backend: OwnedTestBackend,
    purpose: 'bootstrap' | 'test',
  ): Promise<OwnedTestClient<Client> & { dispose(): Promise<void> }> {
    const owned = await createClientOption({
      schema,
      dialect: backend.dialect,
      purpose,
    })
    if (!owned || typeof owned.dispose !== 'function') {
      throw new TypeError(
        'Test client factory must return a client and an explicit dispose function',
      )
    }
    const dispose = once(() => owned.dispose())
    try {
      if (
        !owned.client?.$qb ||
        !owned.client.$qbRaw ||
        typeof owned.client.$transaction !== 'function' ||
        owned.client.$schema?.provider.type !== provider
      ) {
        throw new TypeError('Test client factory returned a mismatched or invalid ZenStack client')
      }
      return { client: owned.client, dispose }
    } catch (error) {
      const failures = await disposeDuringOpen([dispose])
      if (failures.length)
        throw new AggregateError([error, ...failures], 'Test client validation and cleanup failed')
      throw error
    }
  }

  async function prepare(backend: OwnedTestBackend): Promise<string | void> {
    const owned = await createClient(backend, 'bootstrap')
    let ledgerSchema: string | void
    try {
      await beforeBootstrap?.(owned.client.$qbRaw as Kysely<unknown>)
      ledgerSchema = await runtime.bootstrap(owned.client, bootstrap)
    } catch (error) {
      const failures = await disposeDuringOpen([owned.dispose])
      if (failures.length)
        throw new AggregateError([error, ...failures], 'Test bootstrap and cleanup failed')
      throw error
    }
    throwCleanup(await disposeDuringOpen([owned.dispose]), 'Test bootstrap cleanup failed')
    return ledgerSchema
  }

  async function createTemplate(): Promise<{ snapshot: Blob; ledgerSchema: string | void }> {
    const backend = await openBackend()
    const close = once(() => backend.close())
    try {
      const ledgerSchema = await prepare(backend)
      if (!backend.snapshot) throw new TypeError('Selected test backend does not support snapshots')
      const snapshot = await backend.snapshot()
      await close()
      return { snapshot, ledgerSchema }
    } catch (error) {
      const failures = await disposeDuringOpen([close])
      if (failures.length && failures[0] !== error)
        throw new AggregateError([error, ...failures], 'Test snapshot and cleanup failed')
      throw error
    }
  }

  async function acquire(): Promise<TestDatabase<Client>> {
    const prepared =
      backendName === 'pglite' && snapshotOption ? await (template ??= createTemplate()) : undefined
    const backend = await openBackend(prepared?.snapshot)
    const closeBackend = once(() => backend.close())
    let owned: (OwnedTestClient<Client> & { dispose(): Promise<void> }) | undefined
    let closingHandle = false
    try {
      const ledgerSchema = prepared ? prepared.ledgerSchema : await prepare(backend)
      owned = await createClient(backend, 'test')
      await seed?.(owned.client as ZenStackTransactionClient<Client>)
      const dispose = owned.dispose
      const isolation = createTestIsolation({
        client: owned.client,
        bootstrap,
        ...(ledgerSchema === undefined ? {} : { ledgerSchema }),
        ...(seed === undefined ? {} : { seed }),
      })
      let handle: TestDatabase<Client>
      let drainIsolation: Promise<void> | undefined
      const closeResources = once(async () => {
        const failures = await disposeAll([() => drainIsolation!, dispose, closeBackend])
        handles.delete(handle)
        throwCleanup(failures, 'Test database cleanup failed')
      })
      const close = () => {
        drainIsolation ??= isolation.close()
        return closeResources()
      }
      handle = {
        client: owned.client,
        withRollback: isolation.withRollback,
        reset: isolation.reset,
        close,
      }
      handles.add(handle)
      if (closing) {
        closingHandle = true
        throwCleanup(await disposeDuringOpen([close]), 'Test database cleanup failed')
        throw new Error('Test suite is closing')
      }
      return handle
    } catch (error) {
      if (closingHandle) throw error
      const failures = await disposeDuringOpen([...(owned ? [owned.dispose] : []), closeBackend])
      if (failures.length && failures[0] !== error)
        throw new AggregateError([error, ...failures], 'Test database setup and cleanup failed')
      throw error
    }
  }

  return {
    open() {
      if (closing) return Promise.reject(new Error('Test suite is closing'))
      const result = Promise.resolve()
        .then(acquire)
        .catch((error: unknown) => {
          const message =
            backendName +
            ' test database setup failed: ' +
            (error instanceof Error ? error.message : String(error))
          if (error instanceof TestBackendSetupError)
            throw new TestBackendSetupError(
              error.errors[0],
              error.cleanupErrors[0],
              message,
              error.cleanupErrors,
            )
          if (error instanceof AggregateError)
            throw new AggregateError(error.errors, message, { cause: error })
          throw new Error(message, { cause: error })
        })
      opening.add(result)
      void result.then(
        () => opening.delete(result),
        () => opening.delete(result),
      )
      return result
    },
    close() {
      closing = true
      return (closed ??= (async () => {
        const closingHandles = new Set(handles)
        await Promise.allSettled(opening)
        template = undefined
        for (const handle of handles) closingHandles.add(handle)
        const failures = await disposeAll([...closingHandles].map((handle) => () => handle.close()))
        throwCleanup([...openingCleanupFailures, ...failures], 'Test suite cleanup failed')
      })())
    },
  }
}

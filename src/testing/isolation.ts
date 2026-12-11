import { sql, type RawBuilder } from 'kysely'
import {
  createZenStackAdapter,
  type ZenStackClientLike,
  type ZenStackTransactionClient,
} from '../database'
import { createStore } from '../migrate/store'
import { testStoreConfig } from './bootstrap'
import type { TestBootstrap } from './types'

export interface TestResetOptions {
  readonly tables: readonly { readonly schema: string; readonly name: string }[]
}

export interface TestIsolation<Client> {
  withRollback<T>(run: (client: ZenStackTransactionClient<Client>) => Promise<T>): Promise<T>
  reset(options: TestResetOptions): Promise<void>
}

/** Internal lifetime boundary: closing waits for the active scope before releasing its connection. */
export interface OwnedTestIsolation<Client> extends TestIsolation<Client> {
  close(): Promise<void>
}

async function physicalQuery<Result>(
  client: Pick<ZenStackClientLike, '$qb'>,
  query: RawBuilder<Result>,
) {
  // Use the scoped executor's connection, never the root-retaining $qbRaw.
  // Only harness-owned physical SQL skips ORM hooks; reseeds keep the application client.
  return client.$qb
    .getExecutor()
    .provideConnection((connection) => connection.executeQuery<Result>(query.compile(client.$qb)))
}

export function createTestIsolation<Client extends ZenStackClientLike>(options: {
  readonly client: Client
  readonly bootstrap: TestBootstrap
  readonly ledgerSchema?: string
  readonly seed?: (client: ZenStackTransactionClient<Client>) => void | Promise<void>
}): OwnedTestIsolation<Client> {
  const adapter = createZenStackAdapter(options.client)
  // Capture bootstrap inputs synchronously: reset() re-reads these after awaits
  // in its transaction, and caller mutation must not redirect truncation/seed.
  const bootstrapMode = options.bootstrap.mode
  const seed = options.seed
  const storeConfig = bootstrapMode === 'migrations' ? options.bootstrap.config.store : undefined
  const protectedTables = createStore(
    adapter,
    testStoreConfig(adapter.dialect, storeConfig),
  ).tables.map(({ name, namespace }) => ({ schema: namespace ?? options.ledgerSchema, name }))
  let active: Promise<unknown> | undefined
  let closing = false

  function exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(new Error('Test database is closing'))
    if (active) return Promise.reject(new Error('Test isolation scopes must not overlap'))
    const result = Promise.resolve().then(run)
    active = result
    void result.then(
      () => {
        active = undefined
      },
      () => {
        active = undefined
      },
    )
    return result
  }

  return {
    withRollback<T>(run: (client: ZenStackTransactionClient<Client>) => Promise<T>): Promise<T> {
      return exclusive(async () => {
        const rollback = {}
        let result: T
        try {
          await adapter.transaction(async ({ client }) => {
            result = await run(client)
            throw rollback
          })
        } catch (error) {
          if (error === rollback) return result!
          throw error
        }
        throw new Error('Test rollback transaction unexpectedly committed')
      })
    },
    reset(resetOptions) {
      // An active/closing scope rejects inside exclusive() before any work runs;
      // check that first so overlap/closing take precedence over validation.
      if (closing || active) return exclusive(async () => undefined as never)
      // Snapshot and validate synchronously, before the deferred exclusive()
      // runner can interleave with caller mutation of `tables` entries.
      let tables: { schema: string; name: string }[]
      try {
        if (adapter.dialect !== 'postgresql')
          throw new TypeError('Test table reset requires a PostgreSQL backend')
        const requested = resetOptions?.tables
        if (!Array.isArray(requested) || requested.length === 0)
          throw new TypeError('Test reset requires an explicit nonempty table list')
        tables = []
        const identities = new Set<string>()
        for (const table of requested) {
          const schema: unknown = table?.schema
          const name: unknown = table?.name
          if (
            typeof schema !== 'string' ||
            !schema.trim() ||
            schema.includes('\0') ||
            typeof name !== 'string' ||
            !name.trim() ||
            name.includes('\0')
          )
            throw new TypeError('Test reset requires explicit nonempty schema and table names')
          const identity = JSON.stringify([schema, name])
          if (identities.has(identity)) throw new TypeError('Test reset table list has duplicates')
          identities.add(identity)
          tables.push({ schema, name })
        }
      } catch (error) {
        return Promise.reject(error)
      }
      return exclusive(async () => {
        await adapter.transaction(async ({ client }) => {
          const { rows: settings } = await physicalQuery<{ max: number }>(
            client,
            sql`SELECT pg_catalog.current_setting('max_identifier_length')::integer AS max`,
          )
          const maxLength = settings[0]!.max
          for (const table of tables) {
            if (
              Buffer.byteLength(table.schema) > maxLength ||
              Buffer.byteLength(table.name) > maxLength
            )
              throw new TypeError('Test reset identifiers exceed the PostgreSQL identifier limit')
            if (table.schema.startsWith('pg_') || table.schema === 'information_schema')
              throw new TypeError('Test reset cannot truncate a PostgreSQL system schema')
          }
          if (protectedTables.some((table) => table.schema === undefined))
            throw new TypeError('Test reset cannot resolve protected Zenlev ledger tables')
          const relations = [...protectedTables, ...tables]
          const { rows: resolved } = await physicalQuery<{
            index: number
            oid: number | null
            ns: number | null
          }>(
            client,
            sql.join(
              relations.map((table, index) => {
                const name = sql`pg_catalog.quote_ident(${table.schema}) || '.' || pg_catalog.quote_ident(${table.name})`
                return sql`SELECT ${index}::integer AS index, pg_catalog.to_regclass(${name})::oid AS oid, (SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = ${table.schema}) AS ns`
              }),
              sql` UNION ALL `,
            ),
          )
          const ledgerOids = new Set(
            resolved
              .filter((row) => row.index < protectedTables.length && row.oid !== null)
              .map((row) => row.oid),
          )
          if (bootstrapMode === 'migrations' && ledgerOids.size !== protectedTables.length)
            throw new TypeError('Test reset cannot resolve protected Zenlev ledger tables')
          if (
            resolved.some(
              (row) =>
                row.index >= protectedTables.length && row.oid !== null && ledgerOids.has(row.oid),
            )
          )
            throw new TypeError('Test reset cannot truncate a Zenlev ledger table')
          const targets = tables.map((table) => sql`ONLY ${sql.id(table.schema, table.name)}`)
          // Lock by qualified name, then re-resolve OIDs and namespace OIDs
          // under the lock: a concurrent DDL swap between resolution and
          // TRUNCATE (both by name) must not redirect the truncation. LOCK TABLE
          // takes no lock on the schema, so a swap that preserves the table OID
          // but moves it under a different namespace (SET SCHEMA + renames)
          // must also be rejected by comparing the namespace identity.
          await physicalQuery(client, sql`LOCK TABLE ${sql.join(targets)} IN ACCESS EXCLUSIVE MODE`)
          // LOCK TABLE takes no schema lock, so between the re-check below and
          // TRUNCATE a concurrent ALTER SCHEMA ... RENAME plus a replacement
          // schema's same-named table could still redirect the by-name
          // TRUNCATE. Locking the target namespaces' pg_catalog rows FOR UPDATE
          // makes schema renames wait for the rest of this transaction, so no
          // rename can redirect the TRUNCATE at any point after this; the
          // (oid, ns) re-check still catches swaps completed before this lock.
          // Only target schemas are locked: protected/ledger tables are never
          // truncated by name here, so their schemas need no lock.
          const schemas = [...new Set(tables.map((table) => table.schema))]
          // Savepoint first: a failed FOR UPDATE (42501) aborts the transaction,
          // so without rollback-to-savepoint every later statement fails 25P02.
          await physicalQuery(client, sql`SAVEPOINT zenlev_reset_namespace_lock`)
          try {
            await physicalQuery(
              client,
              sql`SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname IN (${sql.join(schemas.map((schema) => sql`${schema}`))}) ORDER BY n.oid FOR UPDATE`,
            )
            await physicalQuery(client, sql`RELEASE SAVEPOINT zenlev_reset_namespace_lock`)
          } catch (error) {
            // Non-superusers cannot lock pg_catalog rows (42501), even as schema
            // owners; roll back to the savepoint and proceed unlocked — the
            // (oid, ns) re-check still catches swaps completed before it,
            // retaining a residual post-check rename window.
            if ((error as { code?: unknown }).code !== '42501') throw error
            await physicalQuery(client, sql`ROLLBACK TO SAVEPOINT zenlev_reset_namespace_lock`)
            await physicalQuery(client, sql`RELEASE SAVEPOINT zenlev_reset_namespace_lock`)
          }
          const { rows: reResolved } = await physicalQuery<{
            index: number
            oid: number | null
            ns: number | null
          }>(
            client,
            sql.join(
              tables.map((table, offset) => {
                const index = protectedTables.length + offset
                const name = sql`pg_catalog.quote_ident(${table.schema}) || '.' || pg_catalog.quote_ident(${table.name})`
                return sql`SELECT ${index}::integer AS index, pg_catalog.to_regclass(${name})::oid AS oid, (SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = ${table.schema}) AS ns`
              }),
              sql` UNION ALL `,
            ),
          )
          const expected = new Map(
            resolved
              .filter((row) => row.index >= protectedTables.length)
              .map((row) => [row.index, { oid: row.oid, ns: row.ns }] as const),
          )
          if (
            reResolved.some((row) => {
              const want = expected.get(row.index)
              return want?.oid !== row.oid || want?.ns !== row.ns
            })
          )
            throw new TypeError('Test reset cannot truncate a table whose identity changed')
          await physicalQuery(
            client,
            sql`TRUNCATE TABLE ${sql.join(targets)} RESTART IDENTITY RESTRICT`,
          )
          await seed?.(client)
        })
      })
    },
    async close() {
      closing = true
      if (active) await Promise.allSettled([active])
    },
  }
}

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
  const storeConfig =
    options.bootstrap.mode === 'migrations' ? options.bootstrap.config.store : undefined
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
      return exclusive(async () => {
        if (adapter.dialect !== 'postgresql')
          throw new TypeError('Test table reset requires a PostgreSQL backend')
        const requested = resetOptions?.tables
        if (!Array.isArray(requested) || requested.length === 0)
          throw new TypeError('Test reset requires an explicit nonempty table list')
        const tables: { schema: string; name: string }[] = []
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
          const { rows: resolved } = await physicalQuery<{ index: number; oid: number | null }>(
            client,
            sql.join(
              relations.map((table, index) => {
                const name = sql`pg_catalog.quote_ident(${table.schema}) || '.' || pg_catalog.quote_ident(${table.name})`
                return sql`SELECT ${index}::integer AS index, pg_catalog.to_regclass(${name})::oid AS oid`
              }),
              sql` UNION ALL `,
            ),
          )
          const ledgerOids = new Set(
            resolved
              .filter((row) => row.index < protectedTables.length && row.oid !== null)
              .map((row) => row.oid),
          )
          if (options.bootstrap.mode === 'migrations' && ledgerOids.size !== protectedTables.length)
            throw new TypeError('Test reset cannot resolve protected Zenlev ledger tables')
          if (
            resolved.some(
              (row) =>
                row.index >= protectedTables.length && row.oid !== null && ledgerOids.has(row.oid),
            )
          )
            throw new TypeError('Test reset cannot truncate a Zenlev ledger table')
          const targets = tables.map((table) => sql`ONLY ${sql.id(table.schema, table.name)}`)
          await physicalQuery(
            client,
            sql`TRUNCATE TABLE ${sql.join(targets)} RESTART IDENTITY RESTRICT`,
          )
          await options.seed?.(client)
        })
      })
    },
    async close() {
      closing = true
      if (active) await Promise.allSettled([active])
    },
  }
}

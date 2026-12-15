import { afterAll, beforeAll, expect, test } from 'bun:test'
import { PostgreSqlContainer } from '@testcontainers/postgresql'
import { Pool } from 'pg'
import { CompiledQuery, PostgresDialect, sql } from 'kysely'
import { createZenStackTestSuite } from '@mwillbanks/zenstack-zenlev/testing'
import { schema } from '../generated/schema'
import { createOwnedApplicationClient } from '../src/database'

const pendingDisposals = new Set<() => Promise<void>>()

const suite = await createZenStackTestSuite({
  backend: 'postgresql',
  provision: async () => {
    const container = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('zenlev_test')
      .start()
    const disposeTarget = async () => {
      await container.stop()
      pendingDisposals.delete(disposeTarget)
    }
    pendingDisposals.add(disposeTarget)
    const pool = new Pool({
      connectionString: container.getConnectionUri(),
      options: '-c search_path=public',
    })
    return {
      dialect: new PostgresDialect({ pool }),
      release: () => pool.end(),
      disposeTarget,
    }
  },
  schema,
  bootstrap: { mode: 'migrations', config: { cwd: import.meta.dir, migrationsDir: 'migrations' } },
  beforeBootstrap: async (db) => {
    await sql`CREATE ROLE zenlev_app NOLOGIN NOSUPERUSER NOBYPASSRLS`.execute(db)
  },
  createClient: ({ schema, dialect, purpose }) =>
    createOwnedApplicationClient({ schema, dialect, purpose }),
})
let database: Awaited<ReturnType<typeof suite.open>>

beforeAll(async () => {
  database = await suite.open()
})

afterAll(async () => {
  try {
    await suite.close()
  } finally {
    await Promise.all([...pendingDisposals].map((dispose) => dispose()))
  }
})

test('enforces native RLS as the application role', async () => {
  await database!.client.user.create({ data: { id: 'rls-user', email: 'rls@example.test' } })
  expect(await database!.client.user.findUnique({ where: { id: 'rls-user' } })).toMatchObject({
    id: 'rls-user',
  })
  const visible = await database!.withRollback(async (client) => {
    await client.$qb
      .getExecutor()
      .provideConnection((connection) =>
        connection.executeQuery(CompiledQuery.raw('SET LOCAL ROLE zenlev_app')),
      )
    return client.user.findMany()
  })
  expect(visible).toEqual([])
})

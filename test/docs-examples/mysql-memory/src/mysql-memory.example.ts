// docs:mysql-memory
import { afterAll, expect, test } from 'bun:test'
import { createZenStackTestSuite } from '@mwillbanks/zenstack-zenlev/testing'
import { schema } from '../generated/schema'
import { createOwnedApplicationClient } from '../src/database'
import { randomUUID } from 'node:crypto'
import { createDB } from 'mysql-memory-server'
import { createPool } from 'mysql2'
import { MysqlDialect } from 'kysely'

const pendingDisposals = new Set<() => Promise<void>>()

async function provisionMemoryMysql() {
  const databaseName = 'zenlev_test_' + randomUUID().replaceAll('-', '')
  const server = await createDB({ dbName: databaseName, xEnabled: 'OFF' })
  const disposeTarget = async () => {
    await server.stop()
    pendingDisposals.delete(disposeTarget)
  }
  pendingDisposals.add(disposeTarget)
  const pool = createPool({
    socketPath: server.socket,
    user: server.username,
    database: databaseName,
  })
  return {
    databaseName,
    dialect: new MysqlDialect({ pool }),
    release: () => pool.promise().end(),
    disposeTarget,
  }
}

const suite = await createZenStackTestSuite({
  backend: 'mysql',
  provision: provisionMemoryMysql,
  schema,
  bootstrap: { mode: 'migrations', config: { cwd: import.meta.dir } },
  createClient: ({ schema, dialect, purpose }) =>
    createOwnedApplicationClient({ schema, dialect, purpose }),
})
// /docs:mysql-memory

afterAll(async () => {
  try {
    await suite.close()
  } finally {
    await Promise.all([...pendingDisposals].map((dispose) => dispose()))
  }
})

test('starts with an empty user table', async () => {
  const database = await suite.open()
  try {
    expect(await database.client.user.count()).toBe(0)
  } finally {
    await database.close()
  }
})

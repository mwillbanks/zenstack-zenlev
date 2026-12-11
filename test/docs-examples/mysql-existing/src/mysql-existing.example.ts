import { afterAll } from 'bun:test'
import { createZenStackTestSuite } from '@mwillbanks/zenstack-zenlev/testing'
import { schema } from '../generated/schema'
import { createOwnedApplicationClient } from '../src/database'

const pendingDisposals = new Set<() => Promise<void>>()

// docs:mysql-existing
import { randomUUID } from 'node:crypto'
import { createPool } from 'mysql2'
import { MysqlDialect } from 'kysely'
import { createConnection } from 'mysql2/promise'

async function provisionExistingMysql() {
  const credentials = {
    host: process.env.ZENLEV_TEST_MYSQL_HOST!,
    port: Number(process.env.ZENLEV_TEST_MYSQL_PORT ?? 3306),
    user: process.env.ZENLEV_TEST_MYSQL_USER!,
    password: process.env.ZENLEV_TEST_MYSQL_PASSWORD!,
  }
  const databaseName = 'zenlev_test_' + randomUUID().replaceAll('-', '')
  const disposeTarget = async () => {
    const admin = await createConnection(credentials)
    try {
      await admin.query(`DROP DATABASE IF EXISTS \`${databaseName}\``)
    } finally {
      await admin.end()
    }
    pendingDisposals.delete(disposeTarget)
  }
  const admin = await createConnection(credentials)
  try {
    await admin.query(`CREATE DATABASE \`${databaseName}\``)
    pendingDisposals.add(disposeTarget)
  } finally {
    await admin.end()
  }
  const pool = createPool({ ...credentials, database: databaseName })
  return {
    databaseName,
    dialect: new MysqlDialect({ pool }),
    release: () => pool.promise().end(),
    disposeTarget,
  }
}
// /docs:mysql-existing

const suite = await createZenStackTestSuite({
  backend: 'mysql',
  provision: provisionExistingMysql,
  schema,
  bootstrap: { mode: 'migrations', config: { cwd: import.meta.dir } },
  createClient: ({ schema, dialect, purpose }) =>
    createOwnedApplicationClient({ schema, dialect, purpose }),
})

afterAll(async () => {
  try {
    await suite.close()
  } finally {
    await Promise.all([...pendingDisposals].map((dispose) => dispose()))
  }
})

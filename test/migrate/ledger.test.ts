import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Kysely, sql } from 'kysely'
import { createKyselyAdapter } from '../../src/database'
import { readLedger } from '../../src/index'
import { createStore } from '../../src/migrate/store'
import { openPGlite } from '../../src/testing/backends/pglite'
import type { DatabaseAdapter, MigrationIdentity } from '../../src/types'
import { createBunSqliteDialect } from '../fixtures/sqlite'

const at = new Date('2026-01-02T03:04:05.000Z')
const cleanup: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function sqlite() {
  const database = new Database(':memory:')
  const db = new Kysely<any>({ dialect: createBunSqliteDialect(database) })
  cleanup.push(() => database.close())
  return { database, db, adapter: createKyselyAdapter(db, 'sqlite') }
}

function migration(id: string, namespace: string): MigrationIdentity {
  return {
    id,
    name: 'add_' + id,
    namespace,
    createdAt: at.toISOString(),
    dependsOn: [],
    filePath: '/project/migrations/' + id + '.ts',
    hash: id.padEnd(64, '0'),
  }
}

async function record(adapter: DatabaseAdapter<any, any, any>) {
  const store = createStore(adapter, {}, { now: () => at })
  await store.withLock(async (owner) => {
    for (const [id, namespace] of [
      ['a', 'default'],
      ['b', 'deploy'],
    ] as const) {
      await store.start(adapter.root, owner, migration(id, namespace), 'attempt-' + id)
      await store.apply(adapter.root, owner, migration(id, namespace), [], 5)
    }
  })
}

const applied = (id: string, namespace: string) => ({
  id,
  name: 'add_' + id,
  namespace,
  hash: id.padEnd(64, '0'),
  status: 'applied' as const,
  acceptedHashes: [],
  appliedAt: at.toISOString(),
})

test('returns an empty ledger without creating tables before initialization', async () => {
  const { database, adapter } = sqlite()
  expect(await readLedger(adapter)).toEqual([])
  expect(database.query("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([])
})

test('reads applied entries through a Kysely adapter and filters namespaces', async () => {
  const { adapter } = sqlite()
  await record(adapter)
  expect(await readLedger(adapter)).toEqual([applied('a', 'default'), applied('b', 'deploy')])
  expect(await readLedger(adapter, { namespace: ['deploy'] })).toEqual([applied('b', 'deploy')])
})

test('borrows a ZenStack client through its query builders', async () => {
  const { db, adapter } = sqlite()
  await record(adapter)
  const client = { $qb: db, $qbRaw: db, $schema: { provider: { type: 'sqlite' } } }
  expect(await readLedger(client, { namespace: ['default'] })).toEqual([applied('a', 'default')])
  expect((await sql`SELECT 1 AS open`.execute(db)).rows).toEqual([{ open: 1 }])
})

test('reads an uninitialized and initialized PostgreSQL ledger', async () => {
  const backend = await openPGlite()
  const db = new Kysely<any>({ dialect: backend.dialect })
  cleanup.push(() => backend.close())
  cleanup.push(() => db.destroy())
  const adapter = createKyselyAdapter(db, 'postgresql')
  expect(await readLedger(adapter)).toEqual([])
  await record(adapter)
  expect(await readLedger(adapter)).toEqual([applied('a', 'default'), applied('b', 'deploy')])
})

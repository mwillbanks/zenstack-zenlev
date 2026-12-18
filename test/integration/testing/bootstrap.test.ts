import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Kysely } from 'kysely'
import type { ZenStackClientLike } from '../../../src/database'
import { bootstrapTestDatabase, testStoreConfig } from '../../../src/testing/bootstrap'
import type { TestBootstrap, TestMigrationConfig } from '../../../src/testing/types'
import { createBunSqliteDialect } from '../../fixtures/sqlite'

const model =
  'datasource db { provider = "sqlite" }\nmodel Account { id Int @id\n email String\n @@map("account") }'
let cwd: string
let raw: Database
let db: Kysely<any>
let client: ZenStackClientLike

beforeEach(async () => {
  cwd = await mkdtemp(resolve(import.meta.dir, '.zenlev-bootstrap-'))
  raw = new Database(':memory:')
  db = new Kysely({ dialect: createBunSqliteDialect(raw) })
  client = {
    $qb: db,
    $qbRaw: db,
    $schema: { provider: { type: 'sqlite' } },
    $transaction: (run) =>
      db
        .transaction()
        .execute((transaction) => run({ ...client, $qb: transaction, $qbRaw: transaction })),
  }
  await Bun.write(resolve(cwd, 'schema.zmodel'), model)
})

afterEach(async () => {
  await db.destroy()
  await rm(cwd, { recursive: true, force: true })
})

async function migration(id: string, sql: string, dependsOn: string[] = []) {
  await Bun.write(
    resolve(cwd, 'migrations', id + '_' + id + '.ts'),
    'import { sql } from "kysely"\n' +
      'export const meta = ' +
      JSON.stringify({
        id,
        name: id,
        namespace: 'default',
        createdAt: '2026-12-10T12:00:00.000Z',
        dependsOn,
      }) +
      '\n' +
      'export async function up(ctx) { for (const statement of ' +
      JSON.stringify(sql.split(';').filter((statement) => statement.trim())) +
      ') await sql.raw(statement).execute(ctx.db.kysely) }\n',
  )
}

test('bootstraps the current ZModel without discovering production config', async () => {
  await Bun.write(resolve(cwd, 'zenlev.config.ts'), 'throw new Error("production config imported")')
  await Bun.write(
    resolve(cwd, 'package.json'),
    JSON.stringify({
      zenlev: { clientModule: './production-client.ts', env: 'production' },
    }),
  )
  await Bun.write(
    resolve(cwd, 'production-client.ts'),
    'throw new Error("production client imported")',
  )
  await bootstrapTestDatabase(client, { mode: 'schema', cwd, zmodel: 'schema.zmodel' })
  expect(raw.query('PRAGMA table_info(account)').all()).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'email', notnull: 1 })]),
  )
  raw.exec("INSERT INTO account(id,email) VALUES(1,'fixture')")
  expect(raw.query('SELECT email FROM account').get()).toEqual({ email: 'fixture' })
})

test('new fresh databases receive model changes without fixture DDL edits', async () => {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    model.replace('email String', 'email String\n active Boolean'),
  )
  await bootstrapTestDatabase(client, { mode: 'schema', zmodel: resolve(cwd, 'schema.zmodel') })
  expect(raw.query('PRAGMA table_info(account)').all()).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'active', notnull: 1 })]),
  )
})

test('schema bootstrap creates SQLite dbgenerated defaults', async () => {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    model.replace(
      'email String',
      'email String @default(dbgenerated("lower(hex(randomblob(4)))"))',
    ),
  )
  await bootstrapTestDatabase(client, { mode: 'schema', cwd, zmodel: 'schema.zmodel' })
  raw.exec('INSERT INTO account(id) VALUES(1)')
  expect(raw.query('SELECT email FROM account').get()).toEqual({
    email: expect.stringMatching(/^[0-9a-f]{8}$/),
  })
})

test('replays migrations in order and ignores migration-owned tables during read-only parity', async () => {
  await migration(
    'aa',
    'CREATE TABLE account (id INTEGER PRIMARY KEY NOT NULL, email TEXT NOT NULL)',
  )
  await migration(
    'bb',
    'CREATE TABLE migration_only (id INTEGER PRIMARY KEY CHECK (id > 0)); INSERT INTO migration_only VALUES(5)',
    ['aa'],
  )
  const modes: string[] = []
  await bootstrapTestDatabase(client, {
    mode: 'migrations',
    config: {
      cwd,
      plugins: [
        {
          name: 'environment',
          setup(api) {
            api.onBeforeCommand((context) => {
              modes.push(context.env.name)
            })
          },
        },
      ],
    },
    parityZmodel: 'schema.zmodel',
  })
  expect(modes).toEqual(['test'])
  expect(raw.query('SELECT id FROM migration_only').all()).toEqual([{ id: 5 }])
  expect(raw.query('SELECT id FROM zenlev_migrations ORDER BY id').all()).toEqual([
    { id: 'aa' },
    { id: 'bb' },
  ])
})

test('parity compares SQLite physical aliases and enum text without rewriting the catalog', async () => {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    'datasource db { provider = "sqlite" }\nenum Role { USER ADMIN }\n' +
      'model Account { id Int @id\n role Role @default(USER)\n entries Entry[]\n @@map("account") }\n' +
      'model Entry { id Int @id\n accountId Int\n account Account @relation(fields: [accountId], references: [id])\n @@index([accountId])\n @@map("entry") }',
  )
  await migration(
    'aa',
    "CREATE TABLE ACCOUNT (ID INTEGER PRIMARY KEY NOT NULL, ROLE TEXT NOT NULL DEFAULT 'USER'); " +
      'CREATE TABLE ENTRY (ID INTEGER PRIMARY KEY NOT NULL, ACCOUNTID INTEGER NOT NULL, FOREIGN KEY (ACCOUNTID) REFERENCES ACCOUNT(ID) ON DELETE RESTRICT ON UPDATE CASCADE); ' +
      'CREATE INDEX entry_account_idx ON ENTRY(ACCOUNTID)',
  )
  await bootstrapTestDatabase(client, {
    mode: 'migrations',
    config: { cwd },
    parityZmodel: 'schema.zmodel',
  })
  expect(
    raw.query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'ACCOUNT'").all(),
  ).toEqual([{ name: 'ACCOUNT' }])
  expect(raw.query('PRAGMA table_info(account)').all()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'ROLE', type: 'TEXT', notnull: 1, dflt_value: "'USER'" }),
    ]),
  )
})

test('parity rejects two desired SQLite table aliases for one physical table', async () => {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    'datasource db { provider = "sqlite" }\n' +
      'model Account { id Int @id\n @@map("account") }\n' +
      'model Alias { id Int @id\n @@map("ACCOUNT") }',
  )
  await migration('aa', 'CREATE TABLE account (id INTEGER PRIMARY KEY NOT NULL)')
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'migrations',
      config: { cwd },
      parityZmodel: 'schema.zmodel',
    }),
  ).rejects.toThrow('Multiple desired tables resolve to the same physical identity')
})

test.each([
  ['type', 'INTEGER NOT NULL'],
  ['nullability', 'TEXT'],
  ['default', "TEXT NOT NULL DEFAULT 'ADMIN'"],
])('SQLite enum parity still rejects physical %s drift', async (_kind, definition) => {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    'datasource db { provider = "sqlite" }\nenum Role { USER ADMIN }\n' +
      'model Account { id Int @id\n role Role @default(USER)\n @@map("account") }',
  )
  await migration(
    'aa',
    'CREATE TABLE account (id INTEGER PRIMARY KEY NOT NULL, role ' + definition + ')',
  )
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'migrations',
      config: { cwd },
      parityZmodel: 'schema.zmodel',
    }),
  ).rejects.toThrow('Test schema parity drift')
})

test('parity drift fails setup without repairing the replayed database', async () => {
  await migration('aa', 'CREATE TABLE account (id INTEGER PRIMARY KEY NOT NULL)')
  await Bun.write(resolve(cwd, 'schema.zmodel'), model.replace('email String', 'email String?'))
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'migrations',
      config: { cwd },
      parityZmodel: 'schema.zmodel',
    }),
  ).rejects.toThrow('parity drift')
  expect(raw.query('PRAGMA table_info(account)').all()).toHaveLength(1)
  expect(raw.query('SELECT status FROM zenlev_migrations').all()).toEqual([{ status: 'applied' }])
})

test('rejects runtime connection selectors before initializing or writing', async () => {
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'migrations',
      config: { cwd, clientModule: './production.ts' } as TestMigrationConfig,
    }),
  ).rejects.toThrow('Unsupported test migration config field: clientModule')
  expect(raw.query('SELECT name FROM sqlite_schema').all()).toEqual([])
})

test('rejects mismatched providers without creating a ledger', async () => {
  await Bun.write(resolve(cwd, 'schema.zmodel'), model.replace('"sqlite"', '"postgresql"'))
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'schema',
      cwd,
      zmodel: 'schema.zmodel',
    }),
  ).rejects.toThrow('provider does not match')
  expect(raw.query('SELECT name FROM sqlite_schema').all()).toEqual([])
})

test('rejects unsupported schema plans without executing a partial plan', async () => {
  await Bun.write(resolve(cwd, 'schema.zmodel'), model.replace('email String', 'email String[]'))
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'schema',
      cwd,
      zmodel: 'schema.zmodel',
    }),
  ).rejects.toThrow()
  expect(raw.query('SELECT name FROM sqlite_schema').all()).toEqual([])
})

test('does not turn failed migration execution into successful setup', async () => {
  await migration('aa', 'INSERT INTO absent VALUES(1)')
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'migrations',
      config: { cwd },
    }),
  ).rejects.toThrow('Test migration bootstrap failed')
  expect(raw.query('SELECT 1 AS alive').get()).toEqual({ alive: 1 })
})

test('reports a plugin-blocked schema write and retains the borrowed client', async () => {
  await migration('aa', 'CREATE TABLE account (id INTEGER PRIMARY KEY)')
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'migrations',
      config: {
        cwd,
        plugins: [
          {
            name: 'block-write',
            setup(api) {
              api.onBeforeWrite(() => [
                { ruleId: 'TEST_BLOCK', severity: 'error', message: 'fixture veto' },
              ])
            },
          },
        ],
      },
    }),
  ).rejects.toThrow('fixture veto')
  expect(raw.query('SELECT 1 AS alive').get()).toEqual({ alive: 1 })
})

test('requires an explicit nonempty schema path before ZModel discovery', async () => {
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'schema',
      cwd,
      zmodel: undefined as unknown as string,
    }),
  ).rejects.toThrow('explicit nonempty ZModel path')
  expect(raw.query('SELECT name FROM sqlite_schema').all()).toEqual([])
})

test('reports declared views instead of silently omitting schema features', async () => {
  await Bun.write(resolve(cwd, 'schema.zmodel'), model + '\nview Report { id Int @unique }')
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'schema',
      cwd,
      zmodel: 'schema.zmodel',
    }),
  ).rejects.toThrow('View definitions require an explicit SQL migration')
  expect(raw.query('SELECT name FROM sqlite_schema').all()).toEqual([])
})

test('reports unsupported catalog features on a modeled table', async () => {
  await migration(
    'aa',
    'CREATE TABLE account (id INTEGER PRIMARY KEY NOT NULL, email TEXT NOT NULL CHECK (length(email) > 0))',
  )
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'migrations',
      config: { cwd },
      parityZmodel: 'schema.zmodel',
    }),
  ).rejects.toThrow('Test schema parity coverage is unsupported')
})

test('reports declared views as unsupported parity coverage instead of silently omitting them', async () => {
  await migration(
    'aa',
    'CREATE TABLE account (id INTEGER PRIMARY KEY NOT NULL, email TEXT NOT NULL)',
  )
  await Bun.write(resolve(cwd, 'schema.zmodel'), model + '\nview Report { id Int @unique }')
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'migrations',
      config: { cwd },
      parityZmodel: 'schema.zmodel',
    }),
  ).rejects.toThrow('View definitions require an explicit SQL migration')
})

test('preserves blocked plan diagnostics when the ledger records a different hash', async () => {
  await migration('aa', 'CREATE TABLE account (id INTEGER PRIMARY KEY)')
  const bootstrap = { mode: 'migrations', config: { cwd } } as const
  await bootstrapTestDatabase(client, bootstrap)
  raw.exec("UPDATE zenlev_migrations SET hash = 'fixture-different-hash' WHERE id = 'aa'")
  await expect(bootstrapTestDatabase(client, bootstrap)).rejects.toThrow(
    /Test migration bootstrap failed:.*differs from its recorded hash/u,
  )
})

test('reports a schema execution failure after a valid plan', async () => {
  raw.exec('CREATE TABLE preexisting (id INTEGER PRIMARY KEY)')
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    model.replace('@@map("account")', '@@map("account")\n @@index([email], map: "preexisting")'),
  )
  await expect(
    bootstrapTestDatabase(client, { mode: 'schema', cwd, zmodel: 'schema.zmodel' }),
  ).rejects.toThrow(/Test schema bootstrap failed:.*preexisting/u)
  expect(raw.query("SELECT name FROM sqlite_schema WHERE name = 'account'").all()).toEqual([])
})

test('requires an explicit known bootstrap mode and migration settings object', async () => {
  await expect(bootstrapTestDatabase(client, {} as TestBootstrap)).rejects.toThrow(
    'Choose schema or migrations',
  )
  await expect(
    bootstrapTestDatabase(client, {
      mode: 'migrations',
      config: [] as unknown as TestMigrationConfig,
    }),
  ).rejects.toThrow('explicit object')
})

test('keeps MySQL ledgers local and rejects external ledger locations', () => {
  expect(testStoreConfig('mysql')).toEqual({ location: 'table' })
  expect(testStoreConfig('mysql', { tableName: 'test_history' })).toEqual({
    location: 'table',
    tableName: 'test_history',
  })
  expect(() => testStoreConfig('mysql', { location: 'database' })).toThrow('inside the disposable')
  expect(() => testStoreConfig('mysql', 'invalid' as never)).toThrow('store must be an object')
  expect(() => testStoreConfig('mysql', { databaseName: 'other' })).toThrow('inside the disposable')
  expect(testStoreConfig('sqlite')).toBeUndefined()
})

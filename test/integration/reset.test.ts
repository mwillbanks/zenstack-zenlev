import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Kysely, MysqlDialect, PostgresDialect, sql } from 'kysely'
import { createPool } from 'mysql2'
import { Pool } from 'pg'
import { createKyselyAdapter, createZenlev, definePlugin, type ZenlevSettings } from '../../src'
import { openPGlite } from '../../src/testing/backends/pglite'
import { createBunSqliteDialect } from '../fixtures/sqlite'

const cleanup: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function project(zmodel: string) {
  const cwd = await mkdtemp(resolve(import.meta.dir, '../.zenlev-reset-'))
  cleanup.push(() => rm(cwd, { force: true, recursive: true }))
  await Bun.write(resolve(cwd, 'schema.zmodel'), zmodel)
  return cwd
}

async function sqliteFixture(settings: ZenlevSettings = {}) {
  const cwd = await project(
    'datasource db { provider = "sqlite" }\nmodel Owner {\n  id Int @id\n  pets Pet[]\n}\nmodel Pet {\n  id Int @id\n  ownerId Int\n  owner Owner @relation(fields: [ownerId], references: [id])\n}\n',
  )
  const raw = new Database(':memory:')
  raw.exec('PRAGMA foreign_keys = ON')
  const db = new Kysely<any>({ dialect: createBunSqliteDialect(raw) })
  cleanup.push(() => db.destroy())
  const zenlev = await createZenlev({
    cwd,
    env: 'preview',
    adapter: createKyselyAdapter(db, 'sqlite'),
    environments: { preview: { allowReset: true } },
    ...settings,
  })
  cleanup.push(() => zenlev.close())
  const tables = () =>
    raw
      .query("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name)
  return { zenlev, raw, tables }
}

async function deployed(fixture: Awaited<ReturnType<typeof sqliteFixture>>) {
  await fixture.zenlev.db.push({ createMigration: true, name: 'init' })
  expect((await fixture.zenlev.migrate.apply()).status).toBe('ok')
  fixture.raw.exec('INSERT INTO Owner (id) VALUES (1); INSERT INTO Pet (id, ownerId) VALUES (1, 1)')
}

test('resets SQLite model tables and the store so apply runs as a first deploy', async () => {
  const fixture = await sqliteFixture()
  await deployed(fixture)
  fixture.raw.exec('CREATE TABLE unmanaged (id INTEGER)')
  const result = await fixture.zenlev.db.reset({ confirm: true })
  expect(result.status).toBe('reset')
  expect(fixture.tables()).toEqual(['unmanaged'])
  const again = await fixture.zenlev.migrate.apply()
  expect(again.status).toBe('ok')
  expect(again.migrations.map(({ status }) => status)).toEqual(['applied'])
  expect(fixture.tables()).toContain('Pet')
  expect(fixture.raw.query('SELECT COUNT(*) AS n FROM Pet').get()).toEqual({ n: 0 })
})

test('refuses without confirmation or when the environment disallows reset', async () => {
  const fixture = await sqliteFixture()
  await deployed(fixture)
  const before = fixture.tables()
  await expect(fixture.zenlev.db.reset()).rejects.toThrow('requires confirm: true or --force')
  const disallowed = await sqliteFixture({ environments: { preview: { allowReset: false } } })
  await expect(disallowed.zenlev.db.reset({ confirm: true })).rejects.toThrow(
    'not allowed in environment "preview"',
  )
  const unconfigured = await sqliteFixture({ environments: {} })
  await expect(unconfigured.zenlev.db.reset({ confirm: true })).rejects.toThrow('allowReset')
  expect(fixture.tables()).toEqual(before)
})

test('dry run reports targets without writing', async () => {
  const fixture = await sqliteFixture({ environments: {} })
  await deployed(fixture)
  const before = fixture.tables()
  const result = await fixture.zenlev.db.reset({ dryRun: true })
  expect(result.status).toBe('planned')
  expect(result.targets.map(({ owner, name }) => owner + ':' + name)).toEqual([
    'model:Owner',
    'model:Pet',
    'store:zenlev_migrations',
    'store:zenlev_migrations_resolutions',
    'store:zenlev_lock',
    'store:zenlev_migrations_audit',
  ])
  expect(fixture.tables()).toEqual(before)
})

test('a before-command plugin vetoes reset', async () => {
  const seen: string[] = []
  const guard = definePlugin({
    name: 'reset-guard',
    setup(api) {
      api.onBeforeCommand((_context, command) => {
        seen.push(command.name)
        if (command.name === 'db reset') return false
      })
    },
  })
  const fixture = await sqliteFixture({ plugins: [guard] })
  await deployed(fixture)
  const before = fixture.tables()
  await expect(fixture.zenlev.db.reset({ confirm: true })).rejects.toThrow('cancelled')
  expect(seen).toContain('db reset')
  expect(fixture.tables()).toEqual(before)
})

test('refuses while another owner holds the migration lock', async () => {
  const fixture = await sqliteFixture()
  await deployed(fixture)
  fixture.raw.exec("UPDATE zenlev_lock SET owner = 'other', acquired_at = 'now'")
  await expect(fixture.zenlev.db.reset({ confirm: true })).rejects.toThrow('locked')
  expect(fixture.tables()).toContain('Pet')
})

const mysqlUrl = process.env.ZENLEV_TEST_MYSQL_URL
test.skipIf(!mysqlUrl)(
  'resets MySQL tables and keeps the connection database when the store shares it',
  async () => {
    const cwd = await project(
      'datasource db { provider = "mysql" }\nmodel ResetOwner {\n  id Int @id\n  pets ResetPet[]\n}\nmodel ResetPet {\n  id Int @id\n  ownerId Int\n  owner ResetOwner @relation(fields: [ownerId], references: [id])\n}\n',
    )
    const db = new Kysely<any>({
      dialect: new MysqlDialect({ pool: createPool({ uri: mysqlUrl!, connectionLimit: 2 }) }),
    })
    cleanup.push(() => db.destroy())
    const current = (await sql<{ name: string }>`SELECT DATABASE() AS name`.execute(db)).rows[0]!
      .name
    const tables = async () =>
      (
        await sql<{
          name: string
        }>`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ${current} ORDER BY 1`.execute(
          db,
        )
      ).rows.map(({ name }) => name)
    await sql`DROP TABLE IF EXISTS reset_keep`.execute(db)
    cleanup.push(() => sql`DROP TABLE IF EXISTS reset_keep`.execute(db))
    const zenlev = await createZenlev({
      cwd,
      env: 'preview',
      adapter: createKyselyAdapter(db, 'mysql'),
      environments: { preview: { allowReset: true } },
      store: { location: 'database', databaseName: current, tableName: 'reset_ledger' },
    })
    cleanup.push(() => zenlev.close())
    await zenlev.db.push({ createMigration: true, name: 'init' })
    expect((await zenlev.migrate.apply()).status).toBe('ok')
    await sql`INSERT INTO ResetOwner (id) VALUES (1)`.execute(db)
    await sql`INSERT INTO ResetPet (id, ownerId) VALUES (1, 1)`.execute(db)
    await sql`CREATE TABLE reset_keep (id INT)`.execute(db)
    const planned = await zenlev.db.reset({ dryRun: true })
    expect(planned.targets.some(({ kind }) => kind === 'database')).toBe(false)
    expect((await zenlev.db.reset({ confirm: true })).status).toBe('reset')
    expect(await tables()).toEqual(['reset_keep'])
    expect((await zenlev.migrate.apply()).status).toBe('ok')
    expect(await tables()).toContain('ResetPet')
    await zenlev.db.reset({ confirm: true })
  },
)

const postgresUrl = process.env.ZENLEV_TEST_POSTGRES_URL
for (const backend of ['pglite', 'postgresql'] as const) {
  test.skipIf(backend === 'postgresql' && !postgresUrl)(
    'keeps a store schema the ZModel declares and restores schema owners and grants on ' + backend,
    async () => {
      const cwd = await project(
        'datasource db {\n  provider = "postgresql"\n  schemas = ["rst_app", "rst_other"]\n}\nmodel RstAccount {\n  id Int @id\n  @@schema("rst_app")\n}\nmodel RstNote {\n  id Int @id\n  @@schema("rst_other")\n}\n',
      )
      let db: Kysely<any>
      if (backend === 'pglite') {
        const opened = await openPGlite()
        cleanup.push(() => opened.close())
        db = new Kysely<any>({ dialect: opened.dialect })
      } else {
        db = new Kysely<any>({
          dialect: new PostgresDialect({
            pool: new Pool({ connectionString: postgresUrl, max: 2 }),
          }),
        })
      }
      cleanup.push(() => db.destroy())
      const drop = () =>
        sql`DROP SCHEMA IF EXISTS rst_app, rst_other CASCADE; DROP ROLE IF EXISTS rst_reader`.execute(
          db,
        )
      await drop()
      cleanup.push(drop)
      await sql`CREATE ROLE rst_reader`.execute(db)
      await sql`CREATE SCHEMA rst_app`.execute(db)
      await sql`CREATE SCHEMA rst_other`.execute(db)
      await sql`GRANT USAGE ON SCHEMA rst_app TO rst_reader WITH GRANT OPTION`.execute(db)
      await sql`GRANT CREATE ON SCHEMA rst_other TO PUBLIC`.execute(db)
      const zenlev = await createZenlev({
        cwd,
        env: 'preview',
        adapter: createKyselyAdapter(db, 'postgresql'),
        environments: { preview: { allowReset: true } },
        store: { location: 'schema', schemaName: 'rst_app' },
      })
      cleanup.push(() => zenlev.close())
      await zenlev.db.push({ createMigration: true, name: 'init' })
      expect((await zenlev.migrate.apply()).status).toBe('ok')
      const planned = await zenlev.db.reset({ dryRun: true })
      expect(
        planned.targets.map(({ kind, name, owner }) => owner + ':' + kind + ':' + name),
      ).toEqual([
        'model:schema:rst_app',
        'model:schema:rst_other',
        'store:table:migrations',
        'store:table:migrations_resolutions',
        'store:table:migration_lock',
        'store:table:migrations_audit',
      ])
      await zenlev.db.reset({ confirm: true })
      const state = (
        await sql<{ schemas: string; tables: string; usage: boolean; create: boolean }>`
          SELECT
            (SELECT string_agg(nspname, ',' ORDER BY nspname) FROM pg_catalog.pg_namespace
              WHERE nspname IN ('rst_app', 'rst_other')) AS schemas,
            (SELECT count(*)::text FROM information_schema.tables
              WHERE table_schema IN ('rst_app', 'rst_other')) AS tables,
            pg_catalog.has_schema_privilege('rst_reader', 'rst_app', 'USAGE WITH GRANT OPTION') AS usage,
            pg_catalog.has_schema_privilege('rst_reader', 'rst_other', 'CREATE') AS create
        `.execute(db)
      ).rows[0]
      expect(state).toEqual({
        schemas: 'rst_app,rst_other',
        tables: '0',
        usage: true,
        create: true,
      })
      expect((await zenlev.migrate.apply()).status).toBe('ok')
    },
  )
}

test('drops and recreates managed PostgreSQL schemas plus the store schema on PGlite', async () => {
  const cwd = await project(
    'datasource db {\n  provider = "postgresql"\n  schemas = ["public", "app"]\n}\nmodel Account {\n  id Int @id\n  @@schema("app")\n}\nmodel Note {\n  id Int @id\n  @@schema("public")\n}\n',
  )
  const backend = await openPGlite()
  cleanup.push(() => backend.close())
  const db = new Kysely<any>({ dialect: backend.dialect })
  cleanup.push(() => db.destroy())
  await sql`CREATE SCHEMA app`.execute(db)
  await sql`CREATE SCHEMA keep`.execute(db)
  const zenlev = await createZenlev({
    cwd,
    env: 'preview',
    adapter: createKyselyAdapter(db, 'postgresql'),
    environments: { preview: { allowReset: true } },
  })
  cleanup.push(() => zenlev.close())
  await zenlev.db.push({ createMigration: true, name: 'init' })
  expect((await zenlev.migrate.apply()).status).toBe('ok')
  const schemas = async () =>
    (
      await sql<{
        name: string
      }>`SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name IN ('app', 'public', 'keep', 'zenlev') ORDER BY 1`.execute(
        db,
      )
    ).rows.map(({ name }) => name)
  const tables = async () =>
    (
      await sql<{
        name: string
      }>`SELECT table_schema || '.' || table_name AS name FROM information_schema.tables WHERE table_schema IN ('app', 'public', 'zenlev') ORDER BY 1`.execute(
        db,
      )
    ).rows.map(({ name }) => name)
  const planned = await zenlev.db.reset({ dryRun: true })
  expect(planned.targets.map(({ kind, name }) => kind + ':' + name)).toEqual([
    'schema:app',
    'schema:public',
    'schema:zenlev',
  ])
  expect(await tables()).toContain('app.Account')
  await zenlev.db.reset({ confirm: true })
  expect(await schemas()).toEqual(['app', 'keep', 'public'])
  expect(await tables()).toEqual([])
  expect((await zenlev.migrate.apply()).status).toBe('ok')
  expect(await tables()).toContain('app.Account')
  expect(await tables()).toContain('public.Note')
})

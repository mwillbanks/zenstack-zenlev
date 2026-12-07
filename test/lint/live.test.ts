import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Kysely } from 'kysely'
import { createKyselyAdapter, lintProject, type LintConfig } from '../../src'
import { createBunSqliteDialect } from '../fixtures/sqlite'
import { identity } from '../../src/lint/catalog/shared'
import { readBuiltinLintCatalog } from '../../src/lint/catalog'

let cwd: string
let sqlite: Database
let db: Kysely<any>

beforeEach(async () => {
  cwd = await mkdtemp(join(import.meta.dir, '.zenlev-lint-'))
  sqlite = new Database(':memory:')
  db = new Kysely({ dialect: createBunSqliteDialect(sqlite) })
})

afterEach(async () => {
  await db.destroy()
  await rm(cwd, { recursive: true, force: true })
})

test('audits SQLite rowid, CHECK names, index and view catalogs through a borrowed adapter', async () => {
  sqlite.exec(`
    CREATE TABLE "WrongTable" (
      "WrongID" INTEGER PRIMARY KEY,
      name TEXT CONSTRAINT nonempty CHECK(length(name) > 0)
    );
    CREATE INDEX wrong_name ON "WrongTable"(name);
    CREATE TABLE rows_desc(id INTEGER PRIMARY KEY DESC);
    CREATE TABLE rows_without(id INTEGER PRIMARY KEY) WITHOUT ROWID;
    CREATE VIEW saved_view AS SELECT name FROM "WrongTable";
    CREATE TRIGGER update_name AFTER INSERT ON "WrongTable"
    BEGIN UPDATE "WrongTable" SET name = lower(new.name); END;
    ATTACH DATABASE ':memory:' AS other;
    CREATE TABLE other.attached_items (id TEXT PRIMARY KEY);
  `)
  const adapter = createKyselyAdapter(db, 'sqlite')
  const result = await lintProject(
    {
      cwd,
      adapter,
      lint: {
        namespaces: ['main', 'other', 'absent'],
        rules: { 'zenlev/objects/restricted': ['error', { kinds: ['view', 'trigger'] }] },
      },
    },
    { live: true },
  )
  expect(
    result.diagnostics.filter(({ ruleId }) => ruleId === 'zenlev/keys/no-sequential'),
  ).toHaveLength(1)
  expect(result.diagnostics.map(({ identity }) => identity)).toContain('main.saved_view')
  expect(result.coverage.gaps).toEqual(
    expect.arrayContaining([expect.objectContaining({ identity: 'absent' })]),
  )
  expect(sqlite.query('SELECT count(*) AS count FROM "WrongTable"').get()).toEqual({ count: 0 })
})

test('matches a source-less coverage exception without hiding a different gap', async () => {
  const adapter = createKyselyAdapter(db, 'sqlite')
  const lint: LintConfig = {
    presets: [],
    catalog: {
      dialect: 'sqlite',
      read() {
        return {
          nodes: [],
          gaps: [
            { message: 'Index metadata is unavailable' },
            { message: 'Views are unavailable' },
          ],
        }
      },
    },
  }
  const options = { live: true, maxWarnings: 1 }
  const audit = await lintProject({ cwd, adapter, lint }, options)
  expect(audit.status).toBe('failed')
  const [indexes, views] = audit.coverage.gaps
  expect(indexes).toEqual({
    ruleId: 'zenlev/coverage',
    message: 'Index metadata is unavailable',
    fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  expect(views!.fingerprint).not.toBe(indexes!.fingerprint)

  const { ruleId, fingerprint } = indexes!
  const excepted = await lintProject(
    { cwd, adapter, lint: { ...lint, exceptions: [{ ruleId, fingerprint, reason: 'Reviewed' }] } },
    options,
  )
  expect(excepted.status).toBe('ok')
  expect(excepted.coverage.gaps).toEqual([views!])
  expect(excepted.suppressed).toBe(1)
  expect(excepted.staleExceptions).toEqual([])
})

test('keeps quoted qualified identities distinct', () => {
  expect(identity('app', 'a.b', 'c')).toBe('app."a.b".c')
  expect(identity('app', 'a', 'b.c')).toBe('app.a."b.c"')
  expect(identity(undefined, 'a"b')).toBe('"a""b"')
})

test('reports unsupported SQLite catalog DDL against the table identity', async () => {
  sqlite.exec(
    "CREATE TABLE 'legacy_items' (id TEXT CONSTRAINT named_pk PRIMARY KEY, parent TEXT CONSTRAINT named_fk REFERENCES legacy_items(id), CONSTRAINT named_check CHECK (length(id) > 0))",
  )
  const catalog = await readBuiltinLintCatalog({ adapter: createKyselyAdapter(db, 'sqlite') })
  expect(
    catalog.nodes.find((node) => node.kind === 'table' && node.name === 'legacy_items')
      ?.checksKnown,
  ).toBe(false)
  for (const kind of ['primary-key', 'foreign-key']) {
    const key = catalog.nodes.find((node) => node.kind === kind && node.table === 'legacy_items')!
    expect(key.nameKnown).toBe(false)
    expect(key.explicit).toBeUndefined()
    expect(key.generated).toBeUndefined()
  }
  const result = await lintProject(
    { cwd, adapter: createKyselyAdapter(db, 'sqlite'), lint: { presets: [] } },
    { live: true },
  )
  expect(result.coverage.gaps).toContainEqual(
    expect.objectContaining({ identity: 'main.legacy_items' }),
  )
})

test('uses custom catalog capabilities and disposes custom connections after failure', async () => {
  const disposed: string[] = []
  const provider: LintConfig['catalog'] = {
    dialect: 'custom',
    connect(environment) {
      return {
        physical: db,
        dispose() {
          disposed.push(environment.name)
        },
      }
    },
    read() {
      throw new Error('catalog connection failed')
    },
  }
  await Bun.write(join(cwd, 'custom.json'), JSON.stringify({ clientModule: './missing-client.ts' }))
  await expect(
    lintProject({ cwd, env: 'qa', lint: { catalog: provider } }, { live: true }, 'custom.json'),
  ).rejects.toThrow('catalog connection failed')
  expect(disposed).toEqual(['qa'])
  const adapter = createKyselyAdapter(db, 'sqlite')
  await expect(
    lintProject(
      { cwd, adapter, lint: { catalog: { dialect: 'custom', read: provider.read } } },
      { live: true },
    ),
  ).rejects.toThrow('does not match')
  await expect(lintProject({ cwd }, { live: true })).rejects.toThrow('Configure a ZenStack client')
  const custom = await lintProject(
    {
      cwd,
      adapter,
      lint: {
        catalog: {
          dialect: 'sqlite',
          read() {
            return { nodes: [], gaps: [], capabilities: ['provided'] }
          },
        },
      },
    },
    { live: true },
  )
  expect(custom.coverage.capabilities).toEqual(['provided'])
})

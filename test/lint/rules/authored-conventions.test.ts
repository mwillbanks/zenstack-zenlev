import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLintRunner } from '../../../src/lint/runner'
import { parseSqlLintInput, readMigrationLintInputs } from '../../../src/lint/source'
import { recordStatementEvidence, readStatementEvidence } from '../../../src/schema/diff/evidence'

const source = { path: '<migration>', line: 1, column: 1 }
async function inspect(
  rule: string,
  sql: string,
  dialect = 'postgresql',
  version = '',
  transactional: boolean | undefined = true,
) {
  const run = await createLintRunner({ presets: [], rules: { ['zenlev/' + rule]: 'warn' } }, '.')
  const input = await parseSqlLintInput(sql, dialect, source)
  return (await run([{ ...input, transactional, ...(version ? { targetVersion: version } : {}) }]))
    .diagnostics
}

for (const [type, control] of [
  ['char(4)', 'text'],
  ['int4', 'bigint'],
  ['integer', 'custom'],
  ['int2', 'bigint'],
  ['smallint', 'bigint'],
  ['varchar(20)', 'varchar'],
  ['timestamp without time zone', 'timestamptz'],
  ['timestamp', 'app.timestamp'],
] as const) {
  test('type preference for ' + type, async () => {
    const check = (t: string) =>
      inspect('columns/type-preference', 'CREATE TABLE app.t (a ' + t + ')')
    expect(await check(type)).toHaveLength(1)
    expect(await check(control)).toEqual([])
  })
}

test('identity guidance depends on availability, not key status', async () => {
  const check = (version: string) =>
    inspect(
      'postgres/identity-generation',
      'CREATE TABLE t (a serial PRIMARY KEY,b bigserial,c bigint GENERATED ALWAYS AS IDENTITY)',
      'postgresql',
      version,
    )
  for (const version of ['', '9.6', '10', '11'])
    expect(await check(version)).toHaveLength(Number(version) >= 10 ? 2 : 0)
  expect(
    await inspect('postgres/identity-generation', 'CREATE TABLE t (a serial)', 'mysql', '10'),
  ).toEqual([])
})

test('retry guards and non-atomic operations', async () => {
  const check = (sql: string, transactional = false, dialect = 'postgresql') =>
    inspect('sql/retry-safety', sql, dialect, '', transactional)
  expect(await check('CREATE TABLE t (a int); DROP TABLE t')).toHaveLength(2)
  expect(await check('CREATE TABLE IF NOT EXISTS t (a int); DROP TABLE IF EXISTS t')).toEqual([])
  expect(await check('CREATE TABLE t (a int); DROP TABLE t', true)).toEqual([])
  expect((await check('CREATE INDEX ON t(a)'))[0]?.message).toContain('invalid indexes')
  expect(await check('CREATE INDEX IF NOT EXISTS i ON t(a)')).toEqual([])
  expect(await check('CREATE TEMPORARY TABLE t (a int)', true, 'mysql')).toHaveLength(1)
  expect(await check('CREATE TABLE t (a int)', true, 'mysql')).toHaveLength(1)
  expect(await check('CREATE TABLE IF NOT EXISTS t (a int)', true, 'mysql')).toEqual([])
  expect(await check('DROP TABLE t', true, 'mysql')).toHaveLength(1)
  expect(await check('CREATE TABLE t (a int)', true, 'sqlite')).toEqual([])
})

test('enum position is independent from use and legality', async () => {
  const add = "ALTER TYPE app.phase ADD VALUE 'x'"
  const use = "; SELECT 'x'::app.phase"
  const create = "CREATE TYPE app.phase AS ENUM ('a'); "
  const scope = (sql: string, version: string) =>
    inspect('postgres/transaction-scope', sql, 'postgresql', version)
  expect(await inspect('postgres/enum-position', add)).toHaveLength(1)
  for (const position of [" BEFORE 'a'", " AFTER 'a'"])
    expect(await inspect('postgres/enum-position', add + position)).toEqual([])
  for (const version of ['', '9.6', '10', '11', '12', '13', '16', '17', '18']) {
    expect(await scope(add, version)).toHaveLength(version && Number(version) < 12 ? 1 : 0)
    expect(await scope(add + use, version)).toHaveLength(version ? 1 : 0)
    expect(await scope(create + add + use, version)).toHaveLength(
      Number(version) >= 12 && Number(version) < 17 ? 1 : 0,
    )
    expect(await scope(create + add, version)).toEqual([])
  }
  expect(await scope(add + '; COMMIT' + use, '17')).toEqual([])
  for (const query of ['SELECT x FROM app.t', 'SELECT count(*) FROM app.t']) {
    const tail = add + '; ' + query + use + '; COMMIT'
    expect(await scope('BEGIN; ' + tail, '16')).toHaveLength(1)
    expect(await scope('BEGIN; ' + create + tail, '17')).toEqual([])
  }
  const id = 'zenlev/postgres/transaction-scope'
  const run = await createLintRunner({ presets: [], rules: { [id]: 'error' } }, '.')
  for (const options of [{ transactional: true }, { targetVersion: '16' }]) {
    const result = await run([
      { ...(await parseSqlLintInput(add, 'postgresql', source)), ...options },
    ])
    expect(result.coverage.gaps.some((g) => g.ruleId === id)).toBeTrue()
    expect(result.diagnostics).toEqual([])
  }
  expect(await scope(add + "; SELECT 'a'::app.phase", '17')).toEqual([])
})

test('qualification follows table references, not expressions or CTE aliases', async () => {
  const rule = 'sql/authored-qualification'
  for (const sql of [
    'WITH x AS (SELECT * FROM app.t) SELECT * FROM x',
    'SELECT a IS DISTINCT FROM b FROM app.t',
    'SELECT * FROM app.t a JOIN app.u b ON a.id=b.id',
    'SELECT * FROM generate_series(1,2)',
    'UPDATE app.t SET a=1 FROM app.u',
    'DELETE FROM app.t USING app.u',
    'CREATE TABLE app.t (a int REFERENCES app.parent(id))',
    'INSERT INTO app.t(a) VALUES (1)',
    'SELECT extract(year FROM created) FROM app.t',
  ])
    expect(await inspect(rule, sql), sql).toEqual([])
  for (const sql of [
    'WITH x AS (SELECT * FROM x) SELECT * FROM x',
    'SELECT * FROM app.t a JOIN u b ON a.id=b.id',
    'SELECT * FROM app.t, u',
    'DELETE FROM app.t USING u',
    'UPDATE app.t SET a=1 FROM u',
    'UPDATE t SET a=1',
    'CREATE TABLE app.t (a int REFERENCES parent(id))',
    'INSERT INTO t(a) VALUES (1)',
  ])
    expect(await inspect(rule, sql), sql).toHaveLength(1)
})

test('portable qualification distinguishes aliases and foreign key targets', async () => {
  for (const dialect of ['mysql', 'sqlite']) {
    const check = (sql: string) => inspect('sql/authored-qualification', sql, dialect)
    expect(await check('WITH x AS (SELECT * FROM app.t) SELECT * FROM x')).toEqual([])
    expect(await check('SELECT * FROM app.t, u')).toHaveLength(1)
    expect(await check('CREATE TABLE app.t (a int REFERENCES parent(id))')).toHaveLength(1)
    expect(await check('SELECT * FROM app.t JOIN app.u ON t.id=u.id')).toEqual([])
  }
  expect(
    await inspect('sql/authored-qualification', 'SELECT a IS DISTINCT FROM b FROM app.t', 'sqlite'),
  ).toEqual([])
  expect(await inspect('sql/retry-safety', 'DROP TEMPORARY TABLE t', 'mysql')).toHaveLength(1)
})
test('qualification uses authored components', async () => {
  for (const prefix of ['SELECT * FROM ', 'DROP TABLE ', 'ALTER TABLE ']) {
    const check = (name: string) =>
      inspect(
        'sql/authored-qualification',
        prefix + name + (prefix.startsWith('ALTER') ? ' ADD a int' : ''),
      )
    expect(await check('"a.b"')).toHaveLength(1)
    expect(await check('app."a.b"')).toEqual([])
  }
})

test('multi-target warnings use the authored field and drop positions', async () => {
  for (const dialect of ['postgresql', 'mysql']) {
    const fields = await inspect(
      'columns/type-preference',
      'CREATE TABLE t (a int, b char(3))',
      dialect,
    )
    expect(fields.map((d) => d.source?.column)).toEqual([17, 24])
    const drops = await inspect('sql/identifier-limit', 'DROP TABLE t, ' + 'x'.repeat(65), dialect)
    expect(drops.map((d) => d.source?.column)).toEqual([15])
  }
})
test('decoded identifier boundaries before parser truncation', async () => {
  const rule = 'sql/identifier-limit'
  for (const n of [62, 63, 64]) {
    const name = 'é'.repeat(30) + '""' + 'a'.repeat(n - 61)
    for (const sql of [
      'DROP TABLE "' + name + '"',
      'SELECT "' + name + '"()',
      'SELECT * FROM "' + name + '"',
    ])
      expect(await inspect(rule, sql)).toHaveLength(n > 63 ? 1 : 0)
  }
  for (const n of [63, 64, 65]) {
    const name = 'é'.repeat(n)
    for (const sql of [
      'CREATE TABLE ' + name + ' (a int)',
      'CREATE TABLE t (' + name + ' int)',
      'CREATE INDEX ' + name + ' ON t(a)',
    ])
      expect(await inspect(rule, sql, 'mysql')).toHaveLength(n > 64 ? 1 : 0)
  }
  expect(await inspect(rule, 'CREATE TABLE ' + 'a'.repeat(100) + ' (a int)', 'sqlite')).toEqual([])
})

test('builder and generated column evidence distinguish authored names', async () => {
  const run = await createLintRunner(
    {
      presets: [],
      rules: {
        'zenlev/columns/type-preference': 'warn',
        'zenlev/sql/authored-qualification': 'warn',
        'zenlev/sql/identifier-limit': 'warn',
      },
    },
    '.',
  )
  const directory = await mkdtemp(join(tmpdir(), 'zenlev-conventions-'))
  try {
    const file = join(directory, 'migration.ts')
    await Bun.write(
      file,
      "export async function up(ctx){await ctx.db.schema.alterTable('t').addColumn('a','integer').execute()}",
    )
    const builder = await readMigrationLintInputs(file, 'postgresql', ['up'])
    expect((await run([builder])).diagnostics).toHaveLength(2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  const generated = readStatementEvidence({
    kind: 'add-column',
    id: 't.a',
    warnings: [],
    up: [
      recordStatementEvidence({ sql: 'ALTER TABLE t ADD a integer', parameters: [] }, [
        {
          kind: 'column',
          table: 't',
          name: 'a',
          type: 'integer',
          origin: 'sql',
          dialect: 'postgresql',
          action: 'create',
        },
      ]),
    ],
  })
  expect((await run(generated)).diagnostics.map((d) => d.ruleId)).toEqual([
    'zenlev/columns/type-preference',
  ])
})

import { expect, test } from 'bun:test'
import { createLintRunner } from '../../../src/lint/runner'
import { parseSqlLintInput } from '../../../src/lint/source/sql'
import { schemaOperations } from '../../../src/lint/source/kysely/context'

const source = { path: 'query.sql', line: 1, column: 1 }
const syntax = 'zenlev/sql/invalid-syntax'
const reference = 'zenlev/sql/invalid-reference'
const duplicate = 'zenlev/sql/repeated-assignment'

async function inspect(sql: string, id = duplicate, dialect = 'postgresql') {
  const input = await parseSqlLintInput(sql, dialect, source)
  const run = await createLintRunner({ presets: [], rules: { [id]: 'error' } }, process.cwd())
  const result = await run([input])
  return {
    alerts: result.diagnostics.filter((d) => d.ruleId === id),
    gaps: result.coverage.gaps.filter((g) => g.ruleId === id),
  }
}

test('syntax rejection is atomic, scoped, and redacted', async () => {
  const input = await parseSqlLintInput(
    "SELECT 'private-seed'; CREATE TABLE t(x int,x int); SELECT FROM",
    'postgresql',
    source,
  )
  const other = await parseSqlLintInput('UPDATE t SET a=1,a=2', 'postgresql', {
    ...source,
    path: 'second.sql',
  })
  const run = await createLintRunner(
    { presets: [], rules: { [syntax]: 'error', [duplicate]: 'error' } },
    process.cwd(),
  )
  const result = await run([input, other])
  expect(result.diagnostics.map((d) => d.ruleId).sort()).toEqual([syntax, duplicate])
  expect(JSON.stringify(result)).not.toContain('private-seed')
  expect((await inspect('SELECT 1', syntax)).alerts).toHaveLength(0)
  expect((await inspect('SELECT FROM', syntax, 'sqlite')).gaps).toHaveLength(1)
  const missing = await run([
    {
      ...input,
      operations: [{ ...input.operations![0]!, fact: { kind: 'unknown', reason: 'unavailable' } }],
    },
  ])
  expect(missing.diagnostics).toHaveLength(0)
  expect(missing.coverage.gaps.some((g) => g.ruleId === syntax)).toBe(true)
})

test('only closed projections prove missing names', async () => {
  for (const sql of [
    'WITH c(x) AS (SELECT 1) SELECT y FROM c',
    'WITH c(x) AS (VALUES (1)) SELECT y FROM c',
    'WITH c AS (SELECT 1 AS "X") SELECT q.x FROM c q',
    'WITH c AS (SELECT a FROM t) SELECT b FROM c',
  ])
    expect((await inspect(sql, reference)).alerts).toHaveLength(1)
  for (const column of ['x', 'c', 'c.x'])
    expect(
      await inspect('WITH c(x) AS (SELECT 1) SELECT ' + column + ' FROM c', reference),
    ).toEqual({ alerts: [], gaps: [] })
  for (const sql of [
    'SELECT y FROM t',
    'SELECT y FROM app.t',
    'SELECT y FROM a JOIN b USING(x)',
    'WITH c AS (SELECT * FROM t) SELECT y FROM c',
    'WITH c AS (SELECT (row_value).* FROM t) SELECT y FROM c',
    'WITH c AS (SELECT 1) SELECT y FROM c',
    'WITH c AS (SELECT 1 AS x) SELECT * FROM c',
    'WITH c AS (DELETE FROM t RETURNING x) SELECT y FROM c',
  ]) {
    const result = await inspect(sql, reference)
    expect(result.alerts).toHaveLength(0)
    expect(result.gaps).toHaveLength(1)
  }
})

test('PostgreSQL preserves authored case, view aliases and tuple targets', async () => {
  for (const sql of [
    'CREATE TABLE t(x int,X int)',
    'CREATE VIEW v(x,x) AS SELECT 1,2',
    'CREATE VIEW v AS SELECT 1 AS x,2 AS x',
    'CREATE VIEW v AS SELECT t.x,t.x FROM t',
    'UPDATE t SET (a,b)=(1,2),a=3',
    'UPDATE t SET a.f=1,a=2',
    'UPDATE t SET a=1,a.f=2',
  ])
    expect((await inspect(sql)).alerts).toHaveLength(1)
  for (const sql of [
    'CREATE TABLE t(x int,"X" int)',
    'CREATE VIEW v(a,b) AS SELECT x,x FROM t',
    'UPDATE t SET a.f=1,a.g=2',
    'UPDATE t SET a[1]=1,a[2]=2',
  ])
    expect((await inspect(sql)).alerts).toHaveLength(0)
  for (const dialect of ['sqlite', 'mysql'])
    expect((await inspect('UPDATE t SET a=1,a=2', duplicate, dialect)).alerts).toHaveLength(0)
  expect((await inspect("SELECT 'é';\nUPDATE t SET x=1,x=2")).alerts[0]?.source).toMatchObject({
    line: 2,
    column: 18,
  })
})

test('structured create declarations and independent variant levels', async () => {
  const run = await createLintRunner(
    {
      dialect: 'postgresql',
      presets: [],
      rules: { [duplicate]: ['error', { variants: { tableColumn: 'warn', viewColumn: 'off' } }] },
    },
    process.cwd(),
  )
  for (const provenance of ['builder', 'generated'] as const) {
    const base = { origin: 'sql', action: 'create', table: 't', source } as const
    const column = { ...base, kind: 'column', name: 'x' }
    const nodes = [{ ...base, kind: 'table', name: 't' }, column, column]
    const operations = schemaOperations(nodes, source, provenance, {
      guarded: false,
      cascade: false,
    })
    const result = await run([{ nodes, operations, gaps: [] }])
    expect(result.diagnostics.map((d) => d.severity)).toEqual(['warn'])
  }
  const input = await parseSqlLintInput(
    'CREATE VIEW v(x,x) AS SELECT 1,2; UPDATE t SET a=1,a=2',
    'postgresql',
    source,
  )
  expect((await run([input])).diagnostics.map((d) => d.severity)).toEqual(['error'])
})

test.each(['COALESCE(x, 0)', 'x IS DISTINCT FROM x', 'ARRAY[x, x]'])(
  'anchors duplicate view aliases after %s',
  async (expression) => {
    const sql = 'CREATE VIEW v AS SELECT 1 AS x, ' + expression + ' AS x FROM x'
    expect((await inspect(sql)).alerts[0]?.source?.column).toBe(sql.lastIndexOf('x FROM') + 1)
  },
)

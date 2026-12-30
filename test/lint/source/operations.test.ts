import { replayOperations } from '../../../src/lint/operations/replay'
import { test, expect, spyOn } from 'bun:test'
import * as postgres from 'libpg-query'
import { postgresOperations } from '../../../src/lint/postgresql/operations'
import { parseSqlLintInput } from '../../../src/lint/source/sql'

const source = { path: 'migration.sql', line: 1, column: 1 }
const sql = (text: string, dialect = 'postgresql') => parseSqlLintInput(text, dialect, source)

test('keeps modifiers and wrappers outside legacy nodes', async () => {
  const ordinary = await sql('CREATE INDEX i ON t(id)')
  const concurrent = await sql('CREATE INDEX CONCURRENTLY i ON t(id)')
  expect(ordinary.operations?.[0]?.fact).toMatchObject({ kind: 'index', concurrent: false })
  expect(concurrent.operations?.[0]?.fact).toMatchObject({ kind: 'index', concurrent: true })
  expect(concurrent.nodes[0]).not.toHaveProperty('concurrent')
  const wrapped = await sql('BEGIN; CREATE INDEX CONCURRENTLY i ON t(id); COMMIT')
  expect(wrapped.operations?.map((op) => op.fact)).toMatchObject([
    { action: 'begin' },
    { kind: 'index', concurrent: true },
    { action: 'commit' },
  ])
})

test('preserves explicit settings without retaining literal values', async () => {
  const input = await sql(
    "SET LOCAL lock_timeout=0; SET statement_timeout='12s'; SET lock_timeout='sensitive'; RESET statement_timeout; RESET ALL; SET lock_timeout FROM CURRENT; SET lock_timeout=DEFAULT",
  )
  expect(input.operations?.map((op) => op.fact)).toMatchObject([
    { setting: 'lock_timeout', local: true, value: 'zero' },
    { setting: 'statement_timeout', local: false, value: 'positive' },
    { value: 'unknown' },
    { setting: 'statement_timeout', value: 'reset' },
    { setting: 'all', value: 'reset' },
    { value: 'unknown' },
    { value: 'reset' },
  ])
  expect(JSON.stringify(input.operations)).not.toContain('sensitive')
})

test('assigns ordinals independently of repeated names and ALTER children', async () => {
  const input = await sql(
    'DROP INDEX IF EXISTS a.b,a.b CASCADE; ALTER TABLE t ADD a int, DROP b; ALTER TABLE t ADD CONSTRAINT c CHECK (a>0) NOT VALID, VALIDATE CONSTRAINT c, DROP CONSTRAINT c',
  )
  expect(input.operations?.map((op) => op.order.slice(3))).toEqual([
    [0, 0, 0],
    [0, 0, 1],
    [1, 0, 0],
    [1, 1, 0],
    [2, 0, 0],
    [2, 1, 0],
    [2, 2, 0],
  ])
  expect(input.operations?.map((op) => op.fact)).toMatchObject([
    { cascade: true, guarded: true, targets: 2 },
    { action: 'drop' },
    { subtype: 'AT_AddColumn' },
    { subtype: 'AT_DropColumn' },
    { validated: false },
    { action: 'validate' },
    { action: 'drop' },
  ])
  expect(input.operations?.[0]?.anchor.source.column).not.toBe(
    input.operations?.[1]?.anchor.source.column,
  )
})

test('preserves authored and decoded identities after multibyte SQL', async () => {
  const result = await sql(
    `SELECT '🦊';\r\nCREATE INDEX i ON "odd.a".B(id); CREATE TABLE IF NOT EXISTS t(id int); DROP TABLE t`,
  )
  expect(result.operations?.[1]).toMatchObject({
    anchor: { source: { line: 2, column: 14, endColumn: 15 } },
    fact: {
      relation: [
        { name: 'odd.a', spelling: '"odd.a"' },
        { name: 'b', spelling: 'B' },
      ],
    },
  })
  expect(result.operations?.slice(2).map((op) => op.fact)).toMatchObject([
    { action: 'create', guarded: true },
    { action: 'drop' },
  ])
})

test.each(['mysql', 'sqlite'])('preserves first and final spans in %s', async (dialect) => {
  const input = await sql("SELECT '🦊';\r\nSELECT 1", dialect)
  expect(input.operations?.map((op) => op.anchor.source)).toMatchObject([
    { line: 1, column: 1, endColumn: dialect === 'mysql' ? 13 : 12 },
    { line: 2, column: 1, endColumn: 9 },
  ])
})

test('discards siblings on rejection and does not leak parser details', async () => {
  const rejected = await sql("CREATE TABLE t(id int);\r\nSELECT FROM 'secret_password'")
  expect(rejected.nodes).toEqual([])
  expect(rejected.operations).toMatchObject([
    { fact: { reason: 'syntax' }, anchor: { source: { line: 2, column: 13 } } },
  ])
  expect(JSON.stringify(rejected)).not.toContain('secret_password')
  for (const dialect of ['mysql', 'sqlite', 'unknown'])
    expect((await sql('CREAT ???', dialect)).operations?.[0]?.fact).toMatchObject({
      reason: 'unsupported',
    })
  const unavailable = spyOn(postgres, 'parse').mockRejectedValueOnce(new Error('secret_password'))
  try {
    const failed = await sql('SELECT 1')
    expect(failed.operations?.[0]?.fact).toMatchObject({ reason: 'unavailable' })
    expect(JSON.stringify(failed)).not.toContain('secret_password')
  } finally {
    unavailable.mockRestore()
  }
  expect((await sql('SELECT external_name FROM t')).operations?.[0]?.fact).toMatchObject({
    reason: 'semantics',
  })
})

test('pins structured evidence for maintenance, access, enum and repeated targets', async () => {
  const parsed = await postgres.parse(
    "REINDEX INDEX CONCURRENTLY a;VACUUM t;GRANT SELECT ON t TO x;ALTER TYPE mood ADD VALUE 'happy' BEFORE 'sad';UPDATE t SET a=1,a=2",
  )
  expect(parsed.stmts?.map((item) => item.stmt)).toMatchObject([
    { ReindexStmt: { params: [{ DefElem: { defname: 'concurrently' } }] } },
    { VacuumStmt: { is_vacuumcmd: true } },
    { GrantStmt: { is_grant: true, objtype: 'OBJECT_TABLE' } },
    { AlterEnumStmt: { newValNeighbor: 'sad' } },
    { UpdateStmt: { targetList: [{ ResTarget: { name: 'a' } }, { ResTarget: { name: 'a' } }] } },
  ])
})

test('neutral SQL preserves explicit transaction evidence while independent batches reset it', async () => {
  const first = await sql(
    'BEGIN;CREATE TABLE t(id int); SELECT 1;CREATE INDEX CONCURRENTLY i ON t(id)',
  )
  const next = await sql("SET application_name='client'; CREATE INDEX j ON t(id)")
  const frames = replayOperations([first, next], { transactional: false })
  expect(frames[0]?.unfinished).toBe(true)
  expect(frames[3]?.before.transaction).toBe('explicit')
  expect(frames[3]?.before.fresh.size).toBe(1)
  expect(next.operations?.[0]?.continuity).toBe('new')
  expect(frames.at(-1)?.before.fresh.size).toBe(0)
})
test.each([
  'SET search_path TO other',
  'SET ROLE other',
  'RESET ALL',
  "SELECT set_config('search_path','other',false)",
  'ALTER TABLE t RENAME TO other',
])('invalidates identity without losing transaction on %s', async (change) => {
  const frames = replayOperations(
    [
      await sql(
        "BEGIN;SET lock_timeout='5s';CREATE TABLE t(id int);" +
          change +
          ';CREATE INDEX CONCURRENTLY i ON t(id)',
      ),
    ],
    { transactional: false },
  )
  const before = frames.at(-1)!.before
  expect(before.fresh.size).toBe(0)
  expect(before.transaction).toBe('explicit')
  expect(before.settings.lock_timeout).toBe(
    change === 'RESET ALL' ? 'reset' : change.includes('set_config') ? 'unknown' : 'positive',
  )
})

test.each([
  'WITH x AS (INSERT INTO t VALUES (1) RETURNING *) INSERT INTO u SELECT * FROM x',
  'WITH x AS (DELETE FROM t RETURNING *) INSERT INTO u SELECT * FROM x',
  "INSERT INTO u SELECT set_config('lock_timeout','0',false)",
  "INSERT INTO u VALUES (set_config('lock_timeout','0',false))",
])('invalidates nested INSERT effects before the outer row change: %s', async (statement) => {
  const seed = statement.includes('DELETE') ? 'INSERT INTO t VALUES (1);' : ''
  const input = await sql(
    "BEGIN; SET lock_timeout='5s'; CREATE TABLE t(id int);" +
      seed +
      statement +
      '; ALTER TABLE t ADD COLUMN a int NOT NULL',
  )
  const frames = replayOperations([input], { transactional: false })
  const row = frames.find(
    (f) => f.operation.fact.kind === 'rows' && f.operation.anchor.name === 'u',
  )!
  expect(row.before.tables.get('["t"]')?.populated).toBeUndefined()
  expect(row.before.settings.lock_timeout).toBe('unknown')
  expect(row.before.transaction).toBe('explicit')
  expect(frames.at(-1)!.before.tables.get('["u"]')?.populated).toBe(
    statement.startsWith('INSERT INTO u VALUES') ? true : 'unknown',
  )
})
test('plain INSERT VALUES keeps independent session and row evidence', async () => {
  const frames = replayOperations(
    [
      await sql(
        "SET lock_timeout='5s';CREATE TABLE t(id int);INSERT INTO u VALUES (1);ALTER TABLE t ADD COLUMN a int NOT NULL",
      ),
    ],
    { transactional: false },
  )
  const before = frames.at(-1)!.before
  expect(before.settings.lock_timeout).toBe('positive')
  expect(before.tables.get('["t"]')?.populated).toBe(false)
  expect(before.tables.get('["u"]')?.populated).toBe(true)
})

test.each(['TRIGGER', 'RULE', 'POLICY'])(
  'preserves the qualified parent separately from a renamed %s',
  async (kind) => {
    const input = await sql('ALTER ' + kind + ' child ON "app.v1"."T" RENAME TO other')
    expect(input.operations?.[0]).toMatchObject({
      anchor: { name: 'child', schema: 'app.v1', table: 'T' },
      fact: {
        variant: 'renameObject',
        relation: [
          { name: 'app.v1', spelling: '"app.v1"' },
          { name: 'T', spelling: '"T"' },
        ],
      },
    })
  },
)

test.each(['true', 'false'])('preserves explicit %s maintenance flags', async (flag) => {
  const input = await sql(`VACUUM (FULL ${flag}) t; REINDEX (CONCURRENTLY ${flag}) INDEX i`)
  expect(input.operations?.map((op) => op.fact)).toMatchObject([
    { action: flag === 'true' ? 'vacuumFull' : 'vacuum' },
    { concurrent: flag === 'true' },
  ])
})

test.each([true, false])('accepts a structured Boolean maintenance flag of %s', (boolval) => {
  const options = [{ DefElem: { defname: 'full', arg: { Boolean: { boolval } } } }]
  const stmt = { VacuumStmt: { is_vacuumcmd: true, options } }
  expect(postgresOperations(stmt, 'VACUUM', [], source, 0, 0)[0]?.fact).toMatchObject({
    action: boolval ? 'vacuumFull' : 'vacuum',
  })
})

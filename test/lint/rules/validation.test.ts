import { replayOperations } from '../../../src/lint/operations/replay'
import { test, expect } from 'bun:test'
import { parseSqlLintInput } from '../../../src/lint/source/sql'
import { createLintRunner } from '../../../src/lint/runner'
import type { LintNode } from '../../../src/lint/types'

async function assess(sql: string, id: string, version?: string, context: LintNode[] = []) {
  const key = 'zenlev/' + id
  const input = await parseSqlLintInput(sql, 'postgresql', { path: 'a.sql', line: 1, column: 1 })
  const run = await createLintRunner(
    {
      dialect: 'postgresql',
      presets: [],
      ...(version ? { targetVersion: version } : {}),
      rules: { [key]: 'error' },
    },
    process.cwd(),
  )
  // Legacy node coverage can be narrower than the ordered operation stream.
  for (const gap of input.gaps)
    expect([
      'ALTER TABLE state changes require catalog or manual review.',
      'SQL object operation is outside supported analysis.',
    ]).toContain(gap.message)
  expect(input.operations?.length).toBeGreaterThan(0)
  expect(input.operations?.some(({ fact }) => fact.kind === 'unknown')).toBe(false)
  const result = await run([{ ...input, context }])
  return {
    alerts: result.diagnostics.filter((d) => d.ruleId === key).map((d) => d.message),
    gaps: result.coverage.gaps.filter((d) => d.ruleId === key).length,
  }
}

const scan = 'postgres/constraint-scan'
const write = 'constraints/write-tightening'
const unique = 'postgres/unique-build'
const drop = 'constraints/foreign-key-removal'
const domain = 'postgres/domain-validation'
const fk = 'CONSTRAINT f FOREIGN KEY(x) REFERENCES u'
const alter = 'ALTER TABLE t '
const check = 'CONSTRAINT c CHECK(x IS NOT NULL)'
const staged = alter + 'ADD ' + check + ' NOT VALID;'
const validate = alter + 'VALIDATE CONSTRAINT c;'
const populated = 'CREATE TABLE t(x int); INSERT INTO t VALUES (1);'
test.each([
  'RENAME CONSTRAINT c TO d; ALTER TABLE t DROP CONSTRAINT d',
  'ALTER CONSTRAINT c NOT ENFORCED',
  'RENAME COLUMN x TO y; ALTER TABLE t ADD x int',
])('invalidates stale proof on %s', async (change) => {
  const result = await assess(
    populated + staged + validate + alter + change + ';' + alter + 'ALTER x SET NOT NULL',
    scan,
    '18',
  )
  expect(result.alerts).toHaveLength(1)
})
test('renamed indexes no longer prove attachment eligibility', async () => {
  expect(
    (
      await assess(
        populated +
          'CREATE UNIQUE INDEX i ON t(x); ALTER INDEX i RENAME TO j; ALTER TABLE t ADD UNIQUE USING INDEX i',
        unique,
      )
    ).gaps,
  ).toBe(1)
})
test('stored generation does not establish non-nullability', async () => {
  expect(
    (
      await assess(
        populated +
          alter +
          'ADD y int GENERATED ALWAYS AS (x+1) STORED;' +
          alter +
          'ALTER y SET NOT NULL',
        scan,
      )
    ).alerts,
  ).toHaveLength(1)
})
test('repeating enforcement does not tighten writes', async () => {
  const sql = alter + 'ADD ' + fk + ' NOT VALID;' + alter + 'ALTER CONSTRAINT f ENFORCED'
  expect((await assess(sql, write, '18')).alerts).toHaveLength(1)
})
test('enabling a staged restriction tightens writes', async () => {
  expect(
    (
      await assess(
        alter + 'ADD ' + fk + ' NOT ENFORCED;' + alter + 'ALTER CONSTRAINT f ENFORCED',
        write,
        '18',
      )
    ).alerts,
  ).toHaveLength(1)
})
test.each(['', ' CASCADE'])('tracks all explicit TRUNCATE targets%s', async (suffix) => {
  expect(
    await assess(
      populated + 'TRUNCATE TABLE u, t' + suffix + ';' + alter + 'ADD y int NOT NULL',
      'columns/required-addition',
    ),
  ).toEqual({ alerts: [], gaps: 0 })
})
test.each(['SET search_path TO other', 'SET ROLE other', 'RESET ALL'])(
  'invalidates enum identity on %s',
  async (change) => {
    const input = await parseSqlLintInput(
      "BEGIN; CREATE TYPE e AS ENUM ('a'); ALTER TYPE existing ADD VALUE 'b';" +
        change +
        ';SELECT 1',
      'postgresql',
      { path: 'a.sql', line: 1, column: 1 },
    )
    const frames = replayOperations([input], { targetVersion: '17' })
    expect(frames.at(-2)!.before.createdEnums.size).toBe(1)
    expect(frames.at(-2)!.before.pendingLabels.size).toBe(1)
    expect(frames.at(-1)!.before.createdEnums.size).toBe(0)
    expect(frames.at(-1)!.before.pendingLabels.size).toBe(0)
  },
)
test('keeps qualified enum proof across unrelated changes and removes dropped labels', async () => {
  const input = await parseSqlLintInput(
    "BEGIN; CREATE TYPE a.e AS ENUM ('a'); ALTER TYPE a.other ADD VALUE 'b';RESET ALL;DROP TYPE a.other;SELECT 1",
    'postgresql',
    { path: 'a.sql', line: 1, column: 1 },
  )
  const frames = replayOperations([input], { targetVersion: '17' })
  expect(frames.at(-2)!.before.pendingLabels.size).toBe(1)
  expect(frames.at(-1)!.before.pendingLabels.size).toBe(0)
  expect(frames.at(-1)!.before.createdEnums.size).toBe(1)
})
test('reports missing kind when enforcement changes without prior evidence', async () => {
  expect((await assess(alter + 'ALTER CONSTRAINT f ENFORCED', write, '18')).gaps).toBe(1)
})
test('scans immediately but keeps writer restrictions on staged constraints', async () => {
  for (const clause of [check, fk]) {
    const sql = alter + 'ADD ' + clause
    expect((await assess(sql, scan)).alerts).toHaveLength(1)
    for (const suffix of [' NOT VALID', ' NOT ENFORCED']) {
      expect((await assess(sql + suffix, scan)).alerts).toHaveLength(0)
      expect((await assess(sql + suffix, write)).alerts.length).toBe(
        suffix === ' NOT VALID' ? 1 : 0,
      )
    }
  }
  expect((await assess(staged + validate, write)).alerts).toHaveLength(1)
  expect((await assess(staged + validate, scan)).alerts).toHaveLength(0)
  expect(
    (await assess(alter + 'ADD ' + fk + ' NOT VALID;' + alter + 'VALIDATE CONSTRAINT f', scan))
      .alerts,
  ).toHaveLength(0)
  expect((await assess(alter + 'ALTER CONSTRAINT f NOT DEFERRABLE', write)).alerts[0]).toContain(
    'earlier',
  )
  expect(
    (await assess(alter + 'ALTER CONSTRAINT f DEFERRABLE INITIALLY DEFERRED', write)).alerts,
  ).toHaveLength(0)
})
test('only retained validated non-null CHECK proof qualifies from 12', async () => {
  const tighten = alter + 'ALTER x SET NOT NULL'
  for (const version of ['11', '12', '13', undefined]) {
    const result = await assess(staged + validate + tighten, scan, version)
    expect(result.alerts.length).toBe(version === '11' ? 1 : 0)
    expect(result.gaps).toBe(version ? 0 : 1)
  }
  for (const sql of [
    tighten,
    staged + tighten,
    staged + validate + tighten + ', DROP CONSTRAINT c',
    staged + validate + alter + 'DROP CONSTRAINT c, ALTER x SET NOT NULL',
  ])
    expect((await assess(sql, scan, '12')).alerts).toHaveLength(1)
  expect((await assess(staged + validate + tighten, write, '12')).alerts).toHaveLength(2)
  expect(
    (await assess('CREATE TABLE t(x int NOT NULL); INSERT INTO t VALUES(1);' + tighten, scan))
      .alerts,
  ).toHaveLength(0)
})
test('staging capability depends on version and partition scope', async () => {
  for (const sql of [
    alter + 'ADD CONSTRAINT nn NOT NULL x NOT VALID',
    'CREATE TABLE t(x int) PARTITION BY RANGE(x);' + alter + 'ADD ' + fk + ' NOT VALID',
  ]) {
    for (const version of ['17', '18', '19', undefined]) {
      const result = await assess(sql, scan, version)
      expect(result.alerts.length).toBe(version === '17' ? 1 : 0)
      expect(result.gaps).toBe(version ? 0 : 1)
    }
  }
  expect((await assess(alter + 'ADD CONSTRAINT nn NOT NULL x', scan)).alerts).toHaveLength(1)
  expect(
    (await assess(alter + 'ADD CONSTRAINT nn NOT NULL x NOT VALID', write)).alerts,
  ).toHaveLength(1)
})
test('checks attachment ownership, shape and primary nullability independently', async () => {
  for (const clause of ['ADD a integer UNIQUE', 'ADD PRIMARY KEY(x)']) {
    expect((await assess(alter + clause, unique)).alerts).toHaveLength(1)
    expect((await assess(alter + clause, write)).alerts).toHaveLength(1)
  }
  const attach = alter + 'ADD PRIMARY KEY USING INDEX i'
  const table = 'CREATE TABLE t(x int); INSERT INTO t VALUES(1);'
  const index = 'CREATE UNIQUE INDEX i ON t(x);'
  for (const bad of [
    'CREATE INDEX i ON t(x)',
    'CREATE UNIQUE INDEX i ON t(x DESC)',
    'CREATE UNIQUE INDEX i ON t((x+1))',
    'CREATE UNIQUE INDEX i ON t(x) WHERE x>0',
    'CREATE UNIQUE INDEX i ON t USING hash(x)',
  ])
    expect((await assess(table + bad + ';' + attach, unique)).alerts).toHaveLength(1)
  expect((await assess(table + index + attach, unique)).alerts).toHaveLength(0)
  const included = 'CREATE TABLE t(x int NOT NULL, y int);CREATE UNIQUE INDEX i ON t(x) INCLUDE(y);'
  expect(await assess(included + attach, unique)).toEqual({ alerts: [], gaps: 0 })
  expect(await assess(included + attach, scan)).toEqual({ alerts: [], gaps: 0 })
  expect((await assess(table + index + attach, scan)).alerts).toHaveLength(1)
  expect(
    (await assess(table.replace('int', 'int NOT NULL') + index + attach, scan)).alerts,
  ).toHaveLength(0)
  for (const sql of [
    index + attach,
    table + index + 'DROP INDEX i;' + attach,
    table + index.replace('ON t', 'ON other') + attach,
  ])
    expect((await assess(sql, unique)).gaps).toBe(1)
  expect((await assess(attach, scan)).gaps).toBe(1)
  expect(
    (await assess('CREATE TABLE t(x int) PARTITION BY RANGE(x);' + index + attach, unique)).alerts,
  ).toHaveLength(1)
})
test('distinguishes domain compatibility from immediate validation', async () => {
  expect((await assess('CREATE DOMAIN d AS int CHECK (VALUE>0)', domain)).alerts[0]).toContain(
    'compatibility',
  )
  expect((await assess('ALTER DOMAIN d ADD CHECK (VALUE>0)', domain)).alerts[0]).toContain('scan')
  for (const sql of [
    'CREATE DOMAIN d AS int',
    'ALTER DOMAIN d ADD CHECK (VALUE>0) NOT VALID',
    'ALTER DOMAIN d DROP CONSTRAINT c',
  ])
    expect((await assess(sql, domain)).alerts).toHaveLength(0)
})
test('uses catalog proof only for the same relation and explicitly eligible index', async () => {
  const table = {
    origin: 'catalog',
    kind: 'table',
    name: 't',
    schema: 'a',
    partitioned: false,
  } as const
  const index = { ...table, table: 't', kind: 'index', name: 'i', attachable: true, columns: ['x'] }
  const proof = { ...index, kind: 'check', name: 'c', validated: true, check: '(x IS NOT NULL)' }
  const sql = 'ALTER TABLE a.t ADD PRIMARY KEY USING INDEX i'
  expect(await assess(sql, unique, '12', [table, index])).toEqual({ alerts: [], gaps: 0 })
  expect(await assess(sql, scan, '12', [table, index, proof])).toEqual({ alerts: [], gaps: 0 })
  expect((await assess(sql, scan, '11', [table, index, proof])).alerts).toHaveLength(1)
  expect((await assess(sql, unique, '12', [table, { ...index, schema: 'b' }])).gaps).toBe(1)
})

test('drops need relation-qualified foreign key evidence', async () => {
  const prefix =
    'CREATE TABLE a.t(x int, CONSTRAINT f FOREIGN KEY (x) REFERENCES u); ALTER TABLE b.t ADD CONSTRAINT f CHECK(x>0);'
  const sql = 'ALTER TABLE a.t DROP CONSTRAINT f'
  expect((await assess(prefix + sql, drop)).alerts).toHaveLength(1)
  expect(await assess(prefix + sql.replace('a.t', 'b.t'), drop)).toEqual({ alerts: [], gaps: 0 })
  expect((await assess(sql, drop)).gaps).toBe(1)
  expect(
    (
      await assess(sql, drop, undefined, [
        { kind: 'foreign-key', origin: 'catalog', schema: 'a', table: 't', name: 'f' },
      ])
    ).alerts,
  ).toHaveLength(1)
  expect(
    (await assess(alter + 'ADD ' + fk + ';' + alter + 'DROP CONSTRAINT f', drop)).alerts,
  ).toHaveLength(1)
})

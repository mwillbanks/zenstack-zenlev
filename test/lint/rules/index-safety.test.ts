import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSettings } from '../../../src/conventions/catalog'
import { createLintRunner, type LintBatch } from '../../../src/lint/runner'
import { parseSqlLintInput, readMigrationLintInputs } from '../../../src/lint/source'
import { readStatementEvidence, recordStatementEvidence } from '../../../src/schema/diff/evidence'

const preset = 'migration-safety'
const scope = 'zenlev/postgres/transaction-scope'
const concurrency = 'zenlev/postgres/index-concurrency'
const lock = 'zenlev/postgres/lock-budget'
const statement = 'zenlev/postgres/statement-budget'
const build = 'CREATE INDEX idx ON items(id)'
const alter = 'ALTER TABLE items ADD COLUMN k int'
const source = { path: 'change.sql', line: 1, column: 1 }

async function inspect(sql: string, batch: Partial<LintBatch> = {}) {
  const run = await createLintRunner({ presets: [preset] }, '.')
  return run([{ ...(await parseSqlLintInput(sql, 'postgresql', source)), ...batch }])
}

test('composes independently with every existing preset and rejects invalid variants', () => {
  const safety = resolveSettings({ presets: [preset] }).rules
  expect(safety).toMatchObject({
    [scope]: { severity: 'error' },
    [concurrency]: { severity: 'warn' },
    [lock]: { severity: 'warn' },
    [statement]: { severity: 'warn' },
    'zenlev/postgres/transaction-balance': { severity: 'warn' },
    'zenlev/postgres/partition-concurrency': { severity: 'warn' },
    'zenlev/postgres/maintenance-lock': { severity: 'warn' },
  })
  for (const name of ['recommended', 'naming', 'objects', 'access']) {
    const legacy = resolveSettings({ presets: [name] }).rules
    for (const presets of [
      [name, preset],
      [preset, name],
    ])
      expect(resolveSettings({ presets }).rules).toEqual({ ...legacy, ...safety })
  }
  for (const variants of [{ drop: 'critical' }, { other: 'error' }])
    expect(() => resolveSettings({ rules: { [concurrency]: ['warn', { variants }] } })).toThrow(
      'Invalid lint options',
    )
})

test('replaces whole tuples in overrides and respects parent off', async () => {
  const input = await parseSqlLintInput(build + '; DROP INDEX idx', 'postgresql', source)
  const run = await createLintRunner(
    {
      presets: [],
      rules: { [concurrency]: ['warn', { variants: { create: 'error', drop: 'off' } }] },
      overrides: [
        {
          files: ['change.sql'],
          rules: { [concurrency]: ['warn', { variants: { create: 'off' } }] },
        },
        {
          files: ['disabled.sql'],
          rules: { [concurrency]: ['off', { variants: { create: 'error' } }] },
        },
      ],
    },
    '.',
  )
  const result = await run([
    input,
    ...(await Promise.all(
      ['base.sql', 'disabled.sql'].map((path) =>
        parseSqlLintInput(build + '; DROP INDEX idx', 'postgresql', { ...source, path }),
      ),
    )),
  ])
  expect(result.diagnostics.map((d) => [d.source?.path, d.severity])).toEqual([
    ['base.sql', 'error'],
    ['change.sql', 'warn'],
  ])
})

test('separates illegal concurrent work from contention and unknown transaction scope', async () => {
  const concurrent = 'CREATE INDEX CONCURRENTLY idx ON items(id)'
  const create = 'CREATE TABLE items(id int);'
  for (const sql of [concurrent, 'DROP INDEX CONCURRENTLY idx']) {
    expect(
      (await inspect('BEGIN;' + create + sql)).diagnostics.filter((d) => d.ruleId === scope),
    ).toMatchObject([{ severity: 'error' }])
    expect(
      (await inspect(sql, { transactional: true })).diagnostics.some((d) => d.ruleId === scope),
    ).toBe(true)
    expect(
      (await inspect('BEGIN; COMMIT;' + sql)).diagnostics.filter((d) =>
        [scope, concurrency].includes(d.ruleId),
      ),
    ).toEqual([])
    expect((await inspect(sql)).coverage.gaps.some((g) => g.ruleId === scope)).toBe(true)
  }
  for (const [prefix, count] of [
    ['', 1],
    ['BEGIN;' + create, 0],
    ['BEGIN;CREATE TABLE IF NOT EXISTS items(id int);', 1],
    ['BEGIN;' + create + 'COMMIT;', 1],
  ] as const)
    expect(
      (await inspect(prefix + build)).diagnostics.filter((d) => d.ruleId === concurrency),
    ).toHaveLength(count)
})

test('withholds concurrent syntax for restricted operations and qualifies unknown targets', async () => {
  for (const sql of [
    'CREATE TEMP TABLE items(id int);' + build,
    'CREATE TABLE items(id int) PARTITION BY HASH(id);' + build,
    'DROP INDEX idx CASCADE',
    'DROP INDEX idx, other',
  ]) {
    const findings = (await inspect(sql)).diagnostics.filter((d) => d.ruleId === concurrency)
    expect(findings.length).toBeGreaterThan(0)
    for (const d of findings) expect(d.message).not.toContain('CONCURRENTLY')
  }
  const context = [{ kind: 'unique', name: 'idx', schema: 'app', origin: 'catalog' }] as const
  const owned = await inspect('DROP INDEX app.idx', { context })
  expect(owned.diagnostics.find((d) => d.ruleId === concurrency)?.message).toContain('restrictions')
  expect(
    (await inspect('DROP INDEX idx')).diagnostics.find((d) => d.ruleId === concurrency)?.message,
  ).toContain('Verify a standalone')
})

test('checks each authored timeout at the operation, including local and rollback boundaries', async () => {
  const balance = 'zenlev/postgres/transaction-balance'
  const setLock = "SET lock_timeout = '2s';"
  const setStatement = 'SET statement_timeout = 50;'
  const both = setLock + setStatement
  for (const [prefix, expected] of [
    ['', [lock, statement]],
    [both, []],
    [setLock, [statement]],
    [setStatement, [lock]],
    [both + 'SET lock_timeout = 0;', [lock]],
    [both + 'RESET statement_timeout;', [statement]],
    [setStatement + 'SET LOCAL lock_timeout = 1;', [lock]],
    [setStatement + 'BEGIN; SET LOCAL lock_timeout = 1;', [balance]],
    [setStatement + 'BEGIN; SET LOCAL lock_timeout = 1; COMMIT;', [lock]],
    [setLock + 'BEGIN; SAVEPOINT s;' + setStatement + 'ROLLBACK TO s;', [balance, statement]],
  ] as const) {
    const result = await inspect(prefix + alter, { transactional: false })
    expect(
      result.diagnostics
        .map((d) => d.ruleId)
        .filter((id) => [lock, statement, balance].includes(id)),
      prefix,
    ).toEqual([...expected])
  }
  expect((await inspect('RESET ALL;SET lock_timeout = 0')).diagnostics).toEqual([])
})

test('static builders and generated evidence share the same checks without executing migrations', async () => {
  const run = await createLintRunner({ presets: [preset] }, '.')
  const directory = await mkdtemp(join(tmpdir(), 'zenlev-index-'))
  try {
    const path = join(directory, 'migration.ts')
    await Bun.write(
      path,
      "export async function up(ctx){await ctx.db.schema.createIndex('idx').on('items').column('id').execute()}",
    )
    const builder = await readMigrationLintInputs(path, 'postgresql', ['up'])
    const node = {
      kind: 'index',
      name: 'idx',
      table: 'items',
      origin: 'sql',
      dialect: 'postgresql',
      action: 'create',
    } as const
    const generated = readStatementEvidence({
      kind: 'create-index',
      id: 'idx',
      warnings: [],
      up: [recordStatementEvidence({ sql: build, parameters: [] }, [node])],
    })
    for (const input of [builder, ...generated]) {
      expect(
        (await run([input])).diagnostics
          .map((d) => d.ruleId)
          .filter((id) => id.startsWith('zenlev/postgres/')),
      ).toEqual([concurrency, lock, statement])
      const operations =
        input.operations?.map((o) => ({ ...o, anchor: { ...o.anchor, dialect: 'sqlite' } })) ?? []
      expect(
        (await run([{ ...input, dialect: 'sqlite', operations }])).diagnostics.filter((d) =>
          d.ruleId.startsWith('zenlev/postgres/'),
        ),
      ).toEqual([])
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

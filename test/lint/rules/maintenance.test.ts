import { expect, test } from 'bun:test'
import { createLintRunner, type LintBatch } from '../../../src/lint/runner'
import { parseSqlLintInput } from '../../../src/lint/source'

const source = { path: 'maintenance.sql', line: 1, column: 1 }
async function inspect(sql: string, rule: string, options: Partial<LintBatch> = {}) {
  const run = await createLintRunner({ presets: ['migration-safety'] }, '.')
  const result = await run([
    { ...(await parseSqlLintInput(sql, 'postgresql', source)), transactional: false, ...options },
  ])
  return result.diagnostics.filter((d) => d.ruleId === 'zenlev/postgres/' + rule)
}
function catalog(...kinds: string[]) {
  return kinds.map((kind) => ({ origin: 'catalog' as const, kind, name: 't', enabled: true }))
}

test('resolves schema-less catalog nodes for replay and direct evidence', async () => {
  const options = {
    defaultSchema: 'a',
    transactional: true,
    targetVersion: '16',
    context: [{ ...catalog('table')[0]!, partitioned: true }, ...catalog('default-partition')],
  }
  for (const table of ['t', 'a.t', 'b.t']) {
    const expected = table !== 'b.t'
    expect(await inspect('CLUSTER ' + table, 'transaction-scope', options)).toHaveLength(
      expected ? 1 : 0,
    )
    const sql = 'ALTER TABLE ' + table + ' DETACH PARTITION c'
    const result = await inspect(sql, 'partition-concurrency', options)
    expect(result[0]!.message.includes('CONCURRENTLY')).toBe(!expected)
  }
})
test('uses only the resolved default schema for unqualified maintenance', async () => {
  const options = {
    defaultSchema: 'a',
    transactional: true,
    targetVersion: '16',
    context: [
      { kind: 'table', name: 't', schema: 'a', origin: 'catalog' as const, partitioned: true },
      { ...catalog('default-partition')[0]!, schema: 'a' },
    ],
  }
  expect(await inspect('CLUSTER t', 'transaction-scope', options)).toHaveLength(1)
  expect(await inspect('CLUSTER b.t', 'transaction-scope', options)).toHaveLength(0)
  expect(
    await inspect('SET search_path TO b; CLUSTER t', 'transaction-scope', options),
  ).toHaveLength(0)
  const detach = 'ALTER TABLE t DETACH PARTITION c'
  expect((await inspect(detach, 'partition-concurrency', options))[0]?.message).not.toContain(
    'CONCURRENTLY',
  )
  expect(
    (await inspect(detach, 'partition-concurrency', { ...options, defaultSchema: 'b' }))[0]
      ?.message,
  ).toContain('CONCURRENTLY')
})
test('balances explicit transactions at the opener without counting nested BEGIN twice', async () => {
  const rule = 'transaction-balance'
  expect(await inspect('BEGIN;\nBEGIN;COMMIT', rule)).toMatchObject([
    { source: { line: 2 }, message: expect.stringContaining('savepoint') },
  ])
  expect(await inspect('BEGIN;SAVEPOINT a;ROLLBACK TO a', rule)).toMatchObject([
    { source: { line: 1 }, message: expect.stringContaining('remains open') },
  ])
  for (const sql of [
    'BEGIN;ROLLBACK',
    'BEGIN;SAVEPOINT a;COMMIT',
    'BEGIN;SAVEPOINT a;ROLLBACK TO a;COMMIT',
  ])
    expect(await inspect(sql, rule)).toEqual([])
  expect(await inspect('SELECT 1', rule, { transactional: true })).toEqual([])
  expect(await inspect('BEGIN', rule, { transactional: true })).toHaveLength(1)
  expect(await inspect('BEGIN', rule, { dialect: 'mysql' })).toEqual([])
})

test('separates transaction legality from maintenance locks and budgets', async () => {
  const rule = 'transaction-scope'
  expect(
    await inspect(
      'BEGIN;CREATE TABLE t(id int) PARTITION BY HASH(id);REINDEX TABLE t;COMMIT',
      rule,
    ),
  ).toHaveLength(1)
  for (const sql of [
    'VACUUM',
    'VACUUM FULL t',
    'CLUSTER',
    'ALTER TABLE t DETACH PARTITION c CONCURRENTLY',
    'REINDEX INDEX CONCURRENTLY t',
    'REINDEX SCHEMA s',
    'REINDEX DATABASE db',
    'REINDEX SYSTEM db',
  ]) {
    expect(await inspect(sql, rule, { transactional: true })).toMatchObject([{ severity: 'error' }])
    expect(await inspect(sql, rule)).toEqual([])
    expect(await inspect(sql, 'lock-budget')).toHaveLength(1)
  }
  for (const sql of [
    'CLUSTER t',
    'REINDEX INDEX t',
    'REINDEX TABLE t',
    'ALTER TABLE t DETACH PARTITION c FINALIZE',
  ])
    expect(await inspect(sql, rule, { transactional: true })).toEqual([])
  for (const sql of ['CLUSTER t', 'REINDEX TABLE t'])
    expect(
      await inspect(sql, rule, { transactional: true, context: catalog('partitioned') }),
    ).toHaveLength(1)
})

test('gates rebuild and partition syntax independently by target version', async () => {
  for (const [sql, rule, min] of [
    ['REINDEX INDEX t', 'index-concurrency', 12],
    ['ALTER TABLE t DETACH PARTITION c', 'partition-concurrency', 14],
  ] as const) {
    for (const version of [undefined, min - 1, min, min + 1]) {
      const result = await inspect(sql, rule, { targetVersion: version?.toString() })
      expect(result[0]?.message.includes('CONCURRENTLY')).toBe((version ?? 0) >= min)
    }
  }
  for (const scope of ['INDEX', 'TABLE', 'SCHEMA', 'DATABASE', 'SYSTEM']) {
    const options = { targetVersion: '16' }
    expect(
      (await inspect('REINDEX ' + scope + ' t', 'index-concurrency', options))[0]?.message.includes(
        'CONCURRENTLY',
      ),
    ).toBe(scope !== 'SYSTEM')
    expect(
      await inspect('REINDEX ' + scope + ' CONCURRENTLY t', 'index-concurrency', options),
    ).toEqual([])
  }
  const invalid = { targetVersion: '16', context: catalog('invalid-index') }
  expect((await inspect('REINDEX INDEX t', 'index-concurrency', invalid))[0]?.message).toContain(
    'CONCURRENTLY',
  )
  expect(
    (await inspect('REINDEX TABLE t', 'index-concurrency', invalid))[0]?.message,
  ).not.toContain('CONCURRENTLY')
  for (const kind of ['exclusion', 'temporary', 'partitioned']) {
    const result = await inspect('REINDEX INDEX t', 'index-concurrency', {
      targetVersion: '16',
      context: catalog(kind),
    })
    expect(result[0]?.message).not.toContain('CONCURRENTLY')
  }
  for (const kind of ['default-partition', 'pending-detach', 'temporary']) {
    const result = await inspect('ALTER TABLE t DETACH PARTITION c', 'partition-concurrency', {
      targetVersion: '16',
      context: catalog(kind),
    })
    expect(result[0]?.message).not.toContain('CONCURRENTLY')
  }
  for (const suffix of ['CONCURRENTLY', 'FINALIZE'])
    expect(
      await inspect('ALTER TABLE t DETACH PARTITION c ' + suffix, 'partition-concurrency'),
    ).toEqual([])
})

test('requires verified logged heap, identity, capacity and server for concurrent repacking', async () => {
  const rule = 'maintenance-lock'
  const context = catalog('logged-heap', 'primary-key', 'replication-slot-capacity')
  for (const sql of ['VACUUM FULL t', 'CLUSTER t USING idx']) {
    for (const version of [undefined, '18', '19', '20']) {
      const [finding] = await inspect(sql, rule, { targetVersion: version, context })
      expect(finding?.message.includes('REPACK')).toBe(Number(version) >= 19)
    }
    for (const batch of [
      { context: context.slice(0, 2) },
      { context: context.slice(1) },
      { context: [...context, ...catalog('partitioned')] },
      { context: [...context, ...catalog('materialized-view')] },
      { transactional: true },
    ]) {
      expect(
        (await inspect(sql, rule, { targetVersion: '19', context, ...batch }))[0]?.message,
      ).not.toContain('REPACK')
    }
  }
  for (const sql of ['VACUUM t', 'VACUUM (FULL false) t', 'VACUUM (FULL 0) t', 'ANALYZE t'])
    expect(await inspect(sql, rule)).toEqual([])
  expect(await inspect('VACUUM (FULL true) t,u', rule)).toHaveLength(2)
  expect(await inspect('CLUSTER', rule)).toHaveLength(1)
  expect(await inspect('VACUUM FULL', rule)).toHaveLength(1)
})

test('checks authored concurrency syntax independently of transaction state', async () => {
  for (const [sql, rule, min] of [
    ['REINDEX INDEX CONCURRENTLY t', 'index-concurrency', 12],
    ['ALTER TABLE t DETACH PARTITION c CONCURRENTLY', 'partition-concurrency', 14],
  ] as const) {
    const run = await createLintRunner({ presets: ['migration-safety'] }, '.')
    const input = await parseSqlLintInput(sql, 'postgresql', source)
    for (const version of [undefined, min - 1, min, min + 1]) {
      const result = await run([
        { ...input, transactional: false, targetVersion: version?.toString() },
      ])
      const id = 'zenlev/postgres/' + rule
      const diagnostics = result.diagnostics.filter((d) => d.ruleId === id)
      expect(diagnostics).toHaveLength(version === min - 1 ? 1 : 0)
      if (version === min - 1) expect(diagnostics[0]?.message).toContain('PostgreSQL ' + min)
      expect(result.coverage.gaps.filter((g) => g.ruleId === id)).toHaveLength(
        version === undefined ? 1 : 0,
      )
    }
  }
})

test('keeps both budgets on relation operations after specialized mapping', async () => {
  for (const action of [
    'ENABLE ROW LEVEL SECURITY',
    'DISABLE ROW LEVEL SECURITY',
    'FORCE ROW LEVEL SECURITY',
    'NO FORCE ROW LEVEL SECURITY',
    'DISABLE TRIGGER ALL',
    'RENAME COLUMN a TO b',
    'RENAME CONSTRAINT a TO b',
    'ALTER COLUMN x DROP EXPRESSION',
    'ALTER COLUMN x DROP IDENTITY',
    'RENAME TO u',
    'SET SCHEMA s',
    'REPLICA IDENTITY FULL',
    'NO INHERIT p',
    'ADD COLUMN a int',
  ]) {
    for (const rule of ['statement-budget', 'lock-budget']) {
      const sql = 'ALTER TABLE t ' + action
      expect(await inspect(sql, rule)).toHaveLength(1)
      expect(
        await inspect("SET lock_timeout='1s';SET statement_timeout='2s';" + sql, rule),
      ).toEqual([])
    }
  }
})

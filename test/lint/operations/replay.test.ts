import { expect, test } from 'bun:test'
import { parseSqlLintInput } from '../../../src/lint/source/sql'
import { replayOperations, relationKey } from '../../../src/lint/operations/replay'
import type { MigrationOperation, OperationFact } from '../../../src/lint/operations/types'

const relation = [{ name: 'items', spelling: 'items' }]
const table: OperationFact = { kind: 'table', action: 'create', relation, guarded: false }
const timeout: OperationFact = {
  kind: 'timeout',
  setting: 'lock_timeout',
  value: 'positive',
  local: false,
}
const transaction = (
  action: Extract<OperationFact, { kind: 'transaction' }>['action'],
): OperationFact => ({ kind: 'transaction', action, chain: false, name: 's' })
const begin = transaction('begin')
function replay(facts: OperationFact[], transactional?: boolean, reset?: number) {
  const operations = facts.map((fact, i): MigrationOperation => ({
    fact,
    continuity: i === 0 || i === reset ? 'new' : 'same',
    order: [0, 0, 0, i, 0, 0],
    provenance: 'sql',
    anchor: {
      kind: 'table',
      origin: 'sql',
      name: 'items',
      source: { path: '<sql>', line: 1, column: 1 },
    },
  }))
  return replayOperations([{ nodes: [], gaps: [], operations }], { transactional })
}
test('reset all, ambiguous controls and invalid savepoints cannot establish protection', () => {
  const frames = replay(
    [
      begin,
      timeout,
      { ...timeout, setting: 'all', value: 'reset' },
      transaction('rollbackTo'),
      transaction('unknown'),
      { kind: 'unknown', reason: 'semantics' },
      table,
    ],
    false,
  )
  expect(frames[3]!.before.settings.statement_timeout).toBe('reset')
  expect(frames[4]!.before.settings.lock_timeout).toBe('unknown')
  expect(frames[5]!.before.transaction).toBe('unknown')
  expect(frames[6]!.before.transaction).toBe('unknown')
})
test('portable drops and renames retain unrelated index evidence', async () => {
  const input = await parseSqlLintInput(
    'DROP INDEX t ON t; ALTER TABLE other RENAME TO moved; ALTER TABLE moved DROP INDEX t',
    'mysql',
    { path: 'scope.sql', line: 1, column: 1 },
  )
  const context = ['t', 'other'].map((table) => ({
    kind: 'index',
    origin: 'catalog' as const,
    name: 't',
    table,
    attachable: true,
  }))
  const frames = replayOperations([{ ...input, context }], { dialect: 'mysql' })
  expect(frames[1]!.before.tables.get('["t"]')?.indexes.has('t')).toBe(false)
  expect(frames[1]!.before.tables.get('["other"]')?.indexes.has('t')).toBe(true)
  expect(frames[2]!.before.tables.has('["other"]')).toBe(false)
  expect(frames[2]!.before.tables.get('["moved"]')?.indexes.has('t')).toBe(true)
})
test('guarded constraint additions cannot establish proof', () => {
  const frames = replay([
    { kind: 'constraint', action: 'add', name: 'c', relation, guarded: true, validated: true },
    table,
  ])
  expect(frames[1]!.before.tables.get(relationKey(relation))?.constraints.size).toBe(0)
  expect(frames[1]!.before.validation.size).toBe(0)
})
test('constraint validation changes are scoped to their table', () => {
  const add: OperationFact = {
    kind: 'constraint',
    action: 'add',
    name: 'check',
    relation,
    validated: false,
  }
  const frames = replay(
    [
      begin,
      { ...add, relation: [{ name: 'other', spelling: 'other' }] },
      add,
      { ...add, action: 'validate' },
      { ...add, action: 'drop' },
      add,
      { ...add, name: undefined },
      transaction('commit'),
      table,
    ],
    false,
  )
  const other = '["other"]:check'
  expect(frames[4]!.before.validation.get(relationKey(relation) + ':check')).toBe(true)
  for (const index of [4, 5, 7]) expect(frames[index]!.before.validation.get(other)).toBe(false)
  for (const index of [5, 7]) expect(frames[index]!.before.validation.size).toBe(1)
})
test('chained commits end freshness and leave a new transaction open', () => {
  const frames = replay(
    [begin, table, { kind: 'transaction', action: 'commit', chain: true }, table],
    false,
  )
  expect(frames[2]!.unfinished).toBe(true)
  expect(frames[3]!.before.fresh.size).toBe(0)
})
test('nested BEGIN has no extra depth and only explicit transactions remain unfinished', () => {
  const frames = replay([begin, begin, table, transaction('commit'), table, begin], false)
  expect(frames.map((f) => f.before.transaction)).toEqual([
    'none',
    'explicit',
    'explicit',
    'explicit',
    'none',
    'none',
  ])
  expect(frames.map((f) => f.unfinished)).toEqual([false, false, false, false, false, true])
  expect(frames[3]!.before.fresh.has(relationKey(relation))).toBe(true)
  expect(frames[4]!.before.fresh.size).toBe(0)
  expect(replay([table, table], true)[1]).toMatchObject({
    unfinished: false,
    before: { transaction: 'managed' },
  })
  expect(replay([table, table])[1]!.before.fresh.size).toBe(0)
})
test('savepoint snapshots restore local settings, creation and validation without committing on release', () => {
  const frames = replay(
    [
      timeout,
      begin,
      transaction('savepoint'),
      table,
      { ...timeout, local: true, value: 'zero' },
      { kind: 'constraint', action: 'add', relation, name: 'check', validated: false },
      transaction('rollbackTo'),
      transaction('release'),
      table,
      transaction('rollback'),
      table,
    ],
    false,
  )
  expect(frames[6]!.before.validation.size).toBe(1)
  expect(frames[6]!.before.settings.lock_timeout).toBe('zero')
  expect(frames[7]!.before.validation.size).toBe(0)
  expect(frames[7]!.before.fresh.size).toBe(0)
  expect(frames[8]!.before.transaction).toBe('explicit')
  expect(frames[10]!.before.settings.lock_timeout).toBe('positive')
  expect(frames[10]!.before.fresh.size).toBe(0)
})
test('release leaves changes subject to outer rollback', () => {
  const frames = replay(
    [
      begin,
      transaction('savepoint'),
      timeout,
      table,
      transaction('release'),
      transaction('rollback'),
      table,
    ],
    false,
  )
  expect(frames[5]!.before.settings.lock_timeout).toBe('positive')
  expect(frames[5]!.before.tables.has(relationKey(relation))).toBe(true)
  expect(frames[6]!.before.settings.lock_timeout).toBe('unset')
  expect(frames[6]!.before.tables.has(relationKey(relation))).toBe(false)
})
test('ordinary SET survives commit, not rollback or a session boundary', () => {
  const frames = replay(
    [
      begin,
      timeout,
      { ...timeout, local: true, value: 'zero' },
      transaction('commit'),
      begin,
      { ...timeout, value: 'zero' },
      transaction('rollback'),
      table,
      table,
    ],
    false,
    8,
  )
  expect(frames[4]!.before.settings.lock_timeout).toBe('positive')
  expect(frames[7]!.before.settings.lock_timeout).toBe('positive')
  expect(frames[8]!.before.settings.lock_timeout).toBe('unset')
})

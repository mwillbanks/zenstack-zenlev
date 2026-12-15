import { expect, test } from 'bun:test'
import {
  activeSkill,
  advanceRollout,
  initialRolloutDemo,
  ledgers,
  lintExamples,
  rolloutGraph,
  testingExamples,
  toolkitSteps,
  updateRolloutDemo,
} from '../../website/src/components/toolkit-state'

test('leads with linting, followed by testing, migrations, then skills', () => {
  expect(toolkitSteps.map(({ label }) => label)).toEqual([
    'Linting',
    'Testing',
    'Migrations',
    'Agent Skills',
  ])
})

test('distinguishes static findings, mocked data, and policy evidence', () => {
  expect(lintExamples.map(({ result }) => result)).toEqual([
    'no-direct-kysely',
    'Project rule satisfied',
  ])
  expect(testingExamples.map(({ result }) => result)).toEqual([
    'Stubbed response',
    '1 record returned',
    '0 records returned',
  ])
  expect(activeSkill('Test', ['zenlev-testing', 'zenlev-linting'])).toBe('zenlev-testing')
  expect(activeSkill('Migrate', ['zenlev-testing'])).toBeUndefined()
})

test('cleanup waits for both independent branches in either order', () => {
  for (const [first, second] of [
    ['backfill2', 'index1'],
    ['index1', 'backfill2'],
  ] as const) {
    const initial = ledgers.Production
    expect(advanceRollout(initial, 'retire1')).toBe(initial)
    const expanded = advanceRollout(initial, 'expand1')
    const partial = advanceRollout(expanded, first)
    expect(advanceRollout(partial, 'retire1')).toBe(partial)
    const complete = advanceRollout(advanceRollout(partial, second), 'retire1')
    expect(complete).toEqual(['expand1', first, second, 'retire1'])
    expect(ledgers.Production).toEqual([])
  }
})

test('archived history remains visible and ledger seeds are isolated', () => {
  expect(rolloutGraph.replacements.get('backfill1')).toBe('backfill2')
  expect(ledgers.Preview).toEqual(['expand1', 'backfill1'])
  expect(advanceRollout(ledgers.Preview, 'backfill1')).toBe(ledgers.Preview)
  expect(advanceRollout(ledgers.Production, 'backfill2')).toBe(ledgers.Production)
  expect(advanceRollout(ledgers.Preview, 'backfill2')).toContain('backfill1')
})

test('the simulation switches ledgers and resets only the selected destination', () => {
  let state = updateRolloutDemo(initialRolloutDemo, { type: 'advance' })
  expect(state.appliedByLedger.Production).toEqual(['expand1'])
  state = updateRolloutDemo(state, { type: 'ledger', ledger: 'Preview' })
  expect(state.appliedByLedger[state.ledger]).toEqual(['expand1', 'backfill1'])
  state = updateRolloutDemo(state, { type: 'select', id: 'index1' })
  state = updateRolloutDemo(state, { type: 'advance' })
  expect(state.appliedByLedger.Preview).toEqual(['expand1', 'backfill1', 'index1'])
  state = updateRolloutDemo(state, { type: 'ledger', ledger: 'Production' })
  expect(state.appliedByLedger[state.ledger]).toEqual(['expand1'])
  state = updateRolloutDemo(state, { type: 'reset' })
  expect(state.selected).toBe('expand1')
  expect(state.appliedByLedger.Production).toEqual([])
  expect(state.appliedByLedger.Preview).toEqual(['expand1', 'backfill1', 'index1'])
})

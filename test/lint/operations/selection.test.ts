import { expect, test } from 'bun:test'
import { operationRule } from '../../../src/lint/operations/rules'
import { variantSchema } from '../../../src/lint/rules/definitions'
import { createLintRunner } from '../../../src/lint/runner'
import { parseSqlLintInput } from '../../../src/lint/source'
import type { MigrationOperation } from '../../../src/lint/operations/types'
import type { LintConfig } from '../../../src/lint/types'

const meta = {
  schema: variantSchema(['specific']),
  messages: { broad: 'General', specific: 'Specific', other: 'Other' },
}
const rules = {
  broad: operationRule(meta, (_, emit) =>
    emit({ hazard: 'same', messageId: 'broad', specificity: 0 }),
  ),
  detail: operationRule(meta, (frame, emit) => {
    emit({ hazard: 'same', variant: 'specific', messageId: 'specific', specificity: 1 })
    if (
      frame.before.transaction === 'explicit' &&
      frame.before.settings.lock_timeout === 'positive'
    )
      emit({ hazard: 'other', messageId: 'other', specificity: 0 })
  }),
}
function runner(settings: LintConfig) {
  return createLintRunner(
    { presets: [], plugins: [{ meta: { name: 'probe' }, rules }], ...settings },
    process.cwd(),
  )
}
const op: MigrationOperation = {
  anchor: {
    origin: 'sql',
    kind: 'table',
    name: 't',
    source: { path: '<sql>', line: 1, column: 1 },
  },
  continuity: 'same',
  provenance: 'sql',
  order: [0, 0, 0, 0, 0, 0],
  fact: { kind: 'table', action: 'alter', relation: [], guarded: false },
}
const input = {
  nodes: [],
  gaps: [],
  operations: [op, { ...op, order: [0, 0, 0, 0, 0, 1] as const }],
}
test('contradictory target evidence produces nonblocking, independently addressable gaps', async () => {
  const run = await runner({
    dialect: 'postgresql',
    targetVersion: '16',
    rules: { 'probe/broad': 'error' },
  })
  const result = await run([{ ...input, targetVersion: '15', includeObjectKind: true }])
  expect(result.coverage.gaps.map((gap) => gap.objectKind)).toEqual(['table', 'table'])
  expect(result.status).toBe('ok')
  expect(result.diagnostics).toHaveLength(0)
  expect(new Set(result.coverage.gaps.map((g) => g.fingerprint)).size).toBe(2)
})
test('field findings use precise locations without changing operation identity', async () => {
  const check = async (column: number, exceptions: NonNullable<LintConfig['exceptions']> = []) => {
    const field = operationRule(meta, (_, emit) => {
      for (const gap of [false, true]) {
        const source = {
          ...op.anchor.source,
          column: gap ? column + 3 : column,
          localFingerprint: 'same',
        }
        emit({ hazard: 'field', messageId: 'specific', specificity: 1, gap, source })
      }
    })
    const run = await runner({
      plugins: [{ meta: { name: 'probe' }, rules: { field } }],
      rules: { 'probe/field': 'error' },
      exceptions,
    })
    return run([{ ...input, operations: [op] }])
  }
  const result = await check(8)
  expect(result.diagnostics[0]).toMatchObject({ identity: 't', source: { column: 8 } })
  expect(result.coverage.gaps[0]).toMatchObject({ identity: 't', source: { column: 11 } })
  const exceptions = [result.diagnostics[0]!, result.coverage.gaps[0]!].map((item) => ({
    ruleId: item.ruleId,
    reason: 'reviewed field',
    fingerprint: item.fingerprint!,
  }))
  expect((await check(8, exceptions)).suppressed).toBe(2)
  expect((await check(9, exceptions)).suppressed).toBe(0)
})
test('same-named children retain table scope for selectors and exceptions', async () => {
  const batch = await parseSqlLintInput(
    'ALTER TABLE app.t ADD COLUMN t serial, DROP COLUMN t, DROP CONSTRAINT t; DROP TRIGGER t ON app.t; DROP POLICY t ON app.t; DROP TABLE app.t',
    'postgresql',
    op.anchor.source,
  )
  const run = await runner({
    rules: { 'probe/broad': 'warn' },
    overrides: [{ identities: ['app.t.t'], rules: { 'probe/broad': 'error' } }],
    exceptions: [{ ruleId: 'probe/broad', identity: 'app.t', reason: 'table only' }],
  })
  const result = await run([batch])
  expect(result.suppressed).toBe(1)
  expect(result.diagnostics.map((item) => [item.identity, item.severity])).toEqual(
    Array(5).fill(['app.t.t', 'error']),
  )
})
test('rename targets distinguish children from standalone objects', async () => {
  const batch = await parseSqlLintInput(
    [
      'ALTER TABLE app.t RENAME CONSTRAINT t TO other',
      'ALTER TABLE app.t RENAME COLUMN t TO other',
      'ALTER TRIGGER t ON app.t RENAME TO other',
      'ALTER POLICY t ON app.t RENAME TO other',
      'ALTER TYPE app.t RENAME ATTRIBUTE t TO other',
      'ALTER DOMAIN app.t RENAME CONSTRAINT t TO other',
      'ALTER RULE t ON app.t RENAME TO other',
      'ALTER INDEX app.t RENAME TO other',
      'ALTER TABLE app.t RENAME TO other',
    ].join('; '),
    'postgresql',
    op.anchor.source,
  )
  const run = await runner({ rules: { 'probe/broad': 'warn' } })
  expect((await run([batch])).diagnostics.map((item) => item.identity)).toEqual([
    ...Array(7).fill('app.t.t'),
    'app.t',
    'app.t',
  ])
})
test('reused operations retain the inclusion filter of each occurrence', async () => {
  const run = await runner({ rules: { 'probe/broad': 'error' } })
  const excluded = { ...input, includeRule: () => false }
  for (const batches of [
    [input, excluded],
    [excluded, input],
  ]) {
    expect((await run(batches)).diagnostics).toHaveLength(2)
  }
  expect(
    rules.broad.create({ options: [], nodes: [], capabilities: [], report() {}, gap() {} }),
  ).toEqual({})
})
test('strict schemas and engine versions reject malformed configuration', async () => {
  for (const variants of [{ specific: 'fatal' }, { typo: 'warn' }])
    await expect(runner({ rules: { 'probe/detail': ['warn', { variants }] } })).rejects.toThrow(
      'Invalid lint options',
    )
  for (const config of [{ targetVersion: '15' }, { dialect: 'postgresql', targetVersion: '15.x' }])
    await expect(runner(config)).rejects.toThrow('targetVersion')
})
test('resolve severity independently of guidance and suppress before merging', async () => {
  const settings = { rules: { 'probe/broad': 'error', 'probe/detail': 'warn' } } as const
  const run = await runner(settings)
  const result = await run([input])
  expect(result.diagnostics.map((d) => [d.severity, d.message])).toEqual([
    ['error', 'Specific'],
    ['error', 'Specific'],
  ])
  const fingerprint = result.diagnostics[0]!.fingerprint!
  const except = await runner({
    ...settings,
    exceptions: [{ ruleId: 'probe/detail', fingerprint, reason: 'known' }],
  })
  expect((await except([input])).diagnostics.map((d) => d.message)).toEqual(['General', 'Specific'])
  for (const [level, specific] of [
    ['warn', 'off'],
    ['off', 'error'],
  ] as const) {
    const broad = await runner({
      rules: { ...settings.rules, 'probe/detail': [level, { variants: { specific } }] },
    })
    expect((await broad([input])).diagnostics.map((d) => d.message)).toEqual(['General', 'General'])
  }
})
test('disabled operations replay before whole-setting overrides with invocation isolation', async () => {
  const run = await runner({
    rules: { 'probe/detail': 'off' },
    overrides: [
      { kinds: ['table'], rules: { 'probe/detail': ['error', { variants: { specific: 'off' } }] } },
      { kinds: ['table'], rules: { 'probe/detail': 'warn' } },
    ],
  })
  const control = { ...op, anchor: { ...op.anchor, kind: 'control' } }
  const operations: MigrationOperation[] = [
    { ...control, fact: { kind: 'transaction', action: 'begin', chain: false } },
    {
      ...control,
      fact: { kind: 'timeout', local: true, value: 'positive', setting: 'lock_timeout' },
    },
    op,
  ]
  const [a, b] = await Promise.all([run([{ ...input, operations }]), run([input])])
  expect(a.diagnostics.map((d) => d.message)).toEqual(['Other', 'Specific'])
  expect(b.diagnostics.map((d) => d.message)).toEqual(['Specific', 'Specific'])
  expect(a.status).toBe('ok')
})

import { expect, test } from 'bun:test'
import { simulatePriorCatalog } from './historical'
import {
  acceptUpgrade,
  canEnableMigrationSafety,
  createEditor,
  editPolicy,
  editorOutput,
  importPolicy,
  inheritedSetting,
  initialOption,
  inputOption,
  isMigrationSafetyRule,
  matchesRule,
  move,
  replaceOptionItem,
  setOptionField,
  type OptionSchema,
  updateRuleOption,
  updateRuleSeverity,
} from '../../website/src/components/conventions/state'
import { conventionCatalog } from '../../src/conventions'
import { baselineDigest } from '../../src/conventions/manifest'

test('round trips edited rule controls and manual review without dropping hidden rules', () => {
  const rls = 'zenlev/postgres/rls'
  const initial = createEditor()
  const identifier = 'zenlev/naming/identifier'
  const join = 'zenlev/naming/join-table'
  const columns = 'zenlev/columns/required'
  const properties = (id: string) =>
    (conventionCatalog.rules[id]!.schema[0] as OptionSchema).properties!
  const identifierOptions = properties(identifier)
  let identifierSetting = updateRuleOption(
    'warn',
    'format',
    inputOption(identifierOptions.format!, 'camelCase'),
  )
  identifierSetting = updateRuleOption(
    identifierSetting,
    'prefix',
    inputOption(identifierOptions.prefix!, 'p_'),
  )
  identifierSetting = updateRuleOption(
    identifierSetting,
    'maxLength',
    inputOption(identifierOptions.maxLength!, '30'),
  )
  const include = identifierOptions.include!.items!
  identifierSetting = updateRuleOption(
    identifierSetting,
    'include',
    replaceOptionItem([initialOption(include)], 0, inputOption(include, 'schema.*')),
  )

  const joinItem = properties(join).joins!.items!
  let relationship = initialOption(joinItem) as Record<string, unknown>
  for (const [key, value] of Object.entries({
    table: 'membership',
    left: 'member',
    right: 'group',
  })) {
    relationship = setOptionField(relationship, key, inputOption(joinItem.properties![key]!, value))
  }
  const joins = replaceOptionItem([initialOption(joinItem)], 0, relationship)
  const columnItem = properties(columns).columns!.additionalProperties as OptionSchema
  const column = setOptionField(
    initialOption(columnItem) as Record<string, unknown>,
    'nullable',
    inputOption(columnItem.properties!.nullable!, 'false'),
  )
  const rules = {
    [rls]: updateRuleOption('off', 'noBroad', true),
    [identifier]: identifierSetting,
    [join]: updateRuleOption('warn', 'joins', joins),
    [columns]: updateRuleOption('warn', 'columns', setOptionField({}, 'name', column)),
  }
  const edited = editPolicy(initial, {
    rules,
    manual: {
      'custom-review': {
        title: 'Review',
        rationale: 'Why',
        review: 'Inspect the plan',
        status: 'required',
        examples: ['Examples'],
        exceptions: ['Exceptions'],
      },
    },
  })
  expect(matchesRule(edited.policy, rls, { query: 'identifier', filter: 'changed' })).toBe(false)
  expect(matchesRule(edited.policy, rls, { query: 'noBroad', filter: 'disabled' })).toBe(true)
  const output = editorOutput(edited)!
  expect(output.markdown).toContain('Inspect the plan')
  const imported = importPolicy(output.json)
  expect(editorOutput(imported)).toEqual(output)
  const disabled = imported.policy.rules[rls]!
  const warning = updateRuleSeverity(disabled, 'warn')!
  expect(warning).toEqual(['warn', { noBroad: true }])
  expect(updateRuleSeverity(warning, '')).toBeUndefined()

  const changed = editPolicy(imported, { rules: { ...imported.policy.rules, [rls]: warning } })
  expect(importPolicy(editorOutput(changed)!.json).policy.rules[rls]).toEqual(warning)
  expect(rules[rls]).toEqual(['off', { noBroad: true }])
})

test('migration safety category and search include every preset rule even when disabled', () => {
  const ids = Object.keys(conventionCatalog.rules)
  const expected = Object.keys(conventionCatalog.presets['migration-safety']?.rules ?? {}).sort()
  expect(expected).toHaveLength(26)
  expect(ids.filter(isMigrationSafetyRule).sort()).toEqual(expected)
  const { policy } = createEditor()
  for (const query of ['migration safety', 'migration-safety'])
    expect(ids.filter((id) => matchesRule(policy, id, { query, filter: 'all' })).sort()).toEqual(
      expected,
    )
})

test('the migration safety preset requires PostgreSQL even in mixed projects', () => {
  for (const [dialects, expected] of [
    [['mysql'], false],
    [['sqlite'], false],
    [['mysql', 'sqlite'], false],
    [['postgresql'], true],
    [['mysql', 'postgresql'], true],
    [['sqlite', 'postgresql'], true],
    [['mysql', 'sqlite', 'postgresql'], true],
  ] as const) {
    const state = editPolicy(createEditor(), { dialects })
    expect(editorOutput(state)).toBeDefined()
    expect(canEnableMigrationSafety(state.policy)).toBe(expected)
    const enabled = editPolicy(state, { presets: ['recommended', 'migration-safety'] })
    expect(Boolean(editorOutput(enabled))).toBe(expected)
    if (!expected) expect(enabled.error).toContain('requires PostgreSQL')
  }
})

test('round trips nested migration variants and restores inherited severity', () => {
  const id = 'zenlev/postgres/index-concurrency'
  const state = editPolicy(createEditor(), {
    dialects: ['postgresql'],
    presets: ['recommended', 'migration-safety'],
  })
  const inherited = inheritedSetting(state.policy, id)
  expect(inherited).toBe('warn')
  const schema = conventionCatalog.rules[id]!.schema[0] as OptionSchema
  const variants = schema.properties!.variants!
  const { create, drop } = variants.properties!
  const first = setOptionField({}, 'create', inputOption(create!, 'error'))
  const both = setOptionField(first, 'drop', inputOption(drop!, 'off'))
  const setting = updateRuleOption(inherited, 'variants', both)
  const edited = editPolicy(state, { rules: { [id]: setting } })
  const imported = importPolicy(editorOutput(edited)!.json)
  expect(imported.policy.rules[id]).toEqual([
    'warn',
    { variants: { create: 'error', drop: 'off' } },
  ])
  const remaining = setOptionField(both, 'create', inputOption(create!, ''))
  expect(updateRuleOption(setting, 'variants', remaining)).toEqual([
    'warn',
    { variants: { drop: 'off' } },
  ])
  expect(updateRuleOption(setting, 'variants', undefined)).toBe('warn')
})

test('preserves override precedence and standalone inheritance', () => {
  const id = 'zenlev/queries/no-direct-kysely'
  const standalone = editPolicy(createEditor(), { clientMode: 'standalone' })
  expect(inheritedSetting(standalone.policy, id)).toBe('off')
  expect(matchesRule(standalone.policy, id, { query: '', filter: 'disabled' })).toBe(true)
  expect(matchesRule(standalone.policy, id, { query: '', filter: 'not-applicable' })).toBe(true)
  const criterion = { query: '', filter: 'applicable' } as const
  for (const setting of [
    'warn',
    updateRuleOption('warn', 'mode', 'auto'),
    updateRuleOption('warn', 'mode', 'standalone'),
  ] as const) {
    const enabled = editPolicy(standalone, { rules: { [id]: setting } })
    expect(matchesRule(enabled.policy, id, criterion)).toBe(true)
    expect(editorOutput(enabled)).toBeDefined()

    const scoped = editPolicy(standalone, {
      overrides: [{ files: ['src/**'], rules: { [id]: setting } }],
    })
    expect(matchesRule(scoped.policy, id, criterion)).toBe(true)
    expect(editorOutput(scoped)).toBeDefined()
  }
  for (const setting of [
    updateRuleOption('off', 'mode', 'standalone'),
    updateRuleOption('warn', 'mode', 'zenstack'),
  ]) {
    const unavailable = editPolicy(standalone, { rules: { [id]: setting } })
    expect(matchesRule(unavailable.policy, id, criterion)).toBe(false)
  }

  const overrides = [
    { files: ['src/**'], rules: { 'zenlev/queries/no-raw': 'warn' } },
    { files: ['src/reviewed.ts'], rules: { 'zenlev/queries/no-raw': 'off' } },
  ] as const
  const reordered = move(overrides, 1, 0)
  const scoped = editPolicy(standalone, { overrides: reordered })
  const imported = importPolicy(editorOutput(scoped)!.json)
  expect(imported.policy.overrides).toEqual([overrides[1], overrides[0]])
  expect(editorOutput(imported)).toEqual(editorOutput(scoped))
})

test('filters base settings and rule applicability independently', () => {
  const ordinary = 'zenlev/naming/identifier'
  const zenstack = 'zenlev/zenstack/policies'
  const postgres = 'zenlev/postgres/rls'
  const initial = createEditor()
  const standalone = editPolicy(initial, {
    clientMode: 'standalone',
    dialects: ['sqlite'],
    rules: { [ordinary]: 'warn' },
  })
  const matches = (id: string, filter: Parameters<typeof matchesRule>[2]['filter']) =>
    matchesRule(standalone.policy, id, { query: '', filter })
  expect(matches(ordinary, 'enabled')).toBe(true)
  expect(matches(ordinary, 'disabled')).toBe(false)
  expect(matches(ordinary, 'inherited')).toBe(false)
  expect(matches(ordinary, 'applicable')).toBe(true)
  expect(matches(ordinary, 'all')).toBe(true)
  expect(matches(ordinary, 'manual')).toBe(false)
  expect(matches(zenstack, 'disabled')).toBe(true)
  expect(matches(zenstack, 'inherited')).toBe(true)
  expect(matches(zenstack, 'not-applicable')).toBe(true)
  expect(matches(postgres, 'not-applicable')).toBe(true)
  expect(matchesRule(initial.policy, zenstack, { query: '', filter: 'applicable' })).toBe(true)
})

test('rejects unknown fields and incompatible modes', () => {
  const initial = createEditor()
  const unknown = importPolicy(
    JSON.stringify({ ...JSON.parse(editorOutput(initial)!.json), unexpected: true }),
  )
  expect(unknown.error).toContain('unexpected')
  expect(editorOutput(unknown)).toBeUndefined()
  const incompatible = editPolicy(initial, {
    clientMode: 'standalone',
    rules: { 'zenlev/zenstack/policies': 'error' },
  })
  expect(incompatible.error).toContain('requires ZenStack')
  expect(editorOutput(incompatible)).toBeUndefined()
})

test('requires explicit upgrade confirmation before output', () => {
  const initial = JSON.parse(editorOutput(createEditor())!.json)
  using _catalog = simulatePriorCatalog()
  initial.catalogVersion -= 1
  delete initial.baseline.optionDefaults['zenlev/postgres/rls']
  initial.baseline.digest = baselineDigest(initial.baseline)
  const pending = importPolicy(JSON.stringify(initial))
  expect(pending.upgrade?.changes).not.toHaveLength(0)
  expect(editorOutput(pending)).toBeUndefined()
  expect(editorOutput(acceptUpgrade(pending))).toBeDefined()
})

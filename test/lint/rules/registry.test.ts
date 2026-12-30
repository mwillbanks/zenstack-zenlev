import { expect, test } from 'bun:test'
import { join } from 'node:path'
import Schema from 'typebox/schema'
import { builtinPresets, builtinRules, recommendedLintConfig } from '../../../src/lint/rules'
import { inspect, table } from './fixtures'
import { conventionCatalog, resolveSettings } from '../../../src/conventions/catalog'
import { createLintRunner } from '../../../src/lint/runner'
import type { LintRuleSetting } from '../../../src/lint/types'

test('shares runtime validation for presets, severities, and configured option families', async () => {
  const rules = {
    'zenlev/postgres/rls': ['warn', { enabled: true, force: true, explicitWriteCheck: true }],
    'zenlev/zenstack/policies': ['error', { commands: ['post-update'], noBroad: true }],
    'zenlev/naming/constraint': ['error', { templates: { index: '{table}_{columns}' } }],
    'zenlev/queries/no-direct-kysely': ['warn', { mode: 'standalone' }],
  } satisfies Record<string, LintRuleSetting>
  const input = {
    presets: ['access'],
    rules,
    overrides: [
      { files: ['src/**'], rules: { 'zenlev/postgres/rls': 'warn' as const } },
      { files: ['src/**'], rules: { 'zenlev/postgres/rls': 'off' as const } },
    ],
  }
  const settings = resolveSettings(input)
  expect(settings.rules['zenlev/postgres/rls']).toEqual({
    severity: 'warn',
    options: [{ enabled: true, force: true, explicitWriteCheck: true }],
  })
  expect(settings.overrides.map((entry) => entry.rules['zenlev/postgres/rls']?.severity)).toEqual([
    'warn',
    'off',
  ])
  await createLintRunner(input, '.')
  expect(conventionCatalog.severities).toEqual(['off', 'warn', 'error'])
  for (const id of Object.keys(conventionCatalog.rules)) {
    for (const severity of conventionCatalog.severities) {
      const setting: LintRuleSetting =
        id === 'zenlev/naming/join-table' ? [severity, { joins: [] }] : severity
      const config = { presets: [], rules: { [id]: setting } }
      expect(resolveSettings(config).rules[id]?.severity).toBe(severity)
      await createLintRunner(config, '.')
    }
  }
  const invalid = {
    rules: {
      'zenlev/naming/constraint': ['error', { templates: { unknown: '{table}' } }] as const,
    },
  }
  expect(() => resolveSettings(invalid)).toThrow('Invalid lint options')
  await expect(createLintRunner(invalid, '.')).rejects.toThrow('Invalid lint options')
  expect(() => resolveSettings({ overrides: [{ rules: {}, unknown: true } as never] })).toThrow(
    'Unsupported lint override key',
  )
})

test('validates active rule semantics without rejecting disabled settings', async () => {
  const batch = { nodes: [table], gaps: [] }
  const invalidRules = {
    'zenlev/naming/identifier': ['error', { pattern: '[' }],
    'zenlev/naming/join-table': 'error',
  } satisfies Record<string, LintRuleSetting>

  for (const [id, value] of Object.entries(invalidRules)) {
    const config = { presets: [], rules: { [id]: value } }
    expect(() => resolveSettings(config)).toThrow()
    const run = await createLintRunner(config, '.')
    await expect(run([batch])).rejects.toThrow()

    const disabled: LintRuleSetting = value === 'error' ? 'off' : ['off', value[1]]
    const inactive = { presets: [], rules: { [id]: disabled } }
    expect(resolveSettings(inactive).rules[id]?.severity).toBe('off')
    const runInactive = await createLintRunner(inactive, '.')
    expect((await runInactive([batch])).diagnostics).toEqual([])
  }
})

test('uses the last matching override and retains legacy extra selector metadata', async () => {
  const id = 'zenlev/naming/table-case'
  const input = {
    presets: [],
    rules: { [id]: 'error' as const },
    overrides: [
      { files: ['src/**'], rules: { [id]: 'warn' as const } },
      { files: ['src/safe/**'], rules: { [id]: 'off' as const } },
    ],
  }
  const run = await createLintRunner(input, '.')
  const nodes = ['src/safe/table.sql', 'src/other.sql', 'outside.sql'].map((path) => ({
    ...table,
    name: 'MixedCase',
    source: { path, line: 1, column: 1, fingerprint: path },
  }))
  const result = await run([{ nodes, gaps: [] }])
  expect(result.diagnostics.map(({ severity, source }) => [source?.path, severity])).toEqual([
    ['outside.sql', 'error'],
    ['src/other.sql', 'warn'],
  ])

  const legacy = { overrides: [{ files: ['src/**'], rules: {}, label: 'owned' }] }
  expect(() => resolveSettings(legacy)).toThrow('Unsupported lint override key: label')
  await createLintRunner(legacy, '.')
})

test('bundles the pure catalog for browsers without polyfills', async () => {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, '../../../src/conventions/catalog.ts')],
    target: 'browser',
  })
  expect(result.success).toBe(true)
  const code = await result.outputs[0]!.text()
  expect(code).not.toContain('Bun.Glob')
  expect(code).not.toContain('node:crypto')
})

test('browser catalog mirrors all rule metadata and preset precedence', () => {
  expect(Object.keys(conventionCatalog.rules)).toEqual(
    Object.keys(builtinRules).map((id) => 'zenlev/' + id),
  )
  for (const [id, rule] of Object.entries(builtinRules)) {
    const entry = conventionCatalog.rules['zenlev/' + id]!
    expect(entry.description).toBe(rule.meta.description!)
    expect(entry.schema).toEqual(rule.meta.schema!)
  }
  expect(conventionCatalog.presets).toEqual(builtinPresets)
  expect(
    resolveSettings({ rules: { 'zenlev/naming/model-case': 'off' } }).rules[
      'zenlev/naming/model-case'
    ]?.severity,
  ).toBe('off')
})

test('recommended preset exposes nine documented defaults and optional families', () => {
  expect(Object.keys(recommendedLintConfig.rules!)).toHaveLength(9)
  expect(Object.values(recommendedLintConfig.rules!)).toEqual(Array(9).fill('error'))
  expect(builtinPresets.recommended).toBe(recommendedLintConfig)
  expect(Object.keys(builtinPresets)).toEqual([
    'recommended',
    'naming',
    'objects',
    'access',
    'migration-safety',
  ])
  expect(Object.keys(builtinRules)).toHaveLength(50)
})

test('documents every built-in rule once and lists every page in navigation', async () => {
  const root = join(import.meta.dir, '../../../website/content/docs/reference')
  const directory = join(root, 'rules')
  const pages = Array.from(new Bun.Glob('*.mdx').scanSync(directory)).sort()
  const navigation = (await Bun.file(join(directory, 'meta.json')).json()).pages as string[]
  expect(navigation.map((slug) => slug + '.mdx').sort()).toEqual(pages)

  const overview = await Bun.file(join(root, 'lint-rules.mdx')).text()
  expect(overview).toContain('<RuleDirectory />')
  const { ruleDirectory } = await import('../../../website/src/lib/rule-directory')
  expect(ruleDirectory.map(({ slug }) => slug + '.mdx').sort()).toEqual(pages)
  const rules = await Promise.all(
    pages.map(async (page) => {
      const content = await Bun.file(join(directory, page)).text()
      expect(content).toContain('## Parameters')
      expect(content).toContain('## Example')
      const entry = ruleDirectory.find(({ slug }) => slug + '.mdx' === page)
      expect(content).toContain("'" + entry!.id + "':")
      return /^\s*'zenlev\/([^']+)':/m.exec(content)?.[1]
    }),
  )
  expect(rules.sort()).toEqual(Object.keys(builtinRules).sort())
})

test('rule creators reject malformed option primitives and nested mappings', () => {
  expect(() => inspect('naming/table-case', [], null)).toThrow('object')
  expect(() => inspect('naming/table-case', [], [])).toThrow('object')
  expect(() => inspect('naming/table-case', [table], { kinds: 'table' })).toThrow('strings')
  expect(() => inspect('naming/table-case', [table], { format: 1 })).toThrow('strings')
  expect(() => inspect('naming/table-number', [table], { irregular: [] })).toThrow('objects')
})

test('built-in option schemas reject typos and malformed structures before scanning', () => {
  for (const [name, rule] of Object.entries(builtinRules)) {
    const validate = Schema.Compile({
      type: 'array',
      items: rule.meta.schema,
      additionalItems: false,
    })
    expect(validate.Check([]), name).toBe(true)
    expect(validate.Check([{ unknownOption: true }]), name).toBe(false)
  }
  const cases: [string, unknown][] = [
    ['naming/table-case', { format: 'mixed' }],
    ['naming/table-number', { irregular: { person: 3 } }],
    ['naming/join-table', { joins: [{ table: 'app.*', left: 'a' }] }],
    ['naming/constraint', { templates: { mystery: 'x' } }],
    ['columns/required', { columns: { created_at: { nullable: 'no' } } }],
    ['objects/security', { security: 'owner' }],
    ['postgres/rls', { commands: ['merge'] }],
    ['zenstack/policies', { commands: ['insert'] }],
  ]
  for (const [name, config] of cases) {
    expect(
      Schema.Compile({ type: 'array', items: builtinRules[name]!.meta.schema }).Check([config]),
    ).toBe(false)
  }
})

import Schema from 'typebox/schema'
import { identifierPattern, relationshipJoins, ruleDefinitions } from '../lint/rules/definitions'
import type {
  LintConfig,
  LintNode,
  LintOverride,
  LintRuleSetting,
  LintRuleSettings,
  LintSeverity,
} from '../lint/types'

export const recommendedLintConfig: LintConfig = {
  rules: {
    'zenlev/naming/model-case': 'error',
    'zenlev/naming/field-case': 'error',
    'zenlev/naming/table-case': 'error',
    'zenlev/naming/column-case': 'error',
    'zenlev/keys/primary-name': 'error',
    'zenlev/keys/no-sequential': 'error',
    'zenlev/queries/allowed-types': 'error',
    'zenlev/queries/no-direct-kysely': 'error',
    'zenlev/queries/no-raw': 'error',
  },
}

export const builtinPresets: Readonly<Record<string, LintConfig>> = {
  recommended: recommendedLintConfig,
  naming: {
    rules: {
      'zenlev/naming/identifier': ['error', { format: 'snake_case' }],
      'zenlev/naming/table-number': ['error', { form: 'plural' }],
      'zenlev/naming/foreign-key': 'error',
    },
  },
  objects: {
    rules: {
      'zenlev/objects/restricted': [
        'error',
        {
          kinds: [
            'function',
            'procedure',
            'view',
            'materialized-view',
            'trigger',
            'event-trigger',
            'event',
            'sequence',
            'anonymous-block',
          ],
        },
      ],
    },
  },
  access: {
    rules: {
      'zenlev/postgres/rls': ['error', { enabled: true, explicitWriteCheck: true, noBroad: true }],
      'zenlev/zenstack/policies': ['error', { noBroad: true }],
    },
  },
  'migration-safety': {
    rules: {
      'zenlev/postgres/transaction-scope': 'error',
      'zenlev/postgres/index-concurrency': 'warn',
      'zenlev/postgres/lock-budget': 'warn',
      'zenlev/postgres/statement-budget': 'warn',
      'zenlev/postgres/transaction-balance': 'warn',
      'zenlev/postgres/partition-concurrency': 'warn',
      'zenlev/postgres/maintenance-lock': 'warn',
      'zenlev/postgres/column-rewrite': 'warn',
      'zenlev/postgres/constraint-scan': 'warn',
      'zenlev/columns/required-addition': 'warn',
      'zenlev/postgres/unique-build': 'warn',
      'zenlev/postgres/domain-validation': 'warn',
      'zenlev/constraints/write-tightening': 'warn',
      'zenlev/constraints/foreign-key-removal': 'warn',
      'zenlev/objects/operation-policy': 'off',
      'zenlev/postgres/access-change': 'off',
      'zenlev/postgres/option-change': 'off',
      'zenlev/columns/type-preference': 'warn',
      'zenlev/postgres/identity-generation': 'warn',
      'zenlev/sql/retry-safety': 'warn',
      'zenlev/postgres/enum-position': 'warn',
      'zenlev/sql/authored-qualification': 'warn',
      'zenlev/sql/identifier-limit': 'warn',
      'zenlev/sql/invalid-syntax': 'error',
      'zenlev/sql/invalid-reference': 'error',
      'zenlev/sql/repeated-assignment': 'error',
    },
  },
}

const severities: readonly LintSeverity[] = ['off', 'warn', 'error']
export const lintOrigins: readonly LintNode['origin'][] = [
  'zmodel',
  'sql',
  'migration',
  'catalog',
  'application',
]
export const selectorKeys = ['files', 'kinds', 'origins', 'dialects', 'identities'] as const

export const conventionCatalog = {
  version: 1,
  rules: Object.fromEntries(
    Object.entries(ruleDefinitions).map(([id, rule]) => ['zenlev/' + id, rule]),
  ),
  presets: builtinPresets,
  severities,
} as const

export type PolicySettings = Pick<LintConfig, 'presets' | 'rules' | 'overrides'>

export interface RuleSetting {
  readonly severity: LintSeverity
  readonly options: readonly unknown[]
}

type DecodedRules = Readonly<Record<string, RuleSetting>>
type ResolvedOverride = Omit<LintOverride, 'rules'> & { readonly rules: DecodedRules }

export interface ResolvedSettings {
  readonly rules: DecodedRules
  readonly overrides: readonly ResolvedOverride[]
}

export function lintRecord(value: unknown, label: string): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError(label + ' must be an object')
}

export function lintStrings(values: unknown, label: string): void {
  if (!Array.isArray(values) || values.some((value) => typeof value !== 'string' || !value.trim()))
    throw new TypeError(label + ' must contain nonempty strings')
}

function isSeverity(level: unknown): level is LintSeverity {
  return severities.some((severity) => level === severity)
}

export function createRuleDecoder(schemaFor: (id: string) => readonly object[]) {
  const validators = new Map<string, ReturnType<typeof Schema.Compile>>()
  return (id: string, value: LintRuleSetting): RuleSetting => {
    const schema = schemaFor(id)
    const [level, ...options] =
      typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
    if (!isSeverity(level)) throw new TypeError('Invalid severity for ' + id)
    if (!Array.isArray(schema)) throw new TypeError('Invalid lint option schema for ' + id)
    if (options.length > schema.length) throw new TypeError('Invalid lint options for ' + id)
    if (options.length) {
      let validator = validators.get(id)
      if (!validator) {
        validator = Schema.Compile({ type: 'array', items: schema, additionalItems: false })
        validators.set(id, validator)
      }
      const [valid, errors] = validator.Errors(options)
      if (!valid)
        throw new TypeError(
          'Invalid lint options for ' +
            id +
            ': ' +
            errors.map(({ instancePath, message }) => instancePath + ' ' + message).join(', '),
        )
    }
    return { severity: level, options }
  }
}

export function inheritedRules(config: PolicySettings): LintRuleSettings {
  const defaults: Record<string, LintRuleSetting> = Object.create(null)
  for (const name of config.presets ?? ['recommended']) {
    if (!Object.hasOwn(builtinPresets, name)) throw new TypeError('Unknown lint preset: ' + name)
    Object.assign(defaults, builtinPresets[name]!.rules)
  }
  return Object.assign(defaults, config.rules)
}

export function validateSelector(entry: Omit<LintOverride, 'rules'>): void {
  for (const key of selectorKeys)
    if (entry[key] !== undefined) lintStrings(entry[key], 'lint override ' + key)
  if (entry.origins?.some((origin) => !lintOrigins.includes(origin)))
    throw new TypeError('Invalid lint override origin')
}

export function selectRuleSetting<T extends { readonly setting: RuleSetting }>(
  base: RuleSetting,
  overrides: readonly T[],
  matches: (entry: T) => boolean,
): RuleSetting {
  let setting = base
  for (const entry of overrides) if (matches(entry)) setting = entry.setting
  return setting
}

export function resolveSettings(input: PolicySettings): ResolvedSettings {
  lintRecord(input, 'lint')
  if (input.presets !== undefined) lintStrings(input.presets, 'lint.presets')
  if (input.rules !== undefined) lintRecord(input.rules, 'lint.rules')
  if (input.overrides !== undefined && !Array.isArray(input.overrides))
    throw new TypeError('lint overrides must be an array')
  const decodeSetting = createRuleDecoder((id) => {
    if (!Object.hasOwn(conventionCatalog.rules, id)) throw new TypeError('Unknown lint rule: ' + id)
    return conventionCatalog.rules[id]!.schema
  })
  const decode = (id: string, value: LintRuleSetting): RuleSetting => {
    const setting = decodeSetting(id, value)
    if (setting.severity !== 'off') {
      const options = setting.options[0] as Readonly<Record<string, unknown>> | undefined
      if (id === 'zenlev/naming/identifier')
        identifierPattern(options?.pattern as string | undefined)
      if (id === 'zenlev/naming/join-table') relationshipJoins(options?.joins)
    }
    return setting
  }
  const decodeRules = (rules: LintRuleSettings): DecodedRules =>
    Object.fromEntries(Object.entries(rules).map(([id, value]) => [id, decode(id, value)]))
  return {
    rules: decodeRules(inheritedRules(input)),
    overrides:
      input.overrides?.map((entry) => {
        lintRecord(entry, 'lint override')
        lintRecord(entry.rules, 'lint override rules')
        // Portable policies reject unknown keys. Legacy runtime configs ignore them.
        for (const key of Object.keys(entry))
          if (key !== 'rules' && !selectorKeys.some((selector) => key === selector))
            throw new TypeError('Unsupported lint override key: ' + key)
        validateSelector(entry)
        return { ...entry, rules: decodeRules(entry.rules) }
      }) ?? [],
  }
}

import {
  conventionCatalog,
  createManifest,
  parseManifest,
  previewUpgrade,
  renderConventions,
} from '../../../../src/conventions'
import {
  canonicalJson,
  getManifestPolicy,
  ManifestError,
  type ManifestPolicy,
} from '../../../../src/conventions/manifest'
import type { LintRuleSetting, LintSeverity } from '../../../../src/lint/types'

export interface OptionSchema {
  type?: string
  enum?: readonly string[]
  default?: unknown
  minimum?: number
  items?: OptionSchema
  properties?: Readonly<Record<string, OptionSchema>>
  required?: readonly string[]
  additionalProperties?: OptionSchema | boolean
}

export function initialOption(schema: OptionSchema): unknown {
  if (schema.enum) return schema.enum[0]
  if (schema.type === 'boolean') return false
  if (schema.type === 'integer') return schema.minimum ?? 0
  if (schema.type === 'array') return []
  if (schema.type === 'object')
    return Object.fromEntries(
      (schema.required ?? []).map((key) => [key, initialOption(schema.properties![key]!)]),
    )
  return ''
}

export function inputOption(schema: OptionSchema, value: string): unknown {
  if (schema.enum || schema.type === 'boolean')
    return value === '' ? undefined : schema.type === 'boolean' ? value === 'true' : value
  if (schema.type === 'integer') return value ? Number(value) : undefined
  return value
}

export function setOptionField(values: Record<string, unknown>, key: string, value: unknown) {
  const next = { ...values, [key]: value }
  if (value === undefined) delete next[key]
  return next
}

export function replaceOptionItem(values: readonly unknown[], index: number, value: unknown) {
  return values.map((current, offset) => (index === offset ? value : current))
}

export function move<T>(values: readonly T[], from: number, to: number): T[] {
  const ordered = [...values]
  const [value] = ordered.splice(from, 1)
  ordered.splice(to, 0, value!)
  return ordered
}

export interface EditorState {
  policy: ManifestPolicy
  error?: string
  upgrade?: ReturnType<typeof previewUpgrade>
}

function policyOf({
  schemaVersion: _,
  catalogVersion: __,
  baseline: ___,
  ...policy
}: ReturnType<typeof createManifest>): ManifestPolicy {
  return policy
}

export function createEditor(): EditorState {
  return { policy: policyOf(createManifest()) }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Invalid conventions manifest'
}

export function editPolicy(state: EditorState, changes: Partial<ManifestPolicy>): EditorState {
  const policy = { ...state.policy, ...changes }
  try {
    createManifest(policy)
    return { policy }
  } catch (error) {
    return { policy, error: message(error) }
  }
}

export function importPolicy(json: string, fallback = createEditor()): EditorState {
  try {
    const input: unknown = JSON.parse(json)
    try {
      return { policy: policyOf(parseManifest(input)) }
    } catch (error) {
      if (!(error instanceof ManifestError) || error.path !== '/catalogVersion') throw error
      return { policy: fallback.policy, upgrade: previewUpgrade(input) }
    }
  } catch (error) {
    return { policy: fallback.policy, error: message(error) }
  }
}

export function acceptUpgrade(state: EditorState): EditorState {
  return state.upgrade?.manifest ? { policy: policyOf(state.upgrade.manifest) } : state
}

export function editorOutput(state: EditorState) {
  if (state.error || state.upgrade) return undefined
  const manifest = createManifest(state.policy)
  return {
    ...renderConventions(manifest),
    json: JSON.stringify(JSON.parse(canonicalJson(manifest)), null, 2) + '\n',
  }
}

export function severityOf(setting: LintRuleSetting): LintSeverity {
  return typeof setting === 'string' ? setting : setting[0]
}

export function optionsOf(setting: LintRuleSetting): Record<string, unknown> {
  return typeof setting === 'string'
    ? {}
    : ((setting[1] as Record<string, unknown> | undefined) ?? {})
}

export function buildSetting(
  severity: LintSeverity,
  options: Record<string, unknown>,
): LintRuleSetting {
  return Object.keys(options).length ? [severity, options] : severity
}

export function updateRuleSeverity(setting: LintRuleSetting, severity: LintSeverity | '') {
  return severity ? buildSetting(severity, optionsOf(setting)) : undefined
}

export function updateRuleOption(
  setting: LintRuleSetting,
  key: string,
  value: unknown,
): LintRuleSetting {
  const options = { ...optionsOf(setting), [key]: value }
  if (value === undefined) delete options[key]
  return buildSetting(severityOf(setting), options)
}

export function inheritedSetting(policy: ManifestPolicy, id: string): LintRuleSetting {
  return getManifestPolicy({ ...policy, rules: {} }).rules[id] ?? 'off'
}

export function applicable(policy: ManifestPolicy, id: string): boolean {
  if (id.startsWith('zenlev/postgres/')) return policy.dialects.includes('postgresql')
  if (id === 'zenlev/queries/no-direct-kysely' && policy.clientMode === 'standalone') {
    const settings = [policy.rules[id], ...policy.overrides.map((override) => override.rules[id])]
    return settings.some(
      (setting) =>
        setting !== undefined &&
        severityOf(setting) !== 'off' &&
        optionsOf(setting).mode !== 'zenstack',
    )
  }
  if (id.startsWith('zenlev/zenstack/') || /\/(model-case|field-case)$/.test(id))
    return policy.clientMode === 'zenstack'
  return true
}

export type RuleFilter =
  | 'all'
  | 'enabled'
  | 'inherited'
  | 'changed'
  | 'disabled'
  | 'manual'
  | 'applicable'
  | 'not-applicable'

export function canEnableMigrationSafety(policy: ManifestPolicy): boolean {
  return policy.dialects.includes('postgresql')
}

export function isMigrationSafetyRule(id: string): boolean {
  return Object.hasOwn(conventionCatalog.presets['migration-safety']?.rules ?? {}, id)
}

export function matchesRule(
  policy: ManifestPolicy,
  id: string,
  criteria: { query: string; filter: RuleFilter },
): boolean {
  const rule = conventionCatalog.rules[id]
  if (!rule || criteria.filter === 'manual') return false
  const searchable = [
    id,
    isMigrationSafetyRule(id) ? 'migration-safety migration safety' : '',
    rule.description,
    ...rule.targets,
    ...rule.evidence,
    JSON.stringify(rule.schema),
  ]
    .join(' ')
    .toLowerCase()
  if (!searchable.includes(criteria.query.trim().toLowerCase())) return false
  const explicit = Object.hasOwn(policy.rules, id)
  const changed =
    explicit ||
    Object.hasOwn(policy.annotations, id) ||
    policy.overrides.some((override) => Object.hasOwn(override.rules, id))
  const enabled = severityOf(policy.rules[id] ?? inheritedSetting(policy, id)) !== 'off'
  switch (criteria.filter) {
    case 'all':
      return true
    case 'enabled':
      return enabled
    case 'disabled':
      return !enabled
    case 'changed':
      return changed
    case 'inherited':
      return !explicit
    case 'applicable':
      return applicable(policy, id)
    case 'not-applicable':
      return !applicable(policy, id)
  }
}

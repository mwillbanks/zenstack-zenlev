import Schema from 'typebox/schema'
import type { LintOverride, LintRuleSettings } from '../lint/types'
import { conventionCatalog, inheritedRules, resolveSettings } from './catalog'
import { clientModes, conventionDialects, historicalManifestSchema, manifestSchema } from './schema'

export interface ConventionAnnotation {
  readonly rationale?: string
  readonly review?: string
  readonly examples?: readonly string[]
  readonly exceptions?: readonly string[]
}

export interface ManualConvention extends ConventionAnnotation {
  readonly title: string
  readonly rationale: string
  readonly review: string
  readonly status: 'required' | 'advisory'
}

export interface NestedOptionDefault {
  readonly index: number
  readonly path: readonly string[]
  readonly value: unknown
}

export interface CatalogBaseline {
  readonly rules: LintRuleSettings
  readonly optionDefaults: Readonly<Record<string, readonly unknown[]>>
  readonly nestedOptionDefaults?: Readonly<Record<string, readonly NestedOptionDefault[]>>
  readonly digest: string
}

export interface ManifestV1 {
  readonly schemaVersion: 1
  readonly catalogVersion: number
  readonly baseline: CatalogBaseline
  readonly clientMode: (typeof clientModes)[number]
  readonly dialects: readonly (typeof conventionDialects)[number][]
  readonly sourceGlobs: readonly string[]
  readonly presets: readonly string[]
  readonly rules: LintRuleSettings
  readonly overrides: readonly LintOverride[]
  readonly annotations: Readonly<Record<string, ConventionAnnotation>>
  readonly manual: Readonly<Record<string, ManualConvention>>
}

export type ManifestPolicy = Omit<ManifestV1, 'schemaVersion' | 'catalogVersion' | 'baseline'>

export class ManifestError extends TypeError {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(path + ': ' + message)
  }
}

const historicalValidator = Schema.Compile(historicalManifestSchema)
const currentValidator = Schema.Compile(manifestSchema)
const directKysely = 'zenlev/queries/no-direct-kysely'

export function pointer(key: string): string {
  return key.replaceAll('~', '~0').replaceAll('/', '~1')
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(
      Object.entries(item).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    )
  })
}

// FNV-1a detects accidental baseline edits. It does not authenticate authorship.
export function baselineDigest({
  rules,
  optionDefaults,
  nestedOptionDefaults,
}: Omit<CatalogBaseline, 'digest'>): string {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(
    canonicalJson({ rules, optionDefaults, nestedOptionDefaults }),
  )) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  }
  return 'fnv1a64:' + hash.toString(16).padStart(16, '0')
}

function getInheritedPolicy(policy: Pick<ManifestPolicy, 'presets' | 'clientMode'>) {
  const rules = { ...inheritedRules({ presets: policy.presets }) }
  if (policy.clientMode === 'standalone') delete rules[directKysely]
  return rules
}

export function getManifestPolicy(policy: ManifestPolicy) {
  return {
    presets: [],
    rules: { ...getInheritedPolicy(policy), ...policy.rules },
    overrides: policy.overrides,
  }
}

interface OptionSchema {
  readonly default?: unknown
  readonly properties?: Readonly<Record<string, OptionSchema>>
  readonly items?: OptionSchema
}

function collectNestedDefaults(
  schema: OptionSchema,
  index: number,
  path: readonly string[],
): NestedOptionDefault[] {
  const defaults: NestedOptionDefault[] = []
  if (path.length > 1 && schema.default !== undefined)
    defaults.push({ index, path, value: schema.default })
  for (const [key, property] of Object.entries(schema.properties ?? {}))
    defaults.push(...collectNestedDefaults(property, index, [...path, key]))
  if (schema.items) defaults.push(...collectNestedDefaults(schema.items, index, [...path, '[]']))
  return defaults
}

export function createCatalogBaseline(
  policy: Pick<ManifestPolicy, 'presets' | 'clientMode'>,
): CatalogBaseline {
  const rules = getInheritedPolicy(policy)
  const optionDefaults = Object.fromEntries(
    Object.entries(conventionCatalog.rules).map(([id, rule]) => [
      id,
      rule.schema.flatMap((item) => {
        const schema = item as OptionSchema
        if (schema.default !== undefined) return [schema.default]
        const defaults = Object.fromEntries(
          Object.entries(schema.properties ?? {})
            .filter(([, property]) => property.default !== undefined)
            .map(([key, property]) => [key, property.default]),
        )
        return Object.keys(defaults).length ? [defaults] : []
      }),
    ]),
  )
  const nestedOptionDefaults = Object.fromEntries(
    Object.entries(conventionCatalog.rules).flatMap(([id, rule]) => {
      const defaults = rule.schema.flatMap((schema, index) =>
        collectNestedDefaults(schema, index, []),
      )
      return defaults.length ? [[id, defaults]] : []
    }),
  )
  const evidence = { rules, optionDefaults, nestedOptionDefaults }
  return { ...evidence, digest: baselineDigest(evidence) }
}

function validate(validator: typeof historicalValidator, input: unknown): void {
  const [valid, errors] = validator.Errors(input)
  if (valid) return
  const error = [...errors].sort(
    (left, right) => right.instancePath.length - left.instancePath.length,
  )[0]
  throw new ManifestError(error?.instancePath || '/', error?.message ?? 'Invalid manifest')
}

export function readHistoricalManifest(input: unknown): ManifestV1 {
  if (typeof input === 'object' && input !== null) {
    if ('schemaVersion' in input && input.schemaVersion !== 1)
      throw new ManifestError(
        '/schemaVersion',
        'Unsupported schema version. Use a version 1 exporter.',
      )
    if (!('baseline' in input) || input.baseline == null)
      throw new ManifestError(
        '/baseline',
        'Missing baseline. Restore the exported baseline before upgrading.',
      )
  }
  validate(historicalValidator, input)
  const manifest = input as ManifestV1
  if (manifest.baseline.digest !== baselineDigest(manifest.baseline))
    throw new ManifestError(
      '/baseline/digest',
      'Baseline digest does not match. Restore the exported baseline.',
    )
  return manifest
}

function checkRules(settings: LintRuleSettings, path: string, manifest: ManifestV1): void {
  for (const [id, value] of Object.entries(settings)) {
    const field = path + '/' + pointer(id)
    const severity = typeof value === 'string' ? value : value[0]
    const options =
      typeof value === 'string' ? undefined : (value[1] as Record<string, unknown> | undefined)
    if (severity !== 'off') {
      if (
        id === directKysely &&
        options?.mode === 'zenstack' &&
        manifest.clientMode === 'standalone'
      )
        throw new ManifestError(
          field + '/1/mode',
          'ZenStack mode is incompatible with standalone Kysely',
        )
      if (id === 'zenlev/zenstack/policies' && manifest.clientMode === 'standalone')
        throw new ManifestError(field, 'This rule requires ZenStack')
      if (id.startsWith('zenlev/postgres/') && !manifest.dialects.includes('postgresql'))
        throw new ManifestError(field, 'This rule requires PostgreSQL')
    }
    try {
      resolveSettings({ presets: [], rules: { [id]: value } })
    } catch (cause) {
      const option =
        id === 'zenlev/naming/identifier'
          ? '/1/pattern'
          : id === 'zenlev/naming/join-table'
            ? '/1/joins'
            : ''
      throw new ManifestError(
        field + option,
        cause instanceof Error ? cause.message : 'Invalid rule setting',
      )
    }
  }
}

export function parseManifest(input: unknown): ManifestV1 {
  const manifest = readHistoricalManifest(input)
  if (manifest.catalogVersion !== conventionCatalog.version)
    throw new ManifestError(
      '/catalogVersion',
      'Catalog differs. Preview an upgrade before regenerating.',
    )
  validate(currentValidator, manifest)
  if (canonicalJson(manifest.baseline) !== canonicalJson(createCatalogBaseline(manifest)))
    throw new ManifestError(
      '/baseline',
      'Baseline does not match this catalog and policy. Restore or recreate the baseline.',
    )

  checkRules(getManifestPolicy(manifest).rules, '/rules', manifest)
  for (const [index, entry] of manifest.overrides.entries()) {
    const path = '/overrides/' + index
    if (entry.dialects?.some((dialect) => !manifest.dialects.some((active) => active === dialect)))
      throw new ManifestError(
        path + '/dialects',
        'Override dialect must be selected in the manifest',
      )
    checkRules(entry.rules, path + '/rules', manifest)
  }
  return structuredClone(manifest)
}

export function createManifest(seed: Partial<ManifestPolicy> = {}): ManifestV1 {
  const policy: ManifestPolicy = {
    clientMode: 'zenstack',
    dialects: ['postgresql'],
    sourceGlobs: [],
    presets: ['recommended'],
    rules: {},
    overrides: [],
    annotations: {},
    manual: {},
    ...seed,
  }
  for (const [index, preset] of policy.presets.entries()) {
    if (!Object.hasOwn(conventionCatalog.presets, preset))
      throw new ManifestError('/presets/' + index, 'Unknown current catalog preset')
  }
  return parseManifest({
    ...policy,
    schemaVersion: 1,
    catalogVersion: conventionCatalog.version,
    baseline: createCatalogBaseline(policy),
  })
}

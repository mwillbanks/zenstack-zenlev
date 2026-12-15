import { conventionCatalog } from './catalog'
import {
  canonicalJson,
  createManifest,
  createCatalogBaseline,
  ManifestError,
  parseManifest,
  pointer,
  readHistoricalManifest,
  type CatalogBaseline,
  type ManifestV1,
  type NestedOptionDefault,
} from './manifest'
import type { LintRuleSetting } from '../lint/types'

export interface CatalogRuleState {
  readonly inherited: LintRuleSetting
  readonly optionDefaults: readonly unknown[]
  readonly effective: LintRuleSetting
  readonly nestedOptionDefaults?: readonly NestedOptionDefault[]
}

export interface UpgradeChange {
  readonly id: string
  readonly kind: 'added' | 'removed' | 'changed'
  readonly before?: CatalogRuleState
  readonly after?: CatalogRuleState
}

export interface UpgradePreview {
  readonly fromCatalogVersion: number
  readonly toCatalogVersion: number
  readonly changes: readonly UpgradeChange[]
  readonly blockers: readonly { path: string; message: string }[]
  readonly manifest?: ManifestV1
}

function applyNestedDefault(value: unknown, path: readonly string[], fallback: unknown): void {
  const [key, ...rest] = path
  if (key === undefined || value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    if (key === '[]') for (const item of value) applyNestedDefault(item, rest, fallback)
    return
  }
  const target = value as Record<string, unknown>
  if (rest.length)
    applyNestedDefault(Object.hasOwn(target, key) ? target[key] : undefined, rest, fallback)
  else if (!Object.hasOwn(target, key))
    Object.defineProperty(target, key, {
      value: fallback,
      enumerable: true,
    })
}

function state(
  baseline: CatalogBaseline,
  id: string,
  explicit?: LintRuleSetting,
): CatalogRuleState | undefined {
  if (!Object.hasOwn(baseline.optionDefaults, id) && !Object.hasOwn(baseline.rules, id)) return
  const inherited = baseline.rules[id] ?? 'off'
  const optionDefaults = baseline.optionDefaults[id] ?? []
  const selected = explicit ?? inherited
  const [severity, ...options] = typeof selected === 'string' ? [selected] : selected
  const mergedOptions = optionDefaults
    .map((value, index) => {
      const option = options[index]
      if (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        typeof option === 'object' &&
        option !== null &&
        !Array.isArray(option)
      )
        return { ...value, ...option }
      return option ?? value
    })
    .concat(options.slice(optionDefaults.length))
  const nestedOptionDefaults = Object.hasOwn(baseline.nestedOptionDefaults ?? {}, id)
    ? baseline.nestedOptionDefaults?.[id]
    : undefined
  const effectiveOptions = structuredClone(mergedOptions)
  for (const entry of nestedOptionDefaults ?? [])
    applyNestedDefault(effectiveOptions[entry.index], entry.path, entry.value)
  return {
    ...(nestedOptionDefaults && { nestedOptionDefaults }),
    inherited,
    optionDefaults,
    effective:
      effectiveOptions.length && severity !== 'off' ? [severity, ...effectiveOptions] : severity,
  }
}

export function previewUpgrade(input: unknown): UpgradePreview {
  const previous = readHistoricalManifest(input)
  if (previous.catalogVersion > conventionCatalog.version) {
    return {
      fromCatalogVersion: previous.catalogVersion,
      toCatalogVersion: conventionCatalog.version,
      changes: [],
      blockers: [
        {
          path: '/catalogVersion',
          message: 'This manifest requires a newer Zenlev catalog. Update Zenlev before upgrading.',
        },
      ],
    }
  }
  const blockers: { path: string; message: string }[] = []
  const checkIds = (choices: object, path: string) => {
    for (const id of Object.keys(choices))
      if (!Object.hasOwn(conventionCatalog.rules, id))
        blockers.push({
          path: path + '/' + pointer(id),
          message: 'Map or remove the unsupported rule explicitly.',
        })
  }
  previous.presets.forEach((preset, index) => {
    if (!Object.hasOwn(conventionCatalog.presets, preset))
      blockers.push({
        path: '/presets/' + index,
        message: 'Map or remove the unsupported preset explicitly.',
      })
  })
  checkIds(previous.rules, '/rules')
  checkIds(previous.annotations, '/annotations')
  previous.overrides.forEach(({ rules }, index) =>
    checkIds(rules, '/overrides/' + index + '/rules'),
  )

  const { schemaVersion: _schemaVersion, catalogVersion, baseline, ...policy } = previous
  const current = catalogVersion === conventionCatalog.version ? parseManifest(previous) : undefined
  let manifest = current
  if (!manifest && !blockers.length) {
    try {
      manifest = createManifest(policy)
    } catch (cause) {
      if (!(cause instanceof ManifestError)) throw cause
      blockers.push({ path: cause.path, message: cause.message })
    }
  }

  const comparisonPolicy = {
    clientMode: policy.clientMode,
    presets: policy.presets.filter((preset) => Object.hasOwn(conventionCatalog.presets, preset)),
  }
  // Comparison does not validate or adopt explicit decisions from the old catalog.
  const next = manifest?.baseline ?? createCatalogBaseline(comparisonPolicy)
  const ids = new Set([
    ...Object.keys(baseline.rules),
    ...Object.keys(baseline.optionDefaults),
    ...Object.keys(next.rules),
    ...Object.keys(next.optionDefaults),
  ])
  const changes: UpgradeChange[] = []
  for (const id of [...ids].sort()) {
    const before = state(baseline, id, policy.rules[id])
    const after = state(next, id, policy.rules[id])
    if (canonicalJson(before) === canonicalJson(after)) continue
    changes.push({
      id,
      kind: before === undefined ? 'added' : after === undefined ? 'removed' : 'changed',
      ...(before && { before }),
      ...(after && { after }),
    })
  }
  return {
    fromCatalogVersion: catalogVersion,
    toCatalogVersion: conventionCatalog.version,
    changes,
    blockers,
    ...(manifest && { manifest }),
  }
}

import type { LintConfig, LintSeverity } from '../lint/types'
import { conventionCatalog, resolveSettings, selectorKeys, type RuleSetting } from './catalog'
import {
  canonicalJson,
  getManifestPolicy,
  type ConventionAnnotation,
  type ManifestV1,
} from './manifest'
import { markdownExample, markdownLiteral, markdownText } from './markdown'

export const markdownOwnership =
  '<!-- Generated from the Zenlev conventions manifest. Do not edit. -->\n'
export const typescriptOwnership =
  '// Generated from the Zenlev conventions manifest. Do not edit.\n'

export const integrationSnippet = `import { lint } from './zenlev.lint'

// In your existing defineConfig call, keep the other project options:
lint: {
  ...projectLintSettings,
  ...lint,
  presets: [...(projectLintSettings.presets ?? []), ...lint.presets],
  rules: { ...projectLintSettings.rules, ...lint.rules },
  overrides: [...(projectLintSettings.overrides ?? []), ...lint.overrides],
  source: [...new Set([...(projectLintSettings.source ?? []), ...lint.source])],
},`

const lintLabels: Record<LintSeverity, string> = {
  error: 'Lint — error',
  warn: 'Lint — warning',
  off: 'Disabled',
}

const manualLabels = {
  required: 'Manual review — required',
  advisory: 'Manual review — advisory',
} as const

function orderedKeys(record: object): string[] {
  return Object.keys(record).sort()
}

function settingText(setting: RuleSetting | undefined): string {
  if (!setting) return 'Disabled'
  const label = lintLabels[setting.severity]
  return setting.options.length === 0
    ? label
    : label + ' · ' + markdownLiteral(canonicalJson(setting.options))
}

function annotationLines(annotation: ConventionAnnotation): string[] {
  const lines: string[] = []
  if (annotation.rationale) lines.push('**Rationale:** ' + markdownText(annotation.rationale), '')
  if (annotation.examples?.length) {
    lines.push('**Examples**', '')
    for (const example of annotation.examples) lines.push(markdownExample(example), '')
  }
  if (annotation.exceptions?.length) {
    lines.push('**Documentary exceptions — do not suppress diagnostics**', '')
    for (const exception of annotation.exceptions) lines.push('- ' + markdownText(exception))
    lines.push('')
  }
  if (annotation.review) lines.push('**Review:** ' + markdownText(annotation.review), '')
  return lines
}

function renderHandbook(
  manifest: ManifestV1,
  settings: ReturnType<typeof resolveSettings>,
): string {
  const ids = orderedKeys(conventionCatalog.rules)
  const manualIds = orderedKeys(manifest.manual)
  const lines = [
    '# Database conventions',
    '',
    'Generated from the Zenlev conventions manifest. This handbook describes configured checks, not evidence that CI ran them.',
    '',
    '## Enforcement matrix',
    '',
    '| Standard | Base enforcement | Evidence needed |',
    '| --- | --- | --- |',
  ]
  for (const id of ids) {
    const definition = conventionCatalog.rules[id]!
    lines.push(
      '| `' +
        id +
        '` | ' +
        settingText(settings.rules[id]) +
        ' | ' +
        definition.evidence.map(markdownText).join('; ') +
        ' |',
    )
  }
  for (const id of manualIds) {
    const standard = manifest.manual[id]!
    lines.push(
      '| ' +
        markdownText(standard.title) +
        ' | ' +
        manualLabels[standard.status] +
        ' | Human review |',
    )
  }

  lines.push(
    '',
    '## Scope and required invocations',
    '',
    '- Client: ' + (manifest.clientMode === 'zenstack' ? 'ZenStack V3' : 'Standalone Kysely'),
    '- Selected dialects: ' + manifest.dialects.join(', '),
    '- Application source globs: ' +
      (manifest.sourceGlobs.map((glob) => markdownLiteral(canonicalJson(glob))).join(', ') ||
        'None configured'),
    '- Presets, in selection order: ' + (manifest.presets.join(', ') || 'None'),
    '',
    'Run `zenlev lint` using the project configuration to check available offline evidence.',
    'For catalog evidence, run `zenlev lint --live` against the intended database with its configured connection and catalog provider.',
    'Use a project dialect or ZModel datasource to select a dialect for each run when the manifest selects multiple dialects.',
    'Review coverage gaps: a check can require evidence absent from the selected inputs. Offline checks do not verify deployed state.',
    'Warnings are not necessarily blocking. Manual reviews require a separate review step.',
    'In JSON literals, repeated spaces appear as `\\u0020` escapes so they remain visible.',
    '',
    'Import the managed lint export into your existing configuration. Preserve unrelated project rules, ordered overrides, explicit presets and source globs.',
    'Managed base rules win duplicate IDs. Managed overrides run last, but local presets and overrides can still change enforcement where the manifest is silent.',
    'Review local presets and overrides before merging. Do not reintroduce a ZenStack-only preset into a standalone project.',
    '',
    '```ts',
    integrationSnippet,
    '```',
    '',
    '## Ordered overrides',
    '',
    'The last matching override for a rule wins.',
    '',
  )
  if (settings.overrides.length === 0) lines.push('None configured.', '')
  for (const [index, { rules, ...selectors }] of settings.overrides.entries()) {
    lines.push('### Override ' + (index + 1), '')
    const scope = selectorKeys.flatMap((key) => {
      const values = selectors[key]
      return values === undefined ? [] : [key + ': ' + markdownLiteral(canonicalJson(values))]
    })
    lines.push('**Scope:** ' + (scope.join('; ') || 'All matching evidence'), '')
    for (const id of orderedKeys(rules)) lines.push('- `' + id + '`: ' + settingText(rules[id]))
    lines.push('')
  }

  lines.push('## Lint standards', '')
  for (const id of ids) {
    const definition = conventionCatalog.rules[id]!
    lines.push(
      '### ' + id,
      '',
      definition.description,
      '',
      '**Scope:** ' + definition.targets.map(markdownText).join(', '),
      '',
      ...annotationLines(manifest.annotations[id] ?? {}),
    )
  }

  lines.push('## Manual review checklist', '')
  if (manualIds.length === 0) lines.push('None configured.', '')
  for (const id of manualIds) {
    const { review, ...standard } = manifest.manual[id]!
    lines.push(
      '### ' + markdownText(standard.title) + ' — ' + id,
      '',
      '- [ ] ' + manualLabels[standard.status] + ': ' + markdownText(review),
      '',
      ...annotationLines(standard),
    )
  }
  return lines.join('\n')
}

export function renderConventions(manifest: ManifestV1): { markdown: string; typescript: string } {
  const policy = getManifestPolicy(manifest)
  const settings = resolveSettings(policy)
  const lint: LintConfig = {
    ...policy,
    source: manifest.sourceGlobs,
    zmodel: manifest.clientMode === 'zenstack',
    ...(manifest.dialects.length === 1 ? { dialect: manifest.dialects[0]! } : {}),
  }
  // A bare __proto__ key in an object literal sets its prototype rather than storing data.
  const literal = JSON.stringify(JSON.parse(canonicalJson(lint)), null, 2).replace(
    /^( +)"__proto__":/gmu,
    '$1["__proto__"]:',
  )
  return {
    markdown: markdownOwnership + renderHandbook(manifest, settings),
    typescript:
      typescriptOwnership +
      "import type { LintConfig } from '@mwillbanks/zenstack-zenlev'\n\n" +
      'export const lint = ' +
      literal +
      ' satisfies LintConfig\n',
  }
}

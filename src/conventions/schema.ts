import { conventionCatalog, lintOrigins, selectorKeys } from './catalog'

export const clientModes = ['zenstack', 'standalone'] as const
export const conventionDialects = ['postgresql', 'mysql', 'sqlite'] as const

const nonempty = { type: 'string', pattern: '\\S' }
const strings = { type: 'array', items: nonempty, uniqueItems: true }
const glob = {
  type: 'string',
  pattern: '^(?!/|[A-Za-z]:|.*\\\\|.*(?:^|/)\\.\\.(?:/|$))(?=.*\\S)[^\\u0000-\\u001f]+$',
}
const globs = { ...strings, items: glob }
const dialects = { ...strings, items: { enum: conventionDialects } }
const ruleId = { pattern: '^zenlev/[a-z0-9-]+/[a-z0-9-]+$' }
const customId = { pattern: '^[a-z0-9][a-z0-9.-]*$' }
const severity = { enum: conventionCatalog.severities }

function record(properties: Record<string, object>, required: string[] = Object.keys(properties)) {
  return { type: 'object', additionalProperties: false, required, properties }
}

function map(propertyNames: object, additionalProperties: object) {
  return { type: 'object', propertyNames, additionalProperties }
}

const textFields = { rationale: nonempty, review: nonempty, examples: strings, exceptions: strings }
const note = record(textFields, [])
const manual = record(
  { title: nonempty, status: { enum: ['required', 'advisory'] }, ...textFields },
  ['title', 'rationale', 'review', 'status'],
)
const selector = {
  files: globs,
  kinds: strings,
  origins: { ...strings, items: { enum: lintOrigins } },
  dialects,
  identities: strings,
} satisfies Record<(typeof selectorKeys)[number], object>

const historicalSetting = {
  anyOf: [severity, { type: 'array', minItems: 1, items: [severity], additionalItems: true }],
}

function policySchema(rules: object, annotations: object, presets: object, catalogVersion: object) {
  return record({
    schemaVersion: { const: 1 },
    catalogVersion,
    baseline: record(
      {
        digest: { type: 'string', pattern: '^fnv1a64:[a-f0-9]{16}$' },
        rules: map(ruleId, historicalSetting),
        optionDefaults: map(ruleId, { type: 'array' }),
        nestedOptionDefaults: map(ruleId, {
          type: 'array',
          items: record({
            index: { type: 'integer', minimum: 0 },
            path: { type: 'array', items: nonempty, minItems: 2 },
            value: {},
          }),
        }),
      },
      ['digest', 'rules', 'optionDefaults'],
    ),
    clientMode: { enum: clientModes },
    dialects: { ...dialects, minItems: 1 },
    sourceGlobs: globs,
    presets,
    rules,
    overrides: { type: 'array', items: record({ ...selector, rules }, ['rules']) },
    annotations,
    manual: map(customId, manual),
  })
}

export const historicalManifestSchema = policySchema(
  map(ruleId, historicalSetting),
  map(ruleId, note),
  strings,
  { type: 'integer', minimum: 1 },
)

const currentRules = record(
  Object.fromEntries(
    Object.entries(conventionCatalog.rules).map(([id, { schema }]) => [
      id,
      {
        anyOf: [
          severity,
          {
            type: 'array',
            minItems: 1,
            items: [severity, ...schema],
            additionalItems: false,
          },
        ],
      },
    ]),
  ),
  [],
)

export const manifestSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'Zenlev conventions manifest v1',
  ...policySchema(
    currentRules,
    record(Object.fromEntries(Object.keys(conventionCatalog.rules).map((id) => [id, note])), []),
    { ...strings, items: { enum: Object.keys(conventionCatalog.presets) } },
    { const: conventionCatalog.version },
  ),
}

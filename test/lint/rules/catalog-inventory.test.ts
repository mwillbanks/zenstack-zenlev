import { expect, test } from 'bun:test'
import manifest from '../../../package.json'
import { builtinPresets, conventionCatalog } from '../../../src/conventions/catalog'
import { builtinRules } from '../../../src/lint/rules'
import { ruleDefinitions } from '../../../src/lint/rules/definitions'

const legacy = [
  'naming/model-case',
  'naming/field-case',
  'naming/table-case',
  'naming/column-case',
  'naming/identifier',
  'naming/table-number',
  'naming/join-table',
  'naming/foreign-key',
  'naming/constraint',
  'keys/primary-name',
  'keys/no-sequential',
  'keys/primary-type',
  'keys/foreign-key-index',
  'constraints/required-check',
  'columns/required',
  'columns/conventions',
  'objects/restricted',
  'objects/security',
  'postgres/rls',
  'zenstack/policies',
  'queries/allowed-types',
  'queries/no-direct-kysely',
  'queries/no-raw',
  'queries/no-schema-changes',
]
const safety = {
  'postgres/transaction-scope': ['error'],
  'postgres/index-concurrency': ['warn', 'create drop reindex'],
  'postgres/lock-budget': ['warn'],
  'postgres/statement-budget': ['warn'],
  'postgres/transaction-balance': ['warn', 'nested unfinished'],
  'postgres/partition-concurrency': ['warn', 'detach'],
  'postgres/maintenance-lock': ['warn', 'vacuumFull cluster'],
  'postgres/column-rewrite': [
    'warn',
    'default serialPrimary identity generated constrainedDomain typeChange',
  ],
  'postgres/constraint-scan': ['warn', 'notNull check foreignKey'],
  'columns/required-addition': ['warn', 'requiredField'],
  'postgres/unique-build': ['warn', 'unique primary'],
  'postgres/domain-validation': ['warn', 'createConstrained addConstraint'],
  'constraints/write-tightening': ['warn', 'nullability check foreignKey unique timing'],
  'constraints/foreign-key-removal': ['warn'],
  'objects/operation-policy': [
    'off',
    'dropColumn dropDatabase dropDefault dropFunction dropNotNull dropTable dropTrigger dropType dropView renameColumn renameTable truncateCascade dropSchema dropSequence dropDomain dropConstraint dropExpression renameObject moveSchema alterIdentity dropExtension setExpression dropIndex setDefault disableTrigger replicaIdentity replaceView replaceFunction addEnumValue addAttribute addColumn detachInheritance sequenceStart sequenceRestart sequenceValues extensionUpdate extensionMembership extensionOptions',
  ],
  'postgres/access-change': [
    'off',
    'grantPrivilege grantMembership revokePrivilege revokeMembership revokeOption createPolicy dropPolicy policyUsing policyCheck policyRoles enableRls disableRls forceRls removeForce',
  ],
  'postgres/option-change': ['off', 'function view role database system'],
  'columns/type-preference': ['warn', 'fixedChar integer smallint boundedText timestamp'],
  'postgres/identity-generation': ['warn', 'serial'],
  'sql/retry-safety': ['warn', 'create drop'],
  'postgres/enum-position': ['warn'],
  'sql/authored-qualification': ['warn', 'tableReference'],
  'sql/identifier-limit': ['warn'],
  'sql/invalid-syntax': ['error'],
  'sql/invalid-reference': ['error'],
  'sql/repeated-assignment': ['error', 'tableColumn viewColumn updateTarget'],
} satisfies Record<string, ['warn' | 'error' | 'off', string?]>

test('publishes only the legacy and opt-in rule inventory with matching runtime contracts', () => {
  const names = [...legacy, ...Object.keys(safety)].sort()
  expect(Object.keys(ruleDefinitions).sort()).toEqual(names)
  expect(Object.keys(builtinRules).sort()).toEqual(names)
  expect(Object.keys(conventionCatalog.rules).sort()).toEqual(names.map((id) => 'zenlev/' + id))
  expect(builtinPresets['migration-safety']!.rules).toEqual(
    Object.fromEntries(Object.entries(safety).map(([id, [level]]) => ['zenlev/' + id, level])),
  )
  for (const [id, [, variants]] of Object.entries(safety)) {
    const meta = builtinRules[id]!.meta
    expect<object>(meta).toEqual(conventionCatalog.rules['zenlev/' + id]!)
    expect(meta.description).toBeTruthy()
    if (id.startsWith('sql/'))
      expect(ruleDefinitions[id as keyof typeof safety].targets).toEqual(['Migration operation'])
    expect(Object.keys(meta.messages).length).toBeGreaterThan(0)
    expect(meta.schema).toEqual(ruleDefinitions[id as keyof typeof safety].schema)
    const [options] = meta.schema as {
      additionalProperties: boolean
      properties: { variants?: unknown }
    }[]
    expect(options!.additionalProperties).toBe(false)
    expect(options!.properties.variants).toEqual(
      variants
        ? {
            type: 'object',
            additionalProperties: false,
            properties: Object.fromEntries(
              variants.split(' ').map((name) => [name, { enum: ['off', 'warn', 'error'] }]),
            ),
          }
        : undefined,
    )
  }
  expect(Object.keys(manifest.dependencies).sort()).toEqual([
    '@paralleldrive/cuid2',
    'pluralize',
    'typebox',
  ])
})

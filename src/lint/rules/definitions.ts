import type { LintRule } from '../types'

export interface RuleDefinition {
  readonly description: string
  readonly targets: readonly string[]
  readonly evidence: readonly string[]
  readonly schema: NonNullable<LintRule['meta']['schema']>
}

export function variantSchema(names: readonly string[]) {
  return [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        variants: {
          type: 'object',
          additionalProperties: false,
          properties: Object.fromEntries(
            names.map((name) => [name, { enum: ['off', 'warn', 'error'] }]),
          ),
        },
      },
    },
  ]
}

const stringList = { type: 'array', items: { type: 'string' }, uniqueItems: true }
const stringValue = { type: 'string' }
const booleanValue = { type: 'boolean' }
const inflections = {
  irregular: { type: 'object', additionalProperties: stringValue },
  uncountable: stringList,
}
const formatValue = {
  enum: ['PascalCase', 'camelCase', 'snake_case', 'kebab-case', 'UPPER_SNAKE_CASE'],
}
export const queryTypes = ['query-builder', 'query-api']
const modes = ['auto', 'zenstack', 'standalone']

export const optionDefaults = {
  modelCase: 'PascalCase',
  fieldCase: 'camelCase',
  physicalCase: 'snake_case',
  tableNumber: 'plural',
  foreignTemplate: '{targetStem}_id',
  foreignComposite: 'skip',
  primaryTemplate: 'id',
  separator: '_',
  joinTemplate: '{left}_{right}',
  joinOrder: 'declared',
  queryMode: 'auto',
  rlsEnabled: true,
  restrictedKinds: [
    'function',
    'procedure',
    'view',
    'materialized-view',
    'trigger',
    'event-trigger',
    'event',
    'sequence',
    'extension',
    'anonymous-block',
  ],
} as const

const namingTemplate = {
  ...inflections,
  template: stringValue,
  separator: { ...stringValue, default: optionDefaults.separator },
}

function definition(
  description: string,
  target: string,
  evidence: string,
  properties: Readonly<Record<string, object>>,
): RuleDefinition {
  return {
    description,
    targets: [target],
    evidence: [evidence],
    schema: [
      {
        type: 'object',
        additionalProperties: false,
        properties: { include: stringList, exclude: stringList, kinds: stringList, ...properties },
      },
    ],
  }
}

export function identifierPattern(pattern: string | undefined): RegExp | undefined {
  return pattern === undefined ? undefined : new RegExp(pattern)
}

export function relationshipJoins(joins: unknown): readonly unknown[] {
  if (!Array.isArray(joins))
    throw new TypeError('joins must contain explicit relationship table definitions')
  return joins
}

function operationDefinition(
  description: string,
  messages: Readonly<Record<string, string>>,
  variants?: readonly string[],
): RuleDefinition & Pick<LintRule['meta'], 'messages'> {
  return {
    description,
    messages,
    targets: ['PostgreSQL migration operation'],
    evidence: ['Ordered SQL, static migration builders and generated write plans'],
    schema: variants
      ? variantSchema(variants)
      : [{ type: 'object', additionalProperties: false, properties: {} }],
  }
}

export const ruleDefinitions = {
  'naming/model-case': definition(
    'Require the configured identifier case.',
    'model',
    'ZModel model names',
    { format: { ...formatValue, default: optionDefaults.modelCase } },
  ),
  'naming/field-case': definition(
    'Require the configured identifier case.',
    'field',
    'ZModel field names',
    { format: { ...formatValue, default: optionDefaults.fieldCase } },
  ),
  'naming/table-case': definition(
    'Require the configured identifier case.',
    'table',
    'Physical table names',
    { format: { ...formatValue, default: optionDefaults.physicalCase } },
  ),
  'naming/column-case': definition(
    'Require the configured identifier case.',
    'column',
    'Physical column names',
    { format: { ...formatValue, default: optionDefaults.physicalCase } },
  ),
  'naming/identifier': definition(
    'Configure physical identifier conventions.',
    'physical identifier',
    'Physical names and authored quoting or qualification when requested',
    {
      format: formatValue,
      prefix: stringValue,
      suffix: stringValue,
      pattern: stringValue,
      deny: stringList,
      reserved: stringList,
      maxLength: { type: 'integer', minimum: 1 },
      quoted: booleanValue,
      qualified: booleanValue,
    },
  ),
  'naming/table-number': definition(
    'Require configured table inflection.',
    'table',
    'Physical table names',
    {
      ...inflections,
      form: { enum: ['singular', 'plural', 'unchanged'], default: optionDefaults.tableNumber },
    },
  ),
  'naming/join-table': definition(
    'Configure explicitly selected relationship tables.',
    'relationship table',
    'Selected tables and primary key definitions',
    {
      joins: {
        type: 'array',
        items: {
          type: 'object',
          required: ['table', 'left', 'right'],
          additionalProperties: false,
          properties: {
            table: stringValue,
            left: stringValue,
            right: stringValue,
            template: { ...stringValue, default: optionDefaults.joinTemplate },
            order: { enum: ['declared', 'lexical'], default: optionDefaults.joinOrder },
            key: { enum: ['surrogate', 'composite'] },
          },
        },
      },
    },
  ),
  'naming/foreign-key': definition(
    'Configure foreign key column names.',
    'foreign key',
    'Resolved target and ordered foreign key columns',
    {
      ...namingTemplate,
      template: { ...stringValue, default: optionDefaults.foreignTemplate },
      composite: { enum: ['skip', 'check'], default: optionDefaults.foreignComposite },
    },
  ),
  'naming/constraint': definition(
    'Configure constraint and index naming templates.',
    'constraint or index',
    'Constraint names and authored naming when requested',
    {
      ...namingTemplate,
      explicit: booleanValue,
      templates: {
        type: 'object',
        additionalProperties: false,
        properties: {
          'primary-key': stringValue,
          'foreign-key': stringValue,
          index: stringValue,
          unique: stringValue,
          check: stringValue,
          exclusion: stringValue,
        },
      },
    },
  ),
  'keys/primary-name': definition(
    'Require the configured single-column primary key name.',
    'primary key',
    'Single-column primary key definitions',
    { ...namingTemplate, template: { ...stringValue, default: optionDefaults.primaryTemplate } },
  ),
  'keys/no-sequential': definition(
    'Reject database-generated sequential primary keys.',
    'table',
    'Primary key columns and generator metadata',
    {},
  ),
  'keys/primary-type': definition(
    'Configure primary key types and default generators.',
    'primary key',
    'Primary key types and defaults',
    { types: stringList, defaults: stringList },
  ),
  'keys/foreign-key-index': definition(
    'Require indexes covering foreign key leading columns.',
    'foreign key or index',
    'Ordered foreign key and index columns',
    {},
  ),
  'constraints/required-check': definition(
    'Require configured table CHECK constraints.',
    'table',
    'Table CHECK definitions and names',
    { names: stringList },
  ),
  'columns/required': definition(
    'Require configured columns, types, nullability, and defaults.',
    'table',
    'Requested column type nullability or default metadata',
    {
      columns: {
        type: 'object',
        additionalProperties: {
          type: 'object',
          additionalProperties: false,
          properties: { type: stringValue, nullable: booleanValue, default: stringValue },
        },
      },
    },
  ),
  'columns/conventions': definition(
    'Configure type- and selector-based column conventions.',
    'column',
    'Column names and types',
    {
      types: stringList,
      prefixes: stringList,
      suffix: stringValue,
      forbiddenSuffixes: stringList,
      allowedTypes: stringList,
    },
  ),
  'objects/restricted': definition(
    'Restrict SQL objects and operations.',
    'SQL object or operation',
    'SQL object kind and action plus language when requested',
    {
      kinds: { ...stringList, default: optionDefaults.restrictedKinds },
      actions: stringList,
      allow: stringList,
      languages: stringList,
    },
  ),
  'objects/security': definition(
    'Configure stored-object security and trusted search paths.',
    'stored object',
    'Execution security and requested search path or grant metadata',
    {
      security: { enum: ['invoker', 'definer'] },
      trustedSearchPath: stringList,
      publicExecute: booleanValue,
    },
  ),
  'postgres/rls': definition(
    'Check configured PostgreSQL native row security.',
    'PostgreSQL table or policy',
    'PostgreSQL RLS state and policy commands expressions or roles as configured',
    {
      tables: stringList,
      enabled: { ...booleanValue, default: optionDefaults.rlsEnabled },
      force: booleanValue,
      explicitWriteCheck: booleanValue,
      explicitUsing: booleanValue,
      noBroad: booleanValue,
      allowedRoles: stringList,
      defaultDeny: booleanValue,
      roles: stringList,
      commands: {
        type: 'array',
        uniqueItems: true,
        items: { enum: ['select', 'insert', 'update', 'delete'] },
      },
    },
  ),
  'zenstack/policies': definition(
    'Check configured ZenStack access policy declarations.',
    'ZenStack model',
    'ZModel access policy declarations',
    {
      commands: {
        type: 'array',
        uniqueItems: true,
        items: { enum: ['create', 'read', 'update', 'delete', 'post-update', 'all'] },
      },
      postUpdate: booleanValue,
      noBroad: booleanValue,
    },
  ),
  'queries/allowed-types': definition(
    'Use an allowed query interface',
    'application query',
    'Statically classified application query source',
    {
      allow: { type: 'array', uniqueItems: true, items: { enum: queryTypes }, default: queryTypes },
    },
  ),
  'queries/no-direct-kysely': definition(
    'Use the ZenStack query builder instead of direct Kysely access',
    'application query',
    'Statically classified application query source',
    { mode: { enum: modes, default: optionDefaults.queryMode } },
  ),
  'queries/no-raw': definition(
    'Use a typed query instead of raw SQL',
    'application query',
    'Statically classified application query source',
    {},
  ),
  'queries/no-schema-changes': definition(
    'Move schema changes to a migration',
    'application query',
    'Statically classified application query source',
    {},
  ),
  'postgres/transaction-scope': operationDefinition(
    'Keep concurrent index operations outside transactions.',
    {
      illegal:
        'Concurrent index operations cannot run in a transaction. Move this operation outside the transaction.',
      unknown:
        'Cannot verify transaction scope. Confirm that the concurrent index operation runs outside a transaction.',
    },
  ),
  'postgres/index-concurrency': operationDefinition(
    'Limit blocking during index creation and deletion.',
    {
      create:
        'Index creation can block writes. Check for a permanent, nonpartitioned table before using CREATE INDEX CONCURRENTLY outside a transaction.',
      drop: 'Index deletion can block access. Verify a standalone, permanent, nonpartitioned index before using DROP INDEX CONCURRENTLY outside a transaction.',
      restricted:
        'Index work can block access. Review target restrictions and schedule a maintenance window.',
    },
    ['create', 'drop'],
  ),
  'postgres/lock-budget': operationDefinition('Bound lock waits before PostgreSQL operations.', {
    missing:
      'No positive lock_timeout was verified in this plan. Set a positive lock_timeout before acquiring locks or verify the inherited value.',
  }),
  'postgres/statement-budget': operationDefinition(
    'Bound statement execution before PostgreSQL operations.',
    {
      missing:
        'No positive statement_timeout was verified in this plan. Set a positive statement_timeout before execution or verify the inherited value.',
    },
  ),
}

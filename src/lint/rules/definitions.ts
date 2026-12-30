import type { LintRule } from '../types'
import { accessVariants, optionVariants, policyVariants } from '../operations/types'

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
    'Keep restricted PostgreSQL operations outside transactions.',
    {
      enumTransaction: 'On this PostgreSQL version, add enum labels outside the transaction.',
      enumVisibility: 'Commit the new enum label before using it.',
      enumUnknown:
        'Confirm the PostgreSQL version and transaction scope before adding or using enum labels.',
      illegal:
        'Concurrent index operations cannot run in a transaction. Move this operation outside the transaction.',
      database:
        'DROP DATABASE cannot run in a transaction or against the current database. Connect to a different database outside a transaction.',
      maintenance:
        'This PostgreSQL operation cannot run in a transaction. Run it separately without a migration wrapper.',
      unresolved:
        'Cannot verify transaction scope. Confirm that this operation runs outside a transaction.',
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
      unsupported:
        'REINDEX CONCURRENTLY requires PostgreSQL 12 or later. Use a maintenance window on older servers.',
      versionUnknown: 'Verify PostgreSQL 12 or later before using REINDEX CONCURRENTLY.',
      reindex:
        'Rebuilding indexes can block writes. Verify eligible permanent targets and use REINDEX CONCURRENTLY outside a transaction. Check skipped indexes separately.',
      restricted:
        'Index work can block access. Review target restrictions and schedule a maintenance window.',
    },
    ['create', 'drop', 'reindex'],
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
  'postgres/transaction-balance': operationDefinition(
    'Check explicit PostgreSQL transaction boundaries.',
    {
      nested: 'A transaction is already active. Use a savepoint instead of a nested BEGIN.',
      unfinished: 'An explicit transaction remains open. Finish it with COMMIT or ROLLBACK.',
    },
    ['nested', 'unfinished'],
  ),
  'postgres/partition-concurrency': operationDefinition(
    'Limit blocking when detaching a partition.',
    {
      unsupported:
        'DETACH PARTITION CONCURRENTLY requires PostgreSQL 14 or later. Use a maintenance window on older servers.',
      versionUnknown: 'Verify PostgreSQL 14 or later before using DETACH PARTITION CONCURRENTLY.',
      detach:
        'Partition detach takes an exclusive lock. Verify no default partition or pending detach before using DETACH PARTITION CONCURRENTLY outside a transaction.',
      restricted:
        'Partition detach can block access. Review parent restrictions and pending work before scheduling a maintenance window.',
    },
    ['detach'],
  ),
  'postgres/maintenance-lock': operationDefinition(
    'Check exclusive maintenance locks.',
    {
      blocking: 'This rewrite takes an exclusive lock. Schedule a maintenance window.',
      repack:
        'Consider REPACK CONCURRENTLY outside a transaction. Allow for a final exclusive lock.',
    },
    ['vacuumFull', 'cluster'],
  ),
  'postgres/column-rewrite': operationDefinition(
    'Identify column changes that can rewrite existing rows.',
    {
      default:
        'Adding this default can rewrite existing rows. Set the future default separately and backfill in batches.',
      serialPrimary:
        'Adding a serial primary key generates values for existing rows. Plan a staged backfill.',
      identity: 'Adding an identity column assigns values to existing rows. Plan the rewrite.',
      generated: 'Stored generation computes existing rows. Schedule the rewrite.',
      constrainedDomain:
        'Adding a constrained domain can rewrite existing rows. Review domain checks first.',
      typeChange:
        'This conversion can rewrite existing rows. Consider a shadow column and staged backfill.',
      unknown:
        'Insufficient evidence to assess this transition. Verify the target state before proceeding.',
    },
    ['default', 'serialPrimary', 'identity', 'generated', 'constrainedDomain', 'typeChange'],
  ),
  'postgres/constraint-scan': operationDefinition(
    'Review immediate checks of existing rows separately from writer restrictions.',
    {
      notNull:
        'Existing rows may need a null check. Verify a retained validated CHECK before tightening nullability.',
      check: 'This CHECK can scan existing rows. Consider NOT VALID and validate separately.',
      foreignKey:
        'This foreign key can scan existing rows. Verify staging support for the target table.',
      unknown:
        'Insufficient evidence to assess this transition. Verify the target state before proceeding.',
      staged: 'Verify staged validation support. This operation needs PostgreSQL 18 or later.',
    },
    ['notNull', 'check', 'foreignKey'],
  ),
  'columns/required-addition': operationDefinition(
    'Detect required additions without a usable value for existing rows.',
    {
      requiredField:
        'A required column without a value conflicts with existing rows. Add it nullable and backfill before enforcing NOT NULL.',
      unknown:
        'Insufficient evidence to assess this transition. Verify the target state before proceeding.',
    },
    ['requiredField'],
  ),
  'postgres/unique-build': operationDefinition(
    'Check unique and primary key builds on existing tables.',
    {
      unique:
        'Review the unique index build and verify attachment eligibility before switching strategies.',
      primary:
        'Review the primary key build. Confirm index eligibility and non-null key columns before attachment.',
      unknown:
        'Insufficient evidence to assess this transition. Verify the target state before proceeding.',
    },
    ['unique', 'primary'],
  ),
  'postgres/domain-validation': operationDefinition(
    'Separate new domain compatibility from validation of existing domain values.',
    {
      createConstrained: 'Review compatibility with the new domain restrictions before adoption.',
      addConstraint:
        'A new domain restriction can scan existing values. Review dependent columns and validation timing.',
      unknown:
        'Insufficient evidence to assess this transition. Verify the target state before proceeding.',
    },
    ['createConstrained', 'addConstraint'],
  ),
  'constraints/write-tightening': operationDefinition(
    'Identify newly enforced restrictions on application writes.',
    {
      nullability:
        'Writers must supply non-null values. Update writers before tightening nullability.',
      check: 'New writes must satisfy this CHECK even when validation is deferred.',
      foreignKey: 'New writes must reference an existing key even when validation is deferred.',
      unique: 'Writers must maintain unique keys. Check duplicate handling before rollout.',
      timing: 'This change can require earlier constraint checks. Review deferred writers.',
      unknown:
        'Insufficient evidence to assess this transition. Verify the target state before proceeding.',
    },
    ['nullability', 'check', 'foreignKey', 'unique', 'timing'],
  ),
  'constraints/foreign-key-removal': operationDefinition(
    'Review removal of proven foreign keys before losing referential integrity.',
    {
      removal:
        'Removing this foreign key removes referential protection. Verify replacement safeguards before dropping it.',
      unknown:
        'Insufficient evidence to assess this transition. Verify the target state before proceeding.',
    },
  ),
  'objects/operation-policy': {
    ...operationDefinition(
      'Restrict explicit migration operations by target.',
      {
        ...Object.fromEntries(
          policyVariants.map((variant) => [
            variant,
            'Policy prohibits ' + variant + '. Review compatibility before applying this change.',
          ]),
        ),
        unsupported: 'Verify the PostgreSQL version before using this operation.',
      },
      policyVariants,
    ),
    targets: ['Migration operation'],
  },
  'postgres/access-change': operationDefinition(
    'Review PostgreSQL grants, policy clauses and row security transitions.',
    Object.fromEntries(
      accessVariants.map((variant) => [
        variant,
        'Review access change ' + variant + ' against the intended permissions.',
      ]),
    ),
    accessVariants,
  ),
  'postgres/option-change': operationDefinition(
    'Review persistent PostgreSQL configuration and attribute changes.',
    Object.fromEntries(
      optionVariants.map((variant) => [
        variant,
        'Review persistent ' + variant + ' changes before applying them.',
      ]),
    ),
    optionVariants,
  ),
  'columns/type-preference': {
    ...operationDefinition(
      'Review column types with padding, range, length or time zone implications.',
      {
        fixedChar: 'Review blank padding before choosing fixed-width character data.',
        integer: 'Confirm that the integer range permits future growth.',
        smallint: 'Confirm that the small integer range permits future growth.',
        boundedText: 'Verify that the text length limit is a business requirement.',
        timestamp: 'Use a zone-aware timestamp for instants.',
      },
      ['fixedChar', 'integer', 'smallint', 'boundedText', 'timestamp'],
    ),
    targets: ['Migration operation'],
  },
  'postgres/identity-generation': operationDefinition(
    'Review sequence-backed serial declarations.',
    {
      serial:
        'Consider identity generation on PostgreSQL 10 or later. Enforce uniqueness separately.',
    },
    ['serial'],
  ),
  'sql/retry-safety': {
    ...operationDefinition(
      'Review unguarded operations that can survive a failed migration.',
      {
        create:
          'Check existing definitions and inspect residual invalid indexes before retrying creation.',
        drop: 'Check object identity and guard deletion before retrying.',
      },
      ['create', 'drop'],
    ),
    targets: ['Migration operation'],
  },
  'postgres/enum-position': operationDefinition('Review implicit enum ordering.', {
    append: 'Confirm that the new enum label should sort last or specify BEFORE or AFTER.',
  }),
  'sql/authored-qualification': {
    ...operationDefinition(
      'Require explicit schema names for authored table references.',
      { tableReference: 'Specify the intended schema on the table reference.' },
      ['tableReference'],
    ),
    targets: ['Migration operation'],
  },
  'sql/identifier-limit': {
    ...operationDefinition('Check decoded identifiers before database truncation.', {
      limit: 'Shorten this identifier to fit the database limit.',
    }),
    targets: ['Migration operation'],
  },
  'sql/invalid-syntax': {
    ...operationDefinition('Reject proven SQL syntax errors.', {
      syntax: 'Correct the SQL syntax before applying this batch.',
      gap: 'Check the parser and target grammar before relying on syntax analysis.',
    }),
    targets: ['Migration operation'],
  },
  'sql/invalid-reference': {
    ...operationDefinition('Check references against closed query projections.', {
      invalid: 'Select a column exported by the common table expression.',
      gap: 'Resolve external or ambiguous columns against the target catalog.',
    }),
    targets: ['Migration operation'],
  },
  'sql/repeated-assignment': {
    ...operationDefinition(
      'Reject duplicate declarations and conflicting column assignments.',
      {
        tableColumn: 'Declare each table column only once.',
        viewColumn: 'Give each view column a distinct name.',
        updateTarget: 'Assign the whole column only once without separate field updates.',
      },
      ['tableColumn', 'viewColumn', 'updateTarget'],
    ),
    targets: ['Migration operation'],
  },
}

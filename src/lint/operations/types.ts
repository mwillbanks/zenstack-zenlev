import type { LintNode, LintSource } from '../types'

export interface Identifier {
  readonly source?: LintSource | undefined
  readonly name: string
  readonly spelling: string | undefined
}

export type Relation = readonly Identifier[]

export interface ConstraintEvidence {
  guarded?: boolean
  cascade?: boolean
  category?:
    'check' | 'foreignKey' | 'primary' | 'unique' | 'notNull' | 'timing' | 'other' | undefined
  columns?: readonly string[] | undefined
  enforced?: boolean | undefined
  proof?: string | undefined
  usingIndex?: string | undefined
  omitted?: readonly string[] | undefined
}

export interface FieldEvidence {
  readonly source?: LintSource | undefined
  cascade?: boolean
  type?: string | undefined
  nullable?: boolean | undefined
  generation?: 'stored' | 'virtual' | 'identity' | undefined
  primary?: boolean | undefined
  value?: 'absent' | 'null' | 'constant' | 'volatile' | 'unknown' | undefined
  transforms?: boolean | undefined
  omitted?: readonly string[] | undefined
}

export const policyVariants = [
  'dropColumn',
  'dropDatabase',
  'dropDefault',
  'dropFunction',
  'dropNotNull',
  'dropTable',
  'dropTrigger',
  'dropType',
  'dropView',
  'renameColumn',
  'renameTable',
  'truncateCascade',
  'dropSchema',
  'dropSequence',
  'dropDomain',
  'dropConstraint',
  'dropExpression',
  'renameObject',
  'moveSchema',
  'alterIdentity',
  'dropExtension',
  'setExpression',
  'dropIndex',
  'setDefault',
  'disableTrigger',
  'replicaIdentity',
  'replaceView',
  'replaceFunction',
  'addEnumValue',
  'addAttribute',
  'addColumn',
  'detachInheritance',
  'sequenceStart',
  'sequenceRestart',
  'sequenceValues',
  'extensionUpdate',
  'extensionMembership',
  'extensionOptions',
] as const
export type PolicyVariant = (typeof policyVariants)[number]

export const accessVariants = [
  'grantPrivilege',
  'grantMembership',
  'revokePrivilege',
  'revokeMembership',
  'revokeOption',
  'createPolicy',
  'dropPolicy',
  'policyUsing',
  'policyCheck',
  'policyRoles',
  'enableRls',
  'disableRls',
  'forceRls',
  'removeForce',
] as const
export const optionVariants = ['function', 'view', 'role', 'database', 'system'] as const
export type OperationFact =
  | { kind: 'reference'; invalid: boolean }
  | { kind: 'duplicate'; variant: 'tableColumn' | 'viewColumn' | 'updateTarget' }
  | {
      kind: 'access'
      variant: (typeof accessVariants)[number]
      relation: Relation
      privileges?: readonly string[]
      recipients?: readonly string[]
      options?: readonly string[]
      signature?: string | undefined
      objectKind?: string | undefined
    }
  | {
      kind: 'option'
      variant: (typeof optionVariants)[number]
      relation: Relation
      action: 'set' | 'reset' | 'attribute'
      signature?: string | undefined
      database?: string | undefined
    }
  | {
      kind: 'object'
      variant: PolicyVariant
      objectKind: string
      relation: Relation
      guarded: boolean
      cascade: boolean
      signature?: string | undefined
      destination?: Relation | undefined
      modifier?: string | undefined
    }
  | {
      kind: 'domain'
      action: 'create' | 'add' | 'other'
      relation: Relation
      base: string | undefined
      constrained: boolean
      validated: boolean
    }
  | { kind: 'timezone'; utc: boolean | 'unknown'; local: boolean }
  | { kind: 'rows'; relation: Relation; populated: boolean | 'unknown' }
  | { kind: 'reindex'; scope: string; relation: Relation; concurrent: boolean }
  | { kind: 'detach'; relation: Relation; concurrent: boolean; finalize: boolean }
  | { kind: 'maintenance'; action: 'vacuum' | 'vacuumFull' | 'cluster'; relation: Relation }
  | {
      kind: 'index'
      action: 'create' | 'drop'
      concurrent: boolean | 'unknown'
      relation: Relation
      guarded: boolean | 'unknown'
      cascade: boolean | 'unknown'
      targets: number
      eligible?: boolean
      columns?: readonly string[]
    }
  | {
      kind: 'timeout'
      setting: 'lock_timeout' | 'statement_timeout' | 'all'
      value: 'positive' | 'zero' | 'reset' | 'unknown'
      local: boolean
    }
  | {
      kind: 'transaction'
      action: 'begin' | 'commit' | 'rollback' | 'savepoint' | 'release' | 'rollbackTo' | 'unknown'
      name?: string | undefined
      chain: boolean
    }
  | (ConstraintEvidence & {
      kind: 'constraint'
      action: 'alter' | 'add' | 'validate' | 'drop' | 'rename'
      relation: Relation
      name: string | undefined
      validated: boolean | 'unknown'
    })
  | (FieldEvidence & {
      kind: 'column'
      action: 'add' | 'create' | 'alter' | 'drop' | 'rename'
      relation: Relation
      guarded: boolean | 'unknown'
      subtype?: string
      defaultKnown: boolean
      nullableKnown: boolean
    })
  | {
      kind: 'schema' | 'enum'
      action: 'create' | 'drop'
      relation: Relation
      guarded: boolean | 'unknown'
    }
  | {
      kind: 'table'
      action: 'create' | 'alter' | 'drop'
      cascade?: boolean
      fields?: readonly (FieldEvidence & { name: string })[]
      constraints?: readonly (ConstraintEvidence & {
        name: string | undefined
        validated: boolean
      })[]
      relation: Relation
      guarded: boolean | 'unknown'
      subtype?: string
    }
  | { kind: 'session'; effect: 'neutral' | 'identity' | 'unresolved' }
  | { kind: 'unknown'; reason: 'syntax' | 'unsupported' | 'unavailable' | 'semantics' }

export interface MigrationOperation {
  readonly authored?: { identifiers: readonly Identifier[]; unqualified: boolean }
  readonly enumChange?: { key: string; label?: string; guarded: boolean }
  readonly enumUses?: readonly string[]
  readonly anchor: LintNode & { readonly source: LintSource }
  readonly order: readonly [
    input: number,
    direction: number,
    batch: number,
    statement: number,
    child: number,
    target: number,
  ]
  readonly provenance: 'sql' | 'builder' | 'generated'
  readonly continuity: 'same' | 'new' | 'unknown'
  readonly fact: OperationFact
}

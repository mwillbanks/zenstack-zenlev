import type { LintNode, LintSource } from '../types'

export interface Identifier {
  readonly name: string
  readonly spelling: string | undefined
}

export type Relation = readonly Identifier[]

export type OperationFact =
  | {
      kind: 'index'
      action: 'create' | 'drop'
      concurrent: boolean | 'unknown'
      relation: Relation
      guarded: boolean | 'unknown'
      cascade: boolean | 'unknown'
      targets: number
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
  | {
      kind: 'constraint'
      action: 'add' | 'validate' | 'drop' | 'rename'
      relation: Relation
      name: string | undefined
      validated: boolean | 'unknown'
    }
  | {
      kind: 'column'
      action: 'add' | 'create' | 'alter' | 'drop' | 'rename'
      relation: Relation
      guarded: boolean | 'unknown'
      subtype?: string
      defaultKnown: boolean
      nullableKnown: boolean
    }
  | {
      kind: 'schema' | 'enum'
      action: 'create' | 'drop'
      relation: Relation
      guarded: boolean | 'unknown'
    }
  | {
      kind: 'table'
      action: 'create' | 'alter' | 'drop'
      relation: Relation
      guarded: boolean | 'unknown'
      subtype?: string
    }
  | { kind: 'session'; effect: 'neutral' | 'identity' | 'unresolved' }
  | { kind: 'unknown'; reason: 'syntax' | 'unsupported' | 'unavailable' | 'semantics' }

export interface MigrationOperation {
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

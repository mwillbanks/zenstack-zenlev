import type { LintInput, LintNode } from '../types'
import type { MigrationOperation, OperationFact, Relation } from './types'

export interface ReplayContext {
  readonly dialect?: string | undefined
  readonly targetVersion?: string | undefined
  readonly transactional?: boolean | undefined
  readonly catalog?: readonly LintNode[] | undefined
}
type Timeout = Extract<OperationFact, { kind: 'timeout' }>['value'] | 'unset'
type Settings = Readonly<Record<'lock_timeout' | 'statement_timeout', Timeout>>
export interface OperationState {
  readonly transaction: 'managed' | 'explicit' | 'none' | 'unknown'
  readonly settings: Settings
  readonly session: Settings
  readonly fresh: ReadonlySet<string>
  readonly restricted: ReadonlySet<string>
  readonly validation: ReadonlyMap<string, boolean | 'unknown'>
}
export interface OperationFrame {
  readonly operation: MigrationOperation
  readonly before: OperationState
  readonly context: ReplayContext
  readonly conflict: boolean
  readonly unfinished: boolean
}

export function relationKey(relation: Relation) {
  return JSON.stringify(relation.map((part) => part.name))
}

function initial(transaction: OperationState['transaction']): OperationState {
  const value = transaction === 'unknown' ? 'unknown' : 'unset'
  const session: Settings = { lock_timeout: value, statement_timeout: value }
  return {
    transaction,
    session,
    settings: session,
    fresh: new Set(),
    restricted: new Set(),
    validation: new Map(),
  }
}

export function replayOperations(
  inputs: readonly (LintInput & {
    readonly transactional?: boolean | undefined
    readonly targetVersion?: string | undefined
    readonly context?: readonly LintNode[]
  })[],
  defaults: ReplayContext,
): readonly OperationFrame[] {
  const frames: OperationFrame[] = []
  let state = initial('unknown')
  let start: OperationState | undefined
  let begin: number | undefined
  const points: { name: string; state: OperationState }[] = []
  function finish() {
    if (begin !== undefined) frames[begin] = { ...frames[begin]!, unfinished: true }
    begin = undefined
    start = undefined
    points.length = 0
  }
  for (const input of inputs) {
    for (const operation of input.operations ?? []) {
      const { fact, continuity } = operation
      const dialects = new Set(
        [defaults.dialect, input.dialect, operation.anchor.dialect].filter(Boolean),
      )
      const versions = new Set([defaults.targetVersion, input.targetVersion].filter(Boolean))
      const conflict = dialects.size > 1 || versions.size > 1
      const context: ReplayContext = {
        transactional: input.transactional ?? defaults.transactional,
        catalog: input.context ?? defaults.catalog,
        dialect:
          dialects.size > 1
            ? undefined
            : (defaults.dialect ?? input.dialect ?? operation.anchor.dialect),
        targetVersion: conflict ? undefined : (defaults.targetVersion ?? input.targetVersion),
      }
      if (!frames.length || continuity !== 'same') {
        finish()
        state = initial(
          continuity === 'unknown' || context.transactional === undefined
            ? 'unknown'
            : context.transactional
              ? 'managed'
              : 'none',
        )
        if (state.transaction === 'managed') start = state
      }
      frames.push({ operation, before: state, context, conflict, unfinished: false })
      const active = state.transaction === 'managed' || state.transaction === 'explicit'
      if (fact.kind === 'transaction') {
        switch (fact.action) {
          case 'begin':
            if (!active) {
              start = state
              begin = frames.length - 1
              state = { ...state, transaction: 'explicit' }
            }
            break
          case 'commit':
          case 'rollback': {
            const restored =
              fact.action === 'rollback'
                ? (start ?? (state.transaction === 'unknown' ? initial('unknown') : state))
                : state
            state = {
              ...restored,
              transaction: fact.chain && active ? 'explicit' : 'none',
              settings: restored.session,
              fresh: new Set(),
            }
            begin = undefined
            finish()
            if (state.transaction === 'explicit') {
              start = state
              begin = frames.length - 1
            }
            break
          }
          case 'savepoint':
            if (active && fact.name !== undefined) points.push({ name: fact.name, state })
            break
          case 'rollbackTo':
          case 'release': {
            const index = points.findLastIndex((point) => point.name === fact.name)
            if (index < 0) {
              state = { ...initial('unknown'), transaction: state.transaction }
              points.length = 0
            } else if (fact.action === 'rollbackTo') {
              state = points[index]!.state
              points.length = index + 1
            } else points.length = index
            break
          }
          case 'unknown':
            begin = undefined
            finish()
            state = initial('unknown')
        }
      } else if (
        (fact.kind === 'session' && fact.effect === 'identity') ||
        (fact.kind === 'table' && fact.subtype === 'renameTo')
      ) {
        state = { ...state, fresh: new Set(), restricted: new Set(), validation: new Map() }
      } else if (fact.kind === 'timeout') {
        if (fact.setting === 'all')
          state = { ...state, fresh: new Set(), restricted: new Set(), validation: new Map() }
        if (fact.local && !active) continue
        const change =
          fact.setting === 'all'
            ? { lock_timeout: fact.value, statement_timeout: fact.value }
            : { [fact.setting]: fact.value }
        state = {
          ...state,
          settings: { ...state.settings, ...change },
          session: fact.local ? state.session : { ...state.session, ...change },
        }
      } else if (fact.kind === 'table' && fact.action !== 'alter') {
        const key = relationKey(fact.relation)
        const fresh = new Set(state.fresh)
        if (fact.action === 'create' && active && fact.guarded === false && fact.relation.length)
          fresh.add(key)
        else fresh.delete(key)
        const validation = new Map(state.validation)
        for (const constraint of validation.keys())
          if (constraint.startsWith(key + ':')) validation.delete(constraint)
        const restricted = new Set(state.restricted)
        if (
          fact.action === 'create' &&
          (fact.subtype === 'temporary' || fact.subtype === 'partitioned')
        )
          restricted.add(key)
        else restricted.delete(key)
        state = { ...state, fresh, restricted, validation }
      } else if (fact.kind === 'constraint') {
        const prefix = relationKey(fact.relation) + ':'
        const validation = new Map(state.validation)
        if (fact.name === undefined || fact.action === 'rename') {
          for (const key of validation.keys()) if (key.startsWith(prefix)) validation.delete(key)
        } else if (fact.action === 'drop') validation.delete(prefix + fact.name)
        else validation.set(prefix + fact.name, fact.action === 'validate' ? true : fact.validated)
        state = { ...state, validation }
      } else if (
        (fact.kind === 'unknown' && fact.reason === 'semantics') ||
        (fact.kind === 'session' && fact.effect === 'unresolved')
      ) {
        state = { ...initial('unknown'), transaction: state.transaction }
      } else if (fact.kind === 'unknown') {
        begin = undefined
        finish()
        state = initial('unknown')
      }
    }
  }
  finish()
  return frames
}

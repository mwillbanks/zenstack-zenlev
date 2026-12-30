import type { LintInput, LintNode } from '../types'
import type {
  MigrationOperation,
  OperationFact,
  Relation,
  ConstraintEvidence,
  FieldEvidence,
} from './types'

export interface ReplayContext {
  readonly dialect?: string | undefined
  readonly targetVersion?: string | undefined
  readonly transactional?: boolean | undefined
  readonly catalog?: readonly LintNode[] | undefined
}
type Timeout = Extract<OperationFact, { kind: 'timeout' }>['value'] | 'unset'
type Settings = Readonly<Record<'lock_timeout' | 'statement_timeout', Timeout>>
type Column = Pick<FieldEvidence, 'type' | 'nullable'>
type Constraint = ConstraintEvidence & { validated: boolean | 'unknown' }
interface TableState {
  readonly populated?: boolean | 'unknown'
  readonly partitioned?: boolean
  readonly columns: ReadonlyMap<string, Column>
  readonly constraints: ReadonlyMap<string, Constraint>
  readonly indexes: ReadonlyMap<
    string,
    { eligible: boolean | undefined; columns: readonly string[] | undefined }
  >
}
function emptyTable(): TableState {
  return { columns: new Map(), constraints: new Map(), indexes: new Map() }
}
const categories: Readonly<Record<string, ConstraintEvidence['category']>> = {
  'primary-key': 'primary',
  unique: 'unique',
  check: 'check',
  'foreign-key': 'foreignKey',
  exclusion: 'other',
}

export interface CatalogEvidence extends LintNode {
  readonly partitioned?: boolean
  readonly validated?: boolean
  readonly enforced?: boolean
  readonly attachable?: boolean
}

function catalogTables(nodes: readonly CatalogEvidence[] | undefined) {
  const tables = new Map<string, TableState>()
  for (const node of nodes ?? []) {
    if (!node.table && node.kind !== 'table') continue
    const key = JSON.stringify([node.schema, node.table ?? node.name].filter(Boolean))
    const table = tables.get(key) ?? emptyTable()
    if (node.kind === 'column')
      tables.set(key, { ...table, columns: new Map(table.columns).set(node.name, node) })
    else if (categories[node.kind])
      tables.set(key, {
        ...table,
        constraints: new Map(table.constraints).set(node.name, {
          category: categories[node.kind],
          validated: node.validated ?? 'unknown',
          enforced: node.enforced ?? node.validated,
          proof: node.columns?.find(
            (column) =>
              node.check === '(' + column + ' IS NOT NULL)' ||
              node.check === '("' + column.replaceAll('"', '""') + '" IS NOT NULL)',
          ),
        }),
      })
    else if (node.kind === 'table' && node.partitioned !== undefined)
      tables.set(key, { ...table, partitioned: node.partitioned })
    else if (node.kind === 'index')
      tables.set(key, {
        ...table,
        indexes: new Map(table.indexes).set(node.name, {
          eligible: node.attachable,
          columns: node.columns,
        }),
      })
  }
  return tables
}

function normalize(operation: MigrationOperation, group: readonly MigrationOperation[]) {
  const { fact, anchor } = operation
  if (operation.provenance === 'sql') return operation
  if (fact.kind === 'constraint')
    return {
      ...operation,
      fact: { ...fact, category: categories[anchor.kind], columns: anchor.columns, enforced: true },
    }
  if (fact.kind !== 'column') return operation
  const primary = group.some(
    (item) =>
      item.anchor.kind === 'primary-key' &&
      item.anchor.table === anchor.table &&
      item.anchor.schema === anchor.schema &&
      item.order.slice(0, 4).every((value, i) => value === operation.order[i]) &&
      item.anchor.columns?.includes(anchor.name),
  )
  const literal = anchor.default?.trim()
  const value: FieldEvidence['value'] = !fact.defaultKnown
    ? 'unknown'
    : literal === undefined
      ? 'absent'
      : /^null$/i.test(literal)
        ? 'null'
        : /^(?:true|false|[-+]?\d+(?:\.\d+)?|'(?:''|[^'])*'|now\s*\(\s*\))$/i.test(literal)
          ? 'constant'
          : /^(?:clock_timestamp|random|nextval)\s*\(/i.test(literal)
            ? 'volatile'
            : 'unknown'
  return {
    ...operation,
    fact: {
      ...fact,
      primary,
      value,
      type: anchor.type,
      nullable: anchor.nullable,
      transforms: fact.subtype === 'setDataTypeUsing',
      generation:
        fact.subtype === 'identity'
          ? ('identity' as const)
          : fact.subtype === 'stored'
            ? ('stored' as const)
            : fact.subtype === 'virtual'
              ? ('virtual' as const)
              : undefined,
    },
  }
}

function qualifiedEnums(state: OperationState) {
  return {
    createdEnums: new Set([...state.createdEnums].filter((key) => JSON.parse(key).length > 1)),
    pendingLabels: new Set(
      [...state.pendingLabels].filter((key) => JSON.parse(JSON.parse(key)[0]).length > 1),
    ),
  }
}
function transition(
  state: OperationState,
  { fact, anchor }: MigrationOperation,
  active: boolean,
): OperationState {
  if (fact.kind === 'timezone') {
    if (fact.local && !active) return state
    return { ...state, utc: fact.utc, sessionUtc: fact.local ? state.sessionUtc : fact.utc }
  }
  if (!('relation' in fact)) return state
  const key =
    fact.kind === 'domain' ||
    (fact.kind === 'object' && ['domain', 'type'].includes(fact.objectKind))
      ? relationKey(fact.relation)
      : tableKey(fact.relation, state)
  if (fact.kind === 'domain') {
    const domains = new Map(state.domains)
    if (fact.action === 'other') domains.delete(key)
    else
      domains.set(key, { base: fact.base, constrained: fact.action === 'add' || fact.constrained })
    return { ...state, domains }
  }
  if (
    (fact.kind === 'index' && fact.action === 'drop') ||
    (fact.kind === 'object' &&
      fact.objectKind === 'index' &&
      (fact.destination || fact.variant === 'dropIndex'))
  ) {
    const tables = new Map(state.tables)
    for (const [name, item] of tables) {
      if (!item.indexes.has(anchor.name)) continue
      if (fact.kind === 'object' && fact.variant === 'dropIndex' && anchor.table && name !== key)
        continue
      const schema = anchor.schema ?? state.defaultSchema
      if (schema && JSON.parse(name).at(-2) !== schema) continue
      const indexes = new Map(item.indexes)
      indexes.delete(anchor.name)
      tables.set(name, { ...item, indexes })
    }
    return { ...state, tables }
  }
  if (
    fact.kind === 'object' &&
    ['domain', 'type'].includes(fact.objectKind) &&
    (fact.destination || fact.variant === 'dropDomain' || fact.variant === 'dropType')
  ) {
    const domains = new Map(state.domains)
    domains.delete(key)
    const createdEnums = new Set(state.createdEnums)
    createdEnums.delete(key)
    const pendingLabels = new Set(
      [...state.pendingLabels].filter((label) => JSON.parse(label)[0] !== key),
    )
    return { ...state, domains, createdEnums, pendingLabels }
  }
  const table = state.tables.get(key) ?? emptyTable()
  let next: TableState
  if (
    (fact.kind === 'object' && fact.variant === 'truncateCascade') ||
    (fact.kind === 'table' && fact.subtype === 'truncate')
  )
    next = { ...table, populated: false }
  else if (
    fact.kind === 'object' &&
    (fact.variant === 'renameColumn' || fact.objectKind === 'tabconstraint')
  ) {
    const validation = new Map(state.validation)
    for (const entry of validation.keys()) if (entry.startsWith(key + ':')) validation.delete(entry)
    state = { ...state, validation }
    next = {
      ...table,
      columns: fact.variant === 'renameColumn' ? new Map() : table.columns,
      constraints: new Map(),
      indexes: new Map(),
    }
  } else if (fact.kind === 'table' && fact.action !== 'alter') {
    next =
      fact.action === 'create' && fact.guarded === false
        ? {
            ...emptyTable(),
            populated: false,
            partitioned: fact.subtype === 'partitioned',
            columns: new Map(fact.fields?.map((c) => [c.name, c])),
            constraints: new Map(
              fact.constraints?.flatMap((c) => (c.name ? [[c.name, c] as const] : [])),
            ),
          }
        : emptyTable()
  } else if (fact.kind === 'rows') next = { ...table, populated: fact.populated }
  else if (fact.kind === 'constraint') {
    const constraints = new Map(table.constraints)
    if (fact.action === 'rename') constraints.clear()
    else if (fact.name) {
      const prior = constraints.get(fact.name)
      if (fact.action === 'drop' || fact.guarded) constraints.delete(fact.name)
      else if (
        fact.action === 'alter' &&
        prior &&
        fact.enforced !== undefined &&
        fact.enforced !== prior.enforced &&
        fact.category !== 'timing'
      )
        constraints.set(fact.name, { ...prior, enforced: fact.enforced, validated: false })
      else if (fact.action === 'validate' && prior)
        constraints.set(fact.name, { ...prior, validated: true })
      else if (fact.action === 'add') constraints.set(fact.name, fact)
    }
    const indexes = new Map(table.indexes)
    if (fact.usingIndex) indexes.delete(fact.usingIndex)
    next = { ...table, constraints, indexes }
  } else if (fact.kind === 'column') {
    const columns = new Map(table.columns)
    const old = columns.get(anchor.name)
    if (fact.action === 'rename') columns.clear()
    else if (fact.action === 'drop' || fact.guarded) columns.delete(anchor.name)
    else
      columns.set(anchor.name, {
        type: fact.type ?? old?.type,
        nullable: fact.nullable ?? old?.nullable,
      })
    next = {
      ...table,
      columns,
      ...(fact.action === 'drop' || fact.action === 'rename'
        ? { constraints: new Map(), indexes: new Map() }
        : {}),
    }
  } else if (fact.kind === 'index') {
    next = {
      ...table,
      indexes: new Map(table.indexes).set(anchor.name, {
        eligible: fact.eligible,
        columns: fact.columns,
      }),
    }
  } else return state
  return { ...state, tables: new Map(state.tables).set(key, next) }
}
export interface OperationState {
  readonly defaultSchema?: string | undefined
  readonly tables: ReadonlyMap<string, TableState>
  readonly domains: ReadonlyMap<string, { base: string | undefined; constrained: boolean }>
  readonly utc: boolean | 'unknown'
  readonly sessionUtc: boolean | 'unknown'
  readonly transaction: 'managed' | 'explicit' | 'none' | 'unknown'
  readonly settings: Settings
  readonly session: Settings
  readonly createdEnums: ReadonlySet<string>
  readonly pendingLabels: ReadonlySet<string>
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

export function tableKey(relation: Relation, state: OperationState) {
  return relation.length === 1 && state.defaultSchema
    ? JSON.stringify([state.defaultSchema, relation[0]!.name])
    : relationKey(relation)
}

function initial(transaction: OperationState['transaction']): OperationState {
  const value = transaction === 'unknown' ? 'unknown' : 'unset'
  const session: Settings = { lock_timeout: value, statement_timeout: value }
  return {
    transaction,
    tables: new Map(),
    domains: new Map(),
    utc: 'unknown',
    sessionUtc: 'unknown',
    session,
    settings: session,
    createdEnums: new Set(),
    pendingLabels: new Set(),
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
    const group = input.operations ?? []
    const nodes = input.context ?? defaults.catalog
    const catalog = input.defaultSchema
      ? nodes?.map((node) => (node.schema ? node : { ...node, schema: input.defaultSchema }))
      : nodes
    for (const raw of group) {
      const operation = normalize(raw, group)
      const { fact, continuity } = operation
      const dialects = new Set(
        [defaults.dialect, input.dialect, operation.anchor.dialect].filter(Boolean),
      )
      const versions = new Set([defaults.targetVersion, input.targetVersion].filter(Boolean))
      const conflict = dialects.size > 1 || versions.size > 1
      const context: ReplayContext = {
        transactional: input.transactional ?? defaults.transactional,
        catalog,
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
        if (continuity !== 'unknown')
          state = {
            ...state,
            defaultSchema: input.defaultSchema,
            tables: catalogTables(context.catalog),
          }
        if (state.transaction === 'managed') start = state
      }
      frames.push({ operation, before: state, context, conflict, unfinished: false })
      const active = state.transaction === 'managed' || state.transaction === 'explicit'
      state = transition(state, operation, active)
      if (active && fact.kind === 'enum' && fact.action === 'create' && !points.length) {
        state = {
          ...state,
          createdEnums: new Set(state.createdEnums).add(relationKey(fact.relation)),
        }
      }
      const addition = operation.enumChange
      if (active && addition && !addition.guarded) {
        const version = Number(context.targetVersion?.split('.')[0])
        const created = state.createdEnums.has(addition.key)
        if (version >= 12 && !(version >= 17 && created && !points.length)) {
          state = {
            ...state,
            pendingLabels: new Set(state.pendingLabels).add(
              JSON.stringify([addition.key, addition.label]),
            ),
          }
        }
      }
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
              utc: restored.sessionUtc,
              createdEnums: new Set(),
              pendingLabels: new Set(),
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
        (fact.kind === 'object' && fact.objectKind === 'table' && fact.destination) ||
        (fact.kind === 'table' && fact.subtype === 'renameTo')
      ) {
        const carry =
          !fact.guarded &&
          (fact.relation.length > 1 ||
            !!state.defaultSchema ||
            context.dialect === 'mysql' ||
            context.dialect === 'sqlite')
        const oldKey = tableKey(fact.relation, state)
        const newKey = tableKey(
          fact.kind === 'object'
            ? fact.destination!
            : [
                ...fact.relation.slice(0, -1),
                { name: operation.anchor.name, spelling: operation.anchor.spelling },
              ],
          state,
        )
        const tables = new Map(state.tables)
        const prior = tables.get(oldKey)
        tables.delete(oldKey)
        tables.delete(newKey)
        if (prior && carry) tables.set(newKey, prior)
        const move = (keys: ReadonlySet<string>) => {
          const updated = new Set(keys)
          updated.delete(newKey)
          if (updated.delete(oldKey) && carry) updated.add(newKey)
          return updated
        }
        const validation = new Map(state.validation)
        for (const [key, value] of state.validation) {
          if (key.startsWith(newKey + ':')) validation.delete(key)
          if (key.startsWith(oldKey + ':')) {
            validation.delete(key)
            if (carry) validation.set(newKey + key.slice(oldKey.length), value)
          }
        }
        state = {
          ...state,
          tables,
          fresh: move(state.fresh),
          restricted: move(state.restricted),
          validation,
        }
      } else if (fact.kind === 'session' && fact.effect === 'identity') {
        state = {
          ...state,
          defaultSchema: undefined,
          fresh: new Set(),
          restricted: new Set(),
          validation: new Map(),
          tables: new Map(),
          domains: new Map(),
          ...qualifiedEnums(state),
        }
      } else if (fact.kind === 'timeout') {
        if (fact.setting === 'all')
          state = {
            ...state,
            defaultSchema: undefined,
            fresh: new Set(),
            restricted: new Set(),
            validation: new Map(),
            tables: new Map(),
            domains: new Map(),
            ...qualifiedEnums(state),
            utc: 'unknown',
            sessionUtc: 'unknown',
          }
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
        const key = tableKey(fact.relation, state)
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
        const prefix = tableKey(fact.relation, state) + ':'
        const validation = new Map(state.validation)
        if (fact.name === undefined || fact.action === 'rename') {
          for (const key of validation.keys()) if (key.startsWith(prefix)) validation.delete(key)
        } else if (fact.action === 'drop' || fact.guarded) validation.delete(prefix + fact.name)
        else validation.set(prefix + fact.name, fact.action === 'validate' ? true : fact.validated)
        state = { ...state, validation }
      } else if (
        (fact.kind === 'unknown' && fact.reason === 'semantics') ||
        (fact.kind === 'session' && fact.effect === 'unresolved')
      ) {
        state = {
          ...initial('unknown'),
          transaction: state.transaction,
          ...(fact.kind === 'unknown'
            ? { createdEnums: state.createdEnums, pendingLabels: state.pendingLabels }
            : qualifiedEnums(state)),
        }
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

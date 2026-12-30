import type {
  ConstraintEvidence,
  FieldEvidence,
  OperationFact,
  Relation,
} from '../operations/types'

type Node = NonNullable<
  NonNullable<Awaited<ReturnType<typeof import('libpg-query').parse>>['stmts']>[number]['stmt']
>
type Constraint = Extract<Node, { Constraint: unknown }>['Constraint']
type Column = Extract<Node, { ColumnDef: unknown }>['ColumnDef']
type Command = Extract<Node, { AlterTableCmd: unknown }>['AlterTableCmd']
type Emit = (fact: OperationFact, name: string, child?: number, target?: number) => void

function names(items: readonly Node[] | undefined) {
  return (items ?? []).flatMap((item) => ('String' in item ? [item.String.sval!] : []))
}
function typeName(type: Column['typeName']) {
  if (!type) return
  return (
    names(type.names)
      .join('.')
      .replace(/^pg_catalog\./, '') +
    (type.typmods
      ? '(' +
        type.typmods
          .map((mod) => ('A_Const' in mod && mod.A_Const.ival ? (mod.A_Const.ival.ival ?? 0) : '?'))
          .join(',') +
        ')'
      : '') +
    (type.arrayBounds ? '[]' : '')
  )
}
function reference(expr: Node | undefined) {
  if (expr && 'ColumnRef' in expr) return names(expr.ColumnRef.fields).at(-1)
  return
}

function defaultKind(expr: Node | undefined): FieldEvidence['value'] {
  if (!expr) return 'absent'
  if ('A_Const' in expr) return expr.A_Const.isnull ? 'null' : 'constant'
  if ('SQLValueFunction' in expr) return 'constant'
  if ('FuncCall' in expr) {
    const fn = names(expr.FuncCall.funcname)
      .join('.')
      .replace(/^pg_catalog\./, '')
    if (
      ['clock_timestamp', 'nextval', 'random', 'gen_random_uuid', 'uuid_generate_v4'].includes(fn)
    )
      return 'volatile'
    if (['now', 'transaction_timestamp', 'statement_timestamp'].includes(fn)) return 'constant'
  }
  return 'unknown'
}
function constraints(items: readonly Node[] | undefined) {
  return (items ?? []).flatMap((i) => ('Constraint' in i ? [i.Constraint] : []))
}
const categories: Record<string, ConstraintEvidence['category']> = {
  CONSTR_CHECK: 'check',
  CONSTR_FOREIGN: 'foreignKey',
  CONSTR_PRIMARY: 'primary',
  CONSTR_UNIQUE: 'unique',
  CONSTR_NOTNULL: 'notNull',
}
function constraint(c: Constraint) {
  const category = categories[c.contype!] ?? 'other'
  const test = c.raw_expr && 'NullTest' in c.raw_expr ? c.raw_expr.NullTest : undefined
  return {
    category,
    name: c.conname,
    validated: !c.skip_validation,
    enforced:
      category === 'primary' || category === 'unique' || category === 'notNull' || !!c.is_enforced,
    columns: names(c.keys ?? c.fk_attrs),
    proof: test?.nulltesttype === 'IS_NOT_NULL' ? reference(test.arg) : undefined,
    usingIndex: c.indexname,
  }
}
function field(col: Column) {
  const items = constraints(col.constraints)
  const find = (kind: string) => items.find((c) => c.contype === kind)
  const generated = find('CONSTR_GENERATED')
  const generation: FieldEvidence['generation'] = generated
    ? generated.generated_kind === 's'
      ? 'stored'
      : 'virtual'
    : find('CONSTR_IDENTITY')
      ? 'identity'
      : undefined
  const primary = !!find('CONSTR_PRIMARY')
  return {
    name: col.colname!,
    type: typeName(col.typeName),
    primary,
    generation,
    nullable: !primary && !find('CONSTR_NOTNULL') && generation !== 'identity',
    value: defaultKind(find('CONSTR_DEFAULT')?.raw_expr),
  }
}

export function tableDefinition(items: readonly Node[] | undefined) {
  const cols = (items ?? []).flatMap((i) => ('ColumnDef' in i ? [i.ColumnDef] : []))
  return {
    fields: cols.map(field),
    constraints: [
      ...constraints(items),
      ...cols.flatMap((col) => constraints(col.constraints)),
    ].map(constraint),
  }
}
export function domainChange(stmt: Node, emit: Emit) {
  const create = 'CreateDomainStmt' in stmt ? stmt.CreateDomainStmt : undefined
  const alter = 'AlterDomainStmt' in stmt ? stmt.AlterDomainStmt : undefined
  const relation = names(create?.domainname ?? alter?.typeName).map((name) => ({
    name,
    spelling: undefined,
  }))
  const check = alter?.def && 'Constraint' in alter.def ? alter.def.Constraint : undefined
  const constrained = constraints(create?.constraints).some((c) =>
    ['CONSTR_NOTNULL', 'CONSTR_CHECK'].includes(c.contype!),
  )
  emit(
    {
      kind: 'domain',
      relation,
      action: create
        ? 'create'
        : alter?.subtype === 'C' || alter?.subtype === 'O'
          ? 'add'
          : 'other',
      base: typeName(create?.typeName),
      constrained,
      validated: !check?.skip_validation,
    },
    relation.at(-1)!.name,
  )
}
export function attachable(index: Extract<Node, { IndexStmt: unknown }>['IndexStmt']) {
  const keys = (index.indexParams ?? []).flatMap((n) => ('IndexElem' in n ? [n.IndexElem] : []))
  return {
    columns: keys.map((k) => k.name!),
    eligible:
      !!index.unique &&
      !index.if_not_exists &&
      index.accessMethod === 'btree' &&
      !index.whereClause &&
      keys.length > 0 &&
      keys.every(
        (k) =>
          !!k.name &&
          !k.opclass &&
          !k.collation &&
          k.ordering !== 'SORTBY_DESC' &&
          k.nulls_ordering !== 'SORTBY_NULLS_FIRST',
      ),
  }
}
export function alterCommand(
  cmd: Command,
  relation: Relation,
  child: number,
  omitted: string[],
  emit: Emit,
) {
  const subtype = cmd.subtype!
  const def = cmd.def
  if (def && 'Constraint' in def) {
    const item = constraint(def.Constraint)
    emit({ kind: 'constraint', action: 'add', relation, ...item, omitted }, item.name ?? '', child)
  } else if (def && 'ATAlterConstraint' in def) {
    const change = def.ATAlterConstraint
    emit(
      {
        kind: 'constraint',
        action: 'alter',
        relation,
        name: change.conname,
        category: change.alterDeferrability && !change.initdeferred ? 'timing' : undefined,
        enforced:
          change.alterEnforceability || (change.alterDeferrability && !change.initdeferred)
            ? !!change.is_enforced
            : undefined,
        validated: 'unknown',
      },
      change.conname!,
      child,
    )
  } else if (subtype === 'AT_DropConstraint' || subtype === 'AT_ValidateConstraint') {
    const drop = subtype === 'AT_DropConstraint'
    emit(
      {
        kind: 'constraint',
        relation,
        name: cmd.name,
        action: drop ? 'drop' : 'validate',
        validated: drop ? 'unknown' : true,
      },
      cmd.name!,
      child,
    )
  } else if (def && 'ColumnDef' in def && subtype === 'AT_AddColumn') {
    const col = def.ColumnDef
    const item = field(col)
    emit(
      {
        kind: 'column',
        action: 'add',
        relation,
        guarded: !!cmd.missing_ok,
        subtype,
        ...item,
        defaultKnown: true,
        nullableKnown: true,
      },
      item.name,
      child,
    )
    constraints(col.constraints)
      .map(constraint)
      .filter((c) => ['primary', 'unique', 'check', 'foreignKey'].includes(c.category))
      .forEach((item, i) =>
        emit(
          { kind: 'constraint', relation, action: 'add', ...item, columns: [col.colname!] },
          item.name ?? col.colname!,
          child,
          i + 1,
        ),
      )
  } else if (
    [
      'AT_AlterColumnType',
      'AT_SetNotNull',
      'AT_DropNotNull',
      'AT_DropColumn',
      'AT_ColumnDefault',
    ].includes(subtype)
  ) {
    const col = def && 'ColumnDef' in def ? def.ColumnDef : undefined
    const nullable =
      subtype === 'AT_SetNotNull' ? false : subtype === 'AT_DropNotNull' ? true : undefined
    emit(
      {
        kind: 'column',
        action: subtype === 'AT_DropColumn' ? 'drop' : 'alter',
        relation,
        guarded: !!cmd.missing_ok,
        subtype,
        nullable,
        nullableKnown: nullable !== undefined,
        defaultKnown: subtype === 'AT_ColumnDefault',
        type: typeName(col?.typeName),
        transforms: !!col?.raw_default && reference(col.raw_default) !== cmd.name,
        omitted,
      },
      cmd.name!,
      child,
    )
  } else return false
  return true
}

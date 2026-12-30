import type { MigrationOperation, OperationFact, Relation } from '../operations/types'
import type { LintSource } from '../types'
import { sourceAt, type Token } from '../source/tokens'

type Statement = NonNullable<
  NonNullable<Awaited<ReturnType<typeof import('libpg-query').parse>>['stmts']>[number]['stmt']
>
type Timeout = Extract<OperationFact, { kind: 'timeout' }>
type Transaction = Extract<OperationFact, { kind: 'transaction' }>

function timeoutValue(
  setting: Extract<Statement, { VariableSetStmt: unknown }>['VariableSetStmt'],
): Timeout['value'] {
  if (['VAR_RESET', 'VAR_RESET_ALL', 'VAR_SET_DEFAULT'].includes(setting.kind ?? '')) return 'reset'
  const args = setting.args
  const arg = args?.[0]
  const value = arg && 'A_Const' in arg ? arg.A_Const : undefined
  if (setting.kind !== 'VAR_SET_VALUE' || args?.length !== 1 || !value) return 'unknown'
  const literal = value.ival ? String(value.ival.ival ?? 0) : value.sval?.sval
  const parsed = literal?.trim().match(/^(\d+)\s*(ms|s|min|h|d)?$/)
  if (!parsed) return 'unknown'
  return Number(parsed[1]) > 0 ? 'positive' : 'zero'
}

const actions: Readonly<Record<string, Transaction['action']>> = {
  TRANS_STMT_BEGIN: 'begin',
  TRANS_STMT_START: 'begin',
  TRANS_STMT_COMMIT: 'commit',
  TRANS_STMT_ROLLBACK: 'rollback',
  TRANS_STMT_SAVEPOINT: 'savepoint',
  TRANS_STMT_RELEASE: 'release',
  TRANS_STMT_ROLLBACK_TO: 'rollbackTo',
}

export function postgresOperations(
  stmt: Statement,
  text: string,
  tokens: readonly Token[],
  source: LintSource,
  statement: number,
  offset: number,
): MigrationOperation[] {
  const result: MigrationOperation[] = []
  function emit(fact: OperationFact, name: string, child = 0, target = 0, token?: Token) {
    const start = token?.start ?? tokens[0]?.start ?? 0
    const end = token?.end ?? tokens.at(-1)?.end ?? text.length
    const relation = 'relation' in fact ? fact.relation : []
    result.push({
      fact,
      order: [0, 0, 0, statement, child, target],
      provenance: 'sql',
      continuity: statement || child || target ? 'same' : 'new',
      anchor: {
        origin: 'sql',
        dialect: 'postgresql',
        kind: fact.kind,
        name,
        source: sourceAt(source, text, start, end),
        schema: relation.at(-2)?.name,
        table: relation.at(-1)?.name,
        spelling: token?.text,
        quoted: token?.quoted,
      },
    })
  }
  function components(names: string[], start: number): Relation {
    return names.map((name, i) => {
      const token = tokens[start + i * 2]
      return { name, spelling: token?.value === name ? token.text : undefined }
    })
  }
  const tx = 'TransactionStmt' in stmt ? stmt.TransactionStmt : undefined
  const set = 'VariableSetStmt' in stmt ? stmt.VariableSetStmt : undefined
  const index = 'IndexStmt' in stmt ? stmt.IndexStmt : undefined
  const create = 'CreateStmt' in stmt ? stmt.CreateStmt : undefined
  const alter = 'AlterTableStmt' in stmt ? stmt.AlterTableStmt : undefined
  const drop = 'DropStmt' in stmt ? stmt.DropStmt : undefined
  const table = index?.relation ?? create?.relation ?? alter?.relation
  const location = table?.location ?? -1
  const start =
    location >= offset
      ? Buffer.from(text)
          .subarray(0, location - offset)
          .toString().length
      : -1
  const first = tokens.findIndex((t) => t.start === start)
  const relation = components(
    [table?.catalogname, table?.schemaname, table?.relname].filter((n): n is string => !!n),
    first,
  )
  const name = table?.relname ?? ''
  if ('SelectStmt' in stmt) {
    const select = stmt.SelectStmt
    const neutral =
      Object.keys(select).every((key) => ['targetList', 'limitOption', 'op'].includes(key)) &&
      select.targetList?.every(
        (item) => 'ResTarget' in item && item.ResTarget.val && 'A_Const' in item.ResTarget.val,
      )
    if (neutral) emit({ kind: 'session', effect: 'neutral' }, 'select')
    else if (
      select.targetList?.some(
        (item) => 'ResTarget' in item && item.ResTarget.val && 'FuncCall' in item.ResTarget.val,
      )
    )
      emit({ kind: 'session', effect: 'unresolved' }, 'select')
    else emit({ kind: 'unknown', reason: 'semantics' }, 'statement')
  } else if ('RenameStmt' in stmt) emit({ kind: 'session', effect: 'identity' }, 'rename')
  else if (tx)
    emit(
      {
        kind: 'transaction',
        action: actions[tx.kind ?? ''] ?? 'unknown',
        chain: !!tx.chain,
        name: tx.savepoint_name,
      },
      'transaction',
    )
  else if (set) {
    const setting = set.kind === 'VAR_RESET_ALL' ? 'all' : set.name
    if (setting === 'all' || setting === 'lock_timeout' || setting === 'statement_timeout')
      emit({ kind: 'timeout', setting, value: timeoutValue(set), local: !!set.is_local }, setting)
    else
      emit(
        {
          kind: 'session',
          effect: ['search_path', 'role', 'session_authorization', 'schema'].includes(setting ?? '')
            ? 'identity'
            : 'neutral',
        },
        'setting',
      )
  } else if (index) {
    const token = tokens.slice(0, first).findLast((t) => t.value === index.idxname)
    emit(
      {
        kind: 'index',
        action: 'create',
        relation,
        concurrent: !!index.concurrent,
        guarded: !!index.if_not_exists,
        cascade: false,
        targets: 1,
      },
      index.idxname ?? '',
      0,
      0,
      token,
    )
  } else if (create)
    emit(
      {
        kind: 'table',
        action: 'create',
        relation,
        guarded: !!create.if_not_exists,
        ...(table?.relpersistence === 't'
          ? { subtype: 'temporary' }
          : create.partspec
            ? { subtype: 'partitioned' }
            : {}),
      },
      name,
    )
  else if (alter?.objtype === 'OBJECT_TABLE') {
    alter.cmds?.forEach((node, child) => {
      const cmd = 'AlterTableCmd' in node ? node.AlterTableCmd : undefined
      const subtype = cmd?.subtype ?? 'unknown'
      const constraint = cmd?.def && 'Constraint' in cmd.def ? cmd.def.Constraint : undefined
      if (
        subtype === 'AT_AddConstraint' ||
        subtype === 'AT_ValidateConstraint' ||
        subtype === 'AT_DropConstraint'
      ) {
        const action =
          subtype === 'AT_AddConstraint'
            ? 'add'
            : subtype === 'AT_ValidateConstraint'
              ? 'validate'
              : 'drop'
        const key = constraint?.conname ?? cmd?.name
        emit(
          {
            kind: 'constraint',
            relation,
            action,
            name: key,
            validated: constraint
              ? !constraint.skip_validation
              : action === 'validate'
                ? true
                : 'unknown',
          },
          key ?? '',
          child,
        )
      } else
        emit(
          { kind: 'table', action: 'alter', relation, guarded: !!alter.missing_ok, subtype },
          name,
          child,
        )
    })
  } else if (drop && (drop.removeType === 'OBJECT_INDEX' || drop.removeType === 'OBJECT_TABLE')) {
    let cursor = 2 + Number(!!drop.concurrent) + 2 * Number(!!drop.missing_ok)
    const objects = drop.objects ?? []
    objects.forEach((object, target) => {
      const names =
        'List' in object
          ? (object.List.items?.map((item) => ('String' in item ? (item.String.sval ?? '') : '')) ??
            [])
          : []
      const targetRelation = components(names, cursor)
      cursor += names.length * 2
      const guarded = !!drop.missing_ok
      emit(
        drop.removeType === 'OBJECT_INDEX'
          ? {
              kind: 'index',
              action: 'drop',
              relation: targetRelation,
              guarded,
              concurrent: !!drop.concurrent,
              cascade: drop.behavior === 'DROP_CASCADE',
              targets: objects.length,
            }
          : { kind: 'table', action: 'drop', relation: targetRelation, guarded },
        names.at(-1) ?? '',
        0,
        target,
        tokens[cursor - 2],
      )
    })
  } else emit({ kind: 'unknown', reason: 'semantics' }, 'statement')
  return result
}

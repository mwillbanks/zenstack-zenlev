import { accessOperations, rowSecurity } from './access'
import { correctness } from './correctness'
import { objectOperations, tablePolicies } from './operation-policy'
import { alterCommand, attachable, domainChange, tableDefinition } from './table-changes'
import type { MigrationOperation, OperationFact, Relation } from '../operations/types'
import type { LintSource } from '../types'
import { authoredNames, sourceAt, type Token } from '../source/tokens'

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

type Options = Extract<Statement, { VacuumStmt: unknown }>['VacuumStmt']['options']
function enabled(options: Options, name: string) {
  for (const option of options ?? []) {
    if (!('DefElem' in option) || option.DefElem.defname !== name) continue
    const arg = option.DefElem.arg
    if (!arg) return true
    if ('Boolean' in arg) return !!arg.Boolean.boolval
    if ('Integer' in arg) return arg.Integer.ival === 1
    return 'String' in arg && /^(?:true|on|yes|1)$/i.test(arg.String.sval ?? '')
  }
  return false
}

function references(
  node: unknown,
  evidence: { uses: string[]; unqualified: boolean; sideEffects: boolean },
  visible: ReadonlySet<string>,
  field = '',
) {
  if (!node || typeof node !== 'object') return
  if (
    'relname' in node &&
    typeof node.relname === 'string' &&
    !('schemaname' in node) &&
    (field !== 'RangeVar' || !visible.has(node.relname))
  )
    evidence.unqualified = true
  if (
    'FuncCall' in node ||
    (field === 'ctequery' &&
      ('InsertStmt' in node || 'UpdateStmt' in node || 'DeleteStmt' in node || 'MergeStmt' in node))
  )
    evidence.sideEffects = true
  if ('TypeCast' in node) {
    const cast = (node as Extract<Statement, { TypeCast: unknown }>).TypeCast
    const value = cast.arg && 'A_Const' in cast.arg ? cast.arg.A_Const.sval?.sval : undefined
    if (value !== undefined)
      evidence.uses.push(JSON.stringify([enumKey(cast.typeName?.names), value]))
  }
  // Nonrecursive CTE bodies can see earlier siblings, but not themselves.
  if ('withClause' in node) {
    const clause = node.withClause as Extract<
      Statement,
      { SelectStmt: unknown }
    >['SelectStmt']['withClause']
    const aliases = new Set(visible)
    const entries =
      clause?.ctes?.flatMap((item) => ('CommonTableExpr' in item ? [item.CommonTableExpr] : [])) ??
      []
    if (clause?.recursive) for (const entry of entries) aliases.add(entry.ctename!)
    for (const entry of entries) {
      references(entry.ctequery, evidence, aliases, 'ctequery')
      aliases.add(entry.ctename!)
    }
    visible = aliases
  }
  for (const [key, child] of Object.entries(node))
    if (key !== 'withClause') references(child, evidence, visible, key)
}
function enumKey(names: readonly Statement[] | undefined) {
  return JSON.stringify(names?.flatMap((item) => ('String' in item ? [item.String.sval] : [])))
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
  const uses: string[] = []
  const evidence = { uses, unqualified: false, sideEffects: false }
  references(stmt, evidence, new Set())
  if ('DropStmt' in stmt && stmt.DropStmt.removeType === 'OBJECT_TABLE')
    evidence.unqualified = !!stmt.DropStmt.objects?.some(
      (item) => 'List' in item && item.List.items?.length === 1,
    )
  const addition =
    'AlterEnumStmt' in stmt && stmt.AlterEnumStmt.oldVal === undefined
      ? stmt.AlterEnumStmt
      : undefined
  function emit(fact: OperationFact, name: string, child = 0, target = 0, token?: Token) {
    const start = token?.start ?? tokens[0]?.start ?? 0
    const end = token?.end ?? tokens.at(-1)?.end ?? text.length
    const relation = 'relation' in fact ? fact.relation : []
    result.push({
      ...(!result.length
        ? { authored: authoredNames(tokens, [], 'postgresql', text, source, evidence.unqualified) }
        : {}),
      ...(uses.length && !result.length ? { enumUses: uses } : {}),
      ...(addition
        ? {
            enumChange: {
              key: enumKey(addition.typeName),
              label: addition.newVal!,
              guarded: !!addition.skipIfNewValExists,
            },
          }
        : {}),
      fact,
      order: [0, 0, 0, statement, child, target],
      provenance: 'sql',
      continuity: statement || child || target ? 'same' : 'new',
      anchor: {
        origin: 'sql',
        dialect: 'postgresql',
        kind: fact.kind === 'object' ? fact.objectKind : fact.kind,
        ...(fact.kind === 'object'
          ? {
              signature: fact.signature,
              ...(fact.variant.startsWith('drop') ? { action: 'drop' as const } : {}),
            }
          : 'action' in fact && fact.action === 'drop'
            ? { action: 'drop' as const }
            : {}),
        ...('signature' in fact ? { signature: fact.signature } : {}),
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
  const reindex = 'ReindexStmt' in stmt ? stmt.ReindexStmt : undefined
  const cluster = 'ClusterStmt' in stmt ? stmt.ClusterStmt : undefined
  const vacuum = 'VacuumStmt' in stmt ? stmt.VacuumStmt : undefined
  const insert = 'InsertStmt' in stmt ? stmt.InsertStmt : undefined
  const table =
    insert?.relation ??
    index?.relation ??
    create?.relation ??
    alter?.relation ??
    reindex?.relation ??
    cluster?.relation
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
  accessOperations(stmt, tokens, emit)
  if (result.length) return result
  if (objectOperations(stmt, tokens, emit) && result.length) {
    correctness(stmt, text, tokens, offset, emit)
    return result
  }
  if ('CreateEnumStmt' in stmt) {
    const relation = (stmt.CreateEnumStmt.typeName ?? []).flatMap((item) =>
      'String' in item ? [{ name: item.String.sval!, spelling: undefined }] : [],
    )
    emit({ kind: 'enum', action: 'create', relation, guarded: false }, relation.at(-1)!.name)
  } else if ('CreateDomainStmt' in stmt || 'AlterDomainStmt' in stmt) domainChange(stmt, emit)
  else if (insert) {
    const query = insert.selectStmt
    if (evidence.sideEffects) emit({ kind: 'session', effect: 'unresolved' }, 'insert')
    emit(
      {
        kind: 'rows',
        relation,
        populated:
          !insert.onConflictClause && query && 'SelectStmt' in query && query.SelectStmt.valuesLists
            ? true
            : 'unknown',
      },
      name,
      result.length,
    )
  } else if (reindex) {
    const scope = reindex.kind?.replace('REINDEX_OBJECT_', '') ?? ''
    emit(
      { kind: 'reindex', scope, relation, concurrent: enabled(reindex.params, 'concurrently') },
      reindex.name ?? name,
    )
  } else if (cluster) emit({ kind: 'maintenance', action: 'cluster', relation }, name)
  else if (vacuum?.is_vacuumcmd) {
    const action = enabled(vacuum.options, 'full') ? 'vacuumFull' : 'vacuum'
    if (!vacuum.rels?.length) emit({ kind: 'maintenance', action, relation: [] }, '')
    vacuum.rels?.forEach((item, target) => {
      const rel = 'VacuumRelation' in item ? item.VacuumRelation.relation : undefined
      const names = [rel?.catalogname, rel?.schemaname, rel?.relname].filter(
        (n): n is string => !!n,
      )
      emit(
        {
          kind: 'maintenance',
          action,
          relation: names.map((name) => ({ name, spelling: undefined })),
        },
        rel?.relname ?? '',
        0,
        target,
      )
    })
  } else if ('SelectStmt' in stmt) {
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
    if (setting === 'timezone') {
      const arg = set.args?.[0]
      const value = arg && 'A_Const' in arg ? arg.A_Const.sval?.sval : undefined
      emit(
        {
          kind: 'timezone',
          local: !!set.is_local,
          utc: value ? /^(UTC|GMT|Etc\/UTC)$/i.test(value) : 'unknown',
        },
        setting,
      )
    } else if (setting === 'all' || setting === 'lock_timeout' || setting === 'statement_timeout')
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
        ...attachable(index),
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
        ...tableDefinition(create.tableElts),
        ...(table?.relpersistence === 't'
          ? { subtype: 'temporary' }
          : create.partspec
            ? { subtype: 'partitioned' }
            : {}),
      },
      name,
    )
  else if (alter?.objtype === 'OBJECT_TABLE') {
    const omitted = (alter.cmds ?? []).flatMap((n) =>
      'AlterTableCmd' in n && n.AlterTableCmd.subtype === 'AT_DropConstraint'
        ? [n.AlterTableCmd.name!]
        : [],
    )
    alter.cmds?.forEach((node, child) => {
      const cmd = 'AlterTableCmd' in node ? node.AlterTableCmd : undefined
      const subtype = cmd?.subtype ?? 'unknown'
      const partition = cmd?.def && 'PartitionCmd' in cmd.def ? cmd.def.PartitionCmd : undefined
      if (
        partition &&
        (subtype === 'AT_DetachPartition' || subtype === 'AT_DetachPartitionFinalize')
      ) {
        emit(
          {
            kind: 'detach',
            relation,
            concurrent: !!partition.concurrent,
            finalize: subtype === 'AT_DetachPartitionFinalize',
          },
          partition.name?.relname ?? '',
          child,
        )
        return
      }
      const access = rowSecurity[subtype]
      if (access) {
        emit({ kind: 'access', variant: access, relation }, name, child)
        return
      }
      const variant = tablePolicies[subtype]
      if (variant) {
        const replica =
          cmd?.def && 'ReplicaIdentityStmt' in cmd.def ? cmd.def.ReplicaIdentityStmt : undefined
        const parent = cmd?.def && 'RangeVar' in cmd.def ? cmd.def.RangeVar : undefined
        emit(
          {
            kind: 'object',
            objectKind:
              variant === 'disableTrigger'
                ? 'trigger'
                : variant === 'replicaIdentity' || variant === 'detachInheritance'
                  ? 'table'
                  : 'column',
            variant,
            relation,
            guarded: !!cmd?.missing_ok,
            cascade: cmd?.behavior === 'DROP_CASCADE',
            modifier: replica?.identity_type ?? subtype,
          },
          cmd?.name ??
            replica?.name ??
            parent?.relname ??
            (subtype === 'AT_DisableTrigAll'
              ? 'ALL'
              : subtype === 'AT_DisableTrigUser'
                ? 'USER'
                : name),
          child,
        )
        return
      }
      if (
        !cmd ||
        !alterCommand(cmd, relation, child, omitted, (fact, key, index, target) =>
          emit(
            fact.kind === 'column' && subtype === 'AT_ColumnDefault'
              ? { ...fact, subtype: cmd.def ? 'setDefault' : 'dropDefault' }
              : (fact.kind === 'constraint' || fact.kind === 'column') && fact.action === 'drop'
                ? { ...fact, cascade: cmd.behavior === 'DROP_CASCADE', guarded: !!cmd.missing_ok }
                : fact,
            key,
            index,
            target,
          ),
        )
      )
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
          : {
              kind: 'table',
              action: 'drop',
              relation: targetRelation,
              guarded,
              cascade: drop.behavior === 'DROP_CASCADE',
            },
        names.at(-1) ?? '',
        0,
        target,
        tokens[cursor - 2],
      )
    })
  } else emit({ kind: 'unknown', reason: 'semantics' }, 'statement')
  correctness(stmt, text, tokens, offset, emit)
  return result
}

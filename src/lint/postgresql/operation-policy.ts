import type { OperationFact, PolicyVariant, Relation } from '../operations/types'
import { groups, identifier, keyword, topLevel, typeName, type Token } from '../source/tokens'

type Statement = NonNullable<
  NonNullable<Awaited<ReturnType<typeof import('libpg-query').parse>>['stmts']>[number]['stmt']
>
type Emit = (
  fact: OperationFact,
  name: string,
  child?: number,
  target?: number,
  token?: Token,
) => void
export const tablePolicies: Readonly<Record<string, PolicyVariant>> = {
  AT_DisableTrig: 'disableTrigger',
  AT_DisableTrigUser: 'disableTrigger',
  AT_DisableTrigAll: 'disableTrigger',
  AT_ReplicaIdentity: 'replicaIdentity',
  AT_DropInherit: 'detachInheritance',
  AT_SetIdentity: 'alterIdentity',
  AT_DropIdentity: 'alterIdentity',
  AT_AddIdentity: 'alterIdentity',
  AT_SetExpression: 'setExpression',
  AT_DropExpression: 'dropExpression',
}
const drops: Readonly<Record<string, PolicyVariant>> = {
  OBJECT_FUNCTION: 'dropFunction',
  OBJECT_VIEW: 'dropView',
  OBJECT_MATVIEW: 'dropView',
  OBJECT_FOREIGN_TABLE: 'dropTable',
  OBJECT_TRIGGER: 'dropTrigger',
  OBJECT_TYPE: 'dropType',
  OBJECT_SEQUENCE: 'dropSequence',
  OBJECT_DOMAIN: 'dropDomain',
  OBJECT_SCHEMA: 'dropSchema',
  OBJECT_EXTENSION: 'dropExtension',
}

export function objectOperations(stmt: Statement, tokens: readonly Token[], emit: Emit) {
  const drop = 'DropStmt' in stmt ? stmt.DropStmt : undefined
  const database = 'DropdbStmt' in stmt ? stmt.DropdbStmt : undefined
  const rename = 'RenameStmt' in stmt ? stmt.RenameStmt : undefined
  const move = 'AlterObjectSchemaStmt' in stmt ? stmt.AlterObjectSchemaStmt : undefined
  const seq = 'AlterSeqStmt' in stmt ? stmt.AlterSeqStmt : undefined
  const truncate = 'TruncateStmt' in stmt ? stmt.TruncateStmt : undefined
  const guarded = !!(
    drop?.missing_ok ||
    database?.missing_ok ||
    rename?.missing_ok ||
    move?.missing_ok ||
    seq?.missing_ok
  )
  const cascade = (drop ?? truncate)?.behavior === 'DROP_CASCADE'
  const parts = topLevel(tokens)
  let cursor = truncate ? 1 : 2
  if (keyword(tokens[cursor], 'TABLE') && truncate) cursor++
  if (guarded) cursor += 2
  if (keyword(tokens[cursor], 'ONLY')) cursor++
  if (keyword(tokens[1], 'OR')) {
    cursor = 4
    if (
      keyword(tokens[3], 'TEMP') ||
      keyword(tokens[3], 'TEMPORARY') ||
      keyword(tokens[3], 'RECURSIVE')
    )
      cursor++
    if (keyword(tokens[cursor], 'VIEW')) cursor++
  }
  if (keyword(tokens[1], 'MATERIALIZED') || keyword(tokens[1], 'FOREIGN')) cursor++
  function send(
    variant: PolicyVariant,
    objectKind: string,
    child = 0,
    target = 0,
    modifier?: string,
  ) {
    const start = tokens[cursor]!
    const item = identifier(tokens, cursor)
    if (!item) return
    const relation: Relation = [
      ...(item.schema ? [{ name: item.schema, spelling: start.text }] : []),
      { name: item.name, spelling: item.token.text },
    ]
    if (truncate && !cascade) {
      emit(
        { kind: 'table', relation, action: 'alter', guarded: false, subtype: 'truncate' },
        item.name,
        child,
        target,
        item.token,
      )
      return
    }
    const signature =
      objectKind === 'function' && variant !== 'replaceFunction' && keyword(tokens[item.end], '(')
        ? groups(tokens, item.end).map(typeName).join(',')
        : undefined
    const parent =
      variant === 'dropTrigger' || (rename?.relation && keyword(tokens[item.end], 'ON'))
        ? identifier(tokens, item.end + 1)
        : undefined
    const subject = parent
      ? [
          ...(parent.schema ? [{ name: parent.schema, spelling: tokens[item.end + 1]?.text }] : []),
          { name: parent.name, spelling: parent.token.text },
        ]
      : relation
    const destination =
      rename && rename.newname
        ? [...relation.slice(0, -1), { name: rename.newname, spelling: tokens.at(-1)?.text }]
        : move && move.newschema
          ? [{ name: move.newschema, spelling: tokens.at(-1)?.text }, relation.at(-1)!]
          : undefined
    const name = rename?.subname ?? item.name
    emit(
      {
        kind: 'object',
        variant,
        objectKind,
        relation: subject,
        guarded,
        cascade,
        signature,
        destination,
        modifier,
      },
      name,
      child,
      target,
      item.token,
    )
  }
  const variant = drops[drop?.removeType ?? '']
  if (variant || truncate) {
    const targets = drop?.objects ?? truncate?.relations ?? []
    for (let i = 0; i < targets.length; i++) {
      if (i) {
        const comma = parts.find((t) => t.start > tokens[cursor]!.start && keyword(t, ','))!
        cursor = tokens.indexOf(comma) + 1
        if (keyword(tokens[cursor], 'ONLY')) cursor++
      }
      send(
        variant ?? 'truncateCascade',
        drop ? drop.removeType!.slice(7).toLowerCase() : 'table',
        0,
        i,
      )
    }
  } else if (database) send('dropDatabase', 'database')
  else if (rename || move) {
    const kind = (rename?.renameType ?? move?.objectType ?? '').slice(7).toLowerCase()
    if (!identifier(tokens, cursor)) return false
    if (move) send(kind === 'extension' ? 'extensionOptions' : 'moveSchema', kind)
    else
      send(
        kind === 'column' ? 'renameColumn' : kind === 'table' ? 'renameTable' : 'renameObject',
        kind,
      )
  } else if ('ViewStmt' in stmt && stmt.ViewStmt.replace) send('replaceView', 'view')
  else if (
    'CreateFunctionStmt' in stmt &&
    stmt.CreateFunctionStmt.replace &&
    !stmt.CreateFunctionStmt.is_procedure
  )
    send('replaceFunction', 'function')
  else if ('AlterEnumStmt' in stmt && stmt.AlterEnumStmt.oldVal === undefined)
    send(
      'addEnumValue',
      'enum',
      0,
      0,
      stmt.AlterEnumStmt.newValNeighbor === undefined
        ? 'append'
        : stmt.AlterEnumStmt.newValIsAfter
          ? 'after'
          : 'before',
    )
  else if ('AlterTableStmt' in stmt && stmt.AlterTableStmt.objtype === 'OBJECT_TYPE') {
    stmt.AlterTableStmt.cmds?.forEach((node, i) => {
      if ('AlterTableCmd' in node && node.AlterTableCmd.subtype === 'AT_AddColumn') {
        const def = node.AlterTableCmd.def
        send(
          'addAttribute',
          'type',
          i,
          0,
          def && 'ColumnDef' in def ? def.ColumnDef.colname : undefined,
        )
      }
    })
  } else if (seq) {
    seq.options?.forEach((option, i) => {
      const key = 'DefElem' in option ? option.DefElem.defname : undefined
      if (
        key &&
        ['start', 'restart', 'increment', 'minvalue', 'maxvalue', 'cycle', 'cache', 'as'].includes(
          key,
        )
      )
        send(
          key === 'start'
            ? 'sequenceStart'
            : key === 'restart'
              ? 'sequenceRestart'
              : 'sequenceValues',
          'sequence',
          i,
          0,
          key,
        )
    })
  } else if ('AlterExtensionStmt' in stmt) send('extensionUpdate', 'extension')
  else if ('AlterExtensionContentsStmt' in stmt)
    send(
      'extensionMembership',
      'extension',
      0,
      0,
      stmt.AlterExtensionContentsStmt.action === 1 ? 'add' : 'drop',
    )
  else return false
  return true
}

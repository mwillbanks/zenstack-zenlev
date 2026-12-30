import type { OperationFact, Relation } from '../operations/types'
import { groups, identifier, keyword, topLevel, words, type Token } from '../source/tokens'

type Statement = NonNullable<
  NonNullable<Awaited<ReturnType<typeof import('libpg-query').parse>>['stmts']>[number]['stmt']
>
type Node = NonNullable<Extract<Statement, { GrantStmt: unknown }>['GrantStmt']['objects']>[number]
type Access = Extract<OperationFact, { kind: 'access' }>
type Option = Extract<OperationFact, { kind: 'option' }>
type Emit = (fact: Access | Option, name: string, child?: number, target?: number) => void

export const rowSecurity: Readonly<Record<string, Access['variant']>> = {
  AT_EnableRowSecurity: 'enableRls',
  AT_DisableRowSecurity: 'disableRls',
  AT_ForceRowSecurity: 'forceRls',
  AT_NoForceRowSecurity: 'removeForce',
}

function relation(...names: (string | undefined)[]): Relation {
  return names.flatMap((name) => (name ? [{ name, spelling: undefined }] : []))
}
function names(nodes: Node[] = []): string[] {
  return nodes.flatMap((node) => {
    if ('String' in node) return node.String.sval ?? []
    if ('AccessPriv' in node) return node.AccessPriv.priv_name ?? 'all'
    if ('RoleSpec' in node) return node.RoleSpec.rolename ?? node.RoleSpec.roletype ?? []
    if ('DefElem' in node) return node.DefElem.defname ?? []
    return []
  })
}

function grants(stmt: Statement, tokens: readonly Token[], emit: Emit) {
  if ('GrantRoleStmt' in stmt) {
    const grant = stmt.GrantRoleStmt
    const options = names(grant.opt)
    const recipients = names(grant.grantee_roles)
    names(grant.granted_roles).forEach((name, target) =>
      emit(
        {
          kind: 'access',
          variant: grant.is_grant
            ? 'grantMembership'
            : options.length
              ? 'revokeOption'
              : 'revokeMembership',
          objectKind: 'role',
          relation: relation(name),
          recipients,
          options,
        },
        name,
        0,
        target,
      ),
    )
  }
  if ('GrantStmt' in stmt) {
    const grant = stmt.GrantStmt
    const privileges = grant.privileges ? names(grant.privileges) : ['all']
    const recipients = names(grant.grantees)
    const top = topLevel(tokens)
    let cursor = top.findIndex((token) => keyword(token, 'ON')) + 1
    grant.objects?.forEach((node, target) => {
      const parts =
        'RangeVar' in node
          ? relation(node.RangeVar.catalogname, node.RangeVar.schemaname, node.RangeVar.relname)
          : relation(
              ...names(
                'ObjectWithArgs' in node
                  ? node.ObjectWithArgs.objname
                  : 'List' in node
                    ? node.List.items
                    : [node],
              ),
            )
      let signature: string | undefined
      if ('ObjectWithArgs' in node && !node.ObjectWithArgs.args_unspecified) {
        const start = top.findIndex((token, i) => i >= cursor && keyword(token, '('))
        if (start >= 0) {
          signature = groups(tokens, tokens.indexOf(top[start]!)).map(words).join(',')
          cursor = start + 1
        }
      }
      const name = parts.at(-1)?.name
      if (name)
        emit(
          {
            kind: 'access',
            variant: grant.is_grant
              ? 'grantPrivilege'
              : grant.grant_option
                ? 'revokeOption'
                : 'revokePrivilege',
            objectKind: grant.objtype,
            signature,
            relation: parts,
            privileges,
            recipients,
            options: grant.grant_option ? ['grant'] : [],
          },
          name,
          0,
          target,
        )
    })
  }
}

function action(kind?: string) {
  return kind?.startsWith('VAR_RESET') ? 'reset' : 'set'
}

export function accessOperations(stmt: Statement, tokens: readonly Token[], emit: Emit) {
  const policy =
    'CreatePolicyStmt' in stmt
      ? stmt.CreatePolicyStmt
      : 'AlterPolicyStmt' in stmt
        ? stmt.AlterPolicyStmt
        : undefined
  if (policy?.policy_name && policy.table?.relname) {
    const { policy_name: name, table } = policy
    const subject = relation(table.catalogname, table.schemaname, table.relname)
    const send = (variant: Access['variant'], child: number) =>
      emit(
        { kind: 'access', variant, relation: subject, recipients: names(policy.roles) },
        name,
        child,
      )
    if ('CreatePolicyStmt' in stmt) send('createPolicy', 0)
    else {
      if (policy.roles) send('policyRoles', 0)
      if (policy.qual) send('policyUsing', 1)
      if (policy.with_check) send('policyCheck', 2)
    }
    return
  }
  if ('DropStmt' in stmt && stmt.DropStmt.removeType === 'OBJECT_POLICY') {
    const item = stmt.DropStmt.objects?.[0]
    const parts = names(item && 'List' in item ? item.List.items : [])
    const name = parts.pop()
    if (name && parts.length)
      emit({ kind: 'access', variant: 'dropPolicy', relation: relation(...parts) }, name)
    return
  }
  function option(
    variant: Option['variant'],
    subject: Relation,
    change: Option['action'],
    child = 0,
    signature?: string,
    database?: string,
  ) {
    const name = subject.at(-1)?.name
    if (name)
      emit(
        { kind: 'option', variant, relation: subject, action: change, signature, database },
        name,
        child,
      )
  }
  if ('AlterSystemStmt' in stmt)
    option('system', relation('system'), action(stmt.AlterSystemStmt.setstmt?.kind))
  else if ('AlterRoleSetStmt' in stmt) {
    const { role, database, setstmt } = stmt.AlterRoleSetStmt
    option(
      'role',
      relation(role?.rolename ?? role?.roletype ?? 'ALL'),
      action(setstmt?.kind),
      0,
      undefined,
      database,
    )
  } else if ('AlterDatabaseSetStmt' in stmt) {
    const { dbname, setstmt } = stmt.AlterDatabaseSetStmt
    option('database', relation(dbname), action(setstmt?.kind))
  } else if ('AlterRoleStmt' in stmt) {
    const { role, options } = stmt.AlterRoleStmt
    options?.forEach((_, i) =>
      option('role', relation(role?.rolename ?? role?.roletype), 'attribute', i),
    )
  } else if ('AlterDatabaseStmt' in stmt) {
    const { dbname, options } = stmt.AlterDatabaseStmt
    options?.forEach((_, i) => option('database', relation(dbname), 'attribute', i))
  } else if ('AlterFunctionStmt' in stmt && stmt.AlterFunctionStmt.objtype === 'OBJECT_FUNCTION') {
    const { func, actions } = stmt.AlterFunctionStmt
    const item = identifier(tokens, 2)
    const signature =
      item && keyword(tokens[item.end], '(')
        ? groups(tokens, item.end).map(words).join(',')
        : undefined
    actions?.forEach((node, i) => {
      const arg = 'DefElem' in node ? node.DefElem.arg : undefined
      option(
        'function',
        relation(...names(func?.objname)),
        arg && 'VariableSetStmt' in arg ? action(arg.VariableSetStmt.kind) : 'attribute',
        i,
        signature,
      )
    })
  } else if ('AlterTableStmt' in stmt && stmt.AlterTableStmt.objtype === 'OBJECT_VIEW') {
    const { relation: view, cmds } = stmt.AlterTableStmt
    cmds?.forEach((node, i) => {
      const cmd = 'AlterTableCmd' in node ? node.AlterTableCmd.subtype : undefined
      if (cmd === 'AT_SetRelOptions' || cmd === 'AT_ResetRelOptions')
        option(
          'view',
          relation(view?.schemaname, view?.relname),
          cmd === 'AT_SetRelOptions' ? 'set' : 'reset',
          i,
        )
    })
  } else grants(stmt, tokens, emit)
}

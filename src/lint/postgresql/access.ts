import type { OperationFact, Relation } from '../operations/types'
import { groups, identifier, keyword, topLevel, typeName, type Token } from '../source/tokens'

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
function roleName(role?: { rolename?: string; roletype?: string }) {
  return role?.rolename ?? role?.roletype?.replace(/^ROLESPEC_/, '')
}
function names(nodes: Node[] = []): string[] {
  return nodes.flatMap((node) => {
    if ('String' in node) return node.String.sval ?? []
    if ('AccessPriv' in node) return node.AccessPriv.priv_name ?? 'all'
    if ('RoleSpec' in node) return roleName(node.RoleSpec) ?? []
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
  const defaults =
    'AlterDefaultPrivilegesStmt' in stmt ? stmt.AlterDefaultPrivilegesStmt : undefined
  const grant = 'GrantStmt' in stmt ? stmt.GrantStmt : defaults?.action
  if (grant) {
    const privileges = grant.privileges ? names(grant.privileges) : ['all']
    const recipients = names(grant.grantees)
    const access = {
      kind: 'access',
      variant: grant.is_grant
        ? 'grantPrivilege'
        : grant.grant_option
          ? 'revokeOption'
          : 'revokePrivilege',
      objectKind: grant.objtype,
      privileges,
      recipients,
      options: grant.grant_option ? ['grant'] : [],
    } as const
    if (defaults) {
      const scope = (key: string) =>
        defaults.options?.flatMap((node) => {
          if (!('DefElem' in node) || node.DefElem.defname !== key) return []
          const arg = node.DefElem.arg
          return arg && 'List' in arg ? names(arg.List.items) : []
        }) ?? []
      const roles = scope('roles')
      const schemas = scope('schemas')
      let target = 0
      for (const role of roles.length ? roles : [undefined]) {
        for (const schema of schemas.length ? schemas : [undefined]) {
          const name = role
            ? 'DEFAULT PRIVILEGES FOR ROLE ' + role
            : (schema ?? 'DEFAULT PRIVILEGES')
          emit({ ...access, relation: relation(schema) }, name, 0, target++)
        }
      }
      return
    }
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
          signature = groups(tokens, tokens.indexOf(top[start]!)).map(typeName).join(',')
          cursor = start + 1
        }
      }
      const name = parts.at(-1)?.name
      if (name) emit({ ...access, signature, relation: parts }, name, 0, target)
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
    option('role', relation(roleName(role) ?? 'ALL'), action(setstmt?.kind), 0, undefined, database)
  } else if ('AlterDatabaseSetStmt' in stmt) {
    const { dbname, setstmt } = stmt.AlterDatabaseSetStmt
    option('database', relation(dbname), action(setstmt?.kind))
  } else if ('AlterRoleStmt' in stmt) {
    const { role, options } = stmt.AlterRoleStmt
    options?.forEach((_, i) => option('role', relation(roleName(role)), 'attribute', i))
  } else if ('AlterDatabaseStmt' in stmt) {
    const { dbname, options } = stmt.AlterDatabaseStmt
    options?.forEach((_, i) => option('database', relation(dbname), 'attribute', i))
  } else if ('AlterFunctionStmt' in stmt && stmt.AlterFunctionStmt.objtype === 'OBJECT_FUNCTION') {
    const { func, actions } = stmt.AlterFunctionStmt
    const item = identifier(tokens, 2)
    const signature =
      item && keyword(tokens[item.end], '(')
        ? groups(tokens, item.end).map(typeName).join(',')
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

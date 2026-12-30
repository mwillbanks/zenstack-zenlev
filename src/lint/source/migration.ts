import type { MigrationOperation } from '../operations/types'
import type { Node } from 'oxc-parser'
import {
  hashMigrationContent,
  readRegularMigrationFile,
  type HashSettings,
} from '../../migrate/files'
import type { LintInput, LintNode, LintGap, LintSource } from '../types'
import { memberName, readKyselyBuilder, staticString } from './kysely'
import { chainOf, isRawSql, staticSql } from './kysely/ast'
import { loadOxc, parseSync, visitorKeys } from './oxc'
import { parseSqlLintInput } from './sql'
import { sourceAt } from './tokens'

const inertStatements = new Set([
  'ImportDeclaration',
  'TSInterfaceDeclaration',
  'TSTypeAliasDeclaration',
  'EmptyStatement',
  'ExportAllDeclaration',
])

function nameOf(node: Node): string | undefined {
  if (node.type === 'Identifier') return node.name
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
}

function parameterDecorators(node: Node): readonly Node[] {
  if ('decorators' in node && Array.isArray(node.decorators)) return node.decorators
  return []
}

export async function readMigrationLintInputs(
  path: string,
  dialect: string | undefined,
  directions: readonly ('up' | 'down')[],
  expected?: { hash: string; hashing?: HashSettings },
  transactional = false,
): Promise<LintInput> {
  const bytes = await readRegularMigrationFile(path)
  const fingerprint = hashMigrationContent(bytes, {
    algorithm: 'sha256',
    normalizeLineEndings: false,
  })
  if (expected && hashMigrationContent(bytes, expected.hashing) !== expected.hash)
    throw new Error('Migration hash changed before lint: ' + path)
  const text = bytes.toString('utf8')
  await loadOxc()
  const { program, errors } = parseSync(path, text, {
    lang: 'ts',
    sourceType: 'module',
    preserveParens: false,
  })
  if (errors.length)
    throw new SyntaxError(
      'Invalid migration TypeScript: ' + errors.map((error) => error.message).join('\n'),
    )

  const inspected = new Set<string>()
  const nodes: LintNode[] = []
  const gaps: LintGap[] = []
  const sqlAliases = new Set<string>()
  const operations: (
    LintInput | { sql: string; source: LintSource; anchor?: boolean; synthetic?: boolean }
  )[] = []
  const executions = new Map<
    number,
    { direction: number; continuity: MigrationOperation['continuity'] }
  >()
  const location = (node: Node) =>
    sourceAt({ path, line: 1, column: 1, fingerprint }, text, node.start, node.end)
  const literalQuery = (sql: string, node: Node) => {
    const exact = text.slice(node.start + 1, node.end - 1) === sql
    const source = exact
      ? sourceAt({ path, line: 1, column: 1, fingerprint }, text, node.start + 1, node.end - 1)
      : location(node)
    operations.push({ sql, source, anchor: !exact })
  }
  const children = (node: Node, callback: (child: Node) => void) => {
    const fields = node as unknown as Record<string, Node | Node[] | null>
    for (const key of visitorKeys[node.type] ?? []) {
      const child = fields[key]
      if (Array.isArray(child)) {
        for (const element of child) if (element) callback(element)
      } else if (child) callback(child)
    }
  }
  for (const statement of program.body) {
    if (
      statement.type === 'ImportDeclaration' &&
      statement.importKind !== 'type' &&
      statement.source.value === 'kysely'
    ) {
      for (const binding of statement.specifiers)
        if (
          binding.type === 'ImportSpecifier' &&
          binding.importKind !== 'type' &&
          nameOf(binding.imported) === 'sql'
        )
          sqlAliases.add(binding.local.name)
    }
  }
  const gap = (node: Node, message: string) => gaps.push({ message, source: location(node) })
  const visitTemplateImports = (node: Node): void => {
    if (node.type === 'ImportExpression') visit(node)
    else children(node, visitTemplateImports)
  }
  const isSql = (node: Node) => node.type === 'Identifier' && sqlAliases.has(node.name)
  const builder = readKyselyBuilder(dialect, isSql, gap, location, (input) => {
    operations.push(input)
  })
  function visit(node: Node): void {
    if (node.type === 'TaggedTemplateExpression' && isSql(node.tag)) {
      const literal = staticString(node.quasi)
      if (literal !== undefined) literalQuery(literal, node.quasi)
      else {
        let sql = node.quasi.quasis[0]?.value.cooked ?? ''
        let synthetic = false
        let dynamic = node.quasi.quasis.some(({ value }) => value.cooked == null)
        for (const [index, expression] of node.quasi.expressions.entries()) {
          visitTemplateImports(expression)
          const valuePosition = /(?:=|<>|!=|<=|>=|<|>|\bVALUES\s*\(|,|\bIN\s*\()\s*$/i.test(
            sql.trimEnd(),
          )
          const fragment = staticSql(expression, isSql)
          if (
            fragment === undefined &&
            (!valuePosition ||
              expression.type === 'CallExpression' ||
              expression.type === 'TaggedTemplateExpression')
          )
            dynamic = true
          if (fragment === undefined) synthetic = true
          sql += (fragment ?? 'NULL') + (node.quasi.quasis[index + 1]?.value.cooked ?? '')
        }
        if (dynamic) gap(node, 'Dynamic SQL structure cannot be analyzed.')
        else operations.push({ sql, source: location(node), anchor: true, synthetic })
      }
      return
    }
    if (node.type === 'ImportExpression')
      gap(node, 'Dynamically imported migration module cannot be inspected.')
    if (node.type === 'CallExpression') {
      if (isRawSql(node, isSql)) {
        const argument = node.arguments[0]
        const sql = staticString(argument)
        if (sql === undefined) gap(node, 'Dynamic SQL text cannot be analyzed.')
        else literalQuery(sql, argument!)
        return
      }
      if (node.callee.type === 'MemberExpression' && memberName(node.callee) === 'execute') {
        const receiver = node.callee.object
        if (receiver.type === 'CallExpression' && builder(receiver)) return
        const knownTag = receiver.type === 'TaggedTemplateExpression' && isSql(receiver.tag)
        if (!knownTag && !isRawSql(receiver, isSql))
          gap(node, 'Executed query is outside supported static analysis.')
      } else if (memberName(node.callee) !== 'raw') {
        gap(node, 'Migration call may contain database effects outside static analysis.')
      }
    }
    children(node, visit)
  }
  // Only direct, sequenced executions can establish state. Keep the legacy
  // traversal for object linting even when execution cannot be proven.
  let trailingBoundary = false
  function handler(name: string, params: readonly Node[], body: Node) {
    const aliases = new Set(sqlAliases)
    const clients = new Map<string, string>()
    function binding(node: Node, path?: string) {
      if (node.type === 'Identifier') {
        sqlAliases.delete(node.name)
        if (path !== undefined) clients.set(node.name, path)
      } else if (node.type === 'AssignmentPattern') binding(node.left, path)
      else if (node.type === 'RestElement') binding(node.argument)
      else if (node.type === 'ArrayPattern') {
        for (const item of node.elements) if (item) binding(item)
      } else if (node.type === 'ObjectPattern') {
        for (const property of node.properties) {
          if (property.type === 'RestElement') binding(property)
          else {
            const key = !property.computed && nameOf(property.key)
            binding(property.value, path !== undefined && key ? path + '.' + key : undefined)
          }
        }
      }
    }
    function clientPath(client: Node): string | undefined {
      if (client.type === 'Identifier') return clients.get(client.name)
      if (client.type !== 'MemberExpression' || client.optional) return
      const parent = clientPath(client.object)
      const name = memberName(client)
      if (parent !== undefined && name) return parent + '.' + name
    }
    for (const [index, param] of params.entries()) {
      binding(param, index === 0 ? '' : undefined)
      visit(param)
    }
    const statements = body.type === 'BlockStatement' ? body.body : [body]
    for (const statement of statements) {
      if (statement.type === 'VariableDeclaration')
        for (const { id, init } of statement.declarations)
          binding(id, statement.kind === 'const' && init ? clientPath(init) : undefined)
      if (
        (statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') &&
        statement.id
      )
        sqlAliases.delete(statement.id.name)
    }
    let previous = false
    let interrupted = false
    const steps = statements.flatMap<Node>((statement) =>
      statement.type === 'VariableDeclaration' ? statement.declarations : [statement],
    )
    for (const statement of steps) {
      const first = operations.length
      const before = gaps.length
      visit(statement)
      if (
        statement.type === 'VariableDeclarator' &&
        statement.id.type === 'Identifier' &&
        (!statement.init ||
          statement.init.type === 'Literal' ||
          (statement.init.type === 'TemplateLiteral' && !statement.init.expressions.length))
      )
        continue
      const expression = statement.type === 'ExpressionStatement' ? statement.expression : statement
      const result =
        expression.type === 'ReturnStatement'
          ? expression.argument
          : expression.type === 'VariableDeclarator'
            ? expression.init
            : expression
      const call =
        result?.type === 'AwaitExpression'
          ? result.argument
          : expression.type === 'ReturnStatement' || body.type !== 'BlockStatement'
            ? result
            : undefined
      let owned = false
      if (
        call?.type === 'CallExpression' &&
        !call.optional &&
        call.callee.type === 'MemberExpression' &&
        !call.callee.optional &&
        memberName(call.callee) === 'execute'
      ) {
        const receiver = call.callee.object
        const { root } = chainOf(receiver)
        const sqlReceiver =
          (receiver.type === 'TaggedTemplateExpression' && isSql(receiver.tag)) ||
          isRawSql(receiver, isSql)
        if (root.type === 'MemberExpression' && memberName(root) === 'schema') {
          const client = clientPath(root.object)
          owned = client === '.db' || client === '.db.kysely'
        } else if (sqlReceiver && call.arguments[0])
          owned = clientPath(call.arguments[0]) === '.db.kysely'
      }
      const query = operations[first]
      if (
        owned &&
        first + 1 === operations.length &&
        query &&
        !('synthetic' in query && query.synthetic)
      ) {
        executions.set(first, {
          direction: name === 'down' ? 1 : 0,
          continuity:
            interrupted || (previous && !transactional) ? 'unknown' : previous ? 'same' : 'new',
        })
        previous = true
        interrupted = gaps.length !== before
      } else interrupted = true
      if (statement.type === 'ReturnStatement' || statement.type === 'ThrowStatement') break
    }
    trailingBoundary = interrupted || !previous
    for (const alias of aliases) sqlAliases.add(alias)
  }
  const inspectInitialization = (node: Node): void => {
    if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') return
    if (
      node.type === 'MethodDefinition' ||
      node.type === 'PropertyDefinition' ||
      node.type === 'AccessorProperty'
    ) {
      if (node.computed) inspectInitialization(node.key)
      for (const decorator of node.decorators) inspectInitialization(decorator)
      if (node.type === 'MethodDefinition') {
        for (const parameter of node.value.params)
          for (const decorator of parameterDecorators(parameter)) inspectInitialization(decorator)
      } else if (node.static && node.value) inspectInitialization(node.value)
      return
    }
    if (
      node.type === 'Decorator' ||
      node.type === 'ImportExpression' ||
      node.type === 'CallExpression' ||
      node.type === 'NewExpression' ||
      node.type === 'TaggedTemplateExpression' ||
      node.type === 'AwaitExpression'
    ) {
      gap(node, 'Top-level migration initialization may execute before lint enforcement.')
      return
    }
    children(node, inspectInitialization)
  }
  const isDirection = (name: string | undefined) =>
    directions.some((direction) => direction === name)
  for (const outer of program.body) {
    const statement = outer.type === 'ExportNamedDeclaration' ? outer.declaration : outer
    if (!statement) continue
    if (statement.type === 'FunctionDeclaration') {
      const name = statement.id?.name
      if (name && isDirection(name) && statement.body) {
        inspected.add(name)
        handler(name, statement.params, statement.body)
      }
    } else if (statement.type === 'VariableDeclaration') {
      for (const { id, init } of statement.declarations) {
        if (!init) continue
        if (id.type === 'Identifier' && isDirection(id.name)) {
          if (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') {
            inspected.add(id.name)
            if (init.body) handler(id.name, init.params, init.body)
          } else gap(init, 'Migration handler implementation cannot be inspected.')
        } else inspectInitialization(init)
      }
    } else if (!inertStatements.has(statement.type))
      gap(statement, 'Top-level migration code may execute before lint enforcement.')
  }
  for (const statement of program.body) {
    if (statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type') {
      for (const specifier of statement.specifiers) {
        const name = nameOf(specifier.exported)
        if (name && specifier.exportKind !== 'type' && isDirection(name) && !inspected.has(name))
          gap(specifier, 'Re-exported migration handler cannot be inspected: ' + name)
      }
    } else if (
      statement.type === 'ExportAllDeclaration' &&
      statement.exportKind !== 'type' &&
      directions.some((direction) => !inspected.has(direction))
    )
      gap(statement, 'Re-exported migration handlers require manual review.')
  }
  const ordered: MigrationOperation[] = []
  function append(input: LintInput, batch: number, source?: LintSource) {
    const execution = executions.get(batch)
    if (!execution) return
    for (const [ordinal, operation] of (input.operations ?? []).entries()) {
      const [, , , statement, child, target] = operation.order
      ordered.push({
        ...operation,
        anchor: {
          ...operation.anchor,
          origin: 'migration',
          source: source ?? operation.anchor.source,
        },
        order: [0, execution.direction, batch, statement, child, target],
        continuity: ordinal ? operation.continuity : execution.continuity,
      })
    }
  }
  for (const [batch, query] of operations.entries()) {
    if (!('sql' in query)) {
      append(query, batch)
      nodes.push(...query.nodes)
      gaps.push(...query.gaps)
      continue
    }
    const input = await parseSqlLintInput(query.sql, dialect, query.source)
    append(input, batch, query.anchor ? query.source : undefined)
    nodes.push(
      ...input.nodes.map((node) => ({
        ...node,
        ...(dialect ? {} : { dialect: undefined }),
        ...(query.anchor ? { source: query.source } : {}),
        origin: 'migration' as const,
      })),
    )
    gaps.push(...input.gaps.map((gap) => (query.anchor ? { ...gap, source: query.source } : gap)))
  }
  return {
    nodes,
    gaps,
    operations: ordered,
    interrupted: trailingBoundary || !ordered.length || gaps.length > 0,
    capabilities: ['migration-source'],
  }
}

import type { CallExpression, Node } from 'oxc-parser'
import { identity } from '../../identity'
import type { LintInput, LintSource } from '../types'
import { chainOf, memberName, methodOf, qualified, staticSql, staticString } from './kysely/ast'
import { emit, schemaOperations, type BuilderContext } from './kysely/context'
import { readTable } from './kysely/table'

export { memberName, staticString } from './kysely/ast'

function orderedColumn(value: string | undefined): string | undefined {
  if (!value) return
  const [column, order] = value.split(' ')
  if (order !== undefined && !['asc', 'desc'].includes(order)) return
  return column
}

function staticValue(value: Node | undefined, context: BuilderContext): boolean {
  if (!value) return false
  if (value.type === 'Literal')
    return (
      typeof value.value === 'string' ||
      typeof value.value === 'number' ||
      typeof value.value === 'boolean' ||
      value.value === null
    )
  if (
    value.type === 'UnaryExpression' &&
    (value.operator === '-' || value.operator === '+') &&
    value.argument.type === 'Literal' &&
    typeof value.argument.value === 'number'
  )
    return true
  return staticSql(value, context.isSql) !== undefined
}

function referenceName(value: Node | undefined, context: BuilderContext): string | undefined {
  if (
    value?.type === 'CallExpression' &&
    memberName(value.callee) === 'ref' &&
    value.callee.type === 'MemberExpression' &&
    context.isSql(value.callee.object)
  )
    return staticString(value.arguments[0])
}

function predicateKnown(call: CallExpression, context: BuilderContext): boolean {
  if (call.arguments.length === 3) {
    const lhs = call.arguments[0]
    return (
      (staticString(lhs) !== undefined ||
        referenceName(lhs, context) !== undefined ||
        staticSql(lhs, context.isSql) !== undefined) &&
      staticString(call.arguments[1]) !== undefined &&
      staticValue(call.arguments[2], context)
    )
  }
  return call.arguments.length === 1 && staticSql(call.arguments[0], context.isSql) !== undefined
}

function readIndex(
  calls: readonly CallExpression[],
  context: BuilderContext,
  name: string,
  anchor: CallExpression,
): void {
  let target: string | undefined
  let columns: string[] | undefined
  let unique = false
  let partial = false
  let nullsNotDistinct = false
  let indexType: string | undefined
  let usingPartial = false
  let expressionColumn = false
  let incomplete = false
  const namedColumn = (value: Node | undefined): string | undefined =>
    orderedColumn(staticString(value) ?? referenceName(value, context))
  const expressionGap = (node: Node) => {
    partial = true
    expressionColumn = true
    context.gap(node, 'Kysely index expression column cannot be analyzed as a named column.')
  }
  for (const call of calls) {
    const method = methodOf(call)
    if (method === 'on') target = staticString(call.arguments[0])
    else if (method === 'column') {
      const column = namedColumn(call.arguments[0])
      if (column) (columns ??= []).push(column)
      else if (staticSql(call.arguments[0], context.isSql) !== undefined) expressionGap(call)
      else {
        incomplete = true
        context.gap(call, 'Dynamic Kysely index column cannot be analyzed.')
      }
    } else if (method === 'columns') {
      const elements =
        call.arguments[0]?.type === 'ArrayExpression' ? call.arguments[0].elements : undefined
      const classified = elements?.map((element) => {
        const column = namedColumn(element ?? undefined)
        if (column) return { column }
        if (staticSql(element ?? undefined, context.isSql) !== undefined)
          return { expression: element }
        return {}
      })
      if (
        classified &&
        classified.every((item) => item.column !== undefined || item.expression !== undefined)
      ) {
        for (const item of classified) {
          if (item.column) (columns ??= []).push(item.column)
          else if (item.expression) expressionGap(item.expression)
        }
      } else {
        incomplete = true
        context.gap(call, 'Dynamic Kysely index column cannot be analyzed.')
      }
    } else if (method === 'expression') {
      if (staticSql(call.arguments[0], context.isSql) !== undefined) expressionGap(call)
      else {
        incomplete = true
        context.gap(call, 'Dynamic Kysely index column cannot be analyzed.')
      }
    } else if (method === 'using') {
      const type = staticString(call.arguments[0])?.toLowerCase()
      if (type) {
        indexType = type === 'btree' ? undefined : type
        usingPartial = indexType !== undefined
      } else {
        indexType = undefined
        usingPartial = true
        context.gap(call, 'Dynamic Kysely index type cannot be analyzed.')
      }
    } else if (method === 'unique') unique = true
    else if (method === 'nullsNotDistinct') nullsNotDistinct = true
    else if (method === 'where') {
      partial = true
      if (!predicateKnown(call, context))
        context.gap(call, 'Dynamic Kysely index predicate cannot be analyzed.')
    } else if (method !== 'ifNotExists') {
      incomplete = true
      context.gap(call, 'Kysely index modifier is outside static analysis: ' + method)
    }
  }
  if (!target || incomplete || (!columns?.length && !expressionColumn)) {
    if (!incomplete) context.gap(anchor, 'Kysely schema definition requires manual review.')
    return
  }
  const table = qualified(target, context.schema)
  emit(context, 'index', name, {
    table: table.name,
    schema: table.schema,
    identity: identity(table.schema, table.name, name),
    columns: columns ?? [],
    unique,
    partial: partial || usingPartial,
    ...(nullsNotDistinct ? { nullsNotDistinct: true } : {}),
    ...(indexType ? { indexType } : {}),
    ...(expressionColumn ? { columnsKnown: false } : {}),
  })
}

export function readKyselyBuilder(
  dialect: string | undefined,
  isSql: (node: Node) => boolean,
  gap: (node: Node, message: string) => void,
  location: (node: Node) => LintSource,
  addInput: (input: LintInput) => void,
) {
  return (expression: CallExpression): boolean => {
    const { calls: chain, root } = chainOf(expression)
    if (memberName(root) !== 'schema') return false
    let schema: string | undefined
    if (chain[0] && methodOf(chain[0]) === 'withSchema') {
      schema = staticString(chain.shift()!.arguments[0])
      if (!schema) {
        gap(expression, 'Dynamic Kysely schema cannot be analyzed.')
        return true
      }
    }
    const first = chain[0]
    if (!first) return false
    const method = methodOf(first)
    if (
      ![
        'createTable',
        'alterTable',
        'dropTable',
        'createIndex',
        'dropIndex',
        'createSchema',
      ].includes(method)
    )
      return false
    const objectName = staticString(first.arguments[0])
    if (!objectName) {
      gap(first, 'Dynamic Kysely object identity cannot be analyzed.')
      return true
    }
    const target =
      method === 'createIndex' || method === 'dropIndex'
        ? { name: objectName, schema }
        : qualified(objectName, schema)
    let uncertain = false
    const context: BuilderContext = {
      dialect,
      schema: target.schema,
      table: target.name,
      source: location(expression),
      location,
      columnMethods: new Map(),
      nodes: [],
      gaps: [],
      isSql,
      gap(node, message) {
        uncertain = true
        gap(node, message)
      },
    }
    if (method === 'createIndex') readIndex(chain.slice(1), context, target.name, first)
    else if (method === 'dropIndex') {
      const on = chain.find((call) => methodOf(call) === 'on')
      const tableName = on && staticString(on.arguments[0])
      if (dialect === 'mysql' && !tableName) {
        gap(first, 'MySQL DROP INDEX requires a statically known table.')
        return true
      }
      const table = tableName ? qualified(tableName, target.schema) : undefined
      emit(context, 'index', target.name, {
        table: table?.name,
        schema: table?.schema ?? target.schema,
        identity: identity(
          table?.schema ?? target.schema,
          ...[table?.name, target.name].filter((part): part is string => !!part),
        ),
        action: 'drop',
      })
    } else if (method === 'createSchema') {
      for (const call of chain.slice(1)) {
        const modifier = methodOf(call)
        if (modifier !== 'ifNotExists')
          context.gap(call, 'Kysely schema modifier is outside static analysis: ' + modifier)
      }
      emit(context, 'schema', objectName, {
        table: undefined,
        schema: undefined,
        identity: identity(undefined, objectName),
        action: 'create',
      })
    } else {
      emit(context, 'table', target.name, {
        table: undefined,
        identity: identity(target.schema, target.name),
        action: method === 'dropTable' ? 'drop' : method === 'alterTable' ? 'alter' : 'create',
      })
      if (method === 'createTable') readTable(chain.slice(1), context)
      else if (method === 'alterTable') {
        readTable(chain.slice(1), context)
        for (const node of context.nodes)
          if (node.kind === 'table')
            Object.assign(node, { checksKnown: false, constraintOnly: true })
          else if (node.action === 'create') Object.assign(node, { action: 'alter' })
      }
    }
    const methods = chain.map(methodOf)
    const drops = method === 'dropIndex' || method === 'dropTable'
    if (
      drops &&
      methods.slice(1).some((name) => !['ifExists', 'cascade', 'on', 'restrict'].includes(name))
    )
      context.gap(first, 'Kysely drop modifier requires manual review.')
    const additions = new Set<string>()
    if (method === 'alterTable')
      for (const call of chain) {
        const name = staticString(call.arguments[0])
        if (methodOf(call) === 'addColumn' && name) additions.add(name)
      }
    const operations = schemaOperations(context.nodes, context.source, 'builder', {
      guarded: methods.includes('ifNotExists') || methods.includes('ifExists'),
      cascade: methods.includes('cascade'),
      additions,
      columnMethods: context.columnMethods,
      uncertain,
      ...(method === 'alterTable' && methods[1] ? { subtype: methods[1] } : {}),
    })
    // Existing object rules use the full builder span, not a child method.
    addInput({
      nodes: context.nodes.map((node) => ({ ...node, source: context.source })),
      gaps: context.gaps,
      operations,
    })
    return true
  }
}

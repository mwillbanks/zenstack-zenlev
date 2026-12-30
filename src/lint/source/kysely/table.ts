import type { CallExpression, Node } from 'oxc-parser'
import type { LintNode } from '../../types'
import { serialType } from '../tokens'
import { constraint, emit, expression, sequentialDefault, type BuilderContext } from './context'
import { methodOf, modifierCalls, qualified, staticSql, staticString, strings } from './ast'

const typeIdentifier = /(?:[a-z_\u0080-\uffff][\w$\u0080-\uffff]*|"(?:[^"]|"")+")/
const typeName =
  typeIdentifier.source +
  '(?:\\.' +
  typeIdentifier.source +
  ')?' +
  '|double precision|(?:character|char|bit) varying|national (?:character|char)(?: varying)?'
const typeModifier = /\([+-]?\d+(?:,[+-]?\d+)?\)/
const postgresArrayType = new RegExp(
  '^(?:(?:' +
    typeName +
    ')(?:' +
    typeModifier.source +
    ')?' +
    '|(?:time|timestamp)(?:' +
    typeModifier.source +
    ')? (?:with|without) time zone' +
    '|interval (?:year(?: to month)?|month|day(?: to (?:hour|minute|second))?|hour(?: to (?:minute|second))?|minute(?: to second)?|second)(?:' +
    typeModifier.source +
    ')?)' +
    '(?:\\[\\d*\\])+$',
  'i',
)

function unwrap(node: Node | undefined): Node | undefined {
  let current = node
  while (
    current &&
    (current.type === 'ChainExpression' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'TSAsExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'ParenthesizedExpression')
  )
    current = current.expression
  return current
}

const postgresType = new RegExp(postgresArrayType.source.replace(/\+\$$/, '*$'), 'i')

function compactType(fragment: string): string {
  return fragment
    .trim()
    .replace(
      /"(?:[^"]|"")*"|\s*([,(.[\]])\s*|\s*(\))|\s+/g,
      (match, punctuation: string | undefined, close: string | undefined) =>
        match.startsWith('"') ? match : (punctuation ?? close ?? ' '),
    )
}

function columnType(argument: Node | undefined, context: BuilderContext): string | undefined {
  const node = unwrap(argument)
  const literal = staticString(node)
  if (literal !== undefined) return literal
  if (context.dialect && context.dialect !== 'postgresql') return
  const fragment = staticSql(node, context.isSql)
  if (fragment === undefined) return
  const compact = compactType(fragment)
  return postgresArrayType.test(compact) ? compact : undefined
}

function alteredType(argument: Node | undefined, context: BuilderContext): string | undefined {
  const node = unwrap(argument)
  const literal = staticString(node)
  if (literal !== undefined) return literal.split(/\s+using\s+/i)[0]
  if (context.dialect !== 'postgresql') return
  const fragment = staticSql(node, context.isSql)
  if (fragment === undefined) return
  const compact = compactType(fragment.split(/\s+using\s+/i)[0]!)
  return postgresType.test(compact) ? compact : undefined
}

function alterColumn(call: CallExpression, context: BuilderContext): void {
  const name = staticString(call.arguments[0])
  if (!name) {
    context.gap(call, 'Dynamic Kysely column alteration cannot be analyzed.')
    return
  }
  const values: { -readonly [K in keyof LintNode]?: LintNode[K] } = {}
  const modifiers = modifierCalls(call.arguments[1], context.gap)
  for (const modifier of modifiers) {
    const method = methodOf(modifier)
    if (method === 'setDataType') {
      const type = alteredType(modifier.arguments[0], context)
      if (type === undefined)
        context.gap(modifier, 'Dynamic Kysely column type cannot be analyzed.')
      else values.type = type
    } else if (method === 'setNotNull') values.nullable = false
    else if (method === 'dropNotNull') values.nullable = true
    else if (method === 'setDefault') {
      const value = expression(modifier.arguments[0], context)
      if (value === undefined) context.gap(modifier, 'Dynamic Kysely default cannot be analyzed.')
      else values.default = value
    } else if (method === 'dropDefault') values.default = undefined
    else context.gap(modifier, 'Kysely column modifier is outside static analysis: ' + method)
  }
  if (Object.keys(values).length) {
    const column = emit(context, 'column', name, { ...values, action: 'alter', partial: true })
    if (modifiers.length === 1) {
      const modifier = modifiers[0]!
      const method = methodOf(modifier)
      const hasUsing =
        method === 'setDataType' &&
        /\s+using\s+/i.test(
          staticString(unwrap(modifier.arguments[0])) ??
            staticSql(unwrap(modifier.arguments[0]), context.isSql) ??
            '',
        )
      context.columnMethods.set(column, hasUsing ? 'setDataTypeUsing' : method)
    }
  }
}

function addColumn(call: CallExpression, context: BuilderContext): void {
  const name = staticString(call.arguments[0])
  const type = columnType(call.arguments[1], context)
  if (!name || !type) {
    context.gap(call, 'Dynamic Kysely column definition cannot be analyzed.')
    return
  }
  const column = emit(context, 'column', name, {
    type: context.dialect === 'mysql' && type === 'integer' ? 'int' : type,
    nullable:
      !context.dialect && serialType(type, 'postgresql')
        ? undefined
        : !serialType(type, context.dialect),
    sequential:
      context.dialect === 'postgresql' || context.dialect === 'mysql'
        ? serialType(type, context.dialect)
        : undefined,
  })
  const uncertain = (node: Parameters<BuilderContext['gap']>[0], message: string) => {
    Object.assign(column, { partial: true, nullable: undefined })
    context.gap(node, message)
  }
  let inlineUnique = false
  for (const modifier of modifierCalls(call.arguments[2], uncertain)) {
    const method = methodOf(modifier)
    if (method === 'primaryKey') constraint(context, 'primary-key', undefined, [name])
    else if (method === 'notNull') Object.assign(column, { nullable: false })
    else if (
      context.dialect === 'postgresql' &&
      (method === 'generatedAlwaysAsIdentity' || method === 'generatedByDefaultAsIdentity')
    ) {
      context.columnMethods.set(column, 'identity')
      Object.assign(column, { sequential: true, nullable: false })
    } else if (
      context.dialect === 'postgresql' &&
      method === 'generatedAlwaysAs' &&
      expression(modifier.arguments[0], context) !== undefined
    ) {
      context.columnMethods.set(column, 'virtual')
      Object.assign(column, { generated: true })
    } else if (method === 'stored' && context.columnMethods.get(column) === 'virtual')
      context.columnMethods.set(column, 'stored')
    else if (method === 'check' && expression(modifier.arguments[0], context) !== undefined)
      constraint(context, 'check', undefined, [name])
    else if (method === 'unique') {
      inlineUnique = true
      constraint(context, 'unique', undefined, [name])
    } else if (method === 'autoIncrement') Object.assign(column, { sequential: true })
    else if (method === 'defaultTo') {
      const value = expression(modifier.arguments[0], context)
      if (value === undefined) uncertain(modifier, 'Dynamic Kysely default cannot be analyzed.')
      else
        Object.assign(column, {
          default: value,
          ...(sequentialDefault(value, context.dialect) ? { sequential: true } : {}),
        })
    } else if (method === 'references') {
      const parts = staticString(modifier.arguments[0])?.split('.')
      if (!parts || parts.length < 2) {
        context.gap(modifier, 'Dynamic Kysely reference cannot be analyzed.')
        continue
      }
      const targetColumn = parts.pop()!
      const target = qualified(parts.join('.'), context.schema)
      constraint(context, 'foreign-key', undefined, [name], {
        targetSchema: target.schema,
        targetTable: target.name,
        targetColumns: [targetColumn],
      })
    } else if (['onDelete', 'onUpdate'].includes(method)) {
      if (!staticString(modifier.arguments[0]))
        context.gap(modifier, 'Dynamic Kysely referential action cannot be analyzed.')
    } else uncertain(modifier, 'Kysely column modifier is outside static analysis: ' + method)
  }
  if (context.dialect === 'mysql' && serialType(type, context.dialect) && !inlineUnique)
    constraint(context, 'unique', undefined, [name], { unique: true })
}

export function readTable(calls: readonly CallExpression[], initial: BuilderContext): void {
  const table = initial.nodes.find((node) => node.kind === 'table')!
  Object.assign(table, { checksKnown: true })
  const base: BuilderContext = {
    ...initial,
    gap(node, message) {
      Object.assign(table, { checksKnown: false, partial: true })
      initial.gap(node, message)
    },
  }
  for (const call of calls) {
    const context = {
      ...base,
      source: base.location(call.callee.type === 'MemberExpression' ? call.callee.property : call),
    }
    const method = methodOf(call)
    if (['ifNotExists', 'ifExists', 'temporary'].includes(method)) continue
    if (method === 'renameTo') {
      const name = staticString(call.arguments[0])
      if (name) Object.assign(table, { previousName: table.name, name })
      else context.gap(call, 'Dynamic Kysely rename cannot be analyzed.')
    } else if (method === 'dropColumn') {
      const name = staticString(call.arguments[0])
      if (name) emit(context, 'column', name, { action: 'drop' })
      else context.gap(call, 'Dynamic Kysely column drop cannot be analyzed.')
    } else if (method === 'renameColumn' || method === 'renameConstraint') {
      const from = staticString(call.arguments[0])
      const to = staticString(call.arguments[1])
      if (!from || !to) context.gap(call, 'Dynamic Kysely rename cannot be analyzed.')
      else
        emit(context, method === 'renameColumn' ? 'column' : 'constraint', to, {
          action: 'rename',
          previousName: from,
          partial: true,
        })
    } else if (method === 'dropConstraint') {
      const name = staticString(call.arguments[0])
      if (!name) context.gap(call, 'Dynamic Kysely constraint cannot be analyzed.')
      else emit(context, 'constraint', name, { action: 'drop' })
    } else if (method === 'addColumn') addColumn(call, context)
    else if (method === 'alterColumn') alterColumn(call, context)
    else if (
      ['addPrimaryKeyConstraint', 'addUniqueConstraint', 'addForeignKeyConstraint'].includes(method)
    ) {
      const name = staticString(call.arguments[0])
      const columns = strings(call.arguments[1])
      if (!name || !columns) {
        context.gap(call, 'Dynamic Kysely constraint cannot be analyzed.')
        continue
      }
      const kind =
        method === 'addPrimaryKeyConstraint'
          ? 'primary-key'
          : method === 'addUniqueConstraint'
            ? 'unique'
            : 'foreign-key'
      if (kind === 'foreign-key') {
        const table = staticString(call.arguments[2])
        const targetColumns = strings(call.arguments[3])
        if (!table || !targetColumns) {
          context.gap(call, 'Dynamic Kysely foreign key target cannot be analyzed.')
          continue
        }
        const target = qualified(table, context.schema)
        constraint(context, kind, name, columns, {
          targetTable: target.name,
          targetSchema: target.schema,
          targetColumns,
        })
        for (const modifier of modifierCalls(call.arguments[4], context.gap)) {
          if (
            !['onDelete', 'onUpdate'].includes(methodOf(modifier)) ||
            !staticString(modifier.arguments[0])
          )
            context.gap(modifier, 'Kysely foreign key modifier requires manual review.')
        }
      } else constraint(context, kind, name, columns)
    } else if (method === 'addCheckConstraint') {
      const name = staticString(call.arguments[0])
      const value = expression(call.arguments[1], context)
      if (name && value !== undefined) constraint(context, 'check', name, [])
      else context.gap(call, 'Dynamic Kysely check constraint cannot be analyzed.')
    } else context.gap(call, 'Kysely schema modifier is outside static analysis: ' + method)
  }
  const context = base
  const primary = context.nodes.find((node) => node.kind === 'primary-key')
  for (const column of context.nodes.filter((node) => node.kind === 'column')) {
    if (!primary?.columns?.includes(column.name)) continue
    if (context.dialect === 'postgresql' || context.dialect === 'mysql')
      Object.assign(column, { nullable: false })
    if (context.dialect === 'sqlite' && table.partial && column.nullable !== false)
      Object.assign(column, { nullable: undefined })
    if (
      context.dialect === 'sqlite' &&
      !table.partial &&
      primary.columns.length === 1 &&
      column.type?.toLowerCase() === 'integer'
    )
      Object.assign(column, { sequential: true, nullable: false })
  }
}

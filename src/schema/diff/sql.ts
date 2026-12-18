import { createHash } from 'node:crypto'
import {
  sql,
  type ColumnDefinitionBuilder,
  type CompiledQuery,
  type Kysely,
  type RawBuilder,
} from 'kysely'
import type { Dialect } from '../../types'
import type { SqlStatement } from '../diff'
import type {
  ColumnDefault,
  ReferentialAction,
  SchemaColumn,
  SchemaEnum,
  SchemaForeignKey,
  SchemaIndex,
  SchemaTable,
} from '../model'
import { comparableDefault, enumKey, key, normalizePredicate } from './comparison'

export function constraint(table: SchemaTable, kind: string, columns: readonly string[]): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([key(table), kind, columns]))
    .digest('hex')
    .slice(0, 12)
  return 'zenlev_' + kind + '_' + digest
}

export function qualified(table: { readonly name: string; readonly namespace?: string }) {
  return sql.id(...(table.namespace ? [table.namespace, table.name] : [table.name]))
}

export function tableSchema(db: Kysely<any>, table: SchemaTable) {
  return table.namespace ? db.schema.withSchema(table.namespace) : db.schema
}

export function statement(query: CompiledQuery): SqlStatement {
  return { sql: query.sql, parameters: query.parameters }
}

/**
 * Whether an expression stays one value when spliced after DEFAULT: a separator, comment, top-level
 * comma, or unbalanced parenthesis outside a quoted literal would end the column definition early.
 */
function singleExpression(expression: string): boolean {
  let depth = 0
  let quote: string | undefined
  for (let index = 0; index < expression.length; index++) {
    const char = expression[index]!
    if (quote) {
      if (char !== quote) continue
      if (expression[index + 1] === quote) index++
      else quote = undefined
      continue
    }
    const pair = expression.slice(index, index + 2)
    if (char === ';' || pair === '--' || pair === '/*' || pair === '$$') return false
    if (char === "'" || char === '"' || char === '`') quote = char
    else if (char === '(') depth++
    else if (char === ')' && --depth < 0) return false
    else if (char === ',' && depth === 0) return false
  }
  return depth === 0 && quote === undefined
}

export function defaultValue(value: ColumnDefault, dialect: Dialect): RawBuilder<unknown> {
  if (value.kind === 'literal') return sql.lit(value.value)
  const expression = value.sql.trim()
  if (!expression || !singleExpression(expression))
    throw new Error('Unrepresentable default expression requires a manual migration')
  // MySQL and SQLite only accept bare keyword defaults; any other expression must be parenthesized.
  const bare =
    dialect === 'postgresql' ||
    (dialect === 'sqlite' && /^(CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME)$/i.test(expression)) ||
    (dialect === 'mysql' && /^(CURRENT_TIMESTAMP(\(\d+\))?|now\(\))$/i.test(expression))
  return sql.raw(bare ? expression : '(' + expression + ')')
}

export function renderType(
  column: SchemaColumn,
  dialect: Dialect,
  enums: readonly SchemaEnum[],
): RawBuilder<unknown> {
  if (column.enumName) {
    const definition = enums.find(
      (item) =>
        key(item) === enumKey(column) || (!column.enumNamespace && item.name === column.enumName),
    )
    if (!definition) throw new Error('Missing enum definition: ' + column.enumName)
    if (dialect === 'postgresql')
      return column.array ? sql`${qualified(definition)}[]` : qualified(definition)
    if (dialect === 'mysql')
      return sql`enum(${sql.join(definition.values.map((value) => sql.lit(value)))})`
  }
  const validTypes =
    /^(?:text|varchar|char|tinytext|mediumtext|longtext|uuid|citext|xml|inet|boolean|integer|int|smallint|bigint|tinyint|mediumint|real|double precision|double|float|decimal|numeric|money|date|time|timetz|timestamp|timestamptz|datetime|year|json|jsonb|bytea|binary|varbinary|blob|tinyblob|mediumblob|longblob|bit|varbit|oid)(?: unsigned)?(?:\(\d+(?:\s*,\s*\d+)?\))?(?:\[\])?$/i
  if (!validTypes.test(column.type)) {
    throw new Error('Unsupported column type requires a manual migration: ' + column.type)
  }
  return sql.raw(column.type + (column.array && !column.type.endsWith('[]') ? '[]' : ''))
}

export function renderColumn(column: SchemaColumn, inlinePrimary: boolean, dialect: Dialect) {
  return (builder: ColumnDefinitionBuilder) => {
    let next = builder
    if (inlinePrimary) next = next.primaryKey()
    if (column.autoIncrement)
      next = dialect === 'postgresql' ? next.generatedByDefaultAsIdentity() : next.autoIncrement()
    if (!column.nullable) next = next.notNull()
    if (column.default)
      next = next.defaultTo(
        defaultValue(comparableDefault(column, dialect) ?? column.default, dialect),
      )
    return next
  }
}

export const actions: Record<
  ReferentialAction,
  'cascade' | 'restrict' | 'no action' | 'set null' | 'set default'
> = {
  Cascade: 'cascade',
  Restrict: 'restrict',
  NoAction: 'no action',
  SetNull: 'set null',
  SetDefault: 'set default',
}

export function foreignTarget(fk: SchemaForeignKey): string {
  return fk.targetNamespace ? fk.targetNamespace + '.' + fk.targetTable : fk.targetTable
}

export function foreignName(table: SchemaTable, fk: SchemaForeignKey): string {
  return fk.name ?? constraint(table, 'fk', fk.columns)
}

export function indexName(table: SchemaTable, index: SchemaIndex): string {
  if (index.name) return index.name
  const seed = [...index.columns]
  if (index.nullsNotDistinct) seed.push('nullsNotDistinct:true')
  if (index.predicate) seed.push('predicate:' + normalizePredicate(index.predicate))
  return constraint(table, index.unique ? 'unique' : 'index', seed)
}

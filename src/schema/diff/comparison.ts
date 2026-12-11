import { identity } from '../../identity'
import type { Dialect } from '../../types'
import type { ColumnDefault, SchemaColumn, SchemaForeignKey, SchemaIndex } from '../model'

export function key(item: { readonly name: string; readonly namespace?: string }): string {
  return identity(item.namespace, item.name)
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export function physicalType(type: string, dialect: Dialect): string {
  const normalized = type.toLowerCase().replace(/\s+/g, ' ').trim()
  if (dialect === 'mysql')
    return normalized.replace(/^integer\b/, 'int').replace(/^(boolean|bool)$/, 'tinyint(1)')
  if (dialect === 'postgresql')
    return normalized
      .replace(/^decimal\b/, 'numeric')
      .replace(/^character varying\b/, 'varchar')
      .replace(/ without time zone$/, '')
  return normalized
}

export function comparableDefault(
  column: SchemaColumn,
  dialect: Dialect,
): ColumnDefault | undefined {
  const value = column.default
  if (dialect === 'mysql' && column.nullable && value?.kind === 'literal' && value.value === null)
    return undefined
  if (dialect === 'mysql' && value?.kind === 'sql') {
    const timestamp = /^current_timestamp(?:\((\d+)\))?$/i.exec(value.sql.trim())
    if (timestamp) {
      const precision = timestamp[1] ?? /^(?:datetime|timestamp)\((\d+)\)$/i.exec(column.type)?.[1]
      return { kind: 'sql', sql: 'CURRENT_TIMESTAMP' + (precision ? '(' + precision + ')' : '') }
    }
  }
  if (dialect === 'mysql' && value?.kind === 'literal' && typeof value.value === 'boolean')
    return { kind: 'literal', value: value.value ? 1 : 0 }
  return value
}

export function enumKey(column: SchemaColumn): string | undefined {
  return column.enumName
    ? key({
        name: column.enumName,
        ...(column.enumNamespace ? { namespace: column.enumNamespace } : {}),
      })
    : undefined
}

export function foreignSignature(fk: SchemaForeignKey): string {
  return JSON.stringify([
    fk.columns,
    fk.targetNamespace ?? '',
    fk.targetTable,
    fk.targetColumns,
    fk.onDelete ?? 'NoAction',
    fk.onUpdate ?? 'NoAction',
  ])
}

export function normalizePredicate(predicate: string | undefined): string {
  const source = predicate ?? ''
  const tokens: string[] = []
  let index = 0
  while (index < source.length) {
    const char = source[index]!
    if (/\s/.test(char)) {
      index++
      continue
    }
    if (char === "'") {
      let literal = "'"
      index++
      while (index < source.length) {
        literal += source[index]!
        if (source[index] === "'") {
          if (source[index + 1] === "'") {
            literal += "'"
            index += 2
            continue
          }
          index++
          break
        }
        index++
      }
      tokens.push(literal)
      continue
    }
    if (char === '"') {
      let identifier = ''
      index++
      while (index < source.length && source[index] !== '"') {
        identifier += source[index]!
        index++
      }
      index++
      tokens.push(identifier.toLowerCase())
      continue
    }
    if (char === '(' || char === ')' || char === ',') {
      tokens.push(char)
      index++
      continue
    }
    if ('=<>!+-*/%^&|~:#@?'.includes(char)) {
      let operator = ''
      while (index < source.length && '=<>!+-*/%^&|~:#@?'.includes(source[index]!)) {
        operator += source[index]!
        index++
      }
      tokens.push(operator)
      continue
    }
    let word = ''
    while (index < source.length && /[\w$]/.test(source[index]!)) {
      word += source[index]!
      index++
    }
    if (word) tokens.push(word.toLowerCase())
    else {
      tokens.push(char)
      index++
    }
  }
  let result = tokens
  while (result.length > 1 && result[0] === '(' && result.at(-1) === ')') {
    let depth = 0
    let outer = true
    for (let position = 0; position < result.length - 1; position++) {
      if (result[position] === '(') depth++
      else if (result[position] === ')') depth--
      if (depth === 0) {
        outer = false
        break
      }
    }
    if (!outer) break
    result = result.slice(1, -1)
  }
  return result.join(' ')
}

export function indexSignature(index: SchemaIndex): string {
  return JSON.stringify([
    index.columns,
    index.unique,
    index.nullsNotDistinct ?? false,
    normalizePredicate(index.predicate),
  ])
}

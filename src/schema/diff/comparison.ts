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
  const normalized =
    dialect === 'mysql' && /^\s*(?:enum|set)\s*\(/i.test(type)
      ? type
          .replace(/'(?:''|\\.|[^'\\])*'|[^']+/g, (part) =>
            part.startsWith("'")
              ? part
              : part
                  .toLowerCase()
                  .replace(/\s+/g, ' ')
                  .replace(/\s*,\s*/g, ','),
          )
          .trim()
      : type.toLowerCase().replace(/\s+/g, ' ').trim()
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

/** Whether two column defaults are equal once the database's stored spelling is normalized. */
export function sameDefault(a: SchemaColumn, b: SchemaColumn, dialect: Dialect): boolean {
  const left = comparableDefault(a, dialect)
  const right = comparableDefault(b, dialect)
  if (left?.kind !== 'sql' || right?.kind !== 'sql') return same(left, right)
  // PostgreSQL stores defaults with explicit casts, lowercased calls, and extra parentheses.
  const spelling = (value: string) =>
    dialect === 'postgresql'
      ? normalizePredicate(value).replace(/ :: (?:"[^"]*"|[\w.]+)(?: \[ \])?/g, '')
      : normalizePredicate(value)
  return spelling(left.sql) === spelling(right.sql)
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
      // Quoted identifiers are case-sensitive in PostgreSQL; only an already-lowercase
      // name is equivalent to its unquoted form.
      tokens.push(identifier === identifier.toLowerCase() ? identifier : '"' + identifier + '"')
      continue
    }
    if (char === '$') {
      const opening = /^\$[A-Za-z_][\w]*\$|^\$\$/.exec(source.slice(index))?.[0]
      const closing = opening ? source.indexOf(opening, index + opening.length) : -1
      if (opening && closing >= 0) {
        tokens.push(source.slice(index, closing + opening.length))
        index = closing + opening.length
        continue
      }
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
  const arithmetic = new Set(['+', '-', '*', '/', '%'])
  const stripRedundant = (input: readonly string[]): string[] => {
    const output: string[] = []
    for (let position = 0; position < input.length; position++) {
      if (input[position] !== '(') {
        output.push(input[position]!)
        continue
      }
      let depth = 0
      let close = -1
      for (let scan = position; scan < input.length; scan++) {
        if (input[scan] === '(') depth++
        else if (input[scan] === ')') {
          depth--
          if (depth === 0) {
            close = scan
            break
          }
        }
      }
      if (close < 0) {
        output.push(input[position]!)
        continue
      }
      const inner = input.slice(position + 1, close)
      let innerDepth = 0
      let grouped = false
      for (const token of inner) {
        if (token === '(') innerDepth++
        else if (token === ')') innerDepth--
        else if (innerDepth === 0 && (token === 'and' || token === 'or' || arithmetic.has(token)))
          grouped = true
      }
      if (grouped) output.push('(', ...stripRedundant(inner), ')')
      else output.push(...stripRedundant(inner))
      position = close
    }
    return output
  }
  return stripRedundant(tokens).join(' ')
}

export function indexSignature(index: SchemaIndex): string {
  return JSON.stringify([
    index.columns,
    index.unique,
    index.nullsNotDistinct ?? false,
    normalizePredicate(index.predicate),
  ])
}

import { missingDependency } from '../../optional'
import { postgresOperations } from './operations'
import type { StatementRange } from '../source/sql'

export async function postgresStatements(text: string): Promise<StatementRange[]> {
  const { parse, SqlError } = await import('libpg-query').catch(
    missingDependency('libpg-query', 'PostgreSQL lint'),
  )
  const parsed = await parse(text).catch((error: unknown) => {
    if (!(error instanceof SqlError)) throw error
    const position = error.sqlDetails?.cursorPosition
    const start =
      typeof position === 'number' && position >= 0
        ? Array.from(text).slice(0, position).join('').length
        : 0
    const confirmed =
      error.sqlDetails?.functionName === 'scanner_yyerror' &&
      error.message.startsWith('syntax error')
    return {
      rejected: confirmed ? ('syntax' as const) : ('unsupported' as const),
      start,
      end: start,
    }
  })
  if ('rejected' in parsed) return [parsed]
  let previousByte = 0
  let previousCharacter = 0
  const bytes = Buffer.from(text)
  return (parsed.stmts ?? []).map((statement) => {
    const offset = statement.stmt_location ?? 0
    const start = previousCharacter + bytes.subarray(previousByte, offset).toString().length
    const length = statement.stmt_len ?? 0
    previousByte = length ? offset + length : bytes.length
    previousCharacter = length
      ? start + bytes.subarray(offset, previousByte).toString().length
      : text.length
    return {
      start,
      end: previousCharacter,
      operations: (sql, tokens, source, ordinal) =>
        postgresOperations(statement.stmt!, sql, tokens, source, ordinal, offset),
    }
  })
}

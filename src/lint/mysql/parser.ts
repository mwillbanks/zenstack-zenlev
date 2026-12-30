import { missingDependency } from '../../optional'
import type { StatementRange } from '../source/sql'

export async function mysqlStatements(text: string): Promise<StatementRange[]> {
  const { MySQL } = await import('dt-sql-parser').catch(
    missingDependency('dt-sql-parser', 'MySQL lint'),
  )
  const parser = new MySQL()
  const errors = parser.validate(text)
  if (errors.length) return [{ start: 0, end: 0, rejected: 'unsupported' }]
  // ANTLR reports inclusive Unicode scalar indices rather than JavaScript offsets.
  const offsets = [0]
  for (const character of text) offsets.push(offsets.at(-1)! + character.length)
  return (parser.splitSQLByStatement(text) ?? []).map((slice) => ({
    start: offsets[slice.startIndex]!,
    end: offsets[slice.endIndex + 1]!,
  }))
}

import { missingDependency } from '../../optional'
import type { StatementRange } from '../source/sql'

export async function sqliteStatements(text: string): Promise<StatementRange[]> {
  const { parse } = await import('sqlite3-parser').catch(
    missingDependency('sqlite3-parser', 'SQLite lint'),
  )
  const result = parse(text)
  if (result.status === 'error')
    return [
      {
        start: result.errors[0]?.span.offset ?? 0,
        end: result.errors[0]?.span.offset ?? 0,
        rejected: 'unsupported',
      },
    ]
  return result.root.cmds.map(({ span }) => ({
    start: span.offset,
    end: span.offset + span.length,
  }))
}

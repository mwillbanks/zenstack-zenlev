import type { LintGap, LintInput, LintNode, LintSource } from '../types'
import { postgresStatements } from '../postgresql/parser'
import { mysqlStatements } from '../mysql/parser'
import { sqliteStatements } from '../sqlite/parser'
import { extractStatement } from './statement'
import { sourceAt, tokenize, type Token } from './tokens'
import type { MigrationOperation } from '../operations/types'

export interface StatementRange {
  start: number
  end: number
  rejected?: 'syntax' | 'unsupported'
  operations?: (
    text: string,
    tokens: readonly Token[],
    source: LintSource,
    statement: number,
  ) => MigrationOperation[]
}

const parsers = {
  postgresql: { parse: postgresStatements, dependency: 'libpg-query' },
  mysql: { parse: mysqlStatements, dependency: 'dt-sql-parser' },
  sqlite: { parse: sqliteStatements, dependency: 'sqlite3-parser' },
}

export async function parseSqlLintInput(
  sql: string,
  dialect: string | undefined,
  source: LintSource,
): Promise<LintInput> {
  const parser =
    dialect && Object.hasOwn(parsers, dialect)
      ? parsers[dialect as keyof typeof parsers]
      : undefined
  function rejected(reason: 'unavailable' | 'syntax' | 'unsupported', start = 0): LintInput {
    const location = sourceAt(source, sql, start)
    return {
      nodes: [],
      gaps: [
        {
          message:
            reason === 'unavailable'
              ? 'SQL parser is unavailable. Check the optional dependency ' +
                parser?.dependency +
                '.'
              : reason === 'syntax'
                ? 'SQL parser rejected the statement.'
                : 'SQL grammar is not supported.',
          source: location,
        },
      ],
      operations: [
        {
          anchor: { name: 'statement', kind: 'unknown', dialect, origin: 'sql', source: location },
          fact: { kind: 'unknown', reason },
          order: [0, 0, 0, 0, 0, 0],
          continuity: 'unknown',
          provenance: 'sql',
        },
      ],
    }
  }
  if (!dialect || !parser) return rejected('unsupported')
  const operations: MigrationOperation[] = []
  const nodes: LintNode[] = []
  const gaps: LintGap[] = []
  let slices: StatementRange[]
  try {
    slices = await parser.parse(sql)
  } catch {
    return rejected('unavailable')
  }
  for (const [ordinal, slice] of slices.entries()) {
    if (slice.rejected) return rejected(slice.rejected, slice.start)
    const text = sql.slice(slice.start, slice.end)
    const tokens = tokenize(text, dialect)
    const location = sourceAt(source, sql, slice.start)
    const input = extractStatement(text, tokens, dialect, location)
    if (slice.operations) operations.push(...slice.operations(text, tokens, location, ordinal))
    else
      operations.push({
        anchor: {
          kind: 'unknown',
          name: 'statement',
          dialect,
          origin: 'sql',
          source: sourceAt(location, text, tokens[0]?.start ?? 0, text.length),
        },
        order: [0, 0, 0, ordinal, 0, 0],
        provenance: 'sql',
        continuity: ordinal ? 'same' : 'new',
        fact: { kind: 'unknown', reason: 'semantics' },
      })
    nodes.push(...input.nodes)
    gaps.push(...input.gaps)
  }
  return {
    nodes,
    gaps,
    operations,
    capabilities: ['sql-objects', 'sql-columns', 'sql-constraints'],
  }
}

import type { LintGap, LintInput, LintNode, LintSource } from '../types'
import { postgresStatements } from '../postgresql/parser'
import { mysqlStatements } from '../mysql/parser'
import { sqliteStatements } from '../sqlite/parser'
import { portableOperations } from './portable-operations'
import { extractStatement } from './statement'
import { authoredNames, keyword, sourceAt, tokenize, type Token } from './tokens'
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
    if (slice.rejected) {
      // A newer server may accept grammar absent from the bundled parser.
      // Require a missing operand or a string literal in place of a relation.
      if (slice.rejected === 'syntax') {
        const prefix = tokenize(sql.slice(0, slice.start), dialect)
        const last = prefix.at(-1)
        if (keyword(last, 'FROM') && sql[slice.start] === "'")
          return rejected('syntax', slice.start)
        if (
          (slice.start === sql.length || sql[slice.start] === ';') &&
          (keyword(last, 'FROM') || keyword(last, '(') || keyword(last, ','))
        )
          return rejected('syntax', slice.start)
      }
      return rejected('unsupported', slice.start)
    }
    const text = sql.slice(slice.start, slice.end)
    const tokens = tokenize(text, dialect)
    const location = sourceAt(source, sql, slice.start)
    const input = extractStatement(text, tokens, dialect, location)
    const first = operations.length
    if (slice.operations) operations.push(...slice.operations(text, tokens, location, ordinal))
    else {
      const portableTokens =
        dialect === 'mysql' && keyword(tokens[0], 'DROP') && keyword(tokens[1], 'TEMPORARY')
          ? [tokens[0]!, ...tokens.slice(2)]
          : tokens
      const portable = portableOperations(
        text,
        portableTokens,
        location,
        ordinal,
        dialect,
        input.nodes,
      )
      const created = input.nodes.find(
        (n) => n.action === 'create' && (n.kind === 'table' || n.kind === 'index'),
      )
      if (portable.length) operations.push(...portable)
      else if (created) {
        const relation = [created.schema, created.table ?? created.name].flatMap((name) =>
          name ? [{ name, spelling: undefined }] : [],
        )
        const guarded = tokens
          .slice(0, 5)
          .some(
            (t, i) =>
              keyword(t, 'IF') && keyword(tokens[i + 1], 'NOT') && keyword(tokens[i + 2], 'EXISTS'),
          )
        operations.push({
          anchor: { ...created, source: created.source ?? location },
          order: [0, 0, 0, ordinal, 0, 0],
          provenance: 'sql',
          continuity: ordinal ? 'same' : 'new',
          fact:
            created.kind === 'table'
              ? {
                  kind: 'table',
                  action: 'create',
                  relation,
                  guarded,
                  fields: input.nodes
                    .filter((n) => n.kind === 'column')
                    .map((n) => ({ name: n.name, type: n.type, nullable: n.nullable })),
                }
              : {
                  kind: 'index',
                  action: 'create',
                  relation,
                  guarded,
                  targets: 1,
                  concurrent: false,
                  cascade: false,
                },
        })
      } else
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
    }
    const primary = operations[first]
    if (primary?.fact.kind === 'table' && primary.fact.fields) {
      const columns = input.nodes.filter((n) => n.kind === 'column')
      operations[first] = {
        ...primary,
        fact: {
          ...primary.fact,
          fields: primary.fact.fields.map((field, i) => ({ ...field, source: columns[i]?.source })),
        },
      }
    }
    if (operations.length > first && !operations[first]!.authored)
      operations[first] = {
        ...operations[first]!,
        authored: authoredNames(tokens, input.nodes, dialect, text, location),
      }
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

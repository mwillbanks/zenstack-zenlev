import type { LintInput, LintNode, LintSource, LintGap } from '../types'
import { identity } from '../../identity'
import { tableDefinitions } from './definitions'
import { extractQueryCalls } from './query'
import {
  groups,
  identifier,
  keyword,
  position,
  sourceAt,
  topLevel,
  words,
  type Token,
} from './tokens'

function alterClauses(tokens: readonly Token[]) {
  const separators = new Set(topLevel(tokens).filter((token) => keyword(token, ',')))
  const clauses: Token[][] = [[]]
  for (const token of tokens) {
    if (separators.has(token)) clauses.push([])
    else clauses.at(-1)!.push(token)
  }
  return clauses
}

function constraintActions(tokens: readonly Token[]): readonly Token[][] | undefined {
  const clauses = alterClauses(tokens)
  return clauses.every((clause) => {
    if (!keyword(clause[1], 'CONSTRAINT') && !keyword(clause[0], 'ADD')) return false
    if (keyword(clause[0], 'ADD')) {
      const constraintIndex = keyword(clause[1], 'CONSTRAINT') ? 3 : 1
      if (keyword(clause[constraintIndex], 'PRIMARY') || keyword(clause[constraintIndex], 'UNIQUE'))
        return position(topLevel(clause.slice(constraintIndex + 1)), 'USING') < 0
      return ['CHECK', 'EXCLUDE', 'FOREIGN'].some((kind) => keyword(clause[constraintIndex], kind))
    }
    const name = identifier(clause, keyword(clause[2], 'IF') ? 4 : 2)
    return keyword(clause[0], 'DROP') && !!name && !keyword(clause[name.end], 'CASCADE')
  })
    ? clauses
    : undefined
}

export function extractStatement(
  text: string,
  tokens: readonly Token[],
  dialect: string,
  source: LintSource,
): LintInput {
  const nodes: LintNode[] = []
  const gaps: LintGap[] = []
  const action = tokens[0]?.value.toLowerCase()
  const make = (
    kind: string,
    item: NonNullable<ReturnType<typeof identifier>>,
    values: Partial<LintNode> = {},
  ) => {
    const node: LintNode = {
      kind,
      name: item.name,
      dialect,
      schema: item.schema,
      identity: identity(item.schema, item.name),
      source: sourceAt(source, text, item.token.start, item.token.end),
      origin: 'sql',
      spelling: item.token.text,
      quoted: item.token.quoted,
      explicit: true,
      action: action as LintNode['action'],
      ...values,
    }
    nodes.push(node)
    return node
  }
  const objectKinds = new Map([
    ['TABLE', 'table'],
    ['INDEX', 'index'],
    ['FUNCTION', 'function'],
    ['PROCEDURE', 'procedure'],
    ['VIEW', 'view'],
    ['TRIGGER', 'trigger'],
    ['EVENT', 'event'],
    ['SEQUENCE', 'sequence'],
    ['EXTENSION', 'extension'],
    ['SCHEMA', 'schema'],
    ['POLICY', 'policy'],
    ['TYPE', 'enum'],
  ])
  if (action === 'do') {
    make(
      'anonymous-block',
      { name: '<anonymous>', token: tokens[0]!, end: 1 },
      { action: 'create' },
    )
    gaps.push({ message: 'Anonymous block effects require manual review.', source })
    return { nodes, gaps }
  }
  if (action === 'call') {
    const target = identifier(tokens, 1)
    if (target) make('procedure', target, { action: 'call' })
    return { nodes, gaps }
  }
  if (!['create', 'alter', 'drop'].includes(action ?? '')) {
    extractQueryCalls(action, text, tokens, source, make, gaps)
    return { nodes, gaps }
  }
  const typeIndex = tokens.findIndex(
    (token) => !token.quoted && objectKinds.has(token.value.toUpperCase()),
  )
  if (typeIndex < 0)
    return {
      nodes,
      gaps: [{ message: 'SQL object operation is outside supported analysis.', source }],
    }
  const objectKind = tokens[typeIndex]!.value.toUpperCase()
  let nameIndex = typeIndex + 1
  if (objectKind === 'EVENT' && keyword(tokens[nameIndex], 'TRIGGER')) nameIndex++
  if (
    objectKind === 'INDEX' &&
    dialect === 'postgresql' &&
    keyword(tokens[nameIndex], 'CONCURRENTLY')
  )
    nameIndex++
  while (['IF', 'NOT', 'EXISTS', 'ONLY'].some((word) => keyword(tokens[nameIndex], word)))
    nameIndex++
  const item = identifier(tokens, nameIndex)
  if (!item)
    return { nodes, gaps: [{ message: 'SQL object identity could not be resolved.', source }] }
  let kind = objectKinds.get(objectKind)!
  if (kind === 'view' && position(tokens.slice(0, typeIndex), 'MATERIALIZED') >= 0)
    kind = 'materialized-view'
  if (kind === 'event' && keyword(tokens[typeIndex + 1], 'TRIGGER')) kind = 'event-trigger'
  const replaced = keyword(tokens[1], 'OR') && keyword(tokens[2], 'REPLACE')
  const clauseStart =
    dialect === 'postgresql' && keyword(tokens[item.end], '*') ? item.end + 1 : item.end
  const constraints =
    dialect === 'postgresql' && kind === 'table' && action === 'alter'
      ? constraintActions(tokens.slice(clauseStart))
      : undefined
  const node = make(
    kind,
    item,
    constraints
      ? { constraintOnly: true, checksKnown: false }
      : replaced
        ? { action: 'replace' }
        : {},
  )
  if (kind === 'function' || kind === 'procedure') {
    const lang = position(tokens, 'LANGUAGE')
    const security = position(tokens, 'SECURITY')
    const path = position(tokens, 'SEARCH_PATH')
    const signature = keyword(tokens[item.end], '(')
      ? groups(tokens, item.end)
          .map((argument) => words(argument))
          .join(',')
      : undefined
    const pathSeparator = keyword(tokens[path + 1], '=') || keyword(tokens[path + 1], 'TO')
    const pathTokens = tokens.slice(path + (pathSeparator ? 2 : 1))
    const pathEnd = pathTokens.findIndex((token) =>
      ['AS', 'LANGUAGE', 'SECURITY', 'SET', 'RESET', 'RETURN', 'BEGIN'].some((word) =>
        keyword(token, word),
      ),
    )
    Object.assign(node, {
      signature,
      identity: signature === undefined ? node.identity : node.identity + '(' + signature + ')',
      ...(lang < 0 ? {} : { language: tokens[lang + 1]?.value }),
      security:
        security < 0
          ? dialect === 'mysql'
            ? 'definer'
            : 'invoker'
          : tokens[security + 1]?.value.toLowerCase(),
      ...(path < 0
        ? action === 'create'
          ? { searchPath: [] }
          : {}
        : {
            searchPath: pathTokens
              .slice(0, pathEnd < 0 ? undefined : pathEnd)
              .filter((token) => !keyword(token, ','))
              .map((token) => token.value),
          }),
    })
    if (action !== 'drop')
      gaps.push({
        message: 'Routine body effects are outside static analysis.',
        source: node.source,
        identity: node.identity,
      })
  }
  if (kind === 'view' || kind === 'materialized-view') {
    const security = position(tokens, 'SECURITY')
    Object.assign(node, {
      security: security >= 0 ? tokens[security + 1]?.value.toLowerCase() : 'definer',
    })
    const invoker = position(tokens, 'SECURITY_INVOKER')
    if (invoker >= 0)
      Object.assign(node, {
        security: keyword(tokens[invoker + 2], 'TRUE') ? 'invoker' : 'definer',
      })
  }
  if (kind === 'policy') {
    const on = identifier(tokens, position(tokens, 'ON') + 1)
    const forIndex = position(tokens, 'FOR')
    const to = position(tokens, 'TO')
    const usingIndex = position(tokens, 'USING')
    const check = position(tokens, 'CHECK')
    const predicate = (index: number) => words(groups(tokens, index + 1).flat())
    const predicates: Partial<LintNode> = {}
    if (usingIndex >= 0) Object.assign(predicates, { using: predicate(usingIndex) })
    else if (action === 'create') Object.assign(predicates, { using: null })
    if (check >= 0) Object.assign(predicates, { check: predicate(check) })
    else if (action === 'create') Object.assign(predicates, { check: null })
    const endRoles = [usingIndex, check < 0 ? -1 : check - 1]
      .filter((index) => index > to)
      .sort((a, b) => a - b)[0]
    Object.assign(node, {
      table: on?.name,
      schema: on?.schema,
      ...(forIndex < 0 && action !== 'create'
        ? {}
        : { command: forIndex < 0 ? 'all' : tokens[forIndex + 1]?.value.toLowerCase() }),
      ...(to < 0 && action !== 'create'
        ? {}
        : {
            roles:
              to < 0
                ? ['public']
                : tokens
                    .slice(to + 1, endRoles)
                    .filter((token) => token.value !== ',')
                    .map((token) => token.value),
          }),
      ...predicates,
      ...(action === 'create' ? { permissive: position(tokens, 'RESTRICTIVE') < 0 } : {}),
      identity: identity(on?.schema, ...(on ? [on.name] : []), item.name),
    })
  }
  if (kind === 'table') {
    const { extractTable, extractDefinition } = tableDefinitions(
      tokens,
      dialect,
      item,
      node,
      nodes,
      gaps,
      make,
    )
    if (action === 'create') {
      extractTable()
      const asIndex = position(tokens, 'AS')
      if (
        asIndex >= 0 &&
        ['SELECT', 'WITH', 'TABLE', 'VALUES'].some((word) => keyword(tokens[asIndex + 1], word))
      )
        extractQueryCalls(
          tokens[asIndex + 1]?.value.toLowerCase(),
          text,
          tokens.slice(asIndex + 1),
          source,
          make,
          gaps,
        )
    }
    if (constraints) {
      for (const clause of constraints) {
        if (keyword(clause[0], 'ADD')) extractDefinition(clause.slice(1))
        else {
          const name = identifier(clause, keyword(clause[2], 'IF') ? 4 : 2)!
          make('constraint', name, {
            action: 'drop',
            schema: item.schema,
            table: item.name,
            identity: identity(item.schema, item.name, name.name),
          })
        }
      }
      return { nodes, gaps }
    }
    if (action === 'alter') {
      const row = position(tokens, 'ROW')
      if (row >= 0 && keyword(tokens[row + 1], 'LEVEL') && keyword(tokens[row + 2], 'SECURITY')) {
        const disabling = keyword(tokens[row - 1], 'DISABLE')
        const force = keyword(tokens[row - 1], 'FORCE')
        const noForce = force && keyword(tokens[row - 2], 'NO')
        Object.assign(node, { constraintOnly: true, checksKnown: false })
        make('rls', item, {
          table: item.name,
          action: noForce ? 'no-force' : force ? 'force' : disabling ? 'disable' : 'enable',
          ...(force ? { forced: !noForce } : { enabled: !disabling }),
        })
      } else {
        const additions = alterClauses(tokens.slice(clauseStart)).filter((clause) =>
          keyword(clause[0], 'ADD'),
        )
        for (const clause of additions) {
          let start = keyword(clause[1], 'COLUMN') ? 2 : 1
          if (
            keyword(clause[start], 'IF') &&
            keyword(clause[start + 1], 'NOT') &&
            keyword(clause[start + 2], 'EXISTS')
          )
            start += 3
          extractDefinition(clause.slice(start))
        }
        if (!additions.length)
          gaps.push({
            message: 'ALTER TABLE state changes require catalog or manual review.',
            source: node.source,
            identity: node.identity,
          })
      }
    }
  }
  if (kind === 'index') {
    const on = position(tokens, 'ON')
    const target = on >= 0 ? identifier(tokens, on + 1) : undefined
    const usingAt = dialect === 'sqlite' ? -1 : position(tokens, 'USING')
    const usingType = usingAt >= 0 ? identifier(tokens, usingAt + 1)?.name.toLowerCase() : undefined
    const indexType = usingType && usingType !== 'btree' ? usingType : undefined
    const opening = tokens.findIndex(
      (token, index) => index >= (target?.end ?? tokens.length) && keyword(token, '('),
    )
    const keyGroups = (opening < 0 ? [] : groups(tokens, opening)).filter((group) => group.length)
    const operators = new Set(['+', '-', '*', '/', '%', '||', '::'])
    const expressionKey = (group: readonly Token[]) =>
      keyword(group[0], '(') ||
      (dialect !== 'mysql' && group[1] !== undefined && keyword(group[1], '(')) ||
      group.slice(1).some((token) => !token.quoted && operators.has(token.value))
    const keyColumns = keyGroups
      .filter((group) => !expressionKey(group))
      .map((group) => group[0]!.value)
    const expressionKeys = keyGroups.some(expressionKey)
    Object.assign(node, {
      identity: target
        ? identity(target.schema ?? item.schema, target.name, item.name)
        : node.identity,
      table: target?.name,
      schema: target?.schema ?? item.schema,
      columns: keyColumns,
      unique: position(tokens.slice(0, typeIndex), 'UNIQUE') >= 0,
      partial: position(tokens, 'WHERE') >= 0 || indexType !== undefined || expressionKeys,
      ...(expressionKeys ? { columnsKnown: false } : {}),
      ...(indexType ? { indexType } : {}),
      ...(tokens.some(
        (token, index) =>
          keyword(token, 'NULLS') &&
          keyword(tokens[index + 1], 'NOT') &&
          keyword(tokens[index + 2], 'DISTINCT'),
      )
        ? { nullsNotDistinct: true }
        : {}),
    })
    if (action === 'drop' && dialect === 'postgresql') {
      let next = item.end
      while (keyword(tokens[next], ',')) {
        const index = identifier(tokens, next + 1)
        if (!index) break
        make('index', index)
        next = index.end
      }
    }
  }
  return { nodes, gaps }
}

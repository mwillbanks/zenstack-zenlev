import type { LintSource, LintNode } from '../types'

export interface Token {
  text: string
  value: string
  start: number
  end: number
  quoted: boolean
}
export function sourceAt(source: LintSource, text: string, start: number, end = start): LintSource {
  const before = text.slice(0, start).split('\n')
  const after = text.slice(0, end).split('\n')
  return {
    ...source,
    line: source.line + before.length - 1,
    column: before.length === 1 ? source.column + start : before.at(-1)!.length + 1,
    endLine: source.line + after.length - 1,
    endColumn: after.length === 1 ? source.column + end : after.at(-1)!.length + 1,
  }
}

export function tokenize(text: string, dialect: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  while (index < text.length) {
    const start = index
    const rest = text.slice(index)
    const ignored = /^(?:\s+|--[^\r\n]*)/.exec(rest)
    if (ignored) {
      index += ignored[0].length
      continue
    }
    if (rest.startsWith('/*')) {
      let depth = 1
      index += 2
      while (index < text.length && depth) {
        if (text.slice(index, index + 2) === '/*') {
          depth++
          index += 2
        } else if (text.slice(index, index + 2) === '*/') {
          depth--
          index += 2
        } else index++
      }
      continue
    }
    const dollar = /^\$(?:[a-z_]\w*)?\$/i.exec(rest)
    if (dollar) {
      const end = text.indexOf(dollar[0], index + dollar[0].length)
      index = end < 0 ? text.length : end + dollar[0].length
    } else if (["'", '"', String.fromCharCode(96), '['].includes(rest[0]!)) {
      const close = text[index] === '[' ? ']' : text[index]!
      index++
      while (index < text.length) {
        if (text[index] === close) {
          index++
          if (text[index] !== close) break
        }
        index++
      }
    } else {
      const word = /^[\p{L}_][\p{L}\p{N}_$]*|^\d+(?:\.\d+)?/u.exec(rest)
      index += word ? word[0].length : 1
    }
    const raw = text.slice(start, index)
    const quoted = ['"', String.fromCharCode(96), '['].includes(raw[0]!)
    const value = quoted
      ? raw.slice(1, -1).replace(/""|\x60\x60|\]\]/g, (pair) => pair[0]!)
      : dialect === 'postgresql'
        ? raw.toLowerCase()
        : raw
    tokens.push({ text: raw, value, start, end: index, quoted })
  }
  return tokens
}

export function words(tokens: readonly Token[]): string {
  return tokens.map((token) => token.text).join(' ')
}

export function keyword(token: Token | undefined, value: string): boolean {
  return token !== undefined && !token.quoted && token.value.toUpperCase() === value
}

export function position(tokens: readonly Token[], value: string): number {
  return tokens.findIndex((token) => keyword(token, value))
}

export function identifier(
  tokens: readonly Token[],
  start: number,
):
  | {
      name: string
      schema?: string
      token: Token
      end: number
    }
  | undefined {
  const first = tokens[start]
  if (!first || (!first.quoted && !/^[\p{L}_\p{N}]/u.test(first.text))) return
  if (keyword(tokens[start + 1], '.') && tokens[start + 2]) {
    return {
      name: tokens[start + 2]!.value,
      schema: first.value,
      token: tokens[start + 2]!,
      end: start + 3,
    }
  }
  return { name: first.value, token: first, end: start + 1 }
}

export function groups(tokens: readonly Token[], start: number): Token[][] {
  const result: Token[][] = []
  let depth = 0
  let group: Token[] = []
  for (const token of tokens.slice(start + 1)) {
    if (keyword(token, ')') && depth === 0) {
      if (group.length) result.push(group)
      break
    }
    if (keyword(token, ',') && depth === 0) {
      result.push(group)
      group = []
      continue
    }
    if (keyword(token, '(')) depth++
    if (keyword(token, ')')) depth--
    group.push(token)
  }
  return result
}

export function columnList(tokens: readonly Token[], start: number): string[] {
  const opening = tokens.findIndex((token, index) => index >= start && keyword(token, '('))
  return opening < 0
    ? []
    : groups(tokens, opening)
        .map((group) => group[0]?.value ?? '')
        .filter(Boolean)
}

/** Tokens outside expression groups, preserving their original offsets. */
export function topLevel(tokens: readonly Token[]): Token[] {
  let depth = 0
  return tokens.filter((token) => {
    if (keyword(token, ')')) depth--
    const outside = depth === 0
    if (keyword(token, '(')) depth++
    return outside
  })
}

/** Types whose database expansion supplies a sequence and implicit NOT NULL. */
export function serialType(type: string, dialect: string | undefined): boolean {
  if (dialect === 'postgresql')
    return /^(?:smallserial|serial|bigserial|serial2|serial4|serial8)$/i.test(type)
  return dialect === 'mysql' && /^serial$/i.test(type)
}

export function typeName(tokens: readonly Token[]): string {
  return words(tokens).replace(/\s*([(),.[\]])\s*/g, '$1')
}

/** Track only recognized relation clauses in parser-accepted portable SQL. */
function portableReference(tokens: readonly Token[]) {
  const command = keyword(tokens[0], 'WITH')
    ? topLevel(tokens).find((token) =>
        ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].some((word) => keyword(token, word)),
      )
    : tokens[0]
  const scopes = [{ from: false, aliases: new Set<string>(), query: true }]
  for (const [i, t] of tokens.entries()) {
    const scope = scopes.at(-1)!
    const next = tokens[i + 1]
    if (keyword(t, '(')) {
      scopes.push({
        from: false,
        aliases: new Set(scope.aliases),
        query: keyword(next, 'SELECT') || keyword(next, 'WITH'),
      })
      continue
    }
    if (keyword(t, ')')) {
      scopes.pop()
      continue
    }
    if (t.quoted) continue
    const word = t.value.toUpperCase()
    if (word === 'WITH' || word === 'RECURSIVE' || (word === ',' && !scope.from)) {
      let asIndex = i + 2
      if (keyword(tokens[asIndex], '(')) {
        while (asIndex < tokens.length && !keyword(tokens[asIndex], ')')) asIndex++
        asIndex++
      }
      let body = asIndex + 1
      if (keyword(tokens[body], 'NOT')) body++
      if (keyword(tokens[body], 'MATERIALIZED')) body++
      if (next && keyword(tokens[asIndex], 'AS') && keyword(tokens[body], '('))
        scope.aliases.add(next.value.toLowerCase())
    }
    if (['WHERE', 'GROUP', 'ORDER', 'LIMIT', 'SET', 'RETURNING', 'UNION'].includes(word))
      scope.from = false
    if (word === 'FROM' && (!scope.query || keyword(tokens[i - 1], 'DISTINCT'))) continue
    if (word === 'FROM') scope.from = true
    const reference = word === 'FROM' || word === 'JOIN' || (word === ',' && scope.from)
    if (
      !reference &&
      word !== 'REFERENCES' &&
      !(word === 'UPDATE' && t === command) &&
      !(word === 'INTO' && keyword(command, 'INSERT') && scopes.length === 1) &&
      !(
        word === 'ON' &&
        keyword(tokens[0], 'CREATE') &&
        tokens.slice(0, i).some((t) => keyword(t, 'INDEX'))
      )
    )
      continue
    const item = identifier(tokens, i + 1)
    if (
      item &&
      !item.schema &&
      !(reference && (scope.aliases.has(item.name.toLowerCase()) || keyword(tokens[item.end], '(')))
    )
      return true
  }
  return false
}

export function identifierLength(name: string, dialect: string | undefined) {
  return dialect === 'postgresql' ? new TextEncoder().encode(name).length : Array.from(name).length
}

export function exceedsIdentifierLimit(name: string, dialect: string) {
  return dialect === 'postgresql'
    ? identifierLength(name, dialect) > 63
    : dialect === 'mysql' && identifierLength(name, dialect) > 64
}

/** Keep original components even when a parser normalizes or truncates names. */
export function authoredNames(
  tokens: readonly Token[],
  nodes: readonly LintNode[],
  dialect: string,
  text: string,
  source: LintSource,
  parsed?: boolean,
) {
  // Avoid computing spans for every token in a long statement.
  const identifiers = tokens
    .filter((t) => exceedsIdentifierLimit(t.value, dialect))
    .filter(
      (t) =>
        (t.quoted && !(dialect === 'mysql' && t.text.startsWith('"'))) || /^[\p{L}_]/u.test(t.text),
    )
    .map((t) => ({
      name: t.value,
      spelling: t.text,
      source: sourceAt(source, text, t.start, t.end),
    }))
  if (parsed !== undefined) return { identifiers, unqualified: parsed }
  const unqualified =
    nodes.some((n) => n.kind === 'table' && !n.schema) || portableReference(tokens)
  return { identifiers, unqualified }
}

export type EmitNode = (
  kind: string,
  item: NonNullable<ReturnType<typeof identifier>>,
  values?: Partial<LintNode>,
) => LintNode

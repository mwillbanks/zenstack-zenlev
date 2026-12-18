import type { Node, TemplateLiteral } from 'oxc-parser'
import { memberName, staticString } from './kysely/ast'
import { keyword, tokenize } from './tokens'

const catalogSchemas = new Set(['pg_catalog', 'information_schema'])
const tableMethods = new Set(['selectFrom', 'innerJoin', 'leftJoin', 'rightJoin', 'fullJoin'])
const readMethods = new Set([
  ...tableMethods,
  'select',
  'selectAll',
  'distinct',
  'where',
  'whereRef',
  'having',
  'orderBy',
  'groupBy',
  'limit',
  'offset',
  'execute',
  'executeTakeFirst',
  'executeTakeFirstOrThrow',
])
const writeKeywords = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'INTO',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'COPY',
  'CALL',
  'DO',
  'SET',
  'LOCK',
  'FOR',
]

/**
 * Names that may precede `(` in a catalog read: SQL keywords and read-only functions. Any other
 * call can write (`query_to_xml`, `set_config`, user functions), so the read is not exempt.
 */
const readCalls =
  /^(?:select|from|where|and|or|not|in|exists|any|all|some|cast|array|row|on|using|over|filter|within|values|as|when|then|else|is|like|ilike|between|by|join|pg_get_\w+|pg_\w+_is_visible|has_\w+_privilege|format_type|(?:obj|col|shobj)_description|to_reg\w+|pg_typeof|pg_size_pretty|pg_(?:total_)?relation_size|pg_(?:table|indexes|column)_size|pg_encoding_to_char|current_(?:schema|schemas|database|user|setting)|session_user|array_\w+|jsonb?_(?:agg|object_agg|build_\w+|array_elements\w*|each\w*|typeof)|string_agg|count|min|max|sum|avg|bool_and|bool_or|every|coalesce|nullif|greatest|least|lower|upper|length|char_length|substring|substr|position|b?trim|ltrim|rtrim|replace|split_part|concat(?:_ws)?|format|quote_(?:ident|literal|nullable)|unnest|generate_series|generate_subscripts|regexp_\w+|row_number|rank|dense_rank)$/i

function catalogTable(name: string | undefined): boolean {
  const match = name && /^\s*(\w+)\.\w+(?:\s+as\s+\w+)?\s*$/i.exec(name)
  return !!match && catalogSchemas.has(match[1]!.toLowerCase())
}

/**
 * The member nodes of an inline `client.$qbRaw.selectFrom(...)...` chain that only reads
 * schema-qualified system catalogs, or `undefined` when the chain does anything else.
 */
export function catalogBuilderChain(
  call: Node,
  isClient: (node: Node) => boolean,
  isSqlFragment: (node: Node) => boolean,
): Node[] | undefined {
  const plain = (arg: Node): boolean =>
    arg.type === 'ArrayExpression'
      ? arg.elements.every((element) => element !== null && plain(element as Node))
      : ['Literal', 'Identifier', 'MemberExpression'].includes(arg.type) && !isSqlFragment(arg)
  const steps: { member: Node; name: string | undefined; args: readonly Node[] }[] = []
  let current: Node = call
  while (current.type === 'CallExpression' && current.callee.type === 'MemberExpression') {
    steps.unshift({
      member: current.callee,
      name: memberName(current.callee),
      args: current.arguments as Node[],
    })
    current = current.callee.object
  }
  if (
    current.type !== 'MemberExpression' ||
    memberName(current) !== '$qbRaw' ||
    !isClient(current.object) ||
    steps[0]?.name !== 'selectFrom'
  )
    return
  for (const { name, args } of steps) {
    if (!name || !readMethods.has(name)) return
    if (!args.every(plain)) return
    if (tableMethods.has(name) && !catalogTable(staticString(args[0]))) return
  }
  return [current, ...steps.map(({ member }) => member)]
}

const relationFollowers = new Set([
  'WHERE',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'ON',
  'USING',
  'GROUP',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'HAVING',
  'UNION',
  'EXCEPT',
  'INTERSECT',
  'WINDOW',
  'NATURAL',
])

function keywordAfterRelation(value: string): boolean {
  return relationFollowers.has(value.toUpperCase())
}

/** Whether a SQL template only reads schema-qualified system catalogs. */
export function catalogSqlTemplate(
  quasi: TemplateLiteral,
  isSqlFragment: (node: Node) => boolean,
): boolean {
  if (quasi.expressions.some((expression) => isSqlFragment(expression as Node))) return false
  const text = quasi.quasis.map((part) => part.value.cooked ?? part.value.raw).join(' null ')
  const tokens = tokenize(text, 'postgresql')
  if (tokens.at(-1)?.text === ';') tokens.pop()
  if (!keyword(tokens[0], 'SELECT') || tokens.some((token) => token.text === ';')) return false
  if (
    tokens.some(
      (token, index) =>
        writeKeywords.some((word) => keyword(token, word)) ||
        (tokens[index + 1]?.text === '(' &&
          (token.quoted || /^[\p{L}_]/u.test(token.text)) &&
          !readCalls.test(token.value)),
    )
  )
    return false
  let relations = 0
  for (const [index, token] of tokens.entries()) {
    if (!keyword(token, 'FROM') && !keyword(token, 'JOIN')) continue
    const [schema, dot, table] = tokens.slice(index + 1, index + 4)
    if (
      !schema ||
      schema.quoted ||
      !catalogSchemas.has(schema.value) ||
      dot?.text !== '.' ||
      !table
    )
      return false
    let after = index + 4
    if (keyword(tokens[after], 'AS')) after++
    if (
      tokens[after] &&
      /^\w+$/.test(tokens[after]!.text) &&
      !keywordAfterRelation(tokens[after]!.value)
    )
      after++
    if (tokens[after]?.text === ',') return false
    relations++
  }
  return relations > 0
}

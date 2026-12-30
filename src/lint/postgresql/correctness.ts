import type { OperationFact } from '../operations/types'
import { keyword, position, topLevel, type Token } from '../source/tokens'

type Statement = NonNullable<
  NonNullable<Awaited<ReturnType<typeof import('libpg-query').parse>>['stmts']>[number]['stmt']
>
type Select = Extract<Statement, { SelectStmt: unknown }>['SelectStmt']
type Node = NonNullable<Select['targetList']>[number]
type Report = (
  fact: OperationFact,
  name: string,
  child: number,
  target: number,
  token?: Token,
) => void

function label(node: Node) {
  return 'String' in node ? node.String.sval : undefined
}

function projection(select: Select) {
  return select.targetList?.map((item) => {
    if (!('ResTarget' in item)) return
    const { name, val } = item.ResTarget
    if (val && 'A_Indirection' in val && val.A_Indirection.indirection?.some((n) => 'A_Star' in n))
      return
    if (val && 'ColumnRef' in val) {
      const last = val.ColumnRef.fields!.at(-1)!
      if ('A_Star' in last) return
      return name ?? label(last)
    }
    return name ?? null
  })
}

function scope(select: Select) {
  const from = select.fromClause
  if (from?.length !== 1 || !('RangeVar' in from[0]!)) return
  const table = from[0].RangeVar
  if (table.schemaname || table.alias?.colnames) return
  for (const item of select.withClause?.ctes ?? []) {
    if (!('CommonTableExpr' in item)) continue
    const cte = item.CommonTableExpr
    if (cte.ctename !== table.relname || cte.search_clause || cte.cycle_clause) continue
    const query = cte.ctequery
    if (!query || !('SelectStmt' in query)) return
    const row = query.SelectStmt.valuesLists?.[0]
    const names =
      row && 'List' in row ? row.List.items?.map(() => null) : projection(query.SelectStmt)
    if (!names || names.includes(undefined)) return
    const columns = names.map((name, i) =>
      cte.aliascolnames?.[i] ? label(cte.aliascolnames[i]) : name,
    )
    if (columns.every(Boolean)) return { name: table.alias?.aliasname ?? table.relname, columns }
  }
}

export function correctness(
  stmt: Statement,
  text: string,
  tokens: readonly Token[],
  offset: number,
  emit: Report,
) {
  const seen = new Map<string, boolean>()
  function at(location: number) {
    const start = Buffer.from(text)
      .subarray(0, location - offset)
      .toString().length
    return tokens.find((t) => t.start === start)
  }
  function declare(
    variant: 'tableColumn' | 'viewColumn' | 'updateTarget',
    name: string,
    index: number,
    token: Token | number | undefined,
    whole = true,
  ) {
    if (seen.has(name) && (whole || seen.get(name)))
      emit(
        { kind: 'duplicate', variant },
        'target',
        0,
        index,
        typeof token === 'number' ? at(token) : token,
      )
    seen.set(name, whole || !!seen.get(name))
  }
  if ('CreateStmt' in stmt) {
    stmt.CreateStmt.tableElts?.forEach((item, i) => {
      if ('ColumnDef' in item)
        declare('tableColumn', item.ColumnDef.colname!, i, item.ColumnDef.location)
    })
  } else if ('UpdateStmt' in stmt) {
    stmt.UpdateStmt.targetList?.forEach((item, i) => {
      if (!('ResTarget' in item)) return
      const target = item.ResTarget
      declare('updateTarget', target.name!, i, target.location, !target.indirection?.length)
    })
  }
  const view = 'ViewStmt' in stmt ? stmt.ViewStmt : undefined
  const query = view?.query ?? stmt
  if (!('SelectStmt' in query)) return
  const select = query.SelectStmt
  if (view) {
    const opening = position(tokens, '(')
    view.aliases?.forEach((item, i) =>
      declare('viewColumn', label(item)!, i, tokens[opening + 1 + i * 2]),
    )
    const names = projection(select)
    if (names && !names.includes(undefined))
      names.forEach((name, i) => {
        if (!name || i < (view.aliases?.length ?? 0)) return
        const item = select.targetList![i]!
        if ('ResTarget' in item) {
          const first = at(item.ResTarget.location!)
          let token = first
          if (item.ResTarget.name && first) {
            const next = select.targetList![i + 1]
            const boundary = next && 'ResTarget' in next ? at(next.ResTarget.location!) : undefined
            const target = topLevel(
              tokens.slice(tokens.indexOf(first), boundary && tokens.indexOf(boundary)),
            )
            const end = target.findIndex(
              (t, index) =>
                !keyword(target[index - 1], 'AS') &&
                !(keyword(t, 'FROM') && keyword(target[index - 1], 'DISTINCT')) &&
                !t.quoted &&
                /^(?:FROM|WHERE|GROUP|HAVING|WINDOW|ORDER|LIMIT|OFFSET|FETCH|FOR|WITH|;)$/i.test(
                  t.value,
                ),
            )
            token = target.slice(0, end < 0 ? undefined : end).findLast((t) => t.value === name)
          }
          declare('viewColumn', name, i, token)
        }
      })
  }
  const local = scope(select)
  select.targetList?.forEach((item, i) => {
    const val = 'ResTarget' in item && item.ResTarget.val
    if (!val || !('ColumnRef' in val)) return
    const ref = val.ColumnRef
    const parts = ref.fields!.map(label)
    const name = parts.at(-1)
    const known =
      local && name && (parts.length === 1 || (parts.length === 2 && parts[0] === local.name))
    if (known && (local.columns.includes(name) || (parts.length === 1 && name === local.name)))
      return
    emit({ kind: 'reference', invalid: !!known }, 'reference', 1, i, at(ref.location!))
  })
}

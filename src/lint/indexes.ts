import { identity } from '../identity'
import { tableNameKey } from '../schema/catalog/shared'
import type { Dialect } from '../types'
import type { LintNode } from './types'

function dialectOf(node: LintNode): Dialect | undefined {
  return node.dialect === 'sqlite' || node.dialect === 'postgresql' || node.dialect === 'mysql'
    ? node.dialect
    : undefined
}

function indexKey(node: LintNode): string {
  const dialect = dialectOf(node)
  return identity(node.schema, dialect === undefined ? node.name : tableNameKey(dialect, node.name))
}

function matchesDropDialect(index: LintNode, drop: LintNode): boolean {
  const dropDialect = dialectOf(drop)
  return dropDialect === undefined || dropDialect === dialectOf(index)
}

function sameTableName(index: LintNode, drop: LintNode): boolean {
  if (index.table === undefined) return false
  if (!matchesDropDialect(index, drop)) return false
  const dialect = dialectOf(index) ?? dialectOf(drop)
  return dialect === undefined
    ? index.table === drop.name
    : tableNameKey(dialect, index.table) === tableNameKey(dialect, drop.name)
}

/** Find a stored index by key, falling back to a sqlite case-folded scan for dialectless drops. */
function lookup(
  indexes: ReadonlyMap<string, LintNode>,
  node: LintNode,
): { key: string; index: LintNode } | undefined {
  const direct = indexes.get(indexKey(node))
  if (direct && direct.nameKnown !== false && matchesDropDialect(direct, node))
    return { key: indexKey(node), index: direct }
  // A qualified drop may still match a catalog index whose schema is unknown.
  if (node.schema !== undefined) {
    for (const [key, index] of indexes) {
      if (
        index.schema !== undefined ||
        index.nameKnown === false ||
        !matchesDropDialect(index, node)
      )
        continue
      const dialect = dialectOf(index) ?? dialectOf(node)
      const sameName =
        dialect === undefined
          ? index.name === node.name
          : tableNameKey(dialect, index.name) === tableNameKey(dialect, node.name)
      if (sameName) return { key, index }
    }
  }
  // The drop may carry no dialect while the stored index is sqlite (or vice versa):
  // fold both names under sqlite rules, which is a no-op for exact matches already missed.
  for (const [key, index] of indexes) {
    if (index.schema !== node.schema || index.nameKnown === false) continue
    if (!matchesDropDialect(index, node)) continue
    const dialect = dialectOf(index) ?? dialectOf(node)
    if (dialect !== 'sqlite') continue
    if (tableNameKey('sqlite', index.name) === tableNameKey('sqlite', node.name))
      return { key, index }
  }
  return undefined
}

/** Resolve tableless index drops against earlier operations and any live catalog. */
export function resolveIndexDrops(
  nodes: readonly LintNode[],
  catalog: readonly LintNode[],
): readonly LintNode[] {
  const indexes = new Map<string, LintNode>()
  for (const node of catalog)
    if (node.kind === 'index' && node.nameKnown !== false) indexes.set(indexKey(node), node)

  return nodes.map((node) => {
    if (node.kind === 'table' && node.action === 'drop') {
      for (const [key, index] of indexes)
        if (index.schema === node.schema && sameTableName(index, node)) indexes.delete(key)
    }
    if (node.kind !== 'index') return node

    if (node.action !== 'drop') {
      indexes.set(indexKey(node), node)
      return node
    }

    // PostgreSQL and SQLite can identify an index without naming its table.
    const matched = lookup(indexes, node)
    if (matched) indexes.delete(matched.key)
    const table = node.table ?? matched?.index.table
    return table
      ? {
          ...node,
          table,
          // Use the stored spelling so downstream identity matching (activeNodes) lines up.
          identity: identity(node.schema, table, matched?.index.name ?? node.name),
        }
      : node
  })
}

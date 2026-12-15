import { expect, test } from 'bun:test'
import { resolveIndexDrops } from '../../src/lint/indexes'
import type { LintNode } from '../../src/lint/types'

function indexNode(name: string, extra: Partial<LintNode> = {}): LintNode {
  return {
    kind: 'index',
    name,
    origin: 'sql',
    table: 'CHILD',
    dialect: 'sqlite',
    columns: ['customer_id'],
    ...extra,
  }
}

test('sqlite index drops resolve across case', () => {
  const create = indexNode('idx_child_customer')
  const drop = indexNode('IDX_CHILD_CUSTOMER', { action: 'drop', table: undefined })
  const resolved = resolveIndexDrops([create, drop], [])
  expect(resolved[1]).toMatchObject({
    action: 'drop',
    table: 'CHILD',
    identity: 'CHILD.idx_child_customer',
  })

  // A second case-variant drop no longer finds the (removed) index.
  const again = resolveIndexDrops([create, drop, { ...drop }], [])
  expect(again[2]?.table).toBeUndefined()
})

test('postgresql drops do not resolve unknown modeled fallback names', () => {
  const create = indexNode('orders', {
    dialect: 'postgresql',
    schema: 'public',
    nameKnown: false,
    table: 'orders',
  })
  const drop = indexNode('orders', {
    action: 'drop',
    table: undefined,
    dialect: 'postgresql',
    schema: 'public',
  })

  expect(resolveIndexDrops([create, drop], [])[1]?.table).toBeUndefined()
})

test('sqlite index drops resolve from the catalog without a dialect on the drop', () => {
  const catalog = indexNode('idx_child_customer', { origin: 'catalog' })
  const drop: LintNode = {
    kind: 'index',
    name: 'IDX_CHILD_CUSTOMER',
    action: 'drop',
    origin: 'sql',
  }
  const resolved = resolveIndexDrops([drop], [catalog])
  expect(resolved[0]).toMatchObject({ table: 'CHILD', identity: 'CHILD.idx_child_customer' })
})

test('a case-variant sqlite table drop removes its indexes', () => {
  const create = indexNode('idx_child_customer')
  const tableDrop: LintNode = {
    kind: 'table',
    name: 'child',
    action: 'drop',
    origin: 'sql',
    dialect: 'sqlite',
  }
  const indexDrop = indexNode('idx_child_customer', { action: 'drop', table: undefined })
  const resolved = resolveIndexDrops([create, tableDrop, indexDrop], [])
  expect(resolved[2]?.table).toBeUndefined()
})

test('postgresql qualified index drops conservatively resolve unknown-schema catalog indexes', () => {
  const catalog = indexNode('owner_idx', {
    origin: 'catalog',
    dialect: 'postgresql',
    schema: undefined,
    nameKnown: true,
  })
  const drop = indexNode('owner_idx', {
    action: 'drop',
    table: undefined,
    dialect: 'postgresql',
    schema: 'public',
  })

  expect(resolveIndexDrops([drop], [catalog])[0]).toMatchObject({
    table: 'CHILD',
    identity: 'public.CHILD.owner_idx',
  })
})

test('postgresql index drops stay case-sensitive', () => {
  const create = indexNode('idx_child_customer', { dialect: 'postgresql' })
  const drop = indexNode('IDX_CHILD_CUSTOMER', {
    action: 'drop',
    table: undefined,
    dialect: 'postgresql',
  })
  expect(resolveIndexDrops([create, drop], [])[1]?.table).toBeUndefined()
  const exact = indexNode('idx_child_customer', {
    action: 'drop',
    table: undefined,
    dialect: 'postgresql',
  })
  expect(resolveIndexDrops([create, exact], [])[1]).toMatchObject({
    table: 'CHILD',
    identity: 'CHILD.idx_child_customer',
  })
})

test('postgresql index drops do not resolve cross-dialect sqlite indexes', () => {
  const create = indexNode('idx_child_customer')
  const crossDialect = indexNode('idx_child_customer', {
    action: 'drop',
    table: undefined,
    dialect: 'postgresql',
  })
  const sqliteDrop = indexNode('idx_child_customer', {
    action: 'drop',
    table: undefined,
    dialect: 'sqlite',
  })
  const resolved = resolveIndexDrops([create, crossDialect, sqliteDrop], [])
  expect(resolved[1]?.table).toBeUndefined()
  // The cross-dialect drop must not remove the index: a sqlite drop still resolves it.
  expect(resolved[2]).toMatchObject({
    table: 'CHILD',
    identity: 'CHILD.idx_child_customer',
  })
})

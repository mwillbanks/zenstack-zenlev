import { expect, test } from 'bun:test'
import { resolveIndexDrops } from '../../../src/lint/indexes'
import type { LintNode } from '../../../src/lint/types'
import { sameTable } from '../../../src/lint/rules/shared'
import { inspect, node, table, primary, id, fk } from './fixtures'

test('single primary key names use physical names and configured templates', () => {
  expect(inspect('keys/primary-name', [primary]).reports).toHaveLength(0)
  const wrong = { ...primary, columns: ['order_id'] }
  expect(inspect('keys/primary-name', [wrong]).reports).toHaveLength(1)
  expect(
    inspect('keys/primary-name', [wrong], { template: '{tableStem}_id' }).reports,
  ).toHaveLength(0)
  expect(
    inspect('keys/primary-name', [{ ...primary, columns: ['left_id', 'right_id'] }]).reports,
  ).toHaveLength(0)
  expect(() => inspect('keys/primary-name', [primary], { template: '{missing}' })).toThrow(
    'Unknown naming template',
  )
})

test('sequential generation is checked for every primary key member and the final state', () => {
  const sequence = { ...id, sequential: true }
  expect(inspect('keys/no-sequential', [table, primary, sequence]).reports).toHaveLength(1)
  expect(inspect('keys/no-sequential', [table, primary, id]).reports).toHaveLength(0)
  expect(inspect('keys/no-sequential', [table, sequence]).reports).toHaveLength(0)
  expect(
    inspect('keys/no-sequential', [
      table,
      primary,
      id,
      { ...id, action: 'alter', sequential: true },
    ]).reports,
  ).toHaveLength(1)
  expect(
    inspect('keys/no-sequential', [table, primary, sequence, { ...table, action: 'drop' }]).reports,
  ).toHaveLength(0)
  expect(
    inspect('keys/no-sequential', [table, primary, sequence, { ...primary, action: 'drop' }])
      .reports,
  ).toHaveLength(0)
  expect(inspect('keys/no-sequential', [sequence, primary]).reports).toHaveLength(0)
  const result = inspect('keys/no-sequential', [table, sequence, primary], undefined, [primary])
  expect(result.reports[0]?.anchor).toBe(primary)
})

test('sameTable folds sqlite table identities but stays case-sensitive elsewhere', () => {
  const sqliteLive = node('column', 'ID', {
    table: 'ACCOUNT',
    dialect: 'sqlite',
    origin: 'catalog',
  })
  const sqliteDesired = node('column', 'id', {
    table: 'account',
    dialect: 'sqlite',
    origin: 'zmodel',
  })
  expect(sameTable(sqliteLive, sqliteDesired)).toBe(true)
  const pgLive = node('column', 'ID', {
    table: 'ACCOUNT',
    dialect: 'postgresql',
    origin: 'catalog',
  })
  const pgDesired = node('column', 'id', {
    table: 'account',
    dialect: 'postgresql',
    origin: 'zmodel',
  })
  expect(sameTable(pgLive, pgDesired)).toBe(false)
  const mysqlLive = node('column', 'id', {
    table: 'ACCOUNT',
    dialect: 'mysql',
    origin: 'catalog',
  })
  const mysqlDesired = node('column', 'id', {
    table: 'account',
    dialect: 'mysql',
    origin: 'zmodel',
  })
  expect(sameTable(mysqlLive, mysqlDesired)).toBe(false)
  const dialectless: LintNode = {
    kind: 'column',
    name: 'id',
    table: 'ACCOUNT',
    schema: 'app',
    origin: 'migration',
  }
  expect(dialectless.dialect).toBeUndefined()
  expect(sameTable(dialectless, sqliteDesired)).toBe(true)
  expect(sameTable(dialectless, pgDesired)).toBe(false)
})

test('no-sequential matches sqlite catalog keys across case but not postgresql', () => {
  const crossSource = (dialect: string) => [
    node('table', 'ACCOUNT', { dialect, origin: 'catalog', schema: undefined }),
    node('primary-key', 'ACCOUNT_pkey', {
      dialect,
      origin: 'catalog',
      schema: undefined,
      table: 'ACCOUNT',
      columns: ['ID'],
    }),
    node('column', 'id', {
      dialect,
      origin: 'zmodel',
      schema: undefined,
      table: 'account',
      sequential: true,
    }),
  ]
  expect(inspect('keys/no-sequential', crossSource('sqlite')).reports).toHaveLength(1)
  expect(inspect('keys/no-sequential', crossSource('postgresql')).reports).toHaveLength(0)
})

test('a case-variant sqlite table drop invalidates the old foreign-key index', () => {
  const sqliteNode = (kind: string, name: string, extra: Partial<typeof table> = {}) =>
    node(kind, name, { dialect: 'sqlite', schema: undefined, ...extra })
  const nodes = [
    sqliteNode('table', 'Child'),
    sqliteNode('foreign-key', 'fk_child_customer', {
      table: 'Child',
      columns: ['customer_id'],
    }),
    sqliteNode('index', 'idx_child_customer', {
      table: 'Child',
      columns: ['customer_id'],
    }),
    sqliteNode('table', 'CHILD', { action: 'drop' }),
    sqliteNode('table', 'child'),
    sqliteNode('foreign-key', 'fk_child_customer_2', {
      table: 'child',
      columns: ['customer_id'],
    }),
  ]
  expect(inspect('keys/foreign-key-index', nodes).reports).toHaveLength(1)
})

test('a case-variant sqlite index drop invalidates the old foreign-key index', () => {
  const sqliteNode = (kind: string, name: string, extra: Partial<typeof table> = {}) =>
    node(kind, name, { dialect: 'sqlite', schema: undefined, ...extra })
  const nodes = resolveIndexDrops(
    [
      sqliteNode('table', 'Child'),
      sqliteNode('foreign-key', 'fk_child_customer', {
        table: 'Child',
        columns: ['customer_id'],
      }),
      sqliteNode('index', 'idx_child_customer', {
        table: 'Child',
        columns: ['customer_id'],
        identity: 'Child.idx_child_customer',
      }),
      sqliteNode('index', 'IDX_CHILD_CUSTOMER', { action: 'drop' }),
      sqliteNode('table', 'child'),
      sqliteNode('foreign-key', 'fk_child_customer_2', {
        table: 'child',
        columns: ['customer_id'],
      }),
    ],
    [],
  )
  // Both the original key (its index was dropped) and the recreated key report.
  expect(inspect('keys/foreign-key-index', nodes).reports).toHaveLength(2)
})

test('a case-variant postgresql table drop does not invalidate the old index', () => {
  const pgNode = (kind: string, name: string, extra: Partial<typeof table> = {}) =>
    node(kind, name, { dialect: 'postgresql', schema: undefined, ...extra })
  const nodes = [
    pgNode('table', 'Child'),
    pgNode('foreign-key', 'fk_child_customer', { table: 'Child', columns: ['customer_id'] }),
    pgNode('index', 'idx_child_customer', { table: 'Child', columns: ['customer_id'] }),
    pgNode('table', 'CHILD', { action: 'drop' }),
    pgNode('table', 'Child'),
    pgNode('foreign-key', 'fk_child_customer_2', {
      table: 'Child',
      columns: ['customer_id'],
    }),
  ]
  expect(inspect('keys/foreign-key-index', nodes).reports).toHaveLength(0)
})

test('primary key types and generators remain configurable', () => {
  expect(inspect('keys/primary-type', [primary, id], { types: ['uuid'] }).reports).toHaveLength(0)
  expect(
    inspect('keys/primary-type', [primary, { ...id, type: 'integer' }], { types: ['uuid'] })
      .reports,
  ).toHaveLength(1)
  expect(
    inspect('keys/primary-type', [primary, { ...id, type: undefined }], { types: ['uuid'] }).gaps,
  ).toHaveLength(1)
  expect(
    inspect('keys/primary-type', [primary, id], { defaults: ['gen_random_uuid()'] }).reports,
  ).toHaveLength(1)
  expect(
    inspect('keys/primary-type', [primary, { ...id, default: 'gen_random_uuid()' }], {
      defaults: ['gen_random_uuid*'],
    }).reports,
  ).toHaveLength(0)
  expect(inspect('keys/primary-type', [id], { types: ['uuid'] }).reports).toHaveLength(0)
})

test('foreign key names and composite names use resolved physical targets', () => {
  expect(inspect('naming/foreign-key', [fk]).reports).toHaveLength(0)
  expect(inspect('naming/foreign-key', [{ ...fk, columns: ['bad'] }]).reports).toHaveLength(1)
  expect(inspect('naming/foreign-key', [{ ...fk, targetTable: undefined }]).gaps).toHaveLength(1)
  const composite = {
    ...fk,
    columns: ['customer_id', 'customer_code'],
    targetColumns: ['id', 'code'],
  }
  expect(inspect('naming/foreign-key', [composite]).reports).toHaveLength(0)
  expect(inspect('naming/foreign-key', [composite], { composite: 'check' }).reports).toHaveLength(0)
  expect(
    inspect('naming/foreign-key', [{ ...composite, columns: ['bad', 'customer_code'] }], {
      composite: 'check',
    }).reports,
  ).toHaveLength(1)
  expect(
    inspect('naming/foreign-key', [{ ...composite, targetColumns: [] }], { composite: 'check' })
      .gaps,
  ).toHaveLength(1)
})

test('primary key defaults match the documented glob against tokenised SQL expressions', () => {
  const tokenised = { ...id, default: 'gen_random_uuid ( )' }
  expect(
    inspect('keys/primary-type', [primary, tokenised], { defaults: ['*gen_random_uuid()*'] })
      .reports,
  ).toHaveLength(0)
  expect(
    inspect('keys/primary-type', [primary, { ...id, default: 'uuid_generate_v4 ( )' }], {
      defaults: ['*gen_random_uuid()*'],
    }).reports,
  ).toHaveLength(1)
  expect(
    inspect('keys/primary-type', [primary, { ...id, type: 'int4' }], { types: ['integer'] })
      .reports,
  ).toHaveLength(0)
})

test('primary key alterations are checked against the resolved column state', () => {
  const created = { ...id, default: 'gen_random_uuid ( )' }
  const { default: _, ...base } = created
  const retyped = { ...base, action: 'alter' as const, type: 'uuid' }
  const config = { types: ['uuid'], defaults: ['*gen_random_uuid()*'] }
  expect(inspect('keys/primary-type', [primary, created, retyped], config).reports).toEqual([])
  const cleared = { ...id, action: 'alter' as const, default: undefined }
  expect(
    inspect('keys/primary-type', [primary, created, cleared], config, [cleared]).reports,
  ).toHaveLength(1)
  const nullability = { ...base, type: undefined, action: 'alter' as const, nullable: false }
  const untyped = inspect('keys/primary-type', [primary, nullability], { types: ['uuid'] })
  expect(untyped.gaps).toEqual([])
  expect(untyped.reports).toEqual([])
})

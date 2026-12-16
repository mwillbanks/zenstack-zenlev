import { expect, test } from 'bun:test'
import { inspect, node, table, id } from './fixtures'

test('required columns check type, nullability, default, and state after a drop', () => {
  const config = {
    columns: {
      id: { type: 'uuid', nullable: false, default: 'gen_random_uuid()' },
      created_at: {},
    },
  }
  expect(inspect('columns/required', [table, id], config).reports).toHaveLength(2)
  expect(
    inspect('columns/required', [table, { ...id, type: 'text', nullable: true }], config).reports,
  ).toHaveLength(4)
  const drop = { ...id, action: 'drop' as const }
  const result = inspect('columns/required', [table, id, drop], { columns: { id: {} } }, [drop])
  expect(result.reports).toHaveLength(1)
  expect(result.reports[0]?.anchor).toBe(drop)
  expect(inspect('columns/required', [node('schema', 'app')], config).reports).toHaveLength(0)
})

test('column alterations distinguish an unchanged default from a dropped default', () => {
  const config = { columns: { id: { default: '1' } } }
  const catalog = { ...id, default: '1', origin: 'catalog' as const }
  const alter = { ...id, action: 'alter' as const, nullable: true }
  const clear = { ...alter, default: undefined }
  expect(inspect('columns/required', [table, catalog, alter], config, [alter]).reports).toEqual([])
  const { reports } = inspect('columns/required', [table, catalog, alter, clear], config, [clear])
  expect(reports).toHaveLength(1)
  expect(reports[0]?.anchor).toBe(clear)
})

test('column conventions use explicit types and selectors for business semantics', () => {
  const boolean = node('column', 'active', { table: 'orders', type: 'boolean' })
  expect(
    inspect('columns/conventions', [boolean], { types: ['boolean'], prefixes: ['is_', 'has_'] })
      .reports,
  ).toHaveLength(1)
  expect(
    inspect('columns/conventions', [{ ...boolean, name: 'is_active' }], {
      types: ['boolean'],
      prefixes: ['is_'],
    }).reports,
  ).toHaveLength(0)
  expect(
    inspect('columns/conventions', [id], { types: ['boolean'], prefixes: ['is_'] }).reports,
  ).toHaveLength(0)
  expect(
    inspect('columns/conventions', [{ ...boolean, type: undefined }], { types: ['boolean'] }).gaps,
  ).toHaveLength(1)
  expect(
    inspect('columns/conventions', [node('column', 'amount_json', { type: 'text' })], {
      suffix: '_cents',
      forbiddenSuffixes: ['_json'],
      allowedTypes: ['integer'],
    }).reports,
  ).toHaveLength(3)
})

test('column conventions report evidence gaps for unknown type and nullability', () => {
  const partial = { ...id, origin: 'catalog' as const, type: undefined, nullable: undefined }
  const required = inspect('columns/required', [table, partial], {
    columns: { id: { type: 'uuid', nullable: false } },
  })
  expect(required.reports).toHaveLength(0)
  expect(required.gaps).toHaveLength(2)
  expect(inspect('columns/conventions', [partial], { allowedTypes: ['uuid'] }).gaps).toHaveLength(1)
  const incomplete = { ...id, partial: true }
  const config = { columns: { id: { default: '1' } } }
  const missingEvidence = inspect('columns/required', [table, incomplete], config)
  expect(missingEvidence.reports).toEqual([])
  expect(missingEvidence.gaps).toEqual(['Column default is unavailable.'])
  const knownAbsent = { ...incomplete, default: undefined }
  expect(inspect('columns/required', [table, knownAbsent], config).reports).toHaveLength(1)
})

test('required column types compare PostgreSQL aliases as one type', () => {
  const created = node('column', 'created_at', {
    table: 'orders',
    type: 'timestamp with time zone',
    nullable: false,
    default: 'now ( )',
  })
  const config = {
    columns: { created_at: { type: 'timestamptz', nullable: false, default: 'now()' } },
  }
  expect(inspect('columns/required', [table, created], config).reports).toEqual([])
  for (const [actual, configured] of [
    ['int4', 'integer'],
    ['bool', 'boolean'],
    ['character varying(255)', 'varchar(255)'],
    ['int8', 'bigint'],
    ['timetz', 'time with time zone'],
    ['float8', 'double precision'],
  ])
    expect(
      inspect('columns/required', [table, { ...created, type: actual }], {
        columns: { created_at: { type: configured } },
      }).reports,
    ).toEqual([])
  expect(
    inspect('columns/required', [table, { ...created, type: 'timestamp' }], config).reports,
  ).toHaveLength(1)
  expect(
    inspect('columns/conventions', [{ ...created, type: 'timestamptz' }], {
      allowedTypes: ['timestamp with time zone'],
    }).reports,
  ).toEqual([])
})

test('column conventions resolve renamed and altered columns from the known column state', () => {
  const created = node('column', 'active', { table: 'orders', type: 'boolean' })
  const renamed = node('column', 'is_active', {
    table: 'orders',
    action: 'rename',
    previousName: 'active',
    partial: true,
  })
  const altered = node('column', 'is_active', { table: 'orders', action: 'alter', partial: true })
  const config = { types: ['boolean'], prefixes: ['is_'], allowedTypes: ['boolean'] }
  const resolved = inspect('columns/conventions', [created, renamed, altered], config, [
    renamed,
    altered,
  ])
  expect(resolved.gaps).toHaveLength(0)
  expect(resolved.reports).toHaveLength(0)
  expect(
    inspect('columns/conventions', [renamed], { types: ['boolean'] }, [renamed]).gaps,
  ).toHaveLength(1)
  const wrong = { ...renamed, name: 'active_flag' }
  expect(inspect('columns/conventions', [created, wrong], config, [wrong]).reports).toHaveLength(1)
})

test('column conventions check partial alterations against the resolved column state', () => {
  const created = node('column', 'is_active', { table: 'orders', type: 'boolean' })
  const altered = node('column', 'is_active', {
    table: 'orders',
    action: 'alter',
    partial: true,
    nullable: false,
  })
  const resolved = inspect('columns/conventions', [created, altered], {
    types: ['boolean'],
    prefixes: ['is_'],
    allowedTypes: ['boolean'],
  })
  expect(resolved.gaps).toHaveLength(0)
  expect(resolved.reports).toHaveLength(0)
  const other = node('column', 'is_active', { table: 'invoices', type: 'boolean' })
  expect(
    inspect('columns/conventions', [other, altered], { types: ['boolean'] }).gaps,
  ).toHaveLength(1)
  const typed = { ...altered, type: 'text' }
  expect(
    inspect('columns/conventions', [created, typed], { allowedTypes: ['boolean'] }).reports,
  ).toHaveLength(1)
})

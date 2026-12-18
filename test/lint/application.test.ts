import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { lintProject, type LintConfig } from '../../src'

let cwd: string
beforeEach(async () => {
  cwd = await mkdtemp(join(import.meta.dir, '.zenlev-application-'))
})
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

const source = ['**/*.ts', 'app/*.ts']
const prefix = 'zenlev/queries/'
function write(path: string, code: string) {
  return Bun.write(join(cwd, path), code)
}
function lint(config: LintConfig = {}) {
  return lintProject({ cwd, lint: { source, ...config } })
}

test('checks query interfaces, client access, SQL, and schema builders without executing app modules', async () => {
  await write(
    'app/queries.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      "import { Kysely, sql as query } from 'kysely'",
      "throw new Error('Do not import application source')",
      'const db = new ZenStackClient(schema, options)',
      'const { $qb: tableQuery, $qbRaw: physical } = db',
      "tableQuery.selectFrom('items').selectAll()",
      'db.item.findMany()',
      'query`select * from items where id = ${id}`',
      "tableQuery.schema.createTable('items')",
      'const direct = new Kysely(options)',
      'const fake = { findMany() {} }',
      'fake.findMany()',
    ].join('\n'),
  )
  const result = await lint({
    rules: {
      [prefix + 'allowed-types']: ['error', { allow: ['query-builder'] }],
      [prefix + 'no-schema-changes']: 'warn',
    },
  })
  expect(result.files).toBe(1)
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-direct-kysely', 5],
    [prefix + 'allowed-types', 7],
    [prefix + 'no-raw', 8],
    [prefix + 'no-schema-changes', 9],
    [prefix + 'no-direct-kysely', 10],
  ])
  expect(result.diagnostics.every(({ source }) => source?.path === 'app/queries.ts')).toBe(true)
})

test('allows standalone Kysely builders, with a file override for ZenStack mode', async () => {
  const code = [
    "import { Kysely } from 'kysely'",
    'const db = new Kysely(options)',
    "db.selectFrom('items').selectAll()",
  ].join('\n')
  await write('app/standalone.ts', code)
  await write('app/strict.ts', code)
  const result = await lint({
    zmodel: false,
    overrides: [
      {
        files: ['app/strict.ts'],
        origins: ['application'],
        rules: { [prefix + 'no-direct-kysely']: ['error', { mode: 'zenstack' }] },
      },
    ],
  })
  expect(result.diagnostics.length).toBeGreaterThan(0)
  expect(result.diagnostics.every(({ source }) => source?.path === 'app/strict.ts')).toBe(true)
})

test('exempts migrations from application rules even with migration analysis disabled', async () => {
  const code = "import { sql } from 'kysely'\nexport const up = () => sql`select 1`"
  await write('migrations/a12345678901234567890123_query.ts', code)
  await write('app/query.ts', code)
  await write('app/generated.d.ts', 'not application syntax')
  await write('app/readme.txt', 'not application syntax')
  const result = await lint({ migrations: false })
  expect(result.files).toBe(1)
  expect(result.diagnostics).toEqual([
    expect.objectContaining({
      ruleId: prefix + 'no-raw',
      source: expect.objectContaining({ path: 'app/query.ts' }),
    }),
  ])
})

test('traces local client exports, transaction aliases, and driver calls', async () => {
  await write(
    'db/client.ts',
    [
      "import { ZenStackClient as Client } from '@zenstackhq/orm'",
      'export const database = new Client(schema, options)',
    ].join('\n'),
  )
  await write('db/index.ts', "export { database as db } from './client'")
  await write(
    'app/service.ts',
    [
      "import { db } from '../db'",
      "import { Pool } from 'pg'",
      'db.$transaction(async (tx) => {',
      "  const builder = tx['$qb']",
      "  builder.selectFrom('items').selectAll()",
      "  const raw = tx['$qbRaw']",
      '  tx.item.findMany()',
      '})',
      'const pool = new Pool()',
      "pool.query('select * from items where id = $1', [id])",
      'function unrelated(db) { db.item.findMany() }',
      'const member = getMemberName()',
      'db[member]()',
    ].join('\n'),
  )
  const result = await lint({
    source: ['app/*.ts'],
    rules: { [prefix + 'allowed-types']: ['warn', { allow: ['query-api'] }] },
  })
  expect(result.files).toBe(1)
  expect(result.diagnostics.map(({ ruleId }) => ruleId)).toContain(prefix + 'allowed-types')
  expect(
    result.diagnostics
      .filter(({ ruleId }) => ruleId !== prefix + 'allowed-types')
      .map(({ ruleId, source }) => [ruleId, source?.line]),
  ).toEqual([
    [prefix + 'no-direct-kysely', 6],
    [prefix + 'no-raw', 10],
  ])
  expect(result.coverage.gaps).toEqual([
    expect.objectContaining({ source: expect.objectContaining({ line: 13 }) }),
  ])
})

test('distinguishes typed compiled queries from raw and unresolved compiled queries', async () => {
  await write(
    'app/compiled.ts',
    [
      "import * as orm from '@zenstackhq/orm'",
      "import { CompiledQuery } from 'kysely'",
      'function run(db: orm.ZenStackClient<Schema>) {',
      '  const qb = (db as orm.ZenStackClient<Schema>).$qb!',
      "  const typed = qb.selectFrom('item').selectAll().compile()",
      '  qb.executeQuery(typed)',
      "  qb.executeQuery({ sql: 'select 1', parameters: [] })",
      "  qb.executeQuery(CompiledQuery.raw('select 1'))",
      '  qb.executeQuery(loadStatement())',
      '  external(qb)',
      '}',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.diagnostics.map(({ ruleId }) => ruleId)).toEqual([
    prefix + 'no-raw',
    prefix + 'no-raw',
  ])
  expect(result.coverage.gaps.map(({ source }) => source?.line)).toEqual([9, 10])
})

test('follows exported typed clients, assignments, and recognized driver bindings', async () => {
  await write(
    'db/client.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      'declare const db: ZenStackClient<Schema>',
      'export default db',
      'export { db as named }',
    ].join('\n'),
  )
  await write('db/barrel.ts', "export * from './client'")
  await write(
    'app/drivers.ts',
    [
      "import first from '../db/client'",
      "import * as clients from '../db/barrel'",
      "import mysql from 'mysql2/promise'",
      "import postgres from 'postgres'",
      "import { SQL } from 'bun'",
      'let db = first',
      'db = clients.named',
      "db.$queryRawUnsafe('select 1')",
      'const pool = mysql.createPool(options)',
      'const conn = await pool.getConnection()',
      "conn.execute('select 1')",
      'const client = postgres(url)',
      "client.unsafe('select 1')",
      'const bunSql = new SQL(url)',
      "bunSql.unsafe('select 1')",
    ].join('\n'),
  )
  await write('app/typed.ts', "import db from '../db/client'\ndb.item.findMany()")
  const result = await lint({ source: ['app/*.ts'] })
  expect(result.files).toBe(2)
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual(
    [8, 11, 13, 15].map((line) => [prefix + 'no-raw', line]),
  )
  expect(result.coverage.gaps).toEqual([])
})

test('reports unresolved module evidence and rejects invalid selected syntax', async () => {
  await write(
    'app/opaque.ts',
    [
      "import missing from './missing'",
      "import opaque from './invalid'",
      "import('./dynamic')",
      'missing.item.findMany()',
      'opaque.$qb.selectFrom("item")',
    ].join('\n'),
  )
  await write('app/invalid.ts', 'const =')
  const result = await lint({ source: ['app/opaque.ts'] })
  expect(result.diagnostics).toEqual([])
  expect(result.coverage.gaps.map(({ source }) => source?.line)).toEqual([3, 4, 5])
  await expect(lint()).rejects.toThrow('Invalid application source')
})

test('checks CommonJS bindings and keeps catch and loop shadows isolated', async () => {
  await write(
    'app/queries.cjs',
    [
      "const { ZenStackClient } = require('@zenstackhq/orm')",
      "const { sql: statement } = require('kysely')",
      'const db = new ZenStackClient(schema, options)',
      "try { run() } catch (db) { db.$qbRaw.selectFrom('item') }",
      "for (const db of local) { db.$qbRaw.selectFrom('item') }",
      "for (let db = fake; db; db = null) db.$qbRaw.selectFrom('item')",
      "for (const db in local) db.$qbRaw.selectFrom('item')",
      "const raw = db['$qbRaw']",
      "statement.raw('select 1')",
      "function unrelated(require) { require('kysely').sql.raw('not a query') }",
    ].join('\n'),
  )
  const result = await lint({ source: ['app/*.cjs'] })
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-direct-kysely', 8],
    [prefix + 'no-raw', 9],
  ])
  expect(result.coverage.gaps).toEqual([])
})

test('keeps tuple aliases and warns after an unresolved client reassignment', async () => {
  await write(
    'app/aliases.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      'const db = new ZenStackClient(schema, options)',
      'const [alias] = [db]',
      "alias.$queryRawUnsafe('select 1')",
      'let client = db',
      'client = unknownClient()',
      'client.$qbRaw',
      'const { [dynamicKey]: unresolved } = db',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-raw', 4],
  ])
  expect(result.coverage.gaps.map(({ source }) => source?.line)).toEqual([7, 8])
})

test('retains outer assignments without leaking a shadowed block binding', async () => {
  await write(
    'app/blocks.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      'let db',
      '{ db = new ZenStackClient(schema, options) }',
      'db.$qbRaw',
      '{ const db = localObject; db.$qbRaw }',
      'db.$qbRaw',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-direct-kysely', 4],
    [prefix + 'no-direct-kysely', 6],
  ])
  expect(result.coverage.gaps).toEqual([])
})

test('reports uncertain assignments instead of inferring a definite client', async () => {
  await write(
    'app/branches.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      'const initial = new ZenStackClient(schema, options)',
      'let db = initial',
      'if (condition) db = helper()',
      'db.$qbRaw',
      'db = initial',
      'try { db = helper() } catch { db = initial }',
      'db.$qbRaw',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.diagnostics).toEqual([])
  expect(result.coverage.gaps.map(({ source }) => source?.line)).toEqual([5, 8])
})

test('rejects a low-level ZenStack builder imported into standalone code', async () => {
  await write(
    'db/physical.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      'const db = new ZenStackClient(schema, options)',
      'export const physical = db.$qbRaw',
    ].join('\n'),
  )
  await write(
    'app/standalone.ts',
    [
      "import { physical } from '../db/physical'",
      "physical.selectFrom('items').selectAll()",
      'const unrelated = { physical: 1 }',
    ].join('\n'),
  )
  const result = await lint({ zmodel: false, source: ['app/*.ts'] })
  expect(result.files).toBe(1)
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-direct-kysely', 2],
  ])
})

test('checks SQL in defaults and traces a client from an absent tuple element', async () => {
  await write(
    'app/defaults.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      "import { sql } from 'kysely'",
      'const known = new ZenStackClient(schema, options)',
      'const [db = known] = []',
      "db.$queryRawUnsafe('select 1')",
      'const [other = known] = [{}]',
      "other.$queryRawUnsafe('not a database call')",
      'function get(value = sql`select 1`) { return value }',
      'const [fallback = sql`select 2`] = []',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual(
    [5, 8, 9].map((line) => [prefix + 'no-raw', line]),
  )
})

test('handles deferred client captures without mistaking parameter shadows for clients', async () => {
  await write(
    'app/captures.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      "function run() { db.$queryRawUnsafe('select 1') }",
      "function unrelated(db) { db.$queryRawUnsafe('not a database call') }",
      'const db = new ZenStackClient(schema, options)',
      'run()',
    ].join('\n'),
  )
  const result = await lint()
  const lines = [
    ...result.diagnostics.map(({ source }) => source?.line),
    ...result.coverage.gaps.map(({ source }) => source?.line),
  ]
  expect(lines).toEqual([2])
  expect(result.diagnostics.every(({ ruleId }) => ruleId === prefix + 'no-raw')).toBe(true)
})

test('hoists var declarations and preserves the outer client across switch cases', async () => {
  await write(
    'app/scopes.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      '{ var db = new ZenStackClient(schema, options) }',
      "db.$queryRawUnsafe('select 1')",
      "switch (flag) { case 0: const db = {}; db.$queryRawUnsafe('not a database call'); break }",
      "db.$queryRawUnsafe('select 2')",
      'function run() {',
      '  { var inner = db }',
      "  inner.$queryRawUnsafe('select 3')",
      '}',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual(
    [3, 5, 8].map((line) => [prefix + 'no-raw', line]),
  )
  expect(result.coverage.gaps).toEqual([])
})

test('preserves ordered object spreads and skips defaults for supplied values', async () => {
  await write(
    'app/spreads.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      'const known = new ZenStackClient(schema, options)',
      'const box = { db: {}, ...{ db: known } }',
      "box.db.$queryRawUnsafe('select 1')",
      'let db = known',
      'const [n = (db = {})] = [1]',
      "db.$queryRawUnsafe('select 2')",
      'const uncertain = { db: known, ...unknownFields }',
      "uncertain.db.$queryRawUnsafe('select 3')",
      'const restored = { ...unknownFields, db: known }',
      "restored.db.$queryRawUnsafe('select 4')",
    ].join('\n'),
  )
  const result = await lint()
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual(
    [4, 7, 11].map((line) => [prefix + 'no-raw', line]),
  )
  expect(result.coverage.gaps.map(({ source }) => source?.line)).toEqual([9])
})

test('reports computed queries when a tracked client becomes unresolved', async () => {
  await write(
    'app/unresolved.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      'let db = new ZenStackClient(schema, options)',
      'db = unknownClient()',
      'const { [key]: run } = db',
      "run('select 1')",
      'const unrelated = { name: 1 }',
      'unrelated[key]',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.diagnostics).toEqual([])
  expect(result.coverage.gaps.map(({ source }) => source?.line)).toEqual([4])
})

test('accounts for direct switch entry and iteration assignment', async () => {
  await write(
    'app/control.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      'const known = new ZenStackClient(schema, options)',
      'let db = known',
      'switch (flag) {',
      '  case 0: db = {}; break',
      "  case 1: db.$queryRawUnsafe('select 1'); break",
      '}',
      'var connection = known',
      'const fixture = { $queryRawUnsafe() {} }',
      "for (var connection of [fixture]) connection.$queryRawUnsafe('not a database call')",
    ].join('\n'),
  )
  const result = await lint()
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-raw', 6],
  ])
  expect(result.coverage.gaps).toEqual([])
})

test('preserves provenance across definite and uncertain bindings', async () => {
  await write(
    'app/bindings.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      'const known = new ZenStackClient(schema, options)',
      'const [db = known] = []',
      "db.$queryRawUnsafe('select 1')",
      'const [maybe = known] = unknownTuple',
      "maybe.$queryRawUnsafe('select 2')",
      'const box = { db: known, ...undefined, [key]: {} }',
      "box.db.$queryRawUnsafe('select 3')",
      'const { [key]: unresolved } = maybe',
      'const rest = [...[known]]',
      "for (const db of rest) db.$queryRawUnsafe('select 4')",
      "for (const db of [known, {}]) db.$queryRawUnsafe('select 5')",
      "for (const db of [{}, {}]) db.$queryRawUnsafe('not a database call')",
      "for (const db in { known }) db.$queryRawUnsafe('not a database call')",
    ].join('\n'),
  )
  const result = await lint()
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-raw', 4],
  ])
  expect(result.coverage.gaps.map(({ source }) => source?.line)).toEqual([6, 8, 9, 11, 12])
})

test('resolves typed parameters through Pick, aliases, interfaces, and imported types', async () => {
  await write(
    'db/client.ts',
    'export type QuerySql = { unsafe(query: string, params?: unknown[]): PromiseLike<unknown> }',
  )
  await write(
    'app/admin.ts',
    [
      "import { type QuerySql } from '../db/client'",
      "export async function drop(sql: QuerySql) { await sql.unsafe('drop table accounts') }",
    ].join('\n'),
  )
  await write(
    'app/report.ts',
    [
      "import type { Db } from '@acme/db'",
      "export type ReportDb = Pick<Db, '$qb' | '$qbRaw'>",
      'function rawOf(db: ReportDb) { return db.$qbRaw }',
      "function typed(db: ReportDb) { return db.$qb.selectFrom('accounts').selectAll() }",
    ].join('\n'),
  )
  await write(
    'app/users.ts',
    [
      "import type { Db } from '@acme/db'",
      "export function read(client: Pick<Db, '$qbRaw'>) { return client.$qbRaw.selectFrom('users') }",
      'export function opaque(client: Db) { return client.$qbRaw }',
      "export function plain(client: Db, map: Map<string, number>) { client.$qb.selectFrom('x'); map.delete('a') }",
      'interface Store { unsafe(query: string): unknown }',
      "export function store(s: Store, text: string) { s.unsafe('select 1'); text.at(0) }",
    ].join('\n'),
  )
  const result = await lint()
  const found = (path: string) =>
    result.diagnostics
      .filter(({ source }) => source?.path === path)
      .map(({ ruleId, source }) => [ruleId, source?.line])
  expect(found('app/admin.ts')).toEqual([[prefix + 'no-raw', 2]])
  expect(found('app/report.ts')).toEqual([[prefix + 'no-direct-kysely', 3]])
  expect(found('app/users.ts')).toEqual([
    [prefix + 'no-direct-kysely', 2],
    [prefix + 'no-raw', 6],
  ])
  expect(found('db/client.ts')).toEqual([])
  expect(result.coverage.gaps.map(({ source }) => [source?.path, source?.line])).toEqual([
    ['app/users.ts', 3],
  ])
})

test('validates source input and query options before scanning', async () => {
  await expect(lint({ source: [''] })).rejects.toThrow('lint.source')
  await expect(
    lint({ rules: { [prefix + 'allowed-types']: ['error', { allow: ['raw'] }] } }),
  ).rejects.toThrow('Invalid lint options')
  await expect(
    lint({ rules: { [prefix + 'no-direct-kysely']: ['error', { mode: 'unknown' }] } }),
  ).rejects.toThrow('Invalid lint options')
})

test('resolves database values passed to unlinted helpers whose parameter declares the client type', async () => {
  await write(
    'lib/helpers.ts',
    [
      "import { Kysely } from 'kysely'",
      'export function typed(client: Kysely<Schema>, count: number) {',
      "  return client.selectFrom('items').selectAll()",
      '}',
      'export function untyped(client) {',
      '  return client',
      '}',
    ].join('\n'),
  )
  await write(
    'app/helpers.ts',
    [
      "import { Kysely } from 'kysely'",
      "import { typed, untyped } from '../lib/helpers.ts'",
      'const db = new Kysely(options)',
      'typed(db, 1)',
      'untyped(db)',
      'typed(1, db)',
    ].join('\n'),
  )
  const result = await lint({ source: ['app/*.ts'] })
  expect(result.coverage.gaps.map(({ source }) => [source?.line, source?.column])).toEqual([
    [5, 9],
    [6, 10],
  ])
})

test('treats database values passed to helpers defined in linted source as covered', async () => {
  await write(
    'app/linted-helper.ts',
    [
      "import { sql } from 'kysely'",
      'export function shared(client) {',
      '  sql`select 1`',
      '  return client',
      '}',
    ].join('\n'),
  )
  await write('lib/outside.ts', 'export function outside(client) {\n  return client\n}')
  await write(
    'app/covered.ts',
    [
      "import { Kysely } from 'kysely'",
      "import { shared } from './linted-helper.ts'",
      "import { outside } from '../lib/outside.ts'",
      "import { installed } from 'some-package'",
      'const db = new Kysely(options)',
      'const local = (client) => client',
      'function declared(client) { return client }',
      'shared(db)',
      'local(db)',
      'declared(db)',
      'outside(db)',
      'installed(db)',
      'handlers[name](db)',
    ].join('\n'),
  )
  const result = await lint({ source: ['app/*.ts'] })
  expect(
    result.coverage.gaps.map(({ source }) => [source?.path, source?.line, source?.column]),
  ).toEqual([
    ['app/covered.ts', 11, 9],
    ['app/covered.ts', 12, 11],
    ['app/covered.ts', 13, 16],
  ])
  expect(
    result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.path, source?.line]),
  ).toContainEqual([prefix + 'no-raw', 'app/linted-helper.ts', 3])
})

test('follows linted helper modules beyond the per-file module limit', async () => {
  const names = Array.from({ length: 70 }, (_, index) => 'h' + index)
  for (const name of names)
    await write('app/helpers/' + name + '.ts', 'export function ' + name + '(client) {}')
  await write(
    'app/many.ts',
    [
      "import { Kysely } from 'kysely'",
      ...names.map((name) => 'import { ' + name + " } from './helpers/" + name + ".ts'"),
      'const db = new Kysely(options)',
      ...names.map((name) => name + '(db)'),
    ].join('\n'),
  )
  const result = await lint({ source: ['app/**/*.ts'] })
  expect(result.coverage.gaps).toEqual([])
})

test('treats executed query results as data rather than database values', async () => {
  await write(
    'app/results.ts',
    [
      "import { Kysely } from 'kysely'",
      'const db = new Kysely(options)',
      "const rows = await db.selectFrom('items').select('id').execute()",
      "const first = await db.selectFrom('items').select('id').executeTakeFirst()",
      'format(rows.map((row) => row.id), first)',
      'format(db)',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.coverage.gaps.map(({ source }) => [source?.line, source?.column])).toEqual([[6, 8]])
})

test('resolves database values passed to parameters declared with a function type', async () => {
  await write(
    'app/callbacks.ts',
    [
      "import { Kysely } from 'kysely'",
      'type Query = (client: Kysely<Schema>, id: string) => Promise<unknown>',
      'const db = new Kysely(options)',
      'export async function run(query: Query, inline: (client: Kysely<Schema>) => void, loose) {',
      "  await query(db, 'a')",
      '  inline(db)',
      '  loose(db)',
      '}',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.coverage.gaps.map(({ source }) => [source?.line, source?.column])).toEqual([[7, 9]])
})

test('follows workspace package re-exports to typed helpers', async () => {
  await write(
    'packages/data/package.json',
    JSON.stringify({ name: '@acme/data', type: 'module', exports: { '.': './src/index.ts' } }),
  )
  await write('packages/data/src/index.ts', "export { scoped } from './clients.ts'")
  await write(
    'packages/data/src/clients.ts',
    [
      "import type { ClientContract } from '@zenstackhq/orm'",
      'export function scoped(name: string, client: ClientContract<Schema> = fallback()) {',
      '  return client',
      '}',
    ].join('\n'),
  )
  await mkdir(join(cwd, 'node_modules/@acme'), { recursive: true })
  await symlink(join(cwd, 'packages/data'), join(cwd, 'node_modules/@acme/data'))
  await write(
    'app/workspace.ts',
    [
      "import { Kysely } from 'kysely'",
      "import { scoped } from '@acme/data'",
      "import { other } from 'unresolvable-package'",
      'const db = new Kysely(options)',
      "scoped('trusted', db)",
      'other(db)',
    ].join('\n'),
  )
  const result = await lint({ source: ['app/*.ts'] })
  expect(result.coverage.gaps.map(({ source }) => [source?.line, source?.column])).toEqual([[6, 7]])
})

test('resolves helper parameters typed through utility, union, and intersection types', async () => {
  await write(
    'lib/derived.ts',
    [
      "import { Kysely } from 'kysely'",
      "export function picked(client: Readonly<Partial<Pick<Kysely<Schema>, 'selectFrom'>>>) {}",
      'export function combined(client: Extra & Omit<Kysely<Schema>, "schema">) {}',
      'export function either(client: Kysely<Schema> | Other) {}',
      'export function plain(client: Pick<Other, "id">) {}',
    ].join('\n'),
  )
  await write(
    'app/derived.ts',
    [
      "import { Kysely } from 'kysely'",
      "import { picked, combined, either, plain } from '../lib/derived.ts'",
      'const db = new Kysely(options)',
      'picked(db)',
      'combined(db)',
      'either(db)',
      'plain(db)',
    ].join('\n'),
  )
  const result = await lint({ source: ['app/*.ts'] })
  expect(result.coverage.gaps.map(({ source }) => [source?.line, source?.column])).toEqual([[7, 7]])
})

test('treats Kysely operation node factories and keyed collections as non-query values', async () => {
  await write(
    'app/nodes.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      "import { ColumnNode, ValueNode, sql } from 'kysely'",
      'const db = new ZenStackClient(schema, options)',
      'const seen = new WeakMap()',
      'const cache = new Map()',
      "ColumnNode.create('updated_by')",
      "ValueNode.create('actor')",
      'seen.set(db.$qb, true)',
      'cache.get(db.$qb)',
      'seen.delete(db)',
      'sql`select 1`',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.coverage.gaps).toEqual([])
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-raw', 11],
  ])
})

test('still reviews database values passed to shadowed collection constructors', async () => {
  await write(
    'app/shadow.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      "import { WeakMap } from './collections'",
      'const db = new ZenStackClient(schema, options)',
      'const seen = new WeakMap()',
      'seen.set(db.$qb, true)',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.coverage.gaps.map(({ source }) => source?.line)).toEqual([5])
})

test('resolves helpers reached through Reflect.get, optional function types, and typed maps', async () => {
  await write(
    'app/dispatch.ts',
    [
      "import { Kysely } from 'kysely'",
      "import { ZenStackClient } from '@zenstackhq/orm'",
      'type Check = (client: Kysely<Schema>) => Promise<void>',
      'const db = new Kysely(options)',
      'const orm = new ZenStackClient(schema, options)',
      'let bound: Check | undefined',
      'export async function run(key: string, untyped: Map<string, Check>) {',
      '  await bound?.(db)',
      '  const readers = new Map<string, Check>([])',
      '  await readers.get(key)?.(db)',
      '  await new Map().get(key)(db)',
      "  const options = Reflect.get(orm, '$options')",
      "  await Reflect.get(orm, 'item').findMany()",
      '  Reflect.get(orm, key)',
      '}',
    ].join('\n'),
  )
  const result = await lint({
    rules: { [prefix + 'allowed-types']: ['error', { allow: ['query-builder'] }] },
  })
  expect(result.coverage.gaps.map(({ source }) => [source?.line, source?.column])).toEqual([
    [11, 28],
    [14, 15],
  ])
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-direct-kysely', 4],
    [prefix + 'allowed-types', 13],
  ])
})

test('checks schema builders reached through Kysely transaction and connection callbacks', async () => {
  await write(
    'app/callbacks.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      'const db = new ZenStackClient(schema, options)',
      "await db.$qb.transaction().execute((trx) => trx.schema.dropSchema('a').execute())",
      "await db.$qb.transaction().setIsolationLevel('serializable').execute(async (trx) => {",
      "  await trx.schema.dropTable('b').execute()",
      "  await trx.selectFrom('items').where((eb) => eb('id', '=', 1)).execute()",
      '})',
      "await db.$qb.connection().execute((conn) => conn.schema.dropTable('c').execute())",
    ].join('\n'),
  )
  const result = await lint({ rules: { [prefix + 'no-schema-changes']: 'error' } })
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-schema-changes', 3],
    [prefix + 'no-schema-changes', 5],
    [prefix + 'no-schema-changes', 8],
  ])
  expect(result.coverage.gaps).toEqual([])
})

test('reports database values passed to trusted sinks as reviewable uses and flags stale sinks', async () => {
  await write(
    'app/auth.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      "import { adapter as authAdapter } from 'auth-library/adapters'",
      "import other from 'auth-library/other'",
      'const db = new ZenStackClient(schema, options)',
      'authAdapter(db, { provider: "pg" })',
      'other(db)',
    ].join('\n'),
  )
  const trustedSinks = [
    {
      module: 'auth-library/adapters',
      export: 'adapter',
      reason: 'ORM adapter receives the client by design',
    },
    { module: 'auth-library/unused', export: 'default', reason: 'No longer imported' },
  ]
  const result = await lint({ trustedSinks })
  expect(result.coverage.gaps.map(({ source }) => [source?.line, source?.column])).toEqual([[6, 7]])
  expect(result.trustedSinkUses).toEqual([
    {
      ...trustedSinks[0]!,
      source: expect.objectContaining({ path: 'app/auth.ts', line: 5, column: 13 }),
    },
  ])
  expect(result.staleTrustedSinks).toEqual([trustedSinks[1]!])
  const budget = (maxWarnings: number) =>
    lintProject({ cwd, lint: { source, trustedSinks } }, { maxWarnings })
  expect((await budget(1)).status).toBe('failed')
  expect((await budget(2)).status).toBe('ok')
})

test('rejects trusted sinks without a module, export, or reason', async () => {
  for (const entry of [
    { module: '', export: 'adapter', reason: 'reason' },
    { module: 'pkg', export: 'adapter', reason: ' ' },
    { module: 'pkg', reason: 'reason' },
  ])
    await expect(lint({ trustedSinks: [entry as never] })).rejects.toThrow(
      'Invalid lint trusted sink',
    )
  const entry = { module: 'pkg', export: 'adapter', reason: 'reason' }
  await expect(lint({ trustedSinks: [entry, { ...entry }] })).rejects.toThrow(
    'Duplicate lint trusted sink',
  )
})

test('resolves execution of tagged SQL templates against a database value', async () => {
  await write(
    'app/setup.ts',
    [
      "import { Kysely, sql } from 'kysely'",
      'export async function setup(db: Kysely<unknown>) {',
      '  await sql`select 1`.execute(db)',
      '}',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.coverage.gaps).toEqual([])
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-raw', 3],
    [prefix + 'no-raw', 3],
  ])
})

test('treats rows from raw SQL handles as data while keeping handles and statements reviewable', async () => {
  await write(
    'app/handles.ts',
    [
      "import postgres from 'postgres'",
      "import { SQL } from 'bun'",
      "import { Database } from 'bun:sqlite'",
      "import { Client } from 'pg'",
      'const sql = postgres(url)',
      'const bunSql = new SQL(url)',
      "const sqlite = new Database(':memory:')",
      'const client = new Client()',
      "const rows = await sql.unsafe('select 1')",
      'const tagged = await sql`select 1`',
      "const more = await bunSql.unsafe('select 1')",
      "const result = await client.query('select 1')",
      "const statement = sqlite.query('select 1')",
      "const prepared = sqlite.prepare('select 1')",
      'format(rows, tagged, more, result, prepared.all())',
      'useStatement(statement)',
      'usePrepared(prepared)',
      'useHandle(sql)',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.coverage.gaps.map(({ source }) => source?.line)).toEqual([16, 17, 18])
})

test('resolves type aliases declared in any order and in function scope', async () => {
  await write(
    'app/aliases.ts',
    [
      "import { Kysely } from 'kysely'",
      'const db = new Kysely(options)',
      'type A = B',
      'type B = C',
      'type C = { unsafe(query: string): unknown }',
      "export function chained(sql: A) { sql.unsafe('select 1') }",
      'export function scoped() {',
      '  type Sql = { unsafe(query: string): unknown }',
      '  interface Raw { $qbRaw: unknown }',
      '  type Query = (client: Kysely<Schema>) => void',
      '  function invoke(query: Query) { query(db) }',
      "  return (sql: Sql, client: Raw) => [sql.unsafe('select 1'), client.$qbRaw, invoke]",
      '}',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.coverage.gaps).toEqual([])
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-direct-kysely', 2],
    [prefix + 'no-raw', 6],
    [prefix + 'no-raw', 12],
    [prefix + 'no-direct-kysely', 12],
  ])
})

test('classifies interfaces by their own and inherited members only', async () => {
  await write(
    'app/members.ts',
    [
      'interface Base { unsafe(query: string): unknown }',
      'interface Derived extends Base {}',
      'interface Context { db: { unsafe(query: string): unknown }; query(text: string): unknown }',
      "interface Mode { mode: 'unsafe'; query(text: string): unknown }",
      "export function inherited(sql: Derived) { sql.unsafe('select 1') }",
      "export function nested(ctx: Context, mode: Mode) { ctx.query('hello'); mode.query('x') }",
    ].join('\n'),
  )
  const result = await lint()
  expect(result.coverage.gaps).toEqual([])
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-raw', 5],
  ])
})

test('reports raw client access through aliases and generics of unresolved types', async () => {
  await write(
    'app/generic.ts',
    [
      'type Db = ExternalDb',
      'export function viaAlias(db: Db) { return db.$qbRaw }',
      'export function viaConstraint<T extends ExternalDb>(db: T) { return db.$qbRaw }',
      'export function bare<T>(db: T) { return db.$qbRaw }',
      'export function known<T extends { unsafe(query: string): unknown }>(sql: T) {',
      "  sql.unsafe('select 1')",
      '}',
      'export function run(query: ExternalCallback) { query(viaAlias) }',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.coverage.gaps.map(({ source }) => source?.line)).toEqual([2, 3, 4])
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-raw', 6],
  ])
})

test('resolves a type alias that shares its name with a value', async () => {
  await write(
    'app/namespaces.ts',
    [
      'type Db = { $qbRaw: unknown }',
      'const Db = 1',
      'export function raw(db: Db) { return db.$qbRaw }',
    ].join('\n'),
  )
  const result = await lint()
  expect(result.coverage.gaps).toEqual([])
  expect(result.diagnostics.map(({ ruleId, source }) => [ruleId, source?.line])).toEqual([
    [prefix + 'no-direct-kysely', 3],
  ])
})

test('allows read-only system catalog access and still reports writes or mixed relations', async () => {
  await write(
    'app/catalog.ts',
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      "import { sql } from 'kysely'",
      'const db = new ZenStackClient(schema, options)',
      "await db.$qbRaw.selectFrom('pg_catalog.pg_constraint').select('conname').where('contype', '=', kind).execute()",
      "await db.$qbRaw.selectFrom('information_schema.columns as c').innerJoin('information_schema.tables as t', 't.table_name', 'c.table_name').selectAll().execute()",
      'await sql`select conname from pg_catalog.pg_constraint c where c.contype = ${kind}`.execute(db.$qbRaw)',
      'await db.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = ${name};`',
      "await db.$qbRaw.selectFrom('pg_catalog.pg_class').innerJoin('public.users', 'a', 'b').selectAll().execute()",
      "await db.$qbRaw.selectFrom('pg_constraint').selectAll().execute()",
      "await db.$qbRaw.deleteFrom('pg_catalog.pg_class').execute()",
      "await db.$qbRaw.selectFrom('pg_catalog.pg_class').where((eb) => eb.exists(eb.selectFrom('users'))).execute()",
      'await sql`select * from pg_catalog.pg_class c, users u`.execute(db.$qbRaw)',
      'await sql`select * from pg_catalog.pg_class where oid in (select id from users)`.execute(db)',
      'await sql`select * from pg_catalog.pg_class for update`.execute(db)',
      'await sql`select * from pg_catalog.pg_class where relname = ${sql.raw(name)}`.execute(db)',
      'await db.$executeRaw`select * from pg_catalog.pg_class`',
      'const raw = db.$qbRaw',
      'await sql`select pg_terminate_backend(pid) from pg_catalog.pg_stat_activity`.execute(db)',
      "await sql`select query_to_xml('delete from users', true, false, '') from pg_catalog.pg_class`.execute(db)",
      'await sql`select "set_config"(${key}, ${value}, false) from pg_catalog.pg_class`.execute(db)',
      "await db.$qbRaw.selectFrom('pg_catalog.pg_stat_activity').select(sql`pg_terminate_backend(pid)`.as('x')).execute()",
      'await sql`select pg_get_constraintdef(c.oid), count(*) from pg_catalog.pg_constraint c where c.conname in (${name})`.execute(db.$qbRaw)',
      'await sql`select * from pg_catalog.pg_class for share`.execute(db)',
      "await db.$qbRaw.selectFrom('pg_catalog.pg_class').selectAll().forUpdate().execute()",
      'const fragment = sql.raw(name)',
      'await sql`select * from pg_catalog.pg_class where ${fragment}`.execute(db)',
      "await db.$qbRaw.selectFrom('pg_catalog.pg_class').select(fragment).execute()",
      "await db.$qbRaw.selectFrom('pg_catalog.pg_class').select(['relname', 'relkind']).execute()",
      "await db.$qbRaw.selectFrom('pg_catalog.pg_class').select(['relname', fragment]).execute()",
    ].join('\n'),
  )
  const result = await lint()
  const lines = (rule: string) =>
    result.diagnostics
      .filter(({ ruleId }) => ruleId === prefix + rule)
      .map(({ source }) => source?.line)
  expect(lines('no-direct-kysely').filter((line) => line! < 8)).toEqual([])
  expect(lines('no-raw').filter((line) => line! < 8)).toEqual([])
  expect([...new Set(lines('no-direct-kysely'))]).toEqual([8, 9, 10, 11, 12, 17, 21, 24, 27, 29])
  expect([...new Set(lines('no-raw'))]).toEqual([12, 13, 14, 15, 16, 18, 19, 20, 21, 23, 25, 26])
})

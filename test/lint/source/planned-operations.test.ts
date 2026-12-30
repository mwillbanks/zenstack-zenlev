import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { readMigrationLintInputs } from '../../../src/lint/source'

import { recordStatementEvidence, readStatementEvidence } from '../../../src/schema/diff/evidence'

async function inspect(
  body: string,
  directions: ('up' | 'down')[] = ['up'],
  transactional = false,
) {
  const directory = await mkdtemp(join(tmpdir(), 'zenlev-operations-'))
  try {
    const path = join(directory, 'migration.ts')
    await Bun.write(path, "import {sql as query} from 'kysely'\n" + body)
    return await readMigrationLintInputs(path, 'postgresql', directions, undefined, transactional)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('managed ownership joins only adjacent proven executions', async () => {
  const input = await inspect(
    `export async function up(ctx){
 await ctx.db.schema.createTable('items').execute()
 await query\`SELECT 1\`.execute(ctx.db.kysely)
 await ctx.opaque()
 await ctx.db.kysely.schema.dropTable('items').execute()
 }`,
    ['up'],
    true,
  )
  expect(input.operations?.map((o) => o.continuity)).toEqual(['new', 'same', 'unknown'])
  expect((await inspect('export async function up(ctx){}')).interrupted).toBe(true)
})

test('generated statement ownership survives repeated text and excludes backing indexes', () => {
  const item = {
    kind: 'enum',
    origin: 'sql',
    name: 'state',
    action: 'create',
    dialect: 'postgresql',
  } as const
  const statement = recordStatementEvidence(
    { sql: 'create type state as enum ()', parameters: [] },
    [item],
  )
  const operation = { kind: 'create-enum', id: 'state', up: [statement, statement], warnings: [] }
  expect(
    readStatementEvidence(operation, 3).map((input) =>
      input.operations?.map((o) => [o.fact.kind, o.anchor.source.line]),
    ),
  ).toEqual([[['enum', 4]], [['enum', 5]]])
  const constraint = {
    ...item,
    name: 'idx',
    table: 'items',
    action: 'drop',
    kind: 'unique',
  } as const
  const drop = recordStatementEvidence(
    { sql: 'alter table items drop constraint idx', parameters: [] },
    [constraint, { ...constraint, kind: 'index' }],
  )
  const [input] = readStatementEvidence({ ...operation, kind: 'drop-index', up: [drop] })
  expect(input?.nodes).toHaveLength(2)
  expect(input?.operations?.map((o) => o.fact.kind)).toEqual(['constraint'])
  Object.assign(statement, { sql: 'changed' })
  expect(() => readStatementEvidence(operation)).toThrow('does not match')
})
test('resolves destructured bindings without treating unrelated clients as owned', async () => {
  const input = await inspect(`export async function up({db:database}, {other,...rest}){
 const {foo, nested:[x]} = other
 await query\`BEGIN\`.execute(database.kysely)
 await query\`ROLLBACK\`.execute(rest)
 await database.schema.alterTable('old').renameTo('new').execute()
 await database.schema.alterTable('new').renameConstraint('a','b').execute()
 await other.schema.createTable('wrong').execute()
 }`)
  expect(input.operations?.map((o) => o.fact.kind)).toEqual([
    'transaction',
    'table',
    'table',
    'constraint',
  ])
  expect(input.operations?.[1]?.anchor).toMatchObject({
    name: 'new',
    previousName: 'old',
    identity: 'old',
  })
  expect(input.operations?.[3]?.fact).toMatchObject({ action: 'rename', name: 'b' })
  expect(input.interrupted).toBe(true)
})
test('pooled queries cannot establish connection ownership by text equality', async () => {
  const input = await inspect(
    `export async function up(ctx){await query\`BEGIN\`.execute(ctx.db.kysely); await query\`COMMIT\`.execute(ctx.db.kysely);await ctx.opaque()}`,
  )
  expect(input.operations?.map((o) => o.continuity)).toEqual(['new', 'unknown'])
  expect(input.interrupted).toBe(true)
})
test('only executed handler statements contribute ordered operations', async () => {
  const input = await inspect(
    `export async function up(ctx){
 await query\`SET lock_timeout = '5s'\`.execute(ctx.db.kysely)
 await ctx.db.schema.createTable('app.items').ifNotExists()
 .addColumn('id','integer',c=>c.notNull()).execute()
 await ctx.db.schema.createIndex('items_idx').on('app.items').column('id').execute()
 }
 export const down=ctx=>ctx.db.schema.dropIndex('items_idx').ifExists().execute()`,
    ['up', 'down'],
  )
  expect(
    input.operations?.map((o) => [o.fact.kind, o.continuity, o.order[1], o.anchor.source.line]),
  ).toEqual([
    ['timeout', 'new', 0, 3],
    ['table', 'unknown', 0, 4],
    ['column', 'same', 0, 5],
    ['index', 'unknown', 0, 6],
    ['index', 'new', 1, 8],
  ])
  expect(input.operations?.[1]?.fact).toMatchObject({
    guarded: true,
    relation: [{ name: 'app' }, { name: 'items' }],
  })
  expect(input.operations?.[2]?.fact).toMatchObject({ nullableKnown: true, action: 'create' })
  expect(input.operations?.[3]?.fact).toMatchObject({ guarded: false, concurrent: false })
  expect(input.operations?.[4]?.fact).toMatchObject({ guarded: true, action: 'drop' })
  const db = new Kysely<any>({
    dialect: {
      createDriver: () => new DummyDriver(),
      createAdapter: () => new PostgresAdapter(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (db) => new PostgresIntrospector(db),
    },
  })
  try {
    expect(db.schema.createIndex('items_idx').on('app.items').column('id').compile().sql).toBe(
      'create index "items_idx" on "app"."items" ("id")',
    )
    expect(db.schema.dropIndex('items_idx').ifExists().compile().sql).toBe(
      'drop index if exists "items_idx"',
    )
  } finally {
    await db.destroy()
  }
})

test('deferred, parallel, shadowed and opaque effects do not prove continuity', async () => {
  const input = await inspect(
    `export async function up(ctx){
 const deferred = query\`BEGIN\`
 if(ctx.flag) await query\`ROLLBACK\`.execute(ctx.db.kysely)
 await Promise.all([query\`COMMIT\`.execute(ctx.db.kysely)])
 await query\`SELECT * FROM t WHERE x = \${ctx.value}\`.execute(ctx.db.kysely)
 await ctx.db.schema.alterTable('items').dropColumn('old').execute()
 await ctx.helper()
 await ctx.db.schema.alterTable('items').addColumn('id','text',c=>c.opaque()).execute()
 await ctx.other.schema.dropTable('items').execute()
 }
 export async function down(ctx,query){await query\`BEGIN\`.execute(ctx.db.kysely)}`,
    ['up', 'down'],
  )
  expect(input.operations?.map((o) => o.fact.kind)).toEqual([
    'table',
    'column',
    'unknown',
    'unknown',
  ])
  expect(input.operations?.[1]?.fact).toMatchObject({ action: 'drop' })
  expect(input.operations?.filter((o) => o.fact.kind === 'table').map((o) => o.continuity)).toEqual(
    ['unknown'],
  )
})

test('keeps cooked SQL on its authored literal and separates client changes', async () => {
  const input = await inspect(`export async function up(ctx){
 await query.raw('CREATE\\nTABLE x (id int)').execute(ctx.db.kysely)
 await query\`DROP TABLE x\`.execute(ctx.other)
 }`)
  expect(input.operations?.[0]?.anchor.source).toMatchObject({ line: 3, column: 18 })
  expect(input.operations?.map((o) => o.continuity)).toEqual(['new'])
})

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ZenStackClient } from '@zenstackhq/orm'
import { sql } from 'kysely'
import { compileDynamicSchema } from '../../../src/dynamic/schema'
import { createZenStackTestSuite } from '../../../src/testing/suite'

let cwd: string
beforeEach(async () => {
  cwd = await mkdtemp(resolve(import.meta.dir, '.zenlev-suite-pglite-'))
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    'datasource db { provider = "postgresql" }\nmodel Item { id Int @id\n value String }',
  )
  await Bun.write(
    resolve(cwd, 'migrations', 'aa_items.ts'),
    `import { sql } from 'kysely'
export const meta = { id: 'aa', name: 'items', namespace: 'default', createdAt: '2026-12-10T12:00:00.000Z' }
export async function up(ctx) { await sql.raw('CREATE TABLE "Item"(id integer PRIMARY KEY, value text NOT NULL); CREATE VIEW item_names AS SELECT value FROM "Item"').execute(ctx.db.kysely) }
`,
  )
})
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

test('bootstraps one pristine template and seeds isolated PGlite snapshot clones', async () => {
  const { schema } = await compileDynamicSchema({
    cwd,
    config: {},
    definitions: [],
    dialect: 'postgresql',
  })
  let bootstraps = 0
  let seeds = 0
  const suite = await createZenStackTestSuite({
    schema,
    backend: 'pglite',
    snapshot: true,
    bootstrap: { mode: 'migrations', config: { cwd } },
    beforeBootstrap() {
      bootstraps++
    },
    createClient({ schema, dialect }) {
      const client = new ZenStackClient(schema, { dialect })
      return { client, dispose: () => client.$disconnect() }
    },
    async seed(client) {
      seeds++
      await client.item!.create({ data: { id: 1, value: 'seed' } })
    },
  })
  try {
    const first = await suite.open()
    const second = await suite.open()
    expect(bootstraps).toBe(1)
    expect(seeds).toBe(2)
    await first.client.item!.create({ data: { id: 2, value: 'first only' } })
    expect(await second.client.item!.findMany()).toEqual([{ id: 1, value: 'seed' }])
    expect(
      (
        await sql<{ value: string }>`SELECT value FROM item_names ORDER BY value`.execute(
          first.client.$qbRaw,
        )
      ).rows,
    ).toHaveLength(2)
    await first.close()
    expect(await second.client.item!.count()).toBe(1)
    await second.close()
  } finally {
    await suite.close()
  }
})

test('retains a failed template result and never opens a partial clone', async () => {
  const { schema } = await compileDynamicSchema({
    cwd,
    config: {},
    definitions: [],
    dialect: 'postgresql',
  })
  const failure = new Error('prerequisite failed')
  let attempts = 0
  const suite = await createZenStackTestSuite({
    schema,
    backend: 'pglite',
    snapshot: true,
    bootstrap: { mode: 'migrations', config: { cwd } },
    beforeBootstrap() {
      attempts++
      throw failure
    },
    createClient({ schema, dialect }) {
      const client = new ZenStackClient(schema, { dialect })
      return { client, dispose: () => client.$disconnect() }
    },
  })
  await expect(suite.open()).rejects.toMatchObject({ cause: failure })
  await expect(suite.open()).rejects.toMatchObject({ cause: failure })
  expect(attempts).toBe(1)
  await suite.close()
})

test('schema bootstrap creates PostgreSQL dbgenerated defaults', async () => {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    'datasource db { provider = "postgresql" }\nmodel User { id String @id @default(dbgenerated("gen_random_uuid()")) @db.Uuid\n code String @default(dbgenerated("md5(random()::text)")) }',
  )
  const { schema } = await compileDynamicSchema({
    cwd,
    config: {},
    definitions: [],
    dialect: 'postgresql',
  })
  const suite = await createZenStackTestSuite({
    schema,
    backend: 'pglite',
    bootstrap: { mode: 'schema', cwd, zmodel: 'schema.zmodel' },
    createClient({ schema, dialect }) {
      const client = new ZenStackClient(schema, { dialect })
      return { client, dispose: () => client.$disconnect() }
    },
  })
  try {
    const opened = await suite.open()
    const { rows } = await sql<{
      id: string
      code: string
    }>`INSERT INTO "User" DEFAULT VALUES RETURNING id, code`.execute(opened.client.$qbRaw)
    expect(rows[0]?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/)
    expect(rows[0]?.code).toMatch(/^[0-9a-f]{32}$/)
    await opened.close()
  } finally {
    await suite.close()
  }
})

import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { sql } from 'kysely'
import { createDynamicRuntime } from '../../src/dynamic/runtime'
import type {
  DynamicDefinition,
  DynamicDelegate,
  DynamicModelsConfig,
} from '../../src/dynamic/types'
import { createBunSqliteDialect } from '../fixtures/sqlite'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture(overrides: Partial<DynamicModelsConfig> = {}, configureClient = true) {
  const cwd = await mkdtemp(resolve(import.meta.dir, '../.zenlev-runtime-'))
  cleanups.push(() => rm(cwd, { recursive: true, force: true }))
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    'datasource db { provider = "sqlite" }\nmodel Category { id String @id }',
  )
  const path = resolve(cwd, 'database.sqlite')
  const raw = new Database(path)
  raw.run('CREATE TABLE Category (id TEXT PRIMARY KEY)')
  raw.run('CREATE TABLE ticket_table (id TEXT PRIMARY KEY, subject TEXT NOT NULL, categoryId TEXT)')
  raw.run('CREATE TABLE revision (value INTEGER NOT NULL)')
  raw.run('INSERT INTO revision VALUES (1)')
  raw.close()
  const definition: DynamicDefinition = {
    key: { name: 'Ticket', scope: { kind: 'tenant', owner: 'workspace-a' } },
    modelName: 'TicketRuntime',
    tableName: 'ticket_table',
    spec: {
      kind: 'standalone',
      fields: { subject: { type: 'String' } },
      relations: [{ name: 'category', target: { kind: 'static', model: 'Category' } }],
    },
  }
  let activeRevision = 1
  let pins = 0
  let destroyed = 0
  const runtime = createDynamicRuntime({
    env: { name: 'test', cwd },
    dialect: 'sqlite',
    config: {
      relationTargets: ['Category'],
      ...(configureClient
        ? {
            clientOptions: () => {
              const dialect = createBunSqliteDialect(new Database(path))
              const createDriver = dialect.createDriver.bind(dialect)
              dialect.createDriver = () => {
                const driver = createDriver()
                const destroy = driver.destroy.bind(driver)
                driver.destroy = async () => {
                  destroyed++
                  await destroy()
                }
                return driver
              }
              return { dialect }
            },
          }
        : {}),
      ...overrides,
    },
    snapshot: async () => ({ revision: activeRevision, definitions: [definition] }),
    pin: async (db, revision) => {
      const result = await sql<{ value: number }>`SELECT value FROM revision`.execute(db)
      if (result.rows[0]?.value !== revision) throw new Error('Stale revision')
      pins++
    },
  })
  cleanups.push(() => runtime.close())
  return {
    runtime,
    definition,
    actor: { id: 'editor', owners: ['workspace-a'] },
    pins: () => pins,
    destroyed: () => destroyed,
    nextRevision: () => activeRevision++,
    publishRevision() {
      activeRevision++
      const connection = new Database(path)
      connection.run('UPDATE revision SET value = ?', [activeRevision])
      connection.close()
    },
  }
}

test('runs native dynamic CRUD and static delegates without exposing raw access', async () => {
  const { runtime, definition, actor, pins } = await fixture()
  let escaped: DynamicDelegate | undefined
  await runtime.withClient(
    undefined,
    async (db) => {
      expect(db.$qbRaw).toBeUndefined()
      expect(db.$transaction).toBeUndefined()
      expect(db.ticketRuntime).toBeUndefined()
      await db.category!.create({ data: { id: 'category-a' } })
      const tickets = db.getDynamicModel(definition.key)
      escaped = tickets
      const created = await tickets.create({
        data: { subject: 'First', category: { connect: { id: 'category-a' } } },
      })
      expect(created.subject).toBe('First')
      expect(await tickets.findUnique({ where: { id: created.id } })).toMatchObject({
        subject: 'First',
      })
      await tickets.update({ where: { id: created.id }, data: { subject: 'Updated' } })
      expect(await tickets.findFirst({ where: { id: created.id } })).toMatchObject({
        subject: 'Updated',
      })
      expect(await tickets.findMany({ include: { category: true } })).toMatchObject([
        { category: { id: 'category-a' } },
      ])
      await tickets.delete({ where: { id: created.id } })
      expect(await tickets.findMany()).toEqual([])
    },
    actor,
  )
  expect(pins()).toBe(1)
  await expect(escaped!.findMany()).rejects.toThrow('outside its request')
  await runtime.withClient(undefined, (db) => db.category!.findMany())
  expect(pins()).toBe(2)
  await runtime.close()
  await expect(runtime.withClient(undefined, () => null)).rejects.toThrow('closed')
})

test('rejects private lookup and nested writes without adding tenant row filters', async () => {
  const { runtime, definition, actor } = await fixture()
  await runtime.withClient(undefined, (db) => {
    expect(() => db.getDynamicModel(definition.key)).toThrow('not available')
    expect(() => db.getDynamicModel({ name: 'Missing', scope: { kind: 'shared' } })).toThrow(
      'not available',
    )
  })
  await runtime.withClient(
    undefined,
    async (db) => {
      const tickets = db.getDynamicModel(definition.key)
      await expect(
        tickets.create({ data: { subject: 'Nested', category: { create: { id: 'bad' } } } }),
      ).rejects.toThrow('Nested writes')
      await expect(tickets.create({ data: { subject: 'Invalid', category: [] } })).rejects.toThrow(
        'existing row',
      )
      const created = await tickets.create({
        data: { subject: 'No forced tenant field', category: undefined },
      })
      expect(created.subject).toBe('No forced tenant field')
    },
    actor,
  )
})

test('rolls back failed revision pinning before invoking application code', async () => {
  const { runtime, nextRevision } = await fixture()
  nextRevision()
  let called = false
  await expect(
    runtime.withClient(undefined, () => {
      called = true
    }),
  ).rejects.toThrow('Stale revision')
  expect(called).toBe(false)
})

test('requires an explicit data client factory', async () => {
  const { runtime } = await fixture({}, false)
  await expect(runtime.withClient(undefined, () => null)).rejects.toThrow('clientOptions')
})

test('drains started queries and retires idle clients after a revision changes', async () => {
  const { runtime, definition, actor, publishRevision, destroyed } = await fixture()
  await runtime.withClient(
    undefined,
    (db) => {
      void db.getDynamicModel(definition.key).create({ data: { subject: 'Started query' } })
    },
    actor,
  )
  publishRevision()
  expect(
    await runtime.withClient(
      undefined,
      (db) => db.getDynamicModel(definition.key).findMany(),
      actor,
    ),
  ).toMatchObject([{ subject: 'Started query' }])
  expect(destroyed()).toBe(1)
  await runtime.close()
  expect(destroyed()).toBe(2)
})

test('checks implicit relation counts without preventing authorized counts', async () => {
  const { runtime, definition, actor } = await fixture()
  const inverse = 'zenlev_TicketRuntime_category'
  await runtime.withClient(
    undefined,
    async (db) => {
      await db.category!.create({ data: { id: 'counted' } })
      await db.getDynamicModel(definition.key).create({
        data: {
          subject: 'Counted',
          category: { connect: { id: 'counted' } },
        },
      })
      expect(await db.category!.findMany({ include: { _count: true } })).toMatchObject([
        { _count: { [inverse]: 1 } },
      ])
    },
    actor,
  )
  await runtime.withClient(undefined, async (db) => {
    for (const args of [
      { include: { _count: true } },
      { select: { _count: true } },
      { include: { _count: { select: { [inverse]: true } } } },
    ]) {
      await expect(db.category!.findMany(args)).rejects.toThrow('outside this scope')
    }
    expect(await db.category!.findMany()).toEqual([{ id: 'counted' }])
  })
})

test('rolls back all writes when an unawaited native operation rejects', async () => {
  const { runtime } = await fixture()
  await expect(
    runtime.withClient(undefined, async (db) => {
      await db.category!.create({ data: { id: 'duplicate' } })
      void db.category!.create({ data: { id: 'duplicate' } })
    }),
  ).rejects.toThrow('UNIQUE constraint failed: Category.id')
  expect(await runtime.withClient(undefined, (db) => db.category!.findMany())).toEqual([])
})

test('aborts the request even when its callback catches a native database error', async () => {
  const { runtime } = await fixture()
  let caught = false
  await expect(
    runtime.withClient(undefined, async (db) => {
      await db.category!.create({ data: { id: 'duplicate' } })
      try {
        await db.category!.create({ data: { id: 'duplicate' } })
      } catch (error) {
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toContain('UNIQUE constraint failed: Category.id')
        caught = true
      }
      return 'callback recovered'
    }),
  ).rejects.toThrow('UNIQUE constraint failed: Category.id')
  expect(caught).toBe(true)
  expect(await runtime.withClient(undefined, (db) => db.category!.findMany())).toEqual([])
})

test('rejects a reused factory dialect before closing the previous client', async () => {
  let shared: ReturnType<typeof createBunSqliteDialect> | undefined
  let raw: Database | undefined
  const { runtime, publishRevision } = await fixture({
    clientOptions: (_schema, env) => {
      raw ??= new Database(resolve(env.cwd, 'database.sqlite'))
      shared ??= createBunSqliteDialect(raw)
      return { dialect: shared }
    },
  })
  await runtime.withClient(undefined, (db) => db.category!.findMany())
  publishRevision()
  await expect(runtime.withClient(undefined, () => undefined)).rejects.toThrow(
    'fresh dialect and connection pool',
  )
  expect(raw!.query('SELECT 1 AS value').get()).toEqual({ value: 1 })
})

test('keeps a pinned old revision alive until its callback finishes', async () => {
  const { runtime, nextRevision, publishRevision, destroyed } = await fixture()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const request = runtime.withClient(undefined, async (db) => {
    await db.category!.findMany()
    entered.resolve()
    await release.promise
    return db.category!.findMany()
  })
  await entered.promise
  try {
    nextRevision()
    await expect(runtime.withClient(undefined, () => undefined)).rejects.toThrow('Stale revision')
    expect(destroyed()).toBe(0)
  } finally {
    release.resolve()
    await request
  }
  publishRevision()
  await runtime.withClient(undefined, (db) => db.category!.findMany())
  expect(destroyed()).toBe(2)
})

test('rejects changed PostgreSQL physical namespaces before constructing a data client', async () => {
  const cwd = await mkdtemp(resolve(import.meta.dir, '../.zenlev-runtime-namespace-'))
  cleanups.push(() => rm(cwd, { recursive: true, force: true }))
  await Bun.write(resolve(cwd, 'schema.zmodel'), 'datasource db { provider = "postgresql" }')
  let constructed = false
  const runtime = createDynamicRuntime({
    env: { name: 'test', cwd },
    dialect: 'postgresql',
    config: {
      clientOptions: () => {
        constructed = true
        throw new Error('The namespace guard must run first')
      },
    },
    snapshot: async () => ({
      revision: 1,
      namespace: 'public',
      tableNamespaces: { article_table: 'original' },
      definitions: [
        {
          key: { name: 'Article', scope: { kind: 'shared' } },
          modelName: 'ArticleRuntime',
          tableName: 'article_table',
          spec: { kind: 'standalone', fields: { title: { type: 'String' } } },
        },
      ],
    }),
    pin: async () => {},
  })
  cleanups.push(() => runtime.close())
  await expect(runtime.withClient(undefined, () => undefined)).rejects.toThrow('namespace changed')
  expect(constructed).toBe(false)
})

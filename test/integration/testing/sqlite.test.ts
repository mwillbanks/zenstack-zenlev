import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ZenStackClient } from '@zenstackhq/orm'
import { PolicyPlugin } from '@zenstackhq/plugin-policy'
import { Kysely, sql } from 'kysely'
import { compileDynamicSchema } from '../../../src/dynamic/schema'
import { openSqlite } from '../../../src/testing/backends/sqlite'
import { createZenStackTestSuite } from '../../../src/testing/suite'

let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(resolve(import.meta.dir, '.zenlev-suite-sqlite-'))
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    `
plugin policy { provider = "@zenstackhq/plugin-policy" }
datasource db { provider = "sqlite" }
model Parent {
  id Int @id
  children Child[]
  @@allow("all", true)
}
model Child {
  id Int @id
  parentId Int
  parent Parent @relation(fields: [parentId], references: [id])
  value String
  @@allow("read", true)
  @@allow("create", value != "blocked")
}
`,
  )
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

async function suite() {
  const { schema } = await compileDynamicSchema({
    cwd,
    config: {},
    definitions: [],
    dialect: 'sqlite',
  })
  return createZenStackTestSuite({
    schema,
    backend: 'sqlite',
    bootstrap: { mode: 'schema', cwd, zmodel: 'schema.zmodel' },
    createClient({ schema, dialect, purpose }) {
      const client = new ZenStackClient(schema, {
        dialect,
        ...(purpose === 'test' ? { plugins: [new PolicyPlugin()] } : {}),
      })
      return { client, dispose: () => client.$disconnect() }
    },
    async seed(client) {
      await client.parent!.create({ data: { id: 1 } })
    },
  })
}

test('uses the generated schema, policies, seeds, and independent databases', async () => {
  const testSuite = await suite()
  try {
    const first = await testSuite.open()
    const second = await testSuite.open()
    await first.client.child!.create({ data: { id: 1, parentId: 1, value: 'allowed' } })
    expect(await first.client.child!.findMany()).toHaveLength(1)
    expect(await second.client.child!.findMany()).toEqual([])
    await expect(
      Promise.resolve(
        first.client.child!.create({ data: { id: 2, parentId: 1, value: 'blocked' } }),
      ),
    ).rejects.toThrow('rejected by access policies')
    await expect(
      Promise.resolve(
        first.client.child!.create({ data: { id: 3, parentId: 999, value: 'allowed' } }),
      ),
    ).rejects.toThrow('FOREIGN KEY constraint failed')
    const { rows } = await sql<{ foreign_keys: number }>`PRAGMA foreign_keys`.execute(
      first.client.$qbRaw,
    )
    expect(rows).toEqual([{ foreign_keys: 1 }])
    await first.close()
    expect(await second.client.parent!.count()).toBe(1)
    await second.close()
  } finally {
    await testSuite.close()
  }
})

test('streams bound SQLite rows and closes its physical database once', async () => {
  const backend = openSqlite()
  const db = new Kysely<{ sample: { id: number } }>({ dialect: backend.dialect })
  const close = spyOn(Database.prototype, 'close')
  try {
    await sql.raw('CREATE TABLE sample(id integer)').execute(db)
    await db
      .insertInto('sample')
      .values([{ id: 1 }, { id: 2 }])
      .execute()
    const rows: number[] = []
    for await (const row of db.selectFrom('sample').select('id').where('id', '>', 1).stream()) {
      rows.push(row.id)
    }
    expect(rows).toEqual([2])
    await db.destroy()
    expect(close).not.toHaveBeenCalled()
    await backend.close()
    await backend.close()
    expect(close).toHaveBeenCalledTimes(1)
  } finally {
    try {
      await db.destroy()
    } finally {
      try {
        await backend.close()
      } finally {
        close.mockRestore()
      }
    }
  }
})

test('SQLite lets active transactions finish before closing its physical connection', async () => {
  const backend = openSqlite()
  const db = new Kysely({ dialect: backend.dialect })
  let release!: () => void
  let entered!: () => void
  const transactionStarted = new Promise<void>((resolve) => {
    entered = resolve
  })
  const finishTransaction = new Promise<void>((resolve) => {
    release = resolve
  })
  const transaction = db.transaction().execute(async (tx) => {
    entered()
    await finishTransaction
    return (await sql<{ value: number }>`SELECT 1 AS value`.execute(tx)).rows
  })
  try {
    await Promise.race([transactionStarted, transaction])
    const closing = backend.close()
    release()
    expect(await transaction).toEqual([{ value: 1 }])
    expect(backend.close()).toBe(closing)
    await closing
    await expect(sql`SELECT 1`.execute(db)).rejects.toThrow('SQLite test backend is closing')
  } finally {
    release()
    await Promise.allSettled([transaction, backend.close()])
    await db.destroy()
  }
})

test('closes the freshly opened SQLite connection if foreign-key initialization fails', () => {
  const failure = new Error('fixture failed to enable SQLite foreign keys')
  const exec = spyOn(Database.prototype, 'exec').mockImplementationOnce(() => {
    throw failure
  })
  const close = spyOn(Database.prototype, 'close')
  try {
    expect(() => openSqlite()).toThrow(failure)
    expect(close).toHaveBeenCalledTimes(1)
  } finally {
    exec.mockRestore()
    close.mockRestore()
  }
})

test('retains both errors when SQLite initialization and cleanup fail', async () => {
  const setup = new Error('fixture failed to enable foreign keys')
  const cleanup = new Error('fixture failed while closing SQLite')
  const originalClose = Database.prototype.close
  const exec = spyOn(Database.prototype, 'exec').mockImplementationOnce(() => {
    throw setup
  })
  const close = spyOn(Database.prototype, 'close').mockImplementationOnce(function (
    this: Database,
  ) {
    originalClose.call(this)
    throw cleanup
  })
  try {
    await expect(Promise.resolve().then(openSqlite)).rejects.toMatchObject({
      errors: [setup, cleanup],
      cleanupErrors: [cleanup],
    })
    expect(close).toHaveBeenCalledTimes(1)
  } finally {
    exec.mockRestore()
    close.mockRestore()
  }
})

test('rejects a PostgreSQL ZModel without silently translating it to SQLite', async () => {
  const testSuite = await suite()
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    'datasource db { provider = "postgresql" }\nmodel Parent { id Int @id }',
  )
  try {
    await expect(testSuite.open()).rejects.toThrow('provider does not match')
  } finally {
    await testSuite.close()
  }
})

import { expect, test } from 'bun:test'
import { citext } from '@electric-sql/pglite/contrib/citext'
import { Kysely, sql } from 'kysely'
import { openPGlite } from '../../../src/testing/backends/pglite'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('PGlite backend executes migration batches and preserves bound data and affected rows', async () => {
  const backend = await openPGlite()
  const db = new Kysely({ dialect: backend.dialect })
  try {
    await sql
      .raw(
        `
      CREATE TABLE record(id integer PRIMARY KEY, payload jsonb, tags text[], value text);
      CREATE FUNCTION record_count() RETURNS bigint LANGUAGE sql AS $body$
        SELECT count(*) FROM record;
      $body$;
    `,
      )
      .execute(db)
    const payload = { title: "quote ' and ;", nested: { enabled: true } }
    const tags = ['comma,value', 'quote"value', 'back\\slash']
    const inserted =
      await sql`INSERT INTO record VALUES (1, ${payload}::jsonb, ${tags}::text[], ${'initial'})`.execute(
        db,
      )
    expect(inserted.numAffectedRows).toBe(1n)
    const result = await sql<{ payload: unknown; tags: string[]; count: number }>`
      SELECT payload,tags,record_count()::integer AS count FROM record
    `.execute(db)
    expect(result.rows).toEqual([{ payload, tags, count: 1 }])
    expect(
      (await sql`UPDATE record SET value=${'changed'} WHERE id=1`.execute(db)).numAffectedRows,
    ).toBe(1n)
    expect((await sql`DELETE FROM record WHERE id=1`.execute(db)).numAffectedRows).toBe(1n)
    const batch = await sql
      .raw('INSERT INTO record(id) VALUES (2),(3); DELETE FROM record WHERE id=2')
      .execute(db)
    expect(batch.numAffectedRows).toBe(1n)
    await sql.raw('-- empty statement').execute(db)
  } finally {
    await db.destroy()
    await backend.close()
  }
})

test('PGlite backend retains transaction role and rolls back on failure', async () => {
  const backend = await openPGlite()
  const db = new Kysely({ dialect: backend.dialect })
  try {
    await sql.raw('CREATE ROLE scoped_test; CREATE TABLE record(id integer)').execute(db)
    await db.transaction().execute(async (tx) => {
      await sql.raw('SET LOCAL ROLE scoped_test').execute(tx)
      expect(
        (await sql<{ role: string }>`SELECT current_user AS role`.execute(tx)).rows[0]?.role,
      ).toBe('scoped_test')
    })
    expect(
      (await sql<{ role: string }>`SELECT current_user AS role`.execute(db)).rows[0]?.role,
    ).toBe('postgres')
    const failure = new Error('rejected transaction')
    await expect(
      db.transaction().execute(async (tx) => {
        await sql.raw('INSERT INTO record VALUES (1)').execute(tx)
        throw failure
      }),
    ).rejects.toBe(failure)
    expect((await sql`SELECT * FROM record`.execute(db)).rows).toEqual([])
  } finally {
    await db.destroy()
    await backend.close()
  }
})

test('PGlite backend leases serialize independent logical clients', async () => {
  const backend = await openPGlite()
  const first = new Kysely({ dialect: backend.dialect })
  const second = new Kysely({ dialect: backend.dialect })
  const entered = deferred()
  const finish = deferred()
  try {
    await sql.raw('CREATE TABLE record(id integer)').execute(first)
    const writer = first.transaction().execute(async (tx) => {
      await sql.raw('INSERT INTO record VALUES (1)').execute(tx)
      entered.resolve()
      await finish.promise
    })
    await entered.promise
    const reader = sql<{ id: number }>`SELECT * FROM record`.execute(second)
    finish.resolve()
    await writer
    expect((await reader).rows).toEqual([{ id: 1 }])
    await first.destroy()
    expect((await sql`SELECT * FROM record`.execute(second)).rows).toHaveLength(1)
  } finally {
    finish.resolve()
    await first.destroy()
    await second.destroy()
    await backend.close()
  }
})

test('PGlite snapshots clone schema and data without sharing later writes', async () => {
  const template = await openPGlite({ extensions: { citext } })
  const original = new Kysely({ dialect: template.dialect })
  let dump: Blob
  try {
    await sql
      .raw(
        "CREATE EXTENSION citext; CREATE TABLE record(id integer, label citext); INSERT INTO record VALUES(1,'Original')",
      )
      .execute(original)
    dump = await template.snapshot()
  } finally {
    await original.destroy()
    await template.close()
  }
  const left = await openPGlite({ extensions: { citext }, snapshot: dump })
  const right = await openPGlite({ extensions: { citext }, snapshot: dump })
  const first = new Kysely({ dialect: left.dialect })
  const second = new Kysely({ dialect: right.dialect })
  try {
    await sql.raw("UPDATE record SET label='Changed'").execute(first)
    expect((await sql<{ label: string }>`SELECT label FROM record`.execute(second)).rows).toEqual([
      { label: 'Original' },
    ])
    expect(
      (await sql`SELECT label FROM record WHERE label='original'`.execute(second)).rows,
    ).toHaveLength(1)
  } finally {
    await first.destroy()
    await second.destroy()
    await left.close()
    await right.close()
  }
})

test('PGlite rejects new leases and snapshots after idempotent close', async () => {
  const backend = await openPGlite()
  const closing = backend.close()
  expect(backend.close()).toBe(closing)
  await closing
  await expect(backend.snapshot()).rejects.toThrow('PGlite backend is closing')
  const db = new Kysely({ dialect: backend.dialect })
  try {
    await expect(sql`SELECT 1`.execute(db)).rejects.toThrow('PGlite backend is closing')
  } finally {
    await db.destroy()
  }
})

test('PGlite reports failed extension initialization without returning a backend', async () => {
  await expect(
    openPGlite({
      extensions: {
        broken: {
          setup: () => {
            throw new Error('extension failed')
          },
        },
      },
    }),
  ).rejects.toThrow('PGlite')
})

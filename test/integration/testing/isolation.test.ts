import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ZenStackClient } from '@zenstackhq/orm'
import { PolicyPlugin } from '@zenstackhq/plugin-policy'
import {
  Kysely,
  PostgresDialect,
  sql,
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
} from 'kysely'
import { Pool } from 'pg'
import { compileDynamicSchema } from '../../../src/dynamic/schema'
import type { ZenStackClientLike } from '../../../src/database'
import { createZenStackTestSuite } from '../../../src/testing/suite'
import { createTestIsolation } from '../../../src/testing/isolation'
import { createNativeProvisioner } from '../../fixtures/native'

const endpoints = {
  postgresql: process.env.ZENLEV_TEST_POSTGRES_URL,
  mysql: process.env.ZENLEV_TEST_MYSQL_URL,
}
type Backend = 'sqlite' | 'pglite' | 'postgresql' | 'mysql'

function provisioner(backend: 'postgresql' | 'mysql') {
  const native = createNativeProvisioner(backend, endpoints[backend]!, {
    prefix: 'zenlev_isolation_',
  })
  return {
    provision: native.provision,
    close: native.close,
    targets: native.targets,
  }
}

/** Wrap a dialect so connections pause inside executeQuery when a TRUNCATE is submitted. */
function truncateGatingDialect(dialect: Dialect, onTruncate: () => Promise<void>): Dialect {
  const wrapped = new WeakMap<DatabaseConnection, DatabaseConnection>()
  const rawOf = new WeakMap<DatabaseConnection, DatabaseConnection>()
  function wrapConnection(real: DatabaseConnection): DatabaseConnection {
    const existing = wrapped.get(real)
    if (existing) return existing
    const proxy = new Proxy(real, {
      get(target, key) {
        if (key === 'executeQuery') {
          return async (
            compiled: CompiledQuery,
            options?: Parameters<DatabaseConnection['executeQuery']>[1],
          ) => {
            if (/^\s*TRUNCATE\b/i.test(compiled.sql)) await onTruncate()
            return target.executeQuery(compiled, options)
          }
        }
        if (key === 'streamQuery') {
          return async function* (
            compiled: CompiledQuery,
            chunkSize: number,
            options?: Parameters<DatabaseConnection['streamQuery']>[2],
          ) {
            if (/^\s*TRUNCATE\b/i.test(compiled.sql)) await onTruncate()
            yield* target.streamQuery(compiled, chunkSize, options)
          }
        }
        const member = Reflect.get(target, key, target) as unknown
        return typeof member === 'function'
          ? (member as (...args: never[]) => unknown).bind(target)
          : member
      },
    }) as DatabaseConnection
    wrapped.set(real, proxy)
    rawOf.set(proxy, real)
    return proxy
  }
  let wrappedDriver: ReturnType<Dialect['createDriver']> | undefined
  return new Proxy(dialect, {
    get(target, key) {
      if (key === 'createDriver') {
        return () => {
          if (!wrappedDriver) {
            const driver = target.createDriver()
            wrappedDriver = new Proxy(driver, {
              get(dtarget, dkey) {
                if (dkey === 'acquireConnection') {
                  return async (...args: Parameters<typeof driver.acquireConnection>) =>
                    wrapConnection(await dtarget.acquireConnection(...args))
                }
                if (dkey === 'releaseConnection') {
                  return async (connection: DatabaseConnection) =>
                    dtarget.releaseConnection(rawOf.get(connection) ?? connection)
                }
                const member = Reflect.get(dtarget, dkey, dtarget) as unknown
                return typeof member === 'function'
                  ? (member as (...args: never[]) => unknown).bind(dtarget)
                  : member
              },
            }) as typeof driver
          }
          return wrappedDriver
        }
      }
      const member = Reflect.get(target, key, target) as unknown
      return typeof member === 'function'
        ? (member as (...args: never[]) => unknown).bind(target)
        : member
    },
  }) as Dialect
}

async function fixture(
  backend: Backend,
  tableLedger = false,
  withSeed = true,
  gateTruncate = false,
) {
  const cwd = await mkdtemp(resolve(import.meta.dir, '.zenlev-isolation-'))
  const provider = backend === 'pglite' ? 'postgresql' : backend
  let native: ReturnType<typeof provisioner> | undefined
  let failSeed = false
  let denySeed = false
  let seeds = 0
  let swapClient: Kysely<unknown> | undefined
  const truncateEntered = Promise.withResolvers<void>()
  const truncateRelease = Promise.withResolvers<void>()
  const truncateGate = gateTruncate
    ? {
        entered: truncateEntered.promise,
        release: () => truncateRelease.resolve(),
      }
    : undefined
  let failed = false
  try {
    native = backend === 'postgresql' || backend === 'mysql' ? provisioner(backend) : undefined
    await Bun.write(
      resolve(cwd, 'schema.zmodel'),
      `plugin policy { provider = "@zenstackhq/plugin-policy" }
datasource db { provider = "${provider}" }
model Item {
  id Int @id @default(autoincrement())
  value String
  children Child[]
  @@map("items")
  @@allow("read", true)
  @@allow("create", value != "blocked")
}
model Child {
  id Int @id
  itemId Int
  item Item @relation(fields: [itemId], references: [id])
  @@map("children")
  @@allow("all", true)
}`,
    )
    if (provider === 'postgresql') {
      await Bun.write(
        resolve(cwd, 'migrations', 'aa_items.ts'),
        `import { sql } from 'kysely'
export const meta = { id: 'aa', name: 'items', namespace: 'default', createdAt: '2026-12-10T12:00:00.000Z' }
export async function up(ctx) {
 await sql.raw('CREATE TABLE items(id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,value text NOT NULL); CREATE TABLE children(id integer PRIMARY KEY,"itemId" integer NOT NULL REFERENCES items(id))').execute(ctx.db.kysely)
}`,
      )
    }
    const { schema } = await compileDynamicSchema({
      cwd,
      config: {},
      definitions: [],
      dialect: provider,
    })
    const suite = await createZenStackTestSuite<typeof schema, InstanceType<typeof ZenStackClient>>(
      {
        schema,
        ...(backend === 'postgresql' || backend === 'mysql'
          ? { backend, provision: native!.provision }
          : backend === 'pglite'
            ? { backend, snapshot: tableLedger }
            : { backend }),
        bootstrap:
          provider === 'postgresql'
            ? {
                mode: 'migrations',
                config: {
                  cwd,
                  store: tableLedger
                    ? { location: 'table', tableName: 'ledger', lockTableName: 'guard' }
                    : { schemaName: 'history', tableName: 'ledger', lockTableName: 'guard' },
                },
              }
            : { mode: 'schema', cwd, zmodel: 'schema.zmodel' },
        createClient({ schema, dialect, purpose }) {
          const client = new ZenStackClient(schema, {
            dialect:
              purpose === 'test' && truncateGate
                ? truncateGatingDialect(dialect, async () => {
                    truncateEntered.resolve()
                    await truncateRelease.promise
                  })
                : dialect,
            ...(purpose === 'test' ? { plugins: [new PolicyPlugin()] } : {}),
          })
          // Borrowed-driver wrapper over the same pool for a second connection;
          // never destroyed (the suite owns the pool), just dropped on close.
          if (purpose === 'test') swapClient = new Kysely<unknown>({ dialect })
          return { client, dispose: () => client.$disconnect() }
        },
        ...(withSeed
          ? ({
              async seed(client) {
                seeds++
                await client.item!.create({ data: { value: denySeed ? 'blocked' : 'seed' } })
                if (failSeed) throw new Error('seed rejected')
              },
            } as const)
          : {}),
      },
    )
    return {
      suite,
      schema,
      cwd,
      get databaseName() {
        return native?.targets[0]?.name
      },
      get swap() {
        return swapClient
      },
      truncateGate,
      seeds: () => seeds,
      rejectSeed: () => {
        failSeed = true
      },
      denySeed: () => {
        denySeed = true
      },
      async close() {
        swapClient = undefined
        try {
          await suite.close()
        } finally {
          try {
            await native?.close()
          } finally {
            await rm(cwd, { recursive: true, force: true })
          }
        }
      },
    }
  } catch (error) {
    failed = true
    throw error
  } finally {
    if (failed) {
      await Promise.allSettled([
        native?.close() ?? Promise.resolve(),
        rm(cwd, { recursive: true, force: true }),
      ])
    }
  }
}

function unavailable(backend: Backend): boolean {
  return (
    (backend === 'postgresql' && !endpoints.postgresql) || (backend === 'mysql' && !endpoints.mysql)
  )
}

for (const backend of ['sqlite', 'pglite', 'postgresql', 'mysql'] as const) {
  test.skipIf(unavailable(backend))(
    backend + ' rollback preserves results, failures, policies, and scoped writes',
    async () => {
      const context = await fixture(backend)
      try {
        const database = await context.suite.open()
        const value = { result: 'callback result' }
        expect(
          await database.withRollback(async (client) => {
            expect((client as unknown as Pick<ZenStackClientLike, '$qb'>).$qb.isTransaction).toBe(
              true,
            )
            await client.item!.create({ data: { value: 'temporary' } })
            expect(await client.item!.count()).toBe(2)
            await expect(
              Promise.resolve(client.item!.create({ data: { value: 'blocked' } })),
            ).rejects.toThrow('rejected by access policies')
            return value
          }),
        ).toBe(value)
        expect(await database.client.item!.findMany()).toEqual([{ id: 1, value: 'seed' }])
        const failure = new Error('callback rejected')
        await expect(
          database.withRollback(async (client) => {
            await client.item!.create({ data: { value: 'failed temporary' } })
            throw failure
          }),
        ).rejects.toBe(failure)
        expect(await database.client.item!.count()).toBe(1)
        expect(await database.withRollback(async () => 42)).toBe(42)
        if (backend === 'sqlite' || backend === 'mysql') {
          await expect(
            database.reset({ tables: [{ schema: 'public', name: 'items' }] }),
          ).rejects.toThrow('PostgreSQL backend')
          expect(await database.client.item!.count()).toBe(1)
        }
      } finally {
        await context.close()
      }
    },
  )
}

test('isolation scopes reject overlap and close drains the active transaction', async () => {
  const context = await fixture('sqlite')
  try {
    const database = await context.suite.open()
    let enter!: () => void
    let finish!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const finished = new Promise<void>((resolve) => {
      finish = resolve
    })
    const running = database.withRollback(async (client) => {
      await client.item!.create({ data: { value: 'temporary' } })
      enter()
      await finished
      return 'finished'
    })
    try {
      await Promise.race([entered, running])
      await expect(database.withRollback(async () => undefined)).rejects.toThrow('overlap')
      await expect(database.reset({ tables: [] })).rejects.toThrow('overlap')
      let closed = false
      const closing = database.close().then(() => {
        closed = true
      })
      await expect(database.withRollback(async () => undefined)).rejects.toThrow('closing')
      expect(closed).toBe(false)
      finish()
      expect(await running).toBe('finished')
      await closing
      expect(closed).toBe(true)
      await expect(database.reset({ tables: [] })).rejects.toThrow('closing')
    } finally {
      finish()
      await Promise.allSettled([running])
    }
  } finally {
    await context.close()
  }
})

for (const backend of ['pglite', 'postgresql'] as const) {
  test.skipIf(unavailable(backend))(
    backend + ' resets only selected tables, restarts identity, and preserves the ledger',
    async () => {
      const context = await fixture(backend)
      try {
        const database = await context.suite.open()
        const client = database.client
        const before = await sql`SELECT * FROM history.ledger`.execute(client.$qbRaw)
        const lock = await sql`SELECT * FROM history.guard`.execute(client.$qbRaw)
        await client.item!.create({ data: { value: 'added' } })
        await expect(sql`SELECT 1`.execute(client.$qb)).rejects.toThrow(
          'non-CRUD queries are not allowed',
        )
        await database.reset({
          tables: [
            { schema: 'public', name: 'children' },
            { schema: 'public', name: 'items' },
          ],
        })
        expect(context.seeds()).toBe(2)
        expect(await client.item!.findMany()).toEqual([{ id: 1, value: 'seed' }])
        expect(await client.item!.create({ data: { value: 'after reset' } })).toMatchObject({
          id: 2,
        })
        expect((await sql`SELECT * FROM history.ledger`.execute(client.$qbRaw)).rows).toEqual(
          before.rows,
        )
        expect((await sql`SELECT * FROM history.guard`.execute(client.$qbRaw)).rows).toEqual(
          lock.rows,
        )
        for (const name of ['ledger', 'ledger_audit', 'ledger_resolutions', 'guard']) {
          await expect(database.reset({ tables: [{ schema: 'history', name }] })).rejects.toThrow(
            'Zenlev ledger',
          )
        }
        await expect(
          database.reset({ tables: [{ schema: 'public', name: 'items' }] }),
        ).rejects.toThrow('cannot truncate a table referenced in a foreign key constraint')
        expect(await client.item!.count()).toBe(2)
      } finally {
        await context.close()
      }
    },
  )

  test.skipIf(unavailable(backend))(
    backend + ' restores rows and identities when the transactional reseed fails',
    async () => {
      const context = await fixture(backend)
      try {
        const database = await context.suite.open()
        await database.client.item!.create({ data: { value: 'retained' } })
        context.rejectSeed()
        await expect(
          database.reset({
            tables: [
              { schema: 'public', name: 'children' },
              { schema: 'public', name: 'items' },
            ],
          }),
        ).rejects.toThrow('seed rejected')
        expect(await database.client.item!.findMany({ orderBy: { id: 'asc' } })).toEqual([
          { id: 1, value: 'seed' },
          { id: 2, value: 'retained' },
        ])
        expect(await database.client.item!.create({ data: { value: 'next' } })).toMatchObject({
          id: 3,
        })
      } finally {
        await context.close()
      }
    },
  )
}

test('reset preserves application seed policies and validates explicit table names', async () => {
  const context = await fixture('pglite', true)
  try {
    const database = await context.suite.open()
    for (const options of [
      { tables: [] },
      { tables: [{ schema: '', name: 'items' }] },
      { tables: [{ schema: 'public', name: '' }] },
      { tables: [{ schema: 'public', name: 'bad\0name' }] },
      { tables: [{ schema: 'bad\0schema', name: 'items' }] },
      {
        tables: [
          { schema: 'public', name: 'items' },
          { schema: 'public', name: 'items' },
        ],
      },
    ]) {
      await expect(database.reset(options)).rejects.toThrow('Test reset')
    }
    await sql
      .raw(
        'CREATE SCHEMA first_path; CREATE TABLE first_path.ledger(id integer); SET search_path TO first_path, public',
      )
      .execute(database.client.$qbRaw)
    expect(
      (await sql<{ name: string }>`SELECT current_schema() AS name`.execute(database.client.$qbRaw))
        .rows[0]?.name,
    ).toBe('first_path')
    await expect(
      database.reset({ tables: [{ schema: 'public', name: 'ledger' }] }),
    ).rejects.toThrow('Zenlev ledger')
    for (const table of [
      { schema: 'public', name: 'x'.repeat(64) },
      { schema: 'x'.repeat(64), name: 'items' },
      { schema: 'pg_catalog', name: 'pg_class' },
      { schema: 'information_schema', name: 'tables' },
    ]) {
      await expect(database.reset({ tables: [table] })).rejects.toThrow('Test reset')
    }
    await sql`SET search_path TO first_path`.execute(database.client.$qbRaw)
    await expect(
      database.reset({ tables: [{ schema: 'public', name: 'ledger' }] }),
    ).rejects.toThrow('cannot truncate a Zenlev ledger table')
    await sql`SET search_path TO public`.execute(database.client.$qbRaw)

    await expect(
      database.reset({ tables: [{ schema: 'public', name: 'items"; DROP TABLE items; --' }] }),
    ).rejects.toThrow('does not exist')
    context.denySeed()
    await expect(
      database.reset({
        tables: [
          { schema: 'public', name: 'items' },
          { schema: 'public', name: 'children' },
        ],
      }),
    ).rejects.toThrow('rejected by access policies')
    expect(await database.client.item!.findMany()).toEqual([{ id: 1, value: 'seed' }])
    await sql`DROP TABLE public.ledger`.execute(database.client.$qbRaw)
    await expect(
      database.reset({ tables: [{ schema: 'public', name: 'children' }] }),
    ).rejects.toThrow('cannot resolve protected Zenlev ledger')
  } finally {
    await context.close()
  }
})

test('reset only truncates table identities validated before entering the transaction', async () => {
  const context = await fixture('pglite')
  try {
    const database = await context.suite.open()
    const physical = database.client
    const entered = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const isolation = createTestIsolation({
      client: {
        $schema: physical.$schema,
        $qb: physical.$qb,
        $qbRaw: physical.$qbRaw,
        $transaction: (run) =>
          physical.$transaction(async (client) => {
            entered.resolve()
            await proceed.promise
            return run(client)
          }),
      },
      bootstrap: {
        mode: 'migrations',
        config: { store: { schemaName: 'history', tableName: 'ledger', lockTableName: 'guard' } },
      },
    })
    await sql`INSERT INTO children (id, "itemId") VALUES (1, 1)`.execute(physical.$qbRaw)
    const before = await sql`SELECT * FROM history.ledger`.execute(physical.$qbRaw)
    expect(before.rows).toHaveLength(1)
    const target = { schema: 'public', name: 'children' }
    const resetting = isolation.reset({ tables: [target] })
    try {
      await Promise.race([entered.promise, resetting])
      target.schema = 'history'
      target.name = 'ledger'
      proceed.resolve()
      await resetting
      expect((await sql`SELECT * FROM children`.execute(physical.$qbRaw)).rows).toEqual([])
      expect((await sql`SELECT * FROM history.ledger`.execute(physical.$qbRaw)).rows).toEqual(
        before.rows,
      )
    } finally {
      proceed.resolve()
      await Promise.allSettled([resetting])
      await isolation.close()
    }
  } finally {
    await context.close()
  }
})

test('reset snapshots table identities synchronously before returning', async () => {
  const context = await fixture('pglite')
  try {
    const database = await context.suite.open()
    const physical = database.client
    await sql`INSERT INTO children (id, "itemId") VALUES (1, 1)`.execute(physical.$qbRaw)
    const before = await sql`SELECT * FROM history.ledger`.execute(physical.$qbRaw)
    expect(before.rows).toHaveLength(1)
    const target = { schema: 'public', name: 'children' }
    const tables = [target]
    const resetting = database.reset({ tables })
    // Same tick, before any await: mutate the entry and the array itself. The
    // reset must still truncate the originally passed children table only.
    target.schema = 'history'
    target.name = 'ledger'
    tables[0] = { schema: 'public', name: 'items' }
    tables.push({ schema: 'history', name: 'ledger' })
    await resetting
    expect((await sql`SELECT * FROM children`.execute(physical.$qbRaw)).rows).toEqual([])
    expect((await sql`SELECT * FROM history.ledger`.execute(physical.$qbRaw)).rows).toEqual(
      before.rows,
    )
    // Reseeding appended a second row; had the pushed `items` entry been
    // honored, items would have been truncated and reseeded to just id 1.
    expect(await physical.item!.findMany({ orderBy: { id: 'asc' } })).toEqual([
      { id: 1, value: 'seed' },
      { id: 2, value: 'seed' },
    ])
  } finally {
    await context.close()
  }
})

test('rollback refuses missing interactive transactions and does not hide rollback failures', async () => {
  const context = await fixture('sqlite')
  try {
    const database = await context.suite.open()
    const physical = database.client
    const config = { mode: 'schema', zmodel: 'unused.zmodel' } as const
    const missing = createTestIsolation({
      client: { $qb: physical.$qb, $qbRaw: physical.$qbRaw, $schema: physical.$schema },
      bootstrap: config,
    })
    await expect(missing.withRollback(async () => 1)).rejects.toThrow('interactive $transaction')
    const failure = new Error('rollback failed')
    const failed = createTestIsolation({
      client: {
        $qb: physical.$qb,
        $qbRaw: physical.$qbRaw,
        $schema: physical.$schema,
        async $transaction<T>(run: (client: typeof physical) => Promise<T>) {
          try {
            return await run(physical)
          } catch {
            throw failure
          }
        },
      },
      bootstrap: config,
    })
    await expect(failed.withRollback(async () => 1)).rejects.toBe(failure)
    const swallowed = createTestIsolation({
      client: {
        $qb: physical.$qb,
        $qbRaw: physical.$qbRaw,
        $schema: physical.$schema,
        async $transaction<T>(run: (client: typeof physical) => Promise<T>): Promise<T> {
          try {
            return await run(physical)
          } catch {
            return undefined as T
          }
        },
      },
      bootstrap: config,
    })
    await expect(swallowed.withRollback(async () => 1)).rejects.toThrow('unexpectedly committed')
    await missing.close()
    await failed.close()
    await swallowed.close()
  } finally {
    await context.close()
  }
})

// physicalQuery bypasses the ZenStack executor by design, so hooks cannot
// stage this race; PG's lock queue is the barrier. PGlite's single lease
// cannot host a second locker, so this needs a native PostgreSQL pool.
test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'postgresql reset rejects when concurrent DDL changes the target identity under its lock',
  async () => {
    const context = await fixture('postgresql')
    const lockHeld = Promise.withResolvers<void>()
    const allowSwap = Promise.withResolvers<void>()
    let swapping: Promise<void> | undefined
    let resetting: Promise<void> | undefined
    try {
      const database = await context.suite.open()
      const swap = context.swap
      if (!swap) throw new Error('fixture did not expose a swap client')
      await sql`INSERT INTO children (id, "itemId") VALUES (1, 1)`.execute(database.client.$qbRaw)
      const { rows: oidRows } = await sql<{ oid: number }>`
        SELECT 'public.children'::regclass::oid AS oid`.execute(swap)
      const oldOid = Number(oidRows[0]!.oid)
      swapping = swap.transaction().execute(async (trx) => {
        await sql`LOCK TABLE public.children IN ACCESS EXCLUSIVE MODE`.execute(trx)
        lockHeld.resolve()
        await allowSwap.promise
        await sql`ALTER TABLE public.children RENAME TO children_pre_reset`.execute(trx)
        await sql`CREATE TABLE public.children (id integer PRIMARY KEY, "itemId" integer NOT NULL REFERENCES items(id))`.execute(
          trx,
        )
        await sql`INSERT INTO public.children VALUES (99, 1)`.execute(trx)
      })
      await Promise.race([lockHeld.promise, swapping])
      resetting = database.reset({ tables: [{ schema: 'public', name: 'children' }] })
      let resetError: unknown
      let resetSettled = false
      void resetting.then(
        () => {
          resetSettled = true
        },
        (error: unknown) => {
          resetSettled = true
          resetError = error
        },
      )
      const deadline = Date.now() + 5000
      let queued = false
      while (!queued) {
        if (resetSettled) throw resetError ?? new Error('reset settled before queueing its lock')
        const { rows } = await sql<{ queued: boolean }>`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE locktype = 'relation' AND relation = ${oldOid}::oid
              AND mode = 'AccessExclusiveLock' AND NOT granted
          ) AS queued`.execute(swap)
        queued = rows[0]!.queued
        if (queued) break
        if (Date.now() >= deadline)
          throw new Error('reset did not queue an AccessExclusiveLock on the old children OID')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      allowSwap.resolve()
      const error = await resetting.catch((caught: unknown) => caught)
      await swapping
      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toBe(
        'Test reset cannot truncate a table whose identity changed',
      )
      expect(context.seeds()).toBe(1)
      expect(
        (await sql`SELECT id, "itemId" FROM public.children ORDER BY id`.execute(swap)).rows,
      ).toEqual([{ id: 99, itemId: 1 }])
      expect(
        (await sql`SELECT id, "itemId" FROM public.children_pre_reset ORDER BY id`.execute(swap))
          .rows,
      ).toEqual([{ id: 1, itemId: 1 }])
      expect(
        (await sql`SELECT id, value FROM public.items ORDER BY id`.execute(swap)).rows,
      ).toEqual([{ id: 1, value: 'seed' }])
    } finally {
      allowSwap.resolve()
      await Promise.allSettled(
        [swapping, resetting].filter((pending): pending is Promise<void> => pending !== undefined),
      )
      const swap = context.swap
      if (swap) {
        await Promise.allSettled([
          sql`DROP TABLE IF EXISTS public.children`.execute(swap),
          sql`DROP TABLE IF EXISTS public.children_pre_reset`.execute(swap),
        ])
      }
      await context.close()
    }
  },
  // Poll deadline below is 5s after provisioning; stay ahead of Bun's 5s default.
  15_000,
)

// A schema swap preserves the table OID, so only comparing (tableOid, schemaOid)
// pairs catches it. LOCK TABLE takes no lock on the schema itself (probe-verified),
// so renaming both schemas while reset is queued on the held table lock (before it
// can take the namespace lock) still completes and must be caught by the re-check.
test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'postgresql reset rejects when a concurrent schema swap changes the target namespace under its lock',
  async () => {
    const context = await fixture('postgresql')
    const lockHeld = Promise.withResolvers<void>()
    const allowSwap = Promise.withResolvers<void>()
    let swapping: Promise<void> | undefined
    let resetting: Promise<void> | undefined
    try {
      const database = await context.suite.open()
      const swap = context.swap
      if (!swap) throw new Error('fixture did not expose a swap client')
      const { rows: itemRows } = await sql<{ id: number }>`
        SELECT id FROM public.items ORDER BY id LIMIT 1`.execute(swap)
      const seededItemId = Number(itemRows[0]!.id)
      await sql`INSERT INTO children (id, "itemId") VALUES (1, ${seededItemId})`.execute(
        database.client.$qbRaw,
      )
      await sql`CREATE SCHEMA swap_target`.execute(swap)
      const { rows: oidRows } = await sql<{ oid: number; schemaOid: number }>`
        SELECT 'public.children'::regclass::oid AS oid,
          (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'public') AS "schemaOid"`.execute(
        swap,
      )
      const oldOid = Number(oidRows[0]!.oid)
      const oldSchemaOid = Number(oidRows[0]!.schemaOid)
      swapping = swap.transaction().execute(async (trx) => {
        await sql`LOCK TABLE public.children IN ACCESS EXCLUSIVE MODE`.execute(trx)
        lockHeld.resolve()
        await allowSwap.promise
        await sql`ALTER TABLE public.children SET SCHEMA swap_target`.execute(trx)
        await sql`ALTER SCHEMA public RENAME TO public_stolen`.execute(trx)
        await sql`ALTER SCHEMA swap_target RENAME TO public`.execute(trx)
        await sql`INSERT INTO public.children VALUES (99, ${seededItemId})`.execute(trx)
      })
      await Promise.race([lockHeld.promise, swapping])
      const seedsBeforeReset = context.seeds()
      resetting = database.reset({ tables: [{ schema: 'public', name: 'children' }] })
      let resetError: unknown
      let resetSettled = false
      void resetting.then(
        () => {
          resetSettled = true
        },
        (error: unknown) => {
          resetSettled = true
          resetError = error
        },
      )
      const deadline = Date.now() + 5000
      let queued = false
      while (!queued) {
        if (resetSettled) throw resetError ?? new Error('reset settled before queueing its lock')
        const { rows } = await sql<{ queued: boolean }>`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE locktype = 'relation' AND relation = ${oldOid}::oid
              AND mode = 'AccessExclusiveLock' AND NOT granted
          ) AS queued`.execute(swap)
        queued = rows[0]!.queued
        if (queued) break
        if (Date.now() >= deadline)
          throw new Error('reset did not queue an AccessExclusiveLock on the old children OID')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      allowSwap.resolve()
      const error = await resetting.catch((caught: unknown) => caught)
      await swapping
      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toBe(
        'Test reset cannot truncate a table whose identity changed',
      )
      const { rows: swappedOidRows } = await sql<{ schemaOid: number }>`
        SELECT (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'public') AS "schemaOid"`.execute(
        swap,
      )
      expect(Number(swappedOidRows[0]!.schemaOid)).not.toBe(oldSchemaOid)
      expect(context.seeds()).toBe(seedsBeforeReset)
      expect(
        (await sql`SELECT id, "itemId" FROM public.children ORDER BY id`.execute(swap)).rows,
      ).toEqual([
        { id: 1, itemId: seededItemId },
        { id: 99, itemId: seededItemId },
      ])
    } finally {
      allowSwap.resolve()
      await Promise.allSettled(
        [swapping, resetting].filter((pending): pending is Promise<void> => pending !== undefined),
      )
      await context.close()
    }
  },
  // Poll deadline below is 5s after provisioning; stay ahead of Bun's 5s default.
  15_000,
)

// A non-superuser cannot lock pg_namespace rows FOR UPDATE (42501), and the
// failed statement aborts the transaction (25P02) unless reset rolls back to
// a savepoint first. Exercise that path with a real least-privilege role.
test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'postgresql reset proceeds when the namespace lock is denied (42501)',
  async () => {
    const context = await fixture('postgresql')
    let roleClient: InstanceType<typeof ZenStackClient> | undefined
    try {
      await context.suite.open()
      const swap = context.swap
      const databaseName = context.databaseName
      if (!swap) throw new Error('fixture did not expose a swap client')
      if (!databaseName) throw new Error('fixture did not expose a database name')
      await sql`DROP ROLE IF EXISTS zenlev_reset_probe`.execute(swap)
      await sql`CREATE ROLE zenlev_reset_probe LOGIN PASSWORD 'zenlev_reset_probe'`.execute(swap)
      await sql`GRANT CONNECT ON DATABASE ${sql.id(databaseName)} TO zenlev_reset_probe`.execute(
        swap,
      )
      await sql`GRANT USAGE ON SCHEMA public, history TO zenlev_reset_probe`.execute(swap)
      await sql`GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON public.items, public.children TO zenlev_reset_probe`.execute(
        swap,
      )
      await sql`GRANT SELECT ON history.ledger, history.guard TO zenlev_reset_probe`.execute(swap)
      await sql`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO zenlev_reset_probe`.execute(
        swap,
      )
      // TRUNCATE RESTART IDENTITY requires owning the identity sequence, and
      // a linked sequence's owner follows its table, so transfer items itself.
      await sql`ALTER TABLE public.items OWNER TO zenlev_reset_probe`.execute(swap)
      const roleUrl = new URL(endpoints.postgresql!)
      roleUrl.username = 'zenlev_reset_probe'
      roleUrl.password = 'zenlev_reset_probe'
      roleUrl.pathname = '/' + databaseName
      roleClient = new ZenStackClient(context.schema, {
        dialect: new PostgresDialect({ pool: new Pool({ connectionString: roleUrl.href }) }),
        plugins: [new PolicyPlugin()],
      })
      const isolation = createTestIsolation({
        client: roleClient,
        bootstrap: {
          mode: 'migrations',
          config: {
            cwd: context.cwd,
            store: { schemaName: 'history', tableName: 'ledger', lockTableName: 'guard' },
          },
        },
        async seed(client) {
          await client.item!.create({ data: { value: 'seed' } })
        },
      })
      try {
        const { rows: itemRows } = await sql<{ id: number }>`
          SELECT id FROM public.items ORDER BY id LIMIT 1`.execute(swap)
        const seededItemId = Number(itemRows[0]!.id)
        await sql`INSERT INTO children (id, "itemId") VALUES (1, ${seededItemId})`.execute(
          roleClient.$qbRaw,
        )
        await isolation.reset({
          tables: [
            { schema: 'public', name: 'children' },
            { schema: 'public', name: 'items' },
          ],
        })
        expect(
          (await sql`SELECT id, value FROM public.items ORDER BY id`.execute(swap)).rows,
        ).toEqual([{ id: 1, value: 'seed' }])
        expect(
          (await sql`SELECT id, "itemId" FROM public.children ORDER BY id`.execute(swap)).rows,
        ).toEqual([])
      } finally {
        await isolation.close()
      }
    } finally {
      await roleClient?.$disconnect()
      try {
        await context.close()
      } finally {
        // context.close() drops the provisioned database, releasing the role's
        // ownership of public.items; drop the cluster-global role afterwards
        // via a fresh one-off connection to the endpoint.
        const pool = new Pool({ connectionString: endpoints.postgresql! })
        try {
          await Promise.allSettled([pool.query('DROP ROLE IF EXISTS zenlev_reset_probe')])
        } finally {
          await Promise.allSettled([pool.end()])
        }
      }
    }
  },
  15_000,
)

// Pause reset immediately before its TRUNCATE executes (gate in the fixture's
// test dialect): by then reset holds the namespace rows FOR UPDATE, so a
// concurrent ALTER SCHEMA ... RENAME must block (lock_timeout) instead of
// redirecting the by-name TRUNCATE to a replacement schema's table.
test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'postgresql reset blocks a schema rename through its TRUNCATE',
  async () => {
    const context = await fixture('postgresql', false, true, true)
    let resetting: Promise<void> | undefined
    let renaming: Promise<void> | undefined
    try {
      const database = await context.suite.open()
      const swap = context.swap
      const gate = context.truncateGate
      if (!swap) throw new Error('fixture did not expose a swap client')
      if (!gate) throw new Error('fixture did not expose a truncate gate')
      const { rows: itemRows } = await sql<{ id: number }>`
        SELECT id FROM public.items ORDER BY id LIMIT 1`.execute(swap)
      const seededItemId = Number(itemRows[0]!.id)
      await sql`INSERT INTO children (id, "itemId") VALUES (1, ${seededItemId})`.execute(
        database.client.$qbRaw,
      )
      resetting = database.reset({
        tables: [
          { schema: 'public', name: 'children' },
          { schema: 'public', name: 'items' },
        ],
      })
      await Promise.race([gate.entered, resetting])
      renaming = swap.transaction().execute(async (trx) => {
        await sql`SET LOCAL lock_timeout = '800ms'`.execute(trx)
        await sql`ALTER SCHEMA public RENAME TO public_renamed`.execute(trx)
      })
      const renameError = await renaming.catch((caught: unknown) => caught)
      expect(renameError).toBeInstanceOf(Error)
      expect((renameError as Error).message).toContain('lock timeout')
      gate.release()
      await resetting
      expect(await database.client.item!.findMany()).toEqual([{ id: seededItemId, value: 'seed' }])
      expect(
        (await sql`SELECT id, "itemId" FROM public.children ORDER BY id`.execute(swap)).rows,
      ).toEqual([])
      // The namespace lock was released with reset's transaction, so the same
      // rename now succeeds; the finally block renames it back best-effort.
      await sql`ALTER SCHEMA public RENAME TO public_renamed`.execute(swap)
    } finally {
      context.truncateGate?.release()
      await Promise.allSettled(
        [resetting, renaming].filter((pending): pending is Promise<void> => pending !== undefined),
      )
      const swap = context.swap
      if (swap) {
        await Promise.allSettled([sql`ALTER SCHEMA public_renamed RENAME TO public`.execute(swap)])
      }
      await context.close()
    }
  },
  15_000,
)

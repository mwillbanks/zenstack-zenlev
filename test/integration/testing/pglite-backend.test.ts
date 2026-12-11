import { expect, spyOn, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { citext } from '@electric-sql/pglite/contrib/citext'
import { Kysely, sql, type Dialect, type Driver } from 'kysely'
import type { SchemaDef } from '@zenstackhq/schema'
import type { ZenStackClientLike } from '../../../src/database'
import { isSameRejection, TestBackendSetupError } from '../../../src/testing/backends/errors'
import { openPGlite } from '../../../src/testing/backends/pglite'
import { createZenStackTestSuite } from '../../../src/testing/suite'

const postgresqlSchema = {
  provider: { type: 'postgresql' },
  models: {},
  plugins: {},
} as const satisfies SchemaDef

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
    const objects = [{ title: 'comma, quote" and back\\slash', nested: { enabled: true } }, null]
    const values = await sql<{
      objects: unknown[]
      matrix: number[][]
      json: number[]
      dates: Date[]
    }>`
      SELECT ${objects}::jsonb[] AS objects,
        ${[
          [1, 2],
          [3, 4],
        ]}::integer[] AS matrix,
        ${[1, 2]}::jsonb AS json,
        ${[new Date('2026-12-10T00:00:00.000Z')]}::timestamptz[] AS dates
    `.execute(db)
    expect(values.rows).toEqual([
      {
        objects,
        matrix: [
          [1, 2],
          [3, 4],
        ],
        json: [1, 2],
        dates: [new Date('2026-12-10T00:00:00.000Z')],
      },
    ])
    expect(
      (await sql<{ values: string[] }>`SELECT ${['a', 'b']}::text[] AS values`.execute(db)).rows,
    ).toEqual([{ values: ['a', 'b'] }])
    expect(
      (await sql<{ matched: boolean }>`SELECT ${'a'} = ANY(${['a', 'b']}) AS matched`.execute(db))
        .rows,
    ).toEqual([{ matched: true }])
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
    try {
      await db.destroy()
    } finally {
      await backend.close()
    }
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
    try {
      await db.destroy()
    } finally {
      await backend.close()
    }
  }
})

test('PGlite backend leases serialize independent logical clients', async () => {
  const backend = await openPGlite()
  const requested = deferred()
  const entered = deferred()
  const finish = deferred()
  const events: string[] = []
  let acquisitions = 0
  const dialect = new Proxy(backend.dialect, {
    get(target, member) {
      if (member !== 'createDriver') return Reflect.get(target, member, target)
      return () => {
        const driver = target.createDriver()
        return new Proxy(driver, {
          get(target, member) {
            if (member === 'acquireConnection')
              return async () => {
                const acquisition = target.acquireConnection()
                const isReader = ++acquisitions === 3
                if (isReader) requested.resolve()
                const connection = await acquisition
                if (isReader) events.push('reader acquired')
                return connection
              }
            if (member === 'commitTransaction')
              return async (...args: Parameters<Driver['commitTransaction']>) => {
                await target.commitTransaction(...args)
                events.push('writer committed')
              }
            const value: unknown = Reflect.get(target, member, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      }
    },
  }) satisfies Dialect
  const first = new Kysely({ dialect })
  const second = new Kysely({ dialect })
  let writer: Promise<void> | undefined
  let reader: Promise<unknown> | undefined
  let bodyError: unknown
  let hasBodyError = false
  let cleanupError: unknown
  let hasCleanupError = false
  try {
    await sql.raw('CREATE TABLE record(id integer)').execute(first)
    writer = first.transaction().execute(async (tx) => {
      await sql.raw('INSERT INTO record VALUES (1)').execute(tx)
      entered.resolve()
      await finish.promise
    })
    await Promise.race([entered.promise, writer])
    const result = sql<{ id: number }>`SELECT * FROM record`.execute(second)
    reader = result
    await Promise.race([requested.promise, result])
    expect(events).toEqual([])
    finish.resolve()
    await writer
    expect((await result).rows).toEqual([{ id: 1 }])
    expect(events).toEqual(['writer committed', 'reader acquired'])
    await first.destroy()
    expect((await sql`SELECT * FROM record`.execute(second)).rows).toHaveLength(1)
  } catch (error) {
    hasBodyError = true
    bodyError = error
  } finally {
    finish.resolve()
    await Promise.allSettled([writer, reader])
    const results = await Promise.allSettled([first.destroy(), second.destroy(), backend.close()])
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) {
      hasCleanupError = true
      cleanupError = (failure as PromiseRejectedResult).reason
    }
  }
  if (hasBodyError) throw bodyError
  if (hasCleanupError) throw cleanupError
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
    try {
      await original.destroy()
    } finally {
      await template.close()
    }
  }
  const left = await openPGlite({ extensions: { citext }, snapshot: dump })
  const first = new Kysely({ dialect: left.dialect })
  try {
    const right = await openPGlite({ extensions: { citext }, snapshot: dump })
    const second = new Kysely({ dialect: right.dialect })
    try {
      await sql.raw("UPDATE record SET label='Changed'").execute(first)
      expect((await sql<{ label: string }>`SELECT label FROM record`.execute(second)).rows).toEqual(
        [{ label: 'Original' }],
      )
      expect(
        (await sql`SELECT label FROM record WHERE label='original'`.execute(second)).rows,
      ).toHaveLength(1)
    } finally {
      try {
        await second.destroy()
      } finally {
        await right.close()
      }
    }
  } finally {
    try {
      await first.destroy()
    } finally {
      await left.close()
    }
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

test('PGlite preserves failed initialization and physical cleanup errors', async () => {
  const setup = new Error('extension failed')
  const cleanup = new Error('physical close failed')
  const close = spyOn(PGlite.prototype, 'close').mockRejectedValueOnce(cleanup)
  let database: PGlite | undefined
  try {
    const failure = await openPGlite({
      extensions: {
        broken: {
          setup: (instance: PGlite) => {
            database = instance
            throw setup
          },
        },
      },
    }).catch((error: unknown) => error)
    expect(failure).toMatchObject({ errors: [setup, cleanup], cleanupErrors: [cleanup] })
  } finally {
    close.mockRestore()
    if (database) await Promise.allSettled([database.close()])
  }
})

test('PGlite identical readiness and close failures report readiness once with a distinct cleanup error', async () => {
  const setup = new Error('extension failed')
  let database: PGlite | undefined
  let failure: unknown
  try {
    await openPGlite({
      extensions: {
        broken: {
          setup: (instance: PGlite) => {
            database = instance
            throw setup
          },
        },
      },
    })
  } catch (error) {
    failure = error
  }
  try {
    expect(failure).toBeInstanceOf(TestBackendSetupError)
    const aggregate = failure as TestBackendSetupError
    expect(aggregate.errors).toHaveLength(2)
    expect(aggregate.errors.filter((error) => error === setup)).toHaveLength(1)
    expect(aggregate.errors[0]).toBe(setup)
    const incomplete = aggregate.errors[1]
    expect(incomplete).not.toBe(setup)
    expect((incomplete as Error).message).toMatch(/cleanup could not run before readiness/i)
    expect((incomplete as { cause?: unknown }).cause).toBe(setup)
    expect(aggregate.cleanupErrors).toEqual([incomplete])
    expect(aggregate.cleanupErrors).not.toContain(setup)
    expect(aggregate.message).toMatch(/cleanup could not run before readiness/i)
  } finally {
    if (database) await Promise.allSettled([database.close()])
  }
})

test('suite close racing a failed PGlite open rejects with the distinct incomplete-cleanup error', async () => {
  const setup = new Error('extension failed')
  const entered = deferred()
  const gate = deferred()
  let database: PGlite | undefined
  const client: ZenStackClientLike = {
    $schema: postgresqlSchema,
    $qb: {} as Kysely<unknown>,
    $qbRaw: {} as Kysely<unknown>,
    async $transaction() {
      throw new Error('The lifecycle fixture does not run transactions')
    },
  }
  const suite = await createZenStackTestSuite({
    schema: postgresqlSchema,
    backend: 'pglite',
    bootstrap: { mode: 'schema', zmodel: 'schema.zmodel' },
    extensions: {
      broken: {
        setup: async (instance: PGlite) => {
          database = instance
          entered.resolve()
          await gate.promise
          throw setup
        },
      },
    },
    createClient() {
      return {
        client,
        dispose() {},
      }
    },
  })
  const opened = suite.open()
  const openingFailure = opened.catch((error: unknown) => error)
  let closingFailure: Promise<unknown> | undefined
  try {
    await Promise.race([entered.promise, openingFailure])
    expect(database).toBeDefined()
    const closing = suite.close()
    closingFailure = closing.catch((error: unknown) => error)
    gate.resolve()
    const failure = await openingFailure
    expect(failure).toBeInstanceOf(TestBackendSetupError)
    const aggregate = failure as TestBackendSetupError
    expect(aggregate.errors[0]).toBe(setup)
    expect(aggregate.errors.filter((error) => error === setup)).toHaveLength(1)
    const incomplete = aggregate.errors[1]
    expect(incomplete).not.toBe(setup)
    expect((incomplete as Error).message).toMatch(/cleanup could not run/i)
    expect(aggregate.cleanupErrors).toEqual([incomplete])
    expect(await closingFailure).toBe(incomplete)
    expect(await closingFailure).not.toBe(setup)
  } finally {
    gate.resolve()
    entered.resolve()
    await Promise.allSettled([openingFailure, closingFailure])
    if (database) await Promise.allSettled([database.close()])
  }
})

test('TestBackendSetupError replaces an identical cleanup error with a distinct synthesized error', () => {
  const setup = new Error('setup failed')
  const aggregate = new TestBackendSetupError(setup, setup, 'msg')
  expect(aggregate.errors[0]).toBe(setup)
  expect(aggregate.errors.filter((error) => error === setup)).toHaveLength(1)
  expect(aggregate.errors[1]).not.toBe(setup)
  expect((aggregate.errors[1] as Error).message).toBe(
    'Backend cleanup could not run after setup failure',
  )
  expect((aggregate.errors[1] as { cause?: unknown }).cause).toBe(setup)
  expect(aggregate.cleanupErrors).toEqual([aggregate.errors[1]])
  expect(aggregate.cleanupErrors[0]).not.toBe(setup)

  const withList = new TestBackendSetupError(setup, setup, 'msg', [setup])
  expect(withList.errors.filter((error) => error === setup)).toHaveLength(1)
  expect(withList.errors[1]).not.toBe(setup)
  expect((withList.errors[1] as { cause?: unknown }).cause).toBe(setup)
  expect(withList.cleanupErrors).toEqual([withList.errors[1]])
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

function within<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

test('PGlite runs every extension close hook and surfaces a throwing hook from backend close', async () => {
  const events: string[] = []
  const hookError = new Error('first close throws')
  const backend = await openPGlite({
    extensions: {
      a: {
        name: 'a',
        setup: async () => ({
          close: async () => {
            events.push('a close')
            throw hookError
          },
        }),
      },
      b: {
        name: 'b',
        setup: async () => ({
          close: async () => {
            events.push('b close')
          },
        }),
      },
    },
  })
  const closing = backend.close()
  expect(backend.close()).toBe(closing)
  await expect(closing).rejects.toBe(hookError)
  expect(events).toEqual(['a close', 'b close'])
})

test('PGlite aggregates multiple extension close hook errors', async () => {
  const first = new Error('first close')
  const second = new Error('second close')
  const backend = await openPGlite({
    extensions: {
      a: {
        name: 'a',
        setup: async () => ({
          close: async () => {
            throw first
          },
        }),
      },
      b: {
        name: 'b',
        setup: async () => ({
          close: async () => {
            throw second
          },
        }),
      },
    },
  })
  const failure = await backend.close().catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).errors).toEqual([first, second])
})

test('PGlite runs tracked extension closers once when a later extension fails to initialize', async () => {
  const events: string[] = []
  const setup = new Error('extension failed')
  let database: PGlite | undefined
  let failure: unknown
  try {
    await openPGlite({
      extensions: {
        a: {
          name: 'a',
          setup: async (instance: PGlite) => {
            database = instance
            return {
              close: async () => {
                events.push('a close')
              },
            }
          },
        },
        broken: {
          name: 'broken',
          setup: async () => {
            throw setup
          },
        },
      },
    })
  } catch (error) {
    failure = error
  }
  try {
    expect(events).toEqual(['a close'])
    expect(failure).toBeInstanceOf(TestBackendSetupError)
    const aggregate = failure as TestBackendSetupError
    expect(aggregate.errors[0]).toBe(setup)
    const incomplete = aggregate.errors[1]
    expect((incomplete as Error).message).toMatch(/cleanup could not run before readiness/i)
    expect(aggregate.cleanupErrors).toEqual([incomplete])
  } finally {
    if (database) await Promise.allSettled([database.close()])
    expect(events).toEqual(['a close'])
  }
})

test('PGlite reports a throwing tracked extension closer during pre-ready cleanup', async () => {
  const hookError = new Error('a close throws')
  const setup = new Error('extension failed')
  let database: PGlite | undefined
  const failure = await openPGlite({
    extensions: {
      a: {
        name: 'a',
        setup: async (instance: PGlite) => {
          database = instance
          return {
            close: async () => {
              throw hookError
            },
          }
        },
      },
      broken: {
        name: 'broken',
        setup: async () => {
          throw setup
        },
      },
    },
  }).catch((error: unknown) => error)
  try {
    expect(failure).toBeInstanceOf(TestBackendSetupError)
    const aggregate = failure as TestBackendSetupError
    expect(aggregate.errors[0]).toBe(setup)
    expect(aggregate.errors.filter((error) => error === hookError)).toHaveLength(1)
    expect(aggregate.cleanupErrors).toContain(hookError)
    expect(aggregate.cleanupErrors.filter((error) => error === setup)).toHaveLength(0)
  } finally {
    if (database) await Promise.allSettled([database.close()])
  }
})

// PGlite blocks the JS thread inside pg_sleep, so an abort timer cannot fire
// while a real sleep runs; gate the query at the driver instead so the abort
// handler races a genuinely in-flight query.
test('PGlite cancel-query abort does not deadlock the lease queue', async () => {
  const backend = await openPGlite()
  const gate = deferred()
  const entered = deferred()
  const dialect = new Proxy(backend.dialect, {
    get(target, member) {
      if (member !== 'createDriver') return Reflect.get(target, member, target)
      return () => {
        const driver = target.createDriver()
        return new Proxy(driver, {
          get(driverTarget, driverMember) {
            if (driverMember === 'acquireConnection')
              return async (...args: Parameters<Driver['acquireConnection']>) => {
                const connection = await driverTarget.acquireConnection(...args)
                return new Proxy(connection, {
                  get(connectionTarget, connectionMember) {
                    if (connectionMember === 'executeQuery')
                      return async (...queryArgs: Parameters<typeof connection.executeQuery>) => {
                        const [compiled] = queryArgs
                        if (compiled.sql.includes('pg_sleep')) {
                          entered.resolve()
                          await gate.promise
                        }
                        return connectionTarget.executeQuery(...queryArgs)
                      }
                    const value: unknown = Reflect.get(
                      connectionTarget,
                      connectionMember,
                      connectionTarget,
                    )
                    return typeof value === 'function' ? value.bind(connectionTarget) : value
                  },
                })
              }
            const value: unknown = Reflect.get(driverTarget, driverMember, driverTarget)
            return typeof value === 'function' ? value.bind(driverTarget) : value
          },
        })
      }
    },
  }) satisfies Dialect
  const db = new Kysely({ dialect })
  const reason = new DOMException('aborted', 'AbortError')
  const controller = new AbortController()
  const slow = sql
    .raw('SELECT pg_sleep(0) AS x')
    .execute(db, { signal: controller.signal, inflightQueryAbortStrategy: 'cancel query' })
  const slowOutcome = slow.catch((error: unknown) => error)
  try {
    await within(Promise.race([entered.promise, slowOutcome]))
    controller.abort(reason)
    expect(await within(slowOutcome)).toBe(reason)
    gate.resolve()
    expect((await within(sql<{ v: number }>`SELECT 2 AS v`.execute(db))).rows).toEqual([{ v: 2 }])
  } finally {
    gate.resolve()
    controller.abort(reason)
    await within(Promise.allSettled([slowOutcome, db.destroy(), backend.close()]), 3000).catch(
      () => {},
    )
  }
})

test('PGlite serializes bigint values inside plain objects bound as JSON', async () => {
  const backend = await openPGlite()
  const db = new Kysely({ dialect: backend.dialect })
  try {
    expect(
      (await sql<{ v: unknown }>`SELECT ${{ n: 1n, list: [2n] }}::jsonb AS v`.execute(db)).rows,
    ).toEqual([{ v: { n: '1', list: ['2'] } }])
    expect((await sql<{ v: unknown }>`SELECT ${{ n: 1 }}::jsonb AS v`.execute(db)).rows).toEqual([
      { v: { n: 1 } },
    ])
    expect(
      (await sql<{ v: string }>`SELECT ${{ title: 'x' }}::text AS v`.execute(db)).rows,
    ).toEqual([{ v: '{"title":"x"}' }])
    const when = new Date('2026-12-10T00:00:00.000Z')
    expect((await sql<{ v: unknown }>`SELECT ${{ when }}::jsonb AS v`.execute(db)).rows).toEqual([
      { v: { when: when.toISOString() } },
    ])
  } finally {
    try {
      await db.destroy()
    } finally {
      await backend.close()
    }
  }
})

test('PGlite reports a NaN extension failure exactly once with a distinct cleanup error', async () => {
  let database: PGlite | undefined
  const failure = await openPGlite({
    extensions: {
      broken: {
        setup: (instance: PGlite) => {
          database = instance
          throw NaN
        },
      },
    },
  }).catch((error: unknown) => error)
  try {
    expect(failure).toBeInstanceOf(TestBackendSetupError)
    const aggregate = failure as TestBackendSetupError
    expect(aggregate.errors.filter((error) => Number.isNaN(error))).toHaveLength(1)
    expect(Number.isNaN(aggregate.errors[0])).toBe(true)
    const incomplete = aggregate.errors[1]
    expect(Number.isNaN(incomplete)).toBe(false)
    expect((incomplete as Error).message).toMatch(/cleanup could not run before readiness/i)
    expect(aggregate.cleanupErrors).toEqual([incomplete])
    expect(aggregate.cleanupErrors.filter((error) => Number.isNaN(error))).toHaveLength(0)
  } finally {
    if (database) await Promise.allSettled([database.close()])
  }
})

test('TestBackendSetupError dedupes a NaN setup rejection', () => {
  expect(isSameRejection(NaN, NaN)).toBe(true)
  expect(isSameRejection(NaN, 1)).toBe(false)
  const aggregate = new TestBackendSetupError(NaN, NaN, 'msg')
  expect(aggregate.errors.filter((error) => Number.isNaN(error))).toHaveLength(1)
  expect(Number.isNaN(aggregate.errors[0])).toBe(true)
  expect(aggregate.errors[1]).not.toBe(NaN)
  expect(Number.isNaN((aggregate.errors[1] as { cause?: unknown }).cause)).toBe(true)
  expect(aggregate.cleanupErrors).toEqual([aggregate.errors[1]])
})

test('PGlite passes through extensions without a setup function and fails initialization', async () => {
  const failure = await openPGlite({ extensions: { broken: {} } }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(TestBackendSetupError)
  const aggregate = failure as TestBackendSetupError
  expect(aggregate.errors[0]).toBeInstanceOf(Error)
  expect((aggregate.errors[0] as Error).message).toMatch(/setup/)
  expect(aggregate.message).toMatch(/PGlite initialization failed/)
})

test('PGlite reports pre-ready hook errors when physical close succeeds', async () => {
  const hookError = new Error('a close throws')
  const setupError = new Error('extension failed')
  let database: PGlite | undefined
  const close = spyOn(PGlite.prototype, 'close').mockResolvedValueOnce(undefined)
  try {
    const failure = await openPGlite({
      extensions: {
        a: {
          name: 'a',
          setup: async (instance: PGlite) => {
            database = instance
            return {
              close: async () => {
                throw hookError
              },
            }
          },
        },
        broken: {
          name: 'broken',
          setup: async () => {
            throw setupError
          },
        },
      },
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(TestBackendSetupError)
    const aggregate = failure as TestBackendSetupError
    expect(aggregate.errors[0]).toBe(setupError)
    expect(aggregate.cleanupErrors).toEqual([hookError])
  } finally {
    close.mockRestore()
    if (database) await Promise.allSettled([database.close()])
  }
})

test('PGlite plain initialization error when physical close succeeds without hook errors', async () => {
  const setupError = new Error('extension failed')
  let database: PGlite | undefined
  const close = spyOn(PGlite.prototype, 'close').mockResolvedValueOnce(undefined)
  try {
    const failure = await openPGlite({
      extensions: {
        broken: {
          setup: (instance: PGlite) => {
            database = instance
            throw setupError
          },
        },
      },
    }).catch((error: unknown) => error)
    expect(failure).not.toBeInstanceOf(TestBackendSetupError)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('PGlite backend initialization failed')
    expect((failure as { cause?: unknown }).cause).toBe(setupError)
  } finally {
    close.mockRestore()
    if (database) await Promise.allSettled([database.close()])
  }
})

test('PGlite acquire queued behind a lease rejects when backend starts closing', async () => {
  const backend = await openPGlite()
  const finish = deferred()
  const entered = deferred()
  const requested = deferred()
  let acquisitions = 0
  let gated = false
  const dialect = new Proxy(backend.dialect, {
    get(target, member) {
      if (member !== 'createDriver') return Reflect.get(target, member, target)
      return () => {
        const driver = target.createDriver()
        return new Proxy(driver, {
          get(driverTarget, driverMember) {
            if (driverMember === 'acquireConnection')
              return async (...args: Parameters<Driver['acquireConnection']>) => {
                const acquisition = driverTarget.acquireConnection(...args)
                if (++acquisitions === 2) requested.resolve()
                const connection = await acquisition
                return new Proxy(connection, {
                  get(connectionTarget, connectionMember) {
                    if (connectionMember === 'executeQuery')
                      return async (...queryArgs: Parameters<typeof connection.executeQuery>) => {
                        const [compiled] = queryArgs
                        if (compiled.sql.includes('gated_marker') && !gated) {
                          gated = true
                          entered.resolve()
                          await finish.promise
                        }
                        return connectionTarget.executeQuery(...queryArgs)
                      }
                    const value: unknown = Reflect.get(
                      connectionTarget,
                      connectionMember,
                      connectionTarget,
                    )
                    return typeof value === 'function' ? value.bind(connectionTarget) : value
                  },
                })
              }
            const value: unknown = Reflect.get(driverTarget, driverMember, driverTarget)
            return typeof value === 'function' ? value.bind(driverTarget) : value
          },
        })
      }
    },
  }) satisfies Dialect
  const db = new Kysely({ dialect })
  const pending: Array<Promise<unknown>> = []
  let bodyError: unknown
  let hasBodyError = false
  let cleanupError: unknown
  let hasCleanupError = false
  try {
    const first = sql.raw('SELECT 1 AS v /* gated_marker */').execute(db)
    pending.push(first)
    await Promise.race([entered.promise, first])
    const second = sql<{ v: number }>`SELECT 2 AS v`.execute(db)
    pending.push(second)
    void second.catch(() => {})
    await Promise.race([requested.promise, second])
    const closing = backend.close()
    finish.resolve()
    expect((await first).rows).toEqual([{ v: 1 }])
    await expect(second).rejects.toThrow('PGlite backend is closing')
    await closing
  } catch (error) {
    hasBodyError = true
    bodyError = error
  } finally {
    finish.resolve()
    await Promise.allSettled(pending)
    const results = await Promise.allSettled([db.destroy(), backend.close()])
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) {
      hasCleanupError = true
      cleanupError = (failure as PromiseRejectedResult).reason
    }
  }
  if (hasBodyError) throw bodyError
  if (hasCleanupError) throw cleanupError
})

// Gate after delegating to the real connection so its queryId is set when the
// abort fires; Kysely then runs the cancel-query control client for real.
test('PGlite cancel-query abort during a real query exercises the control client without deadlock', async () => {
  const backend = await openPGlite()
  const gate = deferred()
  const entered = deferred()
  let gated = false
  const dialect = new Proxy(backend.dialect, {
    get(target, member) {
      if (member !== 'createDriver') return Reflect.get(target, member, target)
      return () => {
        const driver = target.createDriver()
        return new Proxy(driver, {
          get(driverTarget, driverMember) {
            if (driverMember === 'acquireConnection')
              return async (...args: Parameters<Driver['acquireConnection']>) => {
                const connection = await driverTarget.acquireConnection(...args)
                return new Proxy(connection, {
                  get(connectionTarget, connectionMember) {
                    if (connectionMember === 'executeQuery')
                      return async (...queryArgs: Parameters<typeof connection.executeQuery>) => {
                        const [compiled] = queryArgs
                        if (compiled.sql.includes('pg_sleep') && !gated) {
                          gated = true
                          const query = connectionTarget.executeQuery(...queryArgs)
                          entered.resolve()
                          await gate.promise
                          return query
                        }
                        return connectionTarget.executeQuery(...queryArgs)
                      }
                    const value: unknown = Reflect.get(
                      connectionTarget,
                      connectionMember,
                      connectionTarget,
                    )
                    return typeof value === 'function' ? value.bind(connectionTarget) : value
                  },
                })
              }
            const value: unknown = Reflect.get(driverTarget, driverMember, driverTarget)
            return typeof value === 'function' ? value.bind(driverTarget) : value
          },
        })
      }
    },
  }) satisfies Dialect
  const db = new Kysely({ dialect })
  const reason = new DOMException('aborted', 'AbortError')
  const controller = new AbortController()
  const slow = sql
    .raw('SELECT pg_sleep(0.5) AS x')
    .execute(db, { signal: controller.signal, inflightQueryAbortStrategy: 'cancel query' })
  const slowOutcome = slow.catch((error: unknown) => error)
  try {
    await within(Promise.race([entered.promise, slowOutcome]))
    controller.abort(reason)
    expect(await within(slowOutcome)).toBe(reason)
    gate.resolve()
    expect((await within(sql<{ v: number }>`SELECT 2 AS v`.execute(db))).rows).toEqual([{ v: 2 }])
  } finally {
    gate.resolve()
    controller.abort(reason)
    await within(Promise.allSettled([slowOutcome, db.destroy(), backend.close()]), 3000).catch(
      () => {},
    )
  }
}, 15000)

test('PGlite backend close rejects with the physical close error', async () => {
  const physicalError = new Error('physical close failed')
  let database: PGlite | undefined
  const backend = await openPGlite({
    extensions: {
      a: {
        name: 'a',
        setup: async (instance: PGlite) => {
          database = instance
          return { close: async () => {} }
        },
      },
    },
  })
  const close = spyOn(PGlite.prototype, 'close').mockRejectedValueOnce(physicalError)
  try {
    await expect(backend.close()).rejects.toBe(physicalError)
  } finally {
    close.mockRestore()
    if (database) await Promise.allSettled([database.close()])
  }
})

import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { Kysely, MysqlDialect, PostgresDialect, sql } from 'kysely'
import { createPool } from 'mysql2'
import { Pool } from 'pg'
import { openMysql } from '../../../src/testing/backends/mysql'
import { openPostgres } from '../../../src/testing/backends/postgresql'
import {
  openNative,
  type NativeBackend,
  type ProvisionedDatabase,
} from '../../../src/testing/backends/native'
import { createBunSqliteDialect } from '../../fixtures/sqlite'
import { createNativeProvisioner } from '../../fixtures/native'

const postgresUrl = process.env.ZENLEV_TEST_POSTGRES_URL
const mysqlUrl = process.env.ZENLEV_TEST_MYSQL_URL

async function fixture(kind: 'postgresql' | 'mysql', nonempty = false) {
  const input = kind === 'postgresql' ? postgresUrl! : mysqlUrl!
  const provisioner = createNativeProvisioner(kind, input, {
    prefix: 'zenlev_native_',
    postgresOptions: '-c search_path=public,pg_catalog',
  })
  try {
    const provisioned = await provisioner.provision()
    const record = provisioner.targets[0]!
    const target: ProvisionedDatabase & { databaseName: string } = {
      dialect: provisioned.dialect,
      databaseName: provisioned.databaseName,
      release: provisioned.release,
      disposeTarget: provisioned.disposeTarget,
    }
    const probe = new Kysely({ dialect: provisioned.dialect })
    if (nonempty) {
      await sql`CREATE TABLE sentinel (id INTEGER PRIMARY KEY)`.execute(probe)
      await sql`INSERT INTO sentinel VALUES (7)`.execute(probe)
    }
    return {
      target,
      probe,
      counts: () => ({ released: record.releaseCount, disposed: record.disposeCount }),
      async cleanup() {
        await provisioner.close()
      },
    }
  } catch (error) {
    // Provisioning failed after CREATE DATABASE: release the pool if one was
    // created, drop the database, and destroy the admin connection.
    await Promise.allSettled([provisioner.close()])
    throw error
  }
}

for (const kind of ['postgresql', 'mysql'] as const) {
  const enabled = kind === 'postgresql' ? Boolean(postgresUrl) : Boolean(mysqlUrl)
  test.skipIf(!enabled)(kind + ' accepts a fresh target and owns cleanup once', async () => {
    const current = await fixture(kind)
    let backend: NativeBackend | undefined
    try {
      const open = kind === 'postgresql' ? openPostgres : openMysql
      backend = await open(async () => current.target)
      const first = new Kysely({ dialect: backend.dialect })
      await sql`CREATE TABLE owned (id INTEGER PRIMARY KEY)`.execute(first)
      await first.destroy()
      const second = new Kysely({ dialect: backend.dialect })
      await sql`INSERT INTO owned VALUES (4)`.execute(second)
      expect((await sql<{ id: number }>`SELECT id FROM owned`.execute(second)).rows).toEqual([
        { id: 4 },
      ])
      await second.destroy()
      await Promise.all([backend.close(), backend.close()])
      expect(current.counts()).toEqual({ released: 1, disposed: 1 })
    } finally {
      try {
        await backend?.close()
      } finally {
        await current.cleanup()
      }
    }
  })
  test.skipIf(!enabled)(kind + ' rejects a nonempty target without disposing it', async () => {
    const current = await fixture(kind, true)
    try {
      const open = kind === 'postgresql' ? openPostgres : openMysql
      await expect(open(async () => current.target)).rejects.toThrow('not empty')
      expect(current.counts()).toEqual({ released: 1, disposed: 0 })
      // Reacquire separately: the rejected backend must leave the database and data intact.
      const url = new URL(kind === 'postgresql' ? postgresUrl! : mysqlUrl!)
      url.pathname = '/' + current.target.databaseName
      const db =
        kind === 'postgresql'
          ? new Kysely({
              dialect: new PostgresDialect({ pool: new Pool({ connectionString: url.href }) }),
            })
          : new Kysely({ dialect: new MysqlDialect({ pool: createPool({ uri: url.href }) }) })
      try {
        expect((await sql<{ id: number }>`SELECT id FROM sentinel`.execute(db)).rows).toEqual([
          { id: 7 },
        ])
      } finally {
        await db.destroy()
      }
    } finally {
      await current.cleanup()
    }
  })
}

test('native cleanup preserves release and disposal errors and runs once', async () => {
  const raw = new Database(':memory:')
  const releaseError = new Error('release')
  const disposeError = new Error('dispose')
  let released = 0
  let disposed = 0
  const backend = await openNative(
    async () => ({
      dialect: createBunSqliteDialect(raw),
      async release() {
        released += 1
        raw.close()
        throw releaseError
      },
      async disposeTarget() {
        disposed += 1
        throw disposeError
      },
    }),
    async () => {},
  )
  const closing = backend.close()
  expect(backend.close()).toBe(closing)
  await expect(closing).rejects.toMatchObject({ errors: [releaseError, disposeError] })
  expect({ released, disposed }).toEqual({ released: 1, disposed: 1 })
})

test('native preflight preserves its error and never disposes an unaccepted target', async () => {
  const raw = new Database(':memory:')
  const preflightError = new Error('preflight')
  const releaseError = new Error('release')
  let disposed = false
  await expect(
    openNative(
      async () => ({
        dialect: createBunSqliteDialect(raw),
        async release() {
          raw.close()
          throw releaseError
        },
        async disposeTarget() {
          disposed = true
        },
      }),
      async () => {
        throw preflightError
      },
    ),
  ).rejects.toMatchObject({
    errors: [preflightError, releaseError],
    cleanupErrors: [releaseError],
  })
  expect(disposed).toBe(false)
})

test.skipIf(!postgresUrl)('PostgreSQL rejects a standalone routine without a table', async () => {
  const current = await fixture('postgresql')
  try {
    await sql`CREATE FUNCTION public.fixture_value() RETURNS integer LANGUAGE sql AS 'SELECT 7'`.execute(
      current.probe,
    )
    await expect(openPostgres(async () => current.target)).rejects.toThrow(
      'routine public.fixture_value',
    )
    expect(current.counts()).toEqual({ released: 1, disposed: 0 })
  } finally {
    await current.cleanup()
  }
})

for (const { kind, setup, expected } of [
  {
    kind: 'event trigger',
    setup:
      "CREATE FUNCTION pg_catalog.zenlev_event() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END'; ALTER EXTENSION plpgsql ADD FUNCTION pg_catalog.zenlev_event(); CREATE EVENT TRIGGER fixture_event ON ddl_command_start EXECUTE FUNCTION pg_catalog.zenlev_event()",
    expected: 'event trigger fixture_event',
  },
  {
    kind: 'collation',
    setup: 'CREATE COLLATION public.fixture_collation FROM "C"',
    expected: 'collation public.fixture_collation',
  },
  {
    kind: 'operator',
    setup: 'CREATE OPERATOR public.=== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = int4eq)',
    expected: 'operator public.===',
  },
  {
    kind: 'cast',
    setup: 'CREATE CAST (integer AS text) WITH INOUT',
    expected: 'cast integer to text',
  },
  {
    kind: 'conversion',
    setup:
      "CREATE CONVERSION public.fixture_conversion FOR 'UTF8' TO 'LATIN1' FROM utf8_to_iso8859_1",
    expected: 'conversion public.fixture_conversion',
  },
  {
    kind: 'text search configuration',
    setup: 'CREATE TEXT SEARCH CONFIGURATION public.fixture_search (COPY = pg_catalog.simple)',
    expected: 'text search configuration public.fixture_search',
  },
  {
    kind: 'text search dictionary',
    setup: 'CREATE TEXT SEARCH DICTIONARY public.fixture_dictionary (TEMPLATE = pg_catalog.simple)',
    expected: 'text search dictionary public.fixture_dictionary',
  },
  {
    kind: 'text search template',
    setup: 'CREATE TEXT SEARCH TEMPLATE public.fixture_template (LEXIZE = dsimple_lexize)',
    expected: 'text search template public.fixture_template',
  },
  {
    kind: 'text search parser',
    setup:
      'CREATE TEXT SEARCH PARSER public.fixture_parser (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype)',
    expected: 'text search parser public.fixture_parser',
  },
  {
    kind: 'operator family',
    setup: 'CREATE OPERATOR FAMILY public.fixture_family USING btree',
    expected: 'operator family public.fixture_family',
  },
  {
    kind: 'operator class',
    setup:
      'CREATE OPERATOR CLASS public.fixture_class FOR TYPE integer USING btree AS OPERATOR 1 < (integer, integer), FUNCTION 1 btint4cmp(integer, integer)',
    expected: 'operator class public.fixture_class',
  },
  {
    kind: 'language',
    setup:
      'CREATE LANGUAGE fixture_language HANDLER plpgsql_call_handler INLINE plpgsql_inline_handler VALIDATOR plpgsql_validator',
    expected: 'language fixture_language',
  },
  {
    kind: 'access method',
    setup: 'CREATE ACCESS METHOD fixture_am TYPE TABLE HANDLER heap_tableam_handler',
    expected: 'access method fixture_am',
  },
  {
    kind: 'default privileges',
    setup: 'ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO PUBLIC',
    expected: 'default privileges for ',
  },
  {
    kind: 'independent index on an extension table',
    setup: `CREATE TABLE public.extension_fixture (id integer PRIMARY KEY, label text);
      ALTER EXTENSION plpgsql ADD TABLE public.extension_fixture;
      CREATE INDEX fixture_extra_index ON public.extension_fixture (label)`,
    expected: 'relation public.fixture_extra_index',
  },
  {
    kind: 'catalog-name collision',
    setup: 'CREATE TABLE public.pg_operator (id integer)',
    expected: 'relation public.pg_operator',
  },
  {
    kind: 'custom routine in a system namespace',
    setup:
      "CREATE FUNCTION pg_catalog.fixture_routine() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
    expected: 'routine pg_catalog.fixture_routine',
  },
  {
    kind: 'user mapping',
    setup:
      'CREATE EXTENSION postgres_fdw; CREATE SERVER fixture_server FOREIGN DATA WRAPPER postgres_fdw; ALTER EXTENSION postgres_fdw ADD SERVER fixture_server; CREATE USER MAPPING FOR PUBLIC SERVER fixture_server',
    expected: 'user mapping for public',
  },
  { kind: 'large object', setup: 'SELECT lo_create(10)', expected: 'large object 10' },
  {
    kind: 'foreign data wrapper',
    setup: 'CREATE FOREIGN DATA WRAPPER fixture_fdw',
    expected: 'foreign data wrapper fixture_fdw',
  },
  {
    kind: 'foreign server',
    setup:
      'CREATE EXTENSION postgres_fdw; CREATE SERVER fixture_server FOREIGN DATA WRAPPER postgres_fdw',
    expected: 'foreign server fixture_server',
  },
  {
    kind: 'publication',
    setup: 'CREATE PUBLICATION fixture_publication',
    expected: 'publication fixture_publication',
  },
]) {
  test.skipIf(!postgresUrl)(`PostgreSQL rejects a database-scoped ${kind}`, async () => {
    const current = await fixture('postgresql')
    try {
      await sql.raw(setup).execute(current.probe)
      await expect(openPostgres(async () => current.target)).rejects.toThrow(expected)
      expect(current.counts()).toEqual({ released: 1, disposed: 0 })
    } finally {
      await current.cleanup()
    }
  })
}

test.skipIf(!postgresUrl)(
  'PostgreSQL preflight accepts extension-owned catalog objects',
  async () => {
    const current = await fixture('postgresql')
    let backend: NativeBackend | undefined
    try {
      await sql`CREATE EXTENSION citext`.execute(current.probe)
      await sql`
        CREATE TABLE public.extension_fixture (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text);
        ALTER EXTENSION plpgsql ADD TABLE public.extension_fixture;
      `.execute(current.probe)
      backend = await openPostgres(async () => current.target)
      await backend.close()
      expect(current.counts()).toEqual({ released: 1, disposed: 1 })
    } finally {
      try {
        await backend?.close()
      } finally {
        await current.cleanup()
      }
    }
  },
)

test.skipIf(!postgresUrl)('PostgreSQL preflight supports an ordinary database owner', async () => {
  const current = await fixture('postgresql')
  const role = 'zenlev_owner_' + randomUUID().replaceAll('-', '')
  const admin = new Kysely({
    dialect: new PostgresDialect({ pool: new Pool({ connectionString: postgresUrl! }) }),
  })
  let backend: NativeBackend | undefined
  let roleCreated = false
  try {
    await sql`CREATE ROLE ${sql.id(role)} LOGIN PASSWORD 'zenlev_owned_test'`.execute(admin)
    roleCreated = true
    await sql`ALTER DATABASE ${sql.id(current.target.databaseName)} OWNER TO ${sql.id(role)}`.execute(
      admin,
    )
    const url = new URL(postgresUrl!)
    url.pathname = '/' + current.target.databaseName
    url.username = role
    url.password = 'zenlev_owned_test'
    const pool = new Pool({ connectionString: url.href })
    backend = await openPostgres(async () => ({
      dialect: new PostgresDialect({ pool }),
      release: () => pool.end(),
      disposeTarget: () => current.target.disposeTarget(),
    }))
    const db = new Kysely({ dialect: backend.dialect })
    expect(
      (
        await sql<{
          superuser: boolean
        }>`SELECT rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`.execute(db)
      ).rows,
    ).toEqual([{ superuser: false }])
    await db.destroy()
  } finally {
    try {
      await backend?.close()
    } finally {
      try {
        await current.cleanup()
      } finally {
        try {
          if (roleCreated) await sql`DROP ROLE ${sql.id(role)}`.execute(admin)
        } finally {
          await admin.destroy()
        }
      }
    }
  }
})

test('native close drains a held lease and prevents a later acquisition', async () => {
  const raw = new Database(':memory:')
  let releaseEntered!: () => void
  let continueLease!: () => void
  const entered = new Promise<void>((resolve) => {
    releaseEntered = resolve
  })
  const gate = new Promise<void>((resolve) => {
    continueLease = resolve
  })
  let disposed = false
  const backend = await openNative(
    async () => ({
      dialect: createBunSqliteDialect(raw),
      async release() {
        raw.close()
      },
      async disposeTarget() {
        disposed = true
      },
    }),
    async () => {},
  )
  const db = new Kysely({ dialect: backend.dialect })
  const operation = db.connection().execute(async (connection) => {
    await sql`SELECT 1`.execute(connection)
    releaseEntered()
    await gate
  })
  let bodyError: unknown
  let hasBodyError = false
  let cleanupError: unknown
  let hasCleanupError = false
  try {
    await Promise.race([entered, operation])
    const closing = backend.close()
    // Flush pending microtasks/timers so a premature dispose would be visible.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(disposed).toBe(false)
    continueLease()
    await operation
    await closing
    expect(disposed).toBe(true)
    await expect(sql`SELECT 1`.execute(db)).rejects.toThrow('closing')
  } catch (error) {
    hasBodyError = true
    bodyError = error
  } finally {
    continueLease()
    const results = await Promise.allSettled([operation, backend.close(), db.destroy()])
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) {
      hasCleanupError = true
      cleanupError = (failure as PromiseRejectedResult).reason
    }
  }
  if (hasBodyError) throw bodyError
  if (hasCleanupError) throw cleanupError
})

async function stubNative() {
  const raw = new Database(':memory:')
  let disposed = false
  let releases = 0
  const backend = await openNative(
    async () => ({
      dialect: createBunSqliteDialect(raw),
      async release() {
        releases += 1
        raw.close()
      },
      async disposeTarget() {
        disposed = true
      },
    }),
    async () => {},
  )
  return { backend, state: () => ({ disposed, releases }) }
}

test('native concurrent close calls drain only after the held lease ends', async () => {
  const { backend, state } = await stubNative()
  const db = new Kysely({ dialect: backend.dialect })
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const operation = db.connection().execute(async (connection) => {
    await sql`SELECT 1`.execute(connection)
    entered.resolve()
    await gate.promise
  })
  let bodyError: unknown
  let hasBodyError = false
  let cleanupError: unknown
  let hasCleanupError = false
  try {
    await Promise.race([entered.promise, operation])
    const first = backend.close()
    const second = backend.close()
    expect(second).toBe(first)
    let settled = 0
    void Promise.allSettled([first, second]).then(() => {
      settled += 1
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state().disposed).toBe(false)
    expect(settled).toBe(0)
    gate.resolve()
    await Promise.all([operation, first, second])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(1)
    expect(state()).toEqual({ disposed: true, releases: 1 })
  } catch (error) {
    hasBodyError = true
    bodyError = error
  } finally {
    gate.resolve()
    const results = await Promise.allSettled([operation, backend.close(), db.destroy()])
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) {
      hasCleanupError = true
      cleanupError = (failure as PromiseRejectedResult).reason
    }
  }
  if (hasBodyError) throw bodyError
  if (hasCleanupError) throw cleanupError
})

test('native double releaseConnection does not consume a later lease', async () => {
  const { backend, state } = await stubNative()
  const driver = backend.dialect.createDriver()
  let second: Awaited<ReturnType<typeof driver.acquireConnection>> | undefined
  let bodyError: unknown
  let hasBodyError = false
  let cleanupError: unknown
  let hasCleanupError = false
  try {
    const first = await driver.acquireConnection()
    await driver.releaseConnection(first)
    // Releasing the same connection again must be a no-op, not a lease decrement.
    await driver.releaseConnection(first)
    second = await driver.acquireConnection()
    const closing = backend.close()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state().disposed).toBe(false)
    await driver.releaseConnection(second)
    await closing
    expect(state().disposed).toBe(true)
    expect(state().releases).toBe(1)
  } catch (error) {
    hasBodyError = true
    bodyError = error
  } finally {
    const results = await Promise.allSettled([
      ...(second ? [driver.releaseConnection(second)] : []),
      backend.close(),
    ])
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) {
      hasCleanupError = true
      cleanupError = (failure as PromiseRejectedResult).reason
    }
  }
  if (hasBodyError) throw bodyError
  if (hasCleanupError) throw cleanupError
})

test('native concurrent leases sharing one connection drain only after both releases', async () => {
  const { backend, state } = await stubNative()
  const driver = backend.dialect.createDriver()
  let first: Awaited<ReturnType<typeof driver.acquireConnection>> | undefined
  let second: Awaited<ReturnType<typeof driver.acquireConnection>> | undefined
  let bodyError: unknown
  let hasBodyError = false
  let cleanupError: unknown
  let hasCleanupError = false
  try {
    first = await driver.acquireConnection()
    second = await driver.acquireConnection()
    // The sqlite stub dialect returns one singleton connection object.
    expect(second).toBe(first)
    const closing = backend.close()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state().disposed).toBe(false)
    await driver.releaseConnection(first)
    await new Promise((resolve) => setTimeout(resolve, 0))
    // One lease remains for the shared connection.
    expect(state().disposed).toBe(false)
    await driver.releaseConnection(second)
    await closing
    expect(state()).toEqual({ disposed: true, releases: 1 })
  } catch (error) {
    hasBodyError = true
    bodyError = error
  } finally {
    const releases = await Promise.allSettled([
      ...(first ? [driver.releaseConnection(first)] : []),
      ...(second ? [driver.releaseConnection(second)] : []),
    ])
    const results = await Promise.allSettled([backend.close()])
    const failure =
      releases.find((result) => result.status === 'rejected') ??
      results.find((result) => result.status === 'rejected')
    if (failure) {
      hasCleanupError = true
      cleanupError = (failure as PromiseRejectedResult).reason
    }
  }
  if (hasBodyError) throw bodyError
  if (hasCleanupError) throw cleanupError
})

test('native provisioner concurrent close calls share one cleanup', async () => {
  // No provisioned targets: close only destroys the never-connected admin
  // Kysely, so this runs without a database server.
  const provisioner = createNativeProvisioner(
    'postgresql',
    'postgres://user:password@127.0.0.1:1/zenlev_unused',
  )
  const first = provisioner.close()
  const second = provisioner.close()
  expect(second).toBe(first)
  await Promise.all([first, second])
  expect(provisioner.close()).toBe(first)
})

for (const method of ['createDriver', 'createAdapter'] as const) {
  test(`native ${method} failure releases an unaccepted target`, async () => {
    const raw = new Database(':memory:')
    const failure = new Error(method)
    const dialect = new Proxy(createBunSqliteDialect(raw), {
      get(target, key) {
        if (key === method)
          return () => {
            throw failure
          }
        const value = Reflect.get(target, key, target) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    let released = 0
    let disposed = 0
    await expect(
      openNative(
        async () => ({
          dialect,
          async release() {
            released += 1
            raw.close()
          },
          async disposeTarget() {
            disposed += 1
          },
        }),
        async () => {},
      ),
    ).rejects.toBe(failure)
    expect({ released, disposed }).toEqual({ released: 1, disposed: 0 })
  })
}

test('failed native acquisition does not leave a lease blocking preflight cleanup', async () => {
  const raw = new Database(':memory:')
  const error = new Error('acquisition failed')
  const base = createBunSqliteDialect(raw)
  const driver = base.createDriver()
  const dialect = new Proxy(base, {
    get(target, key) {
      if (key === 'createDriver')
        return () =>
          new Proxy(driver, {
            get(inner, member) {
              if (member === 'acquireConnection')
                return async () => {
                  throw error
                }
              const value = Reflect.get(inner, member, inner) as unknown
              return typeof value === 'function' ? value.bind(inner) : value
            },
          })
      const value = Reflect.get(target, key, target) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  let released = false
  await expect(
    openNative(
      async () => ({
        dialect,
        async release() {
          raw.close()
          released = true
        },
        async disposeTarget() {
          throw new Error('must not dispose')
        },
      }),
      async (db) => {
        await sql`SELECT 1`.execute(db)
      },
    ),
  ).rejects.toBe(error)
  expect(released).toBe(true)
})

test.skipIf(!mysqlUrl)(
  'MySQL rejects a mismatched selected database before taking ownership',
  async () => {
    const current = await fixture('mysql')
    try {
      await expect(
        openMysql(async () => ({ ...current.target, databaseName: 'wrong_database' })),
      ).rejects.toThrow('declared database')
      expect(current.counts()).toEqual({ released: 1, disposed: 0 })
    } finally {
      await current.cleanup()
    }
  },
)

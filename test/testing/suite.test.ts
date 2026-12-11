import { expect, test } from 'bun:test'
import type { SchemaDef } from '@zenstackhq/schema'
import type { Dialect, Kysely } from 'kysely'
import type { ZenStackClientLike } from '../../src/database'
import { TestBackendSetupError } from '../../src/testing/backends/errors'
import {
  createTestSuite,
  type OwnedTestBackend,
  type TestSuiteOptions,
} from '../../src/testing/suite'

const schema = {
  provider: { type: 'sqlite' },
  models: {},
  plugins: {},
} as const satisfies SchemaDef

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fixture() {
  const events: string[] = []
  const client: ZenStackClientLike = {
    $schema: schema,
    $qb: {} as Kysely<unknown>,
    $qbRaw: {} as Kysely<unknown>,
    async $transaction() {
      throw new Error('The lifecycle fixture does not run transactions')
    },
  }
  type SqliteOptions = Extract<
    TestSuiteOptions<typeof schema, typeof client>,
    { backend: 'sqlite' }
  >
  const options: { -readonly [K in keyof SqliteOptions]: SqliteOptions[K] } = {
    schema,
    backend: 'sqlite',
    bootstrap: { mode: 'schema', zmodel: 'schema.zmodel' },
    createClient({ purpose }) {
      events.push(purpose)
      return {
        client,
        dispose() {
          events.push('dispose ' + purpose)
        },
      }
    },
    beforeBootstrap() {
      events.push('prerequisites')
    },
    seed() {
      events.push('seed')
    },
  }
  const runtime = {
    openBackend(): OwnedTestBackend {
      events.push('backend')
      return {
        dialect: {} as Dialect,
        async close() {
          events.push('close backend')
        },
      }
    },
    async bootstrap() {
      events.push('bootstrap')
    },
  }
  return { options, runtime, events, client }
}

test('orders prerequisites, bootstrap, app client, seed, and owned cleanup', async () => {
  const { options, runtime, events, client } = fixture()
  const suite = createTestSuite(options, runtime)
  const db = await suite.open()
  expect(db.client).toBe(client)
  expect(events).toEqual([
    'backend',
    'bootstrap',
    'prerequisites',
    'bootstrap',
    'dispose bootstrap',
    'test',
    'seed',
  ])
  await db.close()
  await db.close()
  await suite.close()
  await suite.close()
  expect(events.slice(-2)).toEqual(['dispose test', 'close backend'])
})

test('close waits for an in-flight open and refuses late opens', async () => {
  const { options, runtime, events } = fixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  options.seed = async () => {
    entered.resolve()
    await release.promise
  }
  const suite = createTestSuite(options, runtime)
  const opened = suite.open()
  const failedOpen = opened.catch((error: unknown) => error)
  let settled = false
  let close: Promise<void> | undefined
  try {
    await Promise.race([entered.promise, opened])
    close = suite.close().then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    await expect(suite.open()).rejects.toThrow('closing')
    release.resolve()
    expect(await failedOpen).toMatchObject({ message: expect.stringContaining('closing') })
    await close
    expect(events.filter((event) => event === 'dispose test')).toHaveLength(1)
    expect(events.filter((event) => event === 'close backend')).toHaveLength(1)
  } finally {
    release.resolve()
    await Promise.allSettled([failedOpen, close, suite.close()])
  }
})

test('setup and cleanup failures remain available and resources close once', async () => {
  const { options, runtime, events } = fixture()
  const primary = new Error('bootstrap failed')
  const cleanup = new Error('backend close failed')
  runtime.bootstrap = async () => {
    throw primary
  }
  runtime.openBackend = () => ({
    dialect: {} as Dialect,
    async close() {
      events.push('close backend')
      throw cleanup
    },
  })
  const suite = createTestSuite(options, runtime)
  const failure = await suite.open().catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).errors).toEqual([primary, cleanup])
  expect(events.filter((event) => event === 'dispose bootstrap')).toHaveLength(1)
  expect(events.filter((event) => event === 'close backend')).toHaveLength(1)
  await suite.close()
})

test('failed app provider validation closes returned client and backend', async () => {
  const { options, runtime, events, client } = fixture()
  options.createClient = ({ purpose }) => ({
    client:
      purpose === 'test'
        ? { ...client, $schema: { provider: { type: 'mysql' } } }
        : fixture().client,
    dispose() {
      events.push('dispose ' + purpose)
    },
  })
  const suite = createTestSuite(options, runtime)
  await expect(suite.open()).rejects.toThrow('mismatched')
  expect(events.filter((event) => event === 'dispose test')).toHaveLength(1)
  expect(events.filter((event) => event === 'close backend')).toHaveLength(1)
  await suite.close()
})

test.each([
  ['bootstrap', undefined],
  ['test', undefined],
  ['bootstrap', true],
  ['test', true],
] as const)(
  'rejects a %s client with invalid callback transaction %j and closes its resources',
  async (invalidPurpose, transaction) => {
    const { options, runtime, events, client } = fixture()
    options.createClient = ({ purpose }) => ({
      client:
        purpose === invalidPurpose
          ? ({ ...client, $transaction: transaction } as unknown as ZenStackClientLike)
          : client,
      dispose() {
        events.push('dispose ' + purpose)
      },
    })
    const suite = createTestSuite(options, runtime)
    await expect(suite.open()).rejects.toThrow('invalid ZenStack client')
    expect(events.filter((event) => event === 'dispose ' + invalidPurpose)).toHaveLength(1)
    expect(events.filter((event) => event === 'close backend')).toHaveLength(1)
    expect(events).not.toContain('seed')
    await suite.close()
  },
)

test('suite close attempts every handle after a client cleanup failure', async () => {
  const { options, runtime, events } = fixture()
  const failure = new Error('app cleanup failed')
  options.createClient = ({ purpose }) => ({
    client: fixture().client,
    dispose() {
      if (purpose === 'test') throw failure
    },
  })
  const suite = createTestSuite(options, runtime)
  await suite.open()
  await suite.open()
  const closed = suite.close()
  expect(suite.close()).toBe(closed)
  await expect(closed).rejects.toBeInstanceOf(AggregateError)
  expect(events.filter((event) => event === 'close backend')).toHaveLength(2)
})

test('rejects a backend that disagrees with the generated schema', () => {
  const { options, runtime } = fixture()
  expect(() => createTestSuite({ ...options, backend: 'pglite' }, runtime)).toThrow('provider')
})

test('close racing an open retains a failing handle cleanup', async () => {
  const { options, runtime, events } = fixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  const cleanup = new Error('physical cleanup')
  options.seed = async () => {
    entered.resolve()
    await release.promise
  }
  runtime.openBackend = () => ({
    dialect: {} as Dialect,
    async close() {
      events.push('close backend')
      throw cleanup
    },
  })
  const suite = createTestSuite(options, runtime)
  const opening = suite.open()
  const failure = opening.catch((error: unknown) => error)
  let closing: Promise<void> | undefined
  try {
    await Promise.race([entered.promise, opening])
    closing = suite.close()
    const closingResult = closing.catch((error: unknown) => error)
    release.resolve()
    expect(await failure).toMatchObject({ cause: cleanup })
    await expect(closing).rejects.toBe(cleanup)
    expect(await closingResult).toBe(cleanup)
    expect(events.filter((event) => event === 'dispose test')).toHaveLength(1)
    expect(events.filter((event) => event === 'close backend')).toHaveLength(1)
  } finally {
    release.resolve()
    await Promise.allSettled([failure, closing])
  }
})

test.each([false, true])(
  'close retains backend initialization cleanup failures with snapshot %j',
  async (snapshot) => {
    const { options, runtime } = fixture()
    const entered = deferred<void>()
    const release = deferred<void>()
    const primary = new Error('backend initialization')
    const cleanup = new Error('backend initialization cleanup')
    const suite = createTestSuite(
      {
        ...options,
        schema: { ...schema, provider: { type: 'postgresql' } },
        backend: 'pglite',
        snapshot,
        createClient() {
          throw new Error('The rejected backend cannot create a client')
        },
      },
      {
        ...runtime,
        async openBackend() {
          entered.resolve()
          await release.promise
          throw new TestBackendSetupError(primary, cleanup, 'backend setup and cleanup')
        },
      },
    )
    const opened = suite.open()
    const opening = opened.catch((error: unknown) => error)
    let closing: Promise<unknown> | undefined
    try {
      await Promise.race([entered.promise, opened])
      closing = suite.close().catch((error: unknown) => error)
      release.resolve()
      const failure = await opening
      expect(failure).toMatchObject({ errors: [primary, cleanup] })
      expect(failure).toBeInstanceOf(TestBackendSetupError)
      expect((failure as TestBackendSetupError).cleanupErrors).toEqual([cleanup])
      expect(await closing).toBe(cleanup)
    } finally {
      release.resolve()
      await Promise.allSettled([opening, closing])
    }
  },
)

test('close ignores a clean backend initialization rejection', async () => {
  const { options, runtime } = fixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  const primary = new AggregateError([new Error('setup only')], 'backend initialization')
  const suite = createTestSuite(options, {
    ...runtime,
    async openBackend() {
      entered.resolve()
      await release.promise
      throw primary
    },
  })
  const opened = suite.open()
  const opening = opened.catch((error: unknown) => error)
  let closing: Promise<void> | undefined
  try {
    await Promise.race([entered.promise, opened])
    closing = suite.close()
    release.resolve()
    expect(await opening).toMatchObject({ cause: primary })
    await closing
  } finally {
    release.resolve()
    await Promise.allSettled([opening, closing])
  }
})

test('close retains a handle cleanup failure that settles while another open is pending', async () => {
  const { options, runtime, events } = fixture()
  const secondSeed = deferred<void>()
  const finishSeed = deferred<void>()
  const backendClosing = deferred<void>()
  const finishClose = deferred<void>()
  const cleanup = new Error('first handle cleanup')
  let backends = 0
  let seeds = 0
  options.seed = async () => {
    seeds += 1
    if (seeds === 2) {
      secondSeed.resolve()
      await finishSeed.promise
    }
  }
  runtime.openBackend = () => {
    backends += 1
    const number = backends
    return {
      dialect: {} as Dialect,
      async close() {
        events.push('close backend ' + number)
        if (number === 1) {
          backendClosing.resolve()
          await finishClose.promise
          throw cleanup
        }
      },
    }
  }
  const suite = createTestSuite(options, runtime)
  const first = await suite.open()
  const opened = suite.open()
  const opening = opened.catch((error: unknown) => error)
  let firstClosing: Promise<unknown> | undefined
  let closing: Promise<unknown> | undefined
  try {
    await Promise.race([secondSeed.promise, opened])
    const firstClose = first.close()
    firstClosing = firstClose.catch((error: unknown) => error)
    await Promise.race([backendClosing.promise, firstClose])
    closing = suite.close().catch((error: unknown) => error)
    finishClose.resolve()
    expect(await firstClosing).toBe(cleanup)
    finishSeed.resolve()
    expect(await opening).toMatchObject({ message: expect.stringContaining('closing') })
    expect(await closing).toBe(cleanup)
    expect(events.filter((event) => event === 'close backend 1')).toHaveLength(1)
    expect(events.filter((event) => event === 'close backend 2')).toHaveLength(1)
  } finally {
    finishClose.resolve()
    finishSeed.resolve()
    await Promise.allSettled([opening, firstClosing, closing])
  }
})

test('rejects unsupported JavaScript backend names before acquiring resources', () => {
  const { options, runtime, events } = fixture()
  expect(() => createTestSuite({ ...options, backend: 'unknown' } as never, runtime)).toThrow(
    'Unsupported test backend: unknown',
  )
  expect(events).toEqual([])
})

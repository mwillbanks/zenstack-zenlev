import { expect, test } from 'bun:test'
import type { SchemaDef } from '@zenstackhq/schema'
import { createZenStackMock } from '../../src/testing'

const schema = {
  provider: { type: 'sqlite' },
  plugins: {},
  models: {
    User: {
      name: 'User',
      fields: {
        id: { name: 'id', type: 'Int', id: true },
        name: { name: 'name', type: 'String' },
        posts: { name: 'posts', type: 'Post', array: true, relation: { opposite: 'author' } },
      },
      idFields: ['id'],
      uniqueFields: { id: { type: 'Int' } },
    },
    Post: {
      name: 'Post',
      fields: {
        id: { name: 'id', type: 'Int', id: true },
        title: { name: 'title', type: 'String' },
        authorId: { name: 'authorId', type: 'Int', foreignKeyFor: ['author'] },
        author: {
          name: 'author',
          type: 'User',
          relation: { fields: ['authorId'], references: ['id'], opposite: 'posts' },
        },
      },
      idFields: ['id'],
      uniqueFields: { id: { type: 'Int' } },
    },
  },
} as const satisfies SchemaDef

test('exposes a model named Then without making the client thenable', async () => {
  const mock = createZenStackMock({
    schema: {
      ...schema,
      models: {
        Then: {
          name: 'Then',
          fields: { id: schema.models.User.fields.id },
          idFields: ['id'],
          uniqueFields: { id: { type: 'Int' } },
        },
      },
    },
  })
  mock.when('then', 'count').returns(1)
  expect(await mock.client.then.count()).toBe(1)
  expect(await Promise.resolve(mock.client)).toBe(mock.client)
})

test('returns scripted responses and preserves recorded arguments', async () => {
  const mock = createZenStackMock({ schema })
  const args = { where: { id: 1 } }
  const user = { id: 1, name: 'Avery' }
  mock.when('user', 'findUnique').returns(user)
  expect(await mock.client.user.findUnique(args)).toBe(user)
  expect(mock.calls('user', 'findUnique')).toEqual([{ args }])
  expect(mock.calls('user', 'findUnique')[0]?.args).toBe(args)
  const snapshot = mock.calls('user', 'findUnique')
  await mock.client.user.findUnique(args)
  expect(snapshot).toHaveLength(1)
  expect(mock.calls('user', 'findUnique')).toHaveLength(2)
})

test('records unconfigured calls and gives their delegate and operation', async () => {
  const mock = createZenStackMock({ schema })
  await expect(mock.client.user.findMany()).rejects.toThrow(
    'Unconfigured mock operation: user.findMany',
  )
  expect(mock.calls('user', 'findMany')).toEqual([{ args: undefined }])
})

test('propagates scripted errors and executes typed handlers', async () => {
  const mock = createZenStackMock({ schema })
  const error = new Error('lookup unavailable')
  mock.when('user', 'findUnique').rejects(error)
  await expect(mock.client.user.findUnique({ where: { id: 1 } })).rejects.toBe(error)
  mock.when('user', 'findUnique').calls((args) => ({ id: args.where.id!, name: 'Handled' }))
  expect(await mock.client.user.findUnique({ where: { id: 2 } })).toEqual({
    id: 2,
    name: 'Handled',
  })
})

test('uses selection arguments only as a type witness', async () => {
  const mock = createZenStackMock({ schema })
  const selection = mock.when('user', 'findUnique').forArgs({
    where: { id: 1 },
    select: { name: true },
  })
  selection.returns({ name: 'Projected' })
  expect(await mock.client.user.findUnique({ where: { id: 999 }, select: { name: true } })).toEqual(
    {
      name: 'Projected',
    },
  )
  selection.calls((args) => ({ name: String(args.where.id) }))
  expect(await mock.client.user.findUnique({ where: { id: 2 }, select: { name: true } })).toEqual({
    name: '2',
  })
  const error = new Error('selection failed')
  selection.rejects(error)
  await expect(mock.client.user.findUnique({ where: { id: 1 } })).rejects.toBe(error)
})

test('clears scripts and histories without changing another mock', async () => {
  const first = createZenStackMock({ schema })
  const second = createZenStackMock({ schema })
  const operation = first.when('user', 'count')
  operation.returns(3)
  second.when('user', 'count').returns(4)
  expect(await first.client.user.count()).toBe(3)
  first.reset()
  expect(first.calls('user', 'count')).toEqual([])
  await expect(first.client.user.count()).rejects.toThrow('user.count')
  expect(await second.client.user.count()).toBe(4)
  operation.returns(6)
  expect(await first.client.user.count()).toBe(6)
})

test('explicit callback transactions share scripts and propagate results and failures', async () => {
  const mock = createZenStackMock({ schema })
  await expect(mock.client.$transaction(async () => 'disabled')).rejects.toThrow('not enabled')
  mock.enableTransaction()
  mock.when('user', 'count').returns(5)
  expect(
    await mock.client.$transaction(async (transaction) => {
      expect(transaction).not.toBe(mock.client)
      return transaction.user.count()
    }),
  ).toBe(5)
  const error = new Error('callback failed')
  await expect(
    mock.client.$transaction(async () => {
      throw error
    }),
  ).rejects.toBe(error)
  await expect(
    mock.client.$transaction(async (transaction) =>
      (transaction as typeof mock.client).$transaction(async () => undefined),
    ),
  ).rejects.toThrow('not enabled')
  await expect(
    (mock.client.$transaction as (value: unknown) => Promise<unknown>)([]),
  ).rejects.toThrow('require a callback')
  mock.reset()
  await expect(mock.client.$transaction(async () => undefined)).rejects.toThrow('not enabled')
})

test('does not make clients or delegates thenable and rejects unsupported surfaces', async () => {
  const mock = createZenStackMock({ schema })
  expect(await Promise.resolve(mock.client)).toBe(mock.client)
  expect(await Promise.resolve(mock.client.user)).toBe(mock.client.user)
  expect(Reflect.get(mock.client, Symbol.toStringTag)).toBeUndefined()
  expect(Reflect.get(mock.client.user, Symbol.toStringTag)).toBeUndefined()
  expect(mock.client.$schema).toBe(schema)
  expect(() => mock.client.$connect).toThrow('Unsupported mock client member: $connect')
  expect(() =>
    (mock.when as (delegate: string, operation: string) => unknown)('missing', 'count'),
  ).toThrow('Unknown mock delegate: missing')
  await expect(
    (mock.client.user as unknown as { imaginary(): Promise<unknown> }).imaginary(),
  ).rejects.toThrow('Unsupported mock operation: user.imaginary')
})

test('exposes stable traps for membership, enumeration, probes, and identities', () => {
  const mock = createZenStackMock({ schema })
  // `in` trap: known delegates/members present, unknown names absent.
  expect('user' in mock.client).toBe(true)
  expect('post' in mock.client).toBe(true)
  expect('$transaction' in mock.client).toBe(true)
  expect('nope' in mock.client).toBe(false)
  expect('findUnique' in mock.client.user).toBe(true)
  expect('imaginary' in mock.client.user).toBe(false)
  // Enumeration: client keys include the delegates; delegate keys include operations.
  expect(Object.keys(mock.client)).toEqual(expect.arrayContaining(['user', 'post']))
  expect(Object.keys(mock.client.user)).toEqual(
    expect.arrayContaining(['findUnique', 'findMany', 'create', 'count']),
  )
  // Probe members read as absent instead of throwing (strict $connect stays covered above).
  const client = mock.client as unknown as Record<string, unknown>
  const delegate = mock.client.user as unknown as Record<string, unknown>
  expect(client.toJSON).toBeUndefined()
  expect(delegate.toJSON).toBeUndefined()
  expect(client.then).toBeUndefined()
  expect(delegate.then).toBeUndefined()
  // Operation and $transaction function identities are stable across accesses.
  expect(mock.client.user.findUnique).toBe(mock.client.user.findUnique)
  expect(mock.client.user.count).toBe(mock.client.user.count)
  expect(mock.client.$transaction).toBe(mock.client.$transaction)
})

// This function is typechecked, never executed. Projections must retain ZenStack inference.
async function typeContract() {
  const mock = createZenStackMock({ schema })
  // @ts-expect-error unknown delegate
  mock.when('missing', 'findUnique')
  // @ts-expect-error unknown operation
  mock.when('user', 'imaginary')
  // @ts-expect-error wrong unique key type
  mock.client.user.findUnique({ where: { id: 'wrong' } })
  // @ts-expect-error wrong operation input
  mock.when('user', 'create').forArgs({ data: { id: 1 } })
  const projected = mock.when('user', 'findUnique').forArgs({
    where: { id: 1 },
    select: { name: true },
  })
  projected.returns({ name: 'Avery' })
  projected.calls((args) => {
    // @ts-expect-error a type witness does not constrain actual call arguments
    const literalId: 1 = args.where.id
    void literalId
    return { name: 'Avery' }
  })
  mock.when('user', 'findMany').calls((args) => {
    // @ts-expect-error findMany can be called without arguments
    void args.where
    return []
  })
  const overwide = { id: 1, name: 'Avery' }
  // @ts-expect-error selection-specific responses cannot contain extra fields
  projected.returns(overwide)
  // @ts-expect-error selected field has a string value
  projected.returns({ name: 1 })
  const scalar = await mock.client.user.findUnique({
    where: { id: 1 },
    select: { name: true },
  })
  const name: string | undefined = scalar?.name
  // @ts-expect-error id was not selected
  void scalar?.id
  const related = await mock.client.user.findUnique({
    where: { id: 1 },
    include: { posts: { select: { title: true } } },
  })
  const title: string | undefined = related?.posts[0]?.title
  // @ts-expect-error post id was not selected
  void related?.posts[0]?.id
  const mysql = createZenStackMock({ schema: { ...schema, provider: { type: 'mysql' } } })
  // @ts-expect-error MySQL does not expose returning-many operations
  mysql.when('user', 'createManyAndReturn')
  return { name, title }
}
void typeContract

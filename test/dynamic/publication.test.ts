import { expect, test } from 'bun:test'
import { keyOf } from '../../src/dynamic/definition'
import {
  createPublisher,
  orderPublications,
  type PublicationEdit,
} from '../../src/dynamic/publication'
import type {
  DynamicDefinition,
  DynamicModelCreate,
  DynamicModelSpec,
  DynamicSyncResult,
} from '../../src/dynamic/types'

const spec: DynamicModelSpec = { kind: 'standalone', fields: { title: { type: 'String' } } }

function harness() {
  const saved: PublicationEdit[][] = []
  const reconciled: { repair: boolean; edits: readonly PublicationEdit[] | undefined }[] = []
  const result: DynamicSyncResult = {
    status: 'ok',
    applied: [],
    recreated: [],
    remaining: [],
    issues: [],
  }
  const publisher = createPublisher({
    async save(edits) {
      saved.push([...edits])
      return edits.map(({ key }) => ({ key, id: key.name, environment: 'test' }))
    },
    async reconcile(repair, edits) {
      reconciled.push({ repair, edits })
      return result
    },
  })
  return { publisher, saved, reconciled, result }
}

function definition(name: string, target?: DynamicDefinition): DynamicDefinition {
  return {
    key: { name, scope: { kind: 'shared' } },
    tableName: name + '_table',
    modelName: name,
    spec: {
      ...spec,
      ...(target
        ? { relations: [{ name: 'target', target: { kind: 'dynamic', key: target.key } }] }
        : {}),
    },
  }
}

test('rejects malformed JSON shapes and indexes before publishing', () => {
  const { publisher, saved, reconciled } = harness()
  expect(() => publisher.fromJSON({})).toThrow('must be an array')
  for (const item of [null, 1, { name: 'Article', unknown: true }]) {
    expect(() => publisher.fromJSON([item])).toThrow('Invalid dynamic JSON model definition')
  }
  for (const indexes of [null, [], 'title']) {
    expect(() =>
      publisher.fromJSON([{ name: 'Article', kind: 'standalone', fields: {}, indexes }]),
    ).toThrow('indexes must be an object')
  }
  for (const model of [
    { name: 'Article', kind: 'invalid' },
    { name: 'Article', kind: 'standalone', base: 'Content' },
  ]) {
    expect(() => publisher.create(model as DynamicModelCreate)).toThrow(
      'only delegates specify a base',
    )
  }
  expect(saved).toEqual([])
  expect(reconciled).toEqual([])
})

test('publishes explicit deletions with retained options and applies only that deletion', async () => {
  const { publisher, saved, reconciled, result } = harness()
  const options: { retention: { table: 'retain' | 'destroy' } } = { retention: { table: 'retain' } }
  const removal = publisher.drop({ name: 'Article', owner: 'workspace-a' }, options)
  options.retention.table = 'destroy'
  expect(await removal.save()).toMatchObject([
    { key: { name: 'Article', scope: { kind: 'tenant', owner: 'workspace-a' } } },
  ])
  expect(reconciled).toEqual([])
  const edit = saved[0]![0]!
  expect(edit.resolve(spec)).toBeUndefined()
  expect(() => edit.resolve(undefined)).toThrow('does not exist')
  expect(edit.options).toEqual({ retention: { table: 'retain' } })
  expect(await removal.apply()).toBe(result)
  expect(reconciled).toEqual([{ repair: false, edits: [edit] }])
  await publisher.drop({ name: 'Other' }).save()
  expect(saved[1]![0]!.options).toBeUndefined()
})

test('creates complete JSON snapshots and routes sync without changing queued definitions', async () => {
  const { publisher, saved, reconciled, result } = harness()
  const input = [
    {
      name: 'Article',
      kind: 'standalone',
      fields: { title: { type: 'String' } },
      indexes: { byTitle: { fields: ['title'] } },
      relations: [{ name: 'category', target: { kind: 'static', model: 'Category' } }],
    },
  ]
  const publication = publisher.fromJSON(input)
  input[0]!.fields.title.type = 'Int'
  await publication.save()
  expect(saved[0]![0]!.replaceSnapshot).toBe(true)
  expect(saved[0]![0]!.resolve(undefined)).toMatchObject({
    fields: { title: { type: 'String' } },
    namedIndexes: { byTitle: { fields: ['title'] } },
    relations: input[0]!.relations,
  })
  expect(await publication.sync()).toBe(result)
  expect(reconciled[0]).toEqual({ repair: false, edits: saved[0] })
  await publisher.sync()
  await publisher.push()
  expect(reconciled.slice(1)).toEqual([
    { repair: false, edits: undefined },
    { repair: true, edits: undefined },
  ])
})

test('orders target creation and inbound relation release before target deletion', () => {
  const target = definition('Zulu')
  const source = definition('Alpha', target)
  const createTarget = { key: target.key, next: target }
  const createSource = { key: source.key, next: source }
  expect(orderPublications([], [createSource, createTarget], new Set())).toEqual([
    createTarget,
    createSource,
  ])
  const deletionTarget = definition('Alpha')
  const deletionSource = definition('Zulu', deletionTarget)
  const dropTarget = { key: deletionTarget.key }
  const releaseSource = { key: deletionSource.key, next: definition('Zulu') }
  expect(
    orderPublications([deletionSource, deletionTarget], [dropTarget, releaseSource], new Set()),
  ).toEqual([releaseSource, dropTarget])
  const dropSource = { key: deletionSource.key }
  expect(
    orderPublications([deletionSource, deletionTarget], [dropTarget, dropSource], new Set()),
  ).toEqual([dropSource, dropTarget])
  expect(() =>
    orderPublications([deletionSource, deletionTarget], [dropTarget], new Set()),
  ).toThrow('Missing prerequisites')
  expect(() => orderPublications([target], [createSource], new Set([keyOf(target.key)]))).toThrow(
    'Missing prerequisites',
  )
  const self = {
    ...target,
    spec: {
      ...spec,
      relations: [{ name: 'self', target: { kind: 'dynamic' as const, key: target.key } }],
    },
  }
  const selfPublication = { key: self.key, next: self }
  expect(orderPublications([], [selfPublication], new Set())).toEqual([selfPublication])
})

import { expect, test } from 'bun:test'
import {
  canManage,
  defineDynamicModel,
  normalizeKey,
  retentionFor,
  validateDynamicConfig,
} from '../../src/dynamic/definition'
import { assertEvolution } from '../../src/dynamic/publication'
import type {
  DynamicModelKey,
  DynamicModelsConfig,
  DynamicModelSpec,
} from '../../src/dynamic/types'

const shared = { scope: { kind: 'shared' }, name: 'Ticket' } as const
const privateKey = (owner: string): DynamicModelKey => ({
  scope: { kind: 'tenant', owner },
  name: 'Ticket',
})
const spec = { kind: 'standalone', fields: { title: { type: 'String' } } } as const

test('permits dropping a field with a name inherited by ordinary objects', () => {
  const previous: DynamicModelSpec = {
    kind: 'standalone',
    fields: { toString: { type: 'String' as const } },
  }
  expect(() => assertEvolution(previous, { kind: 'standalone', fields: {} })).not.toThrow()
})

test('validates enabled dynamic configuration', () => {
  validateDynamicConfig(undefined)
  validateDynamicConfig({ relationTargets: '*' })
  validateDynamicConfig({
    tableName: '_runtime_models',
    namespace: 'registrations',
    schema: './schema.zmodel',
    bases: ['Content'],
    relationTargets: ['Category'],
    dependsOn: ['001'],
    postgresRls: { migrate: async () => {} },
    retention: { column: 'retain' },
  })
  for (const [config, message] of [
    [false, 'must be an object'],
    [{ schema: '' }, 'nonempty path'],
    [{ namespace: 'with spaces' }, 'migration namespace'],
    [{ tableName: 'constructor' }, 'valid identifier'],
    [{ bases: 'Content' }, 'allowlists must be arrays'],
    [{ bases: '*' }, 'allowlists must be arrays'],
    [{ relationTargets: 'Category' }, 'allowlists must be arrays'],
    [{ relationTargets: ['-Category'] }, 'allowlist entry'],
    [{ dependsOn: [0] }, 'migration IDs'],
    [{ policies: true }, 'hooks must be functions'],
    [{ postgresRls: {} }, 'migrate hook'],
    [{ retention: [] }, 'retention must be an object'],
    [{ retention: { table: 'discard' } }, 'Invalid dynamic model retention'],
  ] as const) {
    expect(() => validateDynamicConfig(config as DynamicModelsConfig)).toThrow(message)
  }
})

test('canonicalizes owned identities and resolves retention by operation', () => {
  expect(normalizeKey(shared)).toEqual(shared)
  expect(normalizeKey(privateKey('A'))).toEqual(privateKey('A'))
  expect(() => normalizeKey(privateKey(' '))).toThrow('nonempty owner')
  expect(canManage({ id: 'admin', shared: true }, privateKey('A'))).toBe(false)
  expect(canManage({ id: 'admin', owners: ['A'] }, privateKey('A'))).toBe(true)
  expect(canManage({ id: 'admin', owners: ['A'] }, shared)).toBe(false)
  expect(retentionFor('column', { default: 'retain' }, { default: 'destroy' })).toBe('destroy')
  expect(retentionFor('table', { table: 'retain' }, {})).toBe('retain')
  expect(retentionFor('table', undefined, undefined)).toBe('destroy')
  expect(defineDynamicModel(privateKey('A'), spec, {}).tableName).not.toBe(
    defineDynamicModel(privateKey('B'), spec, {}).tableName,
  )
})

test('rejects invalid dynamic definition fields and relation targets', () => {
  for (const [value, message] of [
    [{ ...spec, kind: 'view' }, 'standalone or delegated'],
    [{ ...spec, kind: 'delegate', base: 'Unknown' }, 'Unsupported dynamic delegate base'],
    [{ ...spec, fields: [] }, 'fields must be an object'],
    [{ ...spec, fields: { id: { type: 'Int' } } }, 'id is reserved'],
    [{ ...spec, fields: { title: { type: 'Bytes' } } }, 'Invalid dynamic field type'],
    [{ ...spec, fields: { title: { type: 'String', nullable: 'yes' } } }, 'must be a boolean'],
    [{ ...spec, indexes: [['title', 'title']] }, 'distinct column names'],
    [
      {
        ...spec,
        relations: [{ name: 'other', target: { kind: 'dynamic', key: privateKey('B') } }],
      },
      'crosses definition ownership',
    ],
    [
      { ...spec, relations: [{ name: 'other', target: { kind: 'static', model: 'Category' } }] },
      'Unapproved static relation target',
    ],
    [{ ...spec, relations: [{ name: 'other', target: {} }] }, 'Invalid dynamic relation target'],
  ] as const) {
    expect(() => defineDynamicModel(privateKey('A'), value as DynamicModelSpec, {})).toThrow(
      message,
    )
  }
  const related = defineDynamicModel(
    privateKey('A'),
    {
      ...spec,
      indexes: [['title']],
      relations: [
        {
          name: 'parent',
          target: { kind: 'dynamic', key: shared },
          fields: ['parentId'],
          references: ['id'],
        },
      ],
    },
    {},
  )
  expect(related.spec.relations?.[0]).toEqual({
    name: 'parent',
    target: { kind: 'dynamic', key: shared },
    fields: ['parentId'],
    references: ['id'],
  })
})

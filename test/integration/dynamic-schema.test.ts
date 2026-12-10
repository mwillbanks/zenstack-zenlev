import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { compileDynamicSchema } from '../../src/dynamic/schema'
import type { DynamicDefinition, DynamicModelsConfig } from '../../src/dynamic/types'
import type { Dialect } from '../../src/types'

let cwd: string
const shared = { kind: 'shared' } as const
const definition = (overrides: Partial<DynamicDefinition> = {}): DynamicDefinition => ({
  key: { name: 'Note', scope: shared },
  spec: { kind: 'standalone', fields: { text: { type: 'String' } } },
  modelName: 'DynamicNote',
  tableName: 'dyn_note',
  ...overrides,
})

async function source(dialect: Dialect = 'sqlite', extra = '') {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    `
datasource db { provider = "${dialect}" }
model Content {
  id String @id @default(uuid())
  type String
  @@delegate(type)
}
model StaticPost extends Content { title String }
model Category { id Int @id @default(autoincrement()) }
${extra}
`,
  )
}

beforeEach(async () => {
  cwd = await mkdtemp(resolve(import.meta.dir, '../.zenlev-dynamic-schema-'))
  await source()
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

async function compile(
  definitions: readonly DynamicDefinition[],
  config: DynamicModelsConfig = {},
  dialect: Dialect = 'sqlite',
) {
  return compileDynamicSchema({ cwd, config, definitions, dialect })
}

for (const dialect of ['sqlite', 'postgresql', 'mysql'] as const) {
  test(`compiles standalone and delegated physical storage with native schema metadata for ${dialect}`, async () => {
    await source(dialect, 'plugin policy { provider = "@zenstackhq/plugin-policy" }')
    const standalone = definition()
    const child = definition({
      key: { name: 'Article', scope: shared },
      modelName: 'DynamicArticle',
      tableName: 'dyn_article',
      spec: {
        kind: 'delegate',
        base: 'Content',
        fields: { headline: { type: 'String' }, active: { type: 'Boolean', nullable: true } },
        indexes: [['headline']],
        relations: [
          { name: 'category', target: { kind: 'static', model: 'Category' } },
          { name: 'note', target: { kind: 'dynamic', key: standalone.key } },
        ],
      },
    })
    const { schema, tables } = await compile(
      [standalone, child],
      {
        bases: ['Content'],
        relationTargets: ['Category'],
        policies: () => ['@@allow("all", true)'],
      },
      dialect,
    )
    expect(schema.models.Content!.subModels).toEqual(['StaticPost', 'DynamicArticle'])
    expect(schema.models.DynamicArticle!.baseModel).toBe('Content')
    expect(schema.models.DynamicNote!.baseModel).toBeUndefined()
    expect(schema.models.Category!.fields.zenlev_DynamicArticle_category!.relation!.opposite).toBe(
      'category',
    )
    expect(tables).toHaveLength(2)
    const physical = tables.find((table) => table.model === child.modelName)!
    expect(physical.columns.map((column) => column.name)).toEqual([
      'id',
      'headline',
      'active',
      'categoryId',
      'noteId',
    ])
    expect(physical.columns.find((column) => column.name === 'categoryId')!.type).toBe('integer')
    expect(physical.foreignKeys.map((foreign) => foreign.targetTable)).toEqual([
      'Category',
      'dyn_note',
      'Content',
    ])
    expect(physical.indexes).toMatchObject([{ columns: ['headline'] }])
    expect(physical.primaryKey).toEqual(['id'])
  })
}

test('compiles inherited composite delegate identity and explicit composite relation fields', async () => {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    `
datasource db { provider = "sqlite" }
model Base { tenant String id String type String @@id([tenant, id]) @@delegate(type) }
model Target { tenant String id String @@id([tenant, id]) }
`,
  )
  const { schema, tables } = await compile(
    [
      definition({
        spec: {
          kind: 'delegate',
          base: 'Base',
          fields: {
            targetTenant: { type: 'String', nullable: true },
            targetId: { type: 'String', nullable: true },
          },
          relations: [
            {
              name: 'target',
              target: { kind: 'static', model: 'Target' },
              fields: ['targetTenant', 'targetId'],
              references: ['tenant', 'id'],
            },
          ],
        },
      }),
    ],
    { bases: ['Base'], relationTargets: ['Target'] },
  )
  expect(schema.models.DynamicNote!.idFields).toEqual(['tenant', 'id'])
  expect(tables[0]!.primaryKey).toEqual(['tenant', 'id'])
  expect(tables[0]!.foreignKeys[1]).toMatchObject({
    targetTable: 'Base',
    columns: ['tenant', 'id'],
  })
})

test('allows same-owner private relations and rejects cross-owner or shared-to-private relations', async () => {
  const privateNote = definition({ key: { name: 'Note', scope: { kind: 'tenant', owner: 'one' } } })
  const related = definition({
    key: { name: 'Related', scope: { kind: 'tenant', owner: 'one' } },
    modelName: 'RelatedNote',
    tableName: 'related_note',
    spec: {
      kind: 'standalone',
      fields: {},
      relations: [{ name: 'note', target: { kind: 'dynamic', key: privateNote.key } }],
    },
  })
  expect((await compile([privateNote, related])).tables).toHaveLength(2)
  for (const scope of [shared, { kind: 'tenant', owner: 'two' } as const]) {
    await expect(
      compile([privateNote, { ...related, key: { ...related.key, scope } }]),
    ).rejects.toThrow('another owner')
  }
})

test('compiles dynamic relations with inherited integer identity and child storage', async () => {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    `
datasource db { provider = "sqlite" }
model Content {
  id Int @id @default(autoincrement())
  type String
  @@delegate(type)
  @@map("content_base")
}
`,
  )
  const article = definition({
    key: { name: 'Article', scope: shared },
    modelName: 'DynamicArticle',
    tableName: 'dyn_article',
    spec: { kind: 'delegate', base: 'Content', fields: { headline: { type: 'String' } } },
  })
  const reference = definition({
    key: { name: 'Reference', scope: shared },
    modelName: 'DynamicReference',
    tableName: 'dyn_reference',
    spec: {
      kind: 'standalone',
      fields: {},
      relations: [{ name: 'article', target: { kind: 'dynamic', key: article.key } }],
    },
  })
  const { schema, tables } = await compile([article, reference], { bases: ['Content'] })
  expect(schema.models.DynamicReference!.fields.articleId!.type).toBe('Int')
  const articleTable = tables.find(({ model }) => model === 'DynamicArticle')!
  expect(articleTable.columns.find(({ name }) => name === 'id')!.type).toBe('integer')
  expect(articleTable.foreignKeys).toMatchObject([
    { columns: ['id'], targetTable: 'content_base', targetColumns: ['id'] },
  ])
  const referenceTable = tables.find(({ model }) => model === 'DynamicReference')!
  expect(referenceTable.columns.find(({ name }) => name === 'articleId')!.type).toBe('integer')
  expect(referenceTable.foreignKeys).toMatchObject([
    { columns: ['articleId'], targetTable: 'dyn_article', targetColumns: ['id'] },
  ])
  expect(
    tables
      .find(({ model }) => model === 'DynamicReference')!
      .foreignKeys.map(({ columns }) => columns),
  ).toContainEqual(['articleId'])
})

test('preserves imported source and relative schema plugin resolution', async () => {
  await Bun.write(resolve(cwd, 'imported.zmodel'), 'model Imported { id String @id }')
  await Bun.write(resolve(cwd, 'plugin.zmodel'), 'attribute @@custom()')
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    'import "./imported"\ndatasource db { provider = "sqlite" }\nplugin custom { provider = "./plugin.zmodel" }\nmodel Static { id String @id @@custom }',
  )
  expect((await compile([definition()])).schema.models.Imported).toBeDefined()
})

test('rejects incompatible provider and duplicate or conflicting identifiers', async () => {
  await expect(compile([], {}, 'mysql')).rejects.toThrow('provider')
  await expect(compile([definition(), definition()])).rejects.toThrow('Duplicate')
  for (const overrides of [
    { modelName: 'bad-name' },
    { tableName: 'bad.name' },
    { modelName: 'Content' },
    { tableName: 'Content' },
  ]) {
    await expect(compile([definition(overrides)])).rejects.toThrow()
  }
})

test('rejects unsupported delegate bases and discriminator shapes', async () => {
  await expect(
    compile([definition({ spec: { kind: 'delegate', base: 'Content', fields: {} } })]),
  ).rejects.toThrow('approved')
  await expect(
    compile([definition({ spec: { kind: 'delegate', base: 'Category', fields: {} } })], {
      bases: ['Category'],
    }),
  ).rejects.toThrow('approved')
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    'datasource db { provider = "sqlite" }\nenum Kind { STATIC }\nmodel Base { id String @id type Kind @@delegate(type) }\nmodel Static extends Base { title String @@delegateMap(STATIC) }',
  )
  await expect(
    compile([definition({ spec: { kind: 'delegate', base: 'Base', fields: {} } })], {
      bases: ['Base'],
    }),
  ).rejects.toThrow('String discriminator')
})

test('rejects invalid fields, indexes, policies, and relation declarations before publication', async () => {
  const invalidSpecs = [
    { kind: 'standalone', fields: { id: { type: 'String' } } },
    { kind: 'standalone', fields: { value: { type: 'Bytes' } } },
    { kind: 'standalone', fields: {}, indexes: [[]] },
    { kind: 'standalone', fields: {}, indexes: [['missing']] },
    {
      kind: 'standalone',
      fields: {},
      relations: [{ name: 'id', target: { kind: 'static', model: 'Category' } }],
    },
    {
      kind: 'standalone',
      fields: {},
      relations: [{ name: 'category', target: { kind: 'static', model: 'Missing' } }],
    },
    {
      kind: 'standalone',
      fields: {},
      relations: [{ name: 'category', target: { kind: 'static', model: 'Category' }, fields: [] }],
    },
    {
      kind: 'standalone',
      fields: { categoryId: { type: 'String' } },
      relations: [{ name: 'category', target: { kind: 'static', model: 'Category' } }],
    },
    {
      kind: 'standalone',
      fields: {},
      relations: [
        { name: 'other', target: { kind: 'dynamic', key: { name: 'Missing', scope: shared } } },
      ],
    },
  ]
  for (const spec of invalidSpecs)
    await expect(
      compile([definition({ spec: spec as DynamicDefinition['spec'] })], {
        relationTargets: ['Category'],
      }),
    ).rejects.toThrow()
  await expect(compile([definition()], { policies: () => ['@@map("injected")'] })).rejects.toThrow(
    'allow or deny',
  )
  await expect(
    compile([definition()], { policies: () => ['@@allow("all", missing)'] }),
  ).rejects.toThrow('Invalid dynamic')
})

test('rejects missing dynamic relation keys and inherited key collisions', async () => {
  const target = definition({
    key: { name: 'Target', scope: shared },
    modelName: 'DynamicTarget',
    tableName: 'dyn_target',
    spec: { kind: 'standalone', fields: { title: { type: 'String' } } },
  })
  const missingKey = definition({
    spec: {
      kind: 'standalone',
      fields: {},
      relations: [
        {
          name: 'target',
          target: { kind: 'dynamic', key: target.key },
          fields: ['targetId'],
          references: ['missing'],
        },
      ],
    },
  })
  await expect(compile([missingKey, target])).rejects.toThrow('Unsupported dynamic relation key')

  await expect(
    compile(
      [
        definition({
          spec: {
            kind: 'standalone',
            fields: {},
            relations: [
              {
                name: 'category',
                target: { kind: 'static', model: 'Category' },
                fields: ['id'],
                references: ['id'],
              },
            ],
          },
        }),
      ],
      { relationTargets: ['Category'] },
    ),
  ).rejects.toThrow('cannot overwrite inherited keys')
})

test('rejects generated inverse relation names that collide with dynamic fields', async () => {
  const target = definition({
    key: { name: 'Target', scope: shared },
    modelName: 'DynamicTarget',
    tableName: 'dyn_target',
    spec: {
      kind: 'standalone',
      fields: { zenlev_DynamicSource_target: { type: 'String' } },
    },
  })
  const source = definition({
    modelName: 'DynamicSource',
    spec: {
      kind: 'standalone',
      fields: {},
      relations: [{ name: 'target', target: { kind: 'dynamic', key: target.key } }],
    },
  })
  await expect(compile([source, target])).rejects.toThrow('Generated inverse relation conflicts')
})

test('filters static projection diagnostics outside dynamic model source ranges', async () => {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    `
datasource db { provider = "sqlite" }
model One { id String @id twos Two[] }
model Two { id String @id ones One[] }
`,
  )
  const { tables } = await compile([definition()])
  expect(tables).toHaveLength(1)
  expect(tables[0]!.model).toBe('DynamicNote')
})

test('preserves native and enum key types on generated foreign key columns', async () => {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    `
datasource db { provider = "postgresql" }
enum Code { A B }
model Native { id String @id @db.Uuid }
model EnumTarget { id Code @id }
`,
  )
  const { tables } = await compile(
    [
      definition({
        spec: {
          kind: 'standalone',
          fields: { seen: { type: 'DateTime', nullable: true } },
          relations: [
            { name: 'native', target: { kind: 'static', model: 'Native' } },
            { name: 'coded', target: { kind: 'static', model: 'EnumTarget' } },
          ],
        },
      }),
    ],
    { relationTargets: ['Native', 'EnumTarget'] },
    'postgresql',
  )
  expect(tables[0]!.columns.find((column) => column.field === 'nativeId')!.type).toBe('uuid')
  expect(tables[0]!.columns.find((column) => column.field === 'codedId')!.enumName).toBe('Code')
})

test('preserves PostgreSQL relation namespaces when mapped names collide across schemas', async () => {
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    `
datasource db { provider = "postgresql" schemas = ["public", "left_schema", "right_schema"] }
model Left { id String @id @@map("Item") @@schema("left_schema") }
model Right { id String @id @@map("Item") @@schema("right_schema") }
`,
  )
  const { tables } = await compile(
    [
      definition({
        spec: {
          kind: 'standalone',
          fields: {},
          relations: [
            { name: 'left', target: { kind: 'static', model: 'Left' } },
            { name: 'right', target: { kind: 'static', model: 'Right' } },
          ],
        },
      }),
    ],
    { relationTargets: ['Left', 'Right'] },
    'postgresql',
  )
  expect(tables[0]!.foreignKeys).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ targetTable: 'Item', targetNamespace: 'left_schema' }),
      expect.objectContaining({ targetTable: 'Item', targetNamespace: 'right_schema' }),
    ]),
  )
})

for (const { settings, namespace } of [
  { settings: '', namespace: undefined },
  { settings: 'schemas = ["app", "public"]', namespace: 'public' },
  { settings: 'schemas = ["public"]', namespace: 'public' },
  { settings: 'schemas = ["app", "public"] defaultSchema = "app"', namespace: 'app' },
]) {
  test(`aligns PostgreSQL runtime and physical defaults for ${settings || 'no schema settings'}`, async () => {
    await Bun.write(
      resolve(cwd, 'schema.zmodel'),
      `
datasource db { provider = "postgresql" ${settings} }
enum State { OPEN CLOSED }
model Static { id String @id state State }
`,
    )
    const { schema, tables, enums } = await compile([definition()], {}, 'postgresql')
    expect(schema.provider.defaultSchema).toBe(namespace)
    expect(tables[0]!.namespace).toBe(namespace)
    expect(enums.find(({ name }) => name === 'State')!.namespace).toBe(namespace)
  })
}

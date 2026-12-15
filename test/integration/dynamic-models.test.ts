import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { PolicyPlugin } from '@zenstackhq/plugin-policy'
import { CompiledQuery, Kysely, MysqlDialect, PostgresDialect, sql } from 'kysely'
import { createPool } from 'mysql2'
import { Pool } from 'pg'
import {
  createKyselyAdapter,
  createZenlev,
  definePlugin,
  lintPlugin,
  type DynamicModelsConfig,
  type DynamicModelKey,
  type DynamicModelPlan,
  type Zenlev,
} from '../../src'
import { planDynamicDdl } from '../../src/dynamic/ddl'
import { compileDynamicSchema } from '../../src/dynamic/schema'
import type { Dialect } from '../../src/types'
import type { ApplyResult } from '../../src/types'
import { mysqlFixtureAuth } from '../fixtures/mysql'
import { createBunSqliteDialect } from '../fixtures/sqlite'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  const failures: unknown[] = []
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Dynamic test cleanup failed')
})

const shared = (name: string): DynamicModelKey => ({ name, scope: { kind: 'shared' } })
const operator = { id: 'operator', shared: true }

function expectApplied(result: ApplyResult) {
  expect(result.migrations.map(({ error }) => error).filter(Boolean)).toEqual([])
  expect(result.plan.blockers).toEqual([])
  expect(result.status).toBe('ok')
}

interface Fixture {
  readonly db: Kysely<any>
  readonly zenlev: Zenlev
  readonly namespace: string
  readonly registry: string
  readonly dialect: Dialect
  readonly url: string | undefined
  readonly options: DynamicModelsConfig
  readonly cwd: string
}

async function fixture(
  dialect: Dialect,
  policy = false,
  overrides: Partial<DynamicModelsConfig> = {},
  foreignKeys = false,
  baseKeyColumn = 'id',
): Promise<Fixture> {
  const cwd = await mkdtemp(resolve(import.meta.dir, '../.zenlev-dynamic-models-'))
  cleanups.push(() => rm(cwd, { recursive: true, force: true }))
  const namespace = 'zlv_dynamic_' + randomUUID().replaceAll('-', '').slice(0, 16)
  const registry = '_zenlev_dynamic_models'
  const url =
    dialect === 'postgresql'
      ? process.env.ZENLEV_TEST_POSTGRES_URL
      : process.env.ZENLEV_TEST_MYSQL_URL
  let db: Kysely<any>
  let dataDialect: () => ReturnType<typeof createBunSqliteDialect> | PostgresDialect | MysqlDialect
  if (dialect === 'sqlite') {
    const path = resolve(cwd, 'test.sqlite')
    dataDialect = () => {
      const sqlite = new Database(path)
      if (foreignKeys) {
        sqlite.run('PRAGMA foreign_keys = ON')
        expect(sqlite.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
      }
      return createBunSqliteDialect(sqlite)
    }
    db = new Kysely({ dialect: dataDialect() })
  } else if (dialect === 'postgresql') {
    const bootstrap = new Kysely({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString: url!, options: '-c search_path=public' }),
      }),
    })
    await sql`CREATE SCHEMA ${sql.id(namespace)}`.execute(bootstrap)
    cleanups.push(async () => {
      try {
        await sql`DROP SCHEMA ${sql.id(namespace)} CASCADE`.execute(bootstrap)
      } finally {
        await bootstrap.destroy()
      }
    })
    dataDialect = () =>
      new PostgresDialect({
        pool: new Pool({ connectionString: url!, max: 2, options: '-c search_path=' + namespace }),
      })
    db = new Kysely({ dialect: dataDialect() })
  } else {
    const bootstrap = new Kysely({
      dialect: new MysqlDialect({ pool: createPool({ uri: url!, connectionLimit: 2 }) }),
    })
    await sql`CREATE DATABASE ${sql.id(namespace)}`.execute(bootstrap)
    cleanups.push(async () => {
      try {
        await sql`DROP DATABASE ${sql.id(namespace)}`.execute(bootstrap)
      } finally {
        await bootstrap.destroy()
      }
    })
    const selected = new URL(url!)
    selected.pathname = '/' + namespace
    dataDialect = () =>
      new MysqlDialect({ pool: createPool({ uri: selected.href, connectionLimit: 2 }) })
    db = new Kysely({ dialect: dataDialect() })
  }
  cleanups.push(() => db.destroy())
  await Bun.write(
    resolve(cwd, 'schema.zmodel'),
    `
datasource db { provider = "${dialect}" }
${policy ? 'plugin policy { provider = "@zenstackhq/plugin-policy" }' : ''}
model Content {
  id String @id @default(uuid())${baseKeyColumn === 'id' ? '' : ` @map("${baseKeyColumn}")`}
  type String
  workspace String
  @@delegate(type)
  ${policy ? '@@allow("all", workspace == "a")' : ''}
}
model StaticPost extends Content { title String }
model Category { id String @id }
`,
  )
  await db.schema
    .createTable('Content')
    .addColumn(baseKeyColumn, 'varchar(191)', (column) => column.primaryKey())
    .addColumn('type', 'varchar(191)', (column) => column.notNull())
    .addColumn('workspace', 'text', (column) => column.notNull())
    .execute()
  await db.schema
    .createTable('StaticPost')
    .addColumn(baseKeyColumn, 'varchar(191)', (column) => column.primaryKey())
    .addColumn('title', 'text', (column) => column.notNull())
    .addForeignKeyConstraint('static_post_base', [baseKeyColumn], 'Content', [baseKeyColumn])
    .execute()
  await db.schema
    .createTable('Category')
    .addColumn('id', 'varchar(191)', (column) => column.primaryKey())
    .execute()
  await db.insertInto('Category').values({ id: 'category' }).execute()
  const options: DynamicModelsConfig = {
    schema: './schema.zmodel',
    bases: ['Content'],
    relationTargets: ['Category'],
    clientOptions: () => ({
      dialect: dataDialect(),
      ...(policy ? { plugins: [new PolicyPlugin()] } : {}),
    }),
    ...(policy ? { policies: () => ['@@allow("all", workspace == "a")'] } : {}),
    ...overrides,
  }
  const zenlev = await createZenlev({
    cwd,
    env: 'dynamic-test',
    adapter: createKyselyAdapter(db, dialect),
    store: { location: 'table', tableName: 'dynamic_migrations' },
    dynamicModels: options,
  })
  cleanups.push(() => zenlev.close())
  return { db, zenlev, namespace, registry, dialect, url, options, cwd }
}

async function articleIndexColumns(f: Fixture, index: string): Promise<string[]> {
  const query =
    f.dialect === 'sqlite'
      ? sql<{
          columnName: string
        }>`SELECT name AS columnName FROM pragma_index_info(${index}) ORDER BY seqno`
      : f.dialect === 'postgresql'
        ? sql<{ columnName: string }>`
          SELECT a.attname AS "columnName"
          FROM pg_index i
          JOIN pg_class idx ON idx.oid = i.indexrelid
          JOIN pg_class t ON t.oid = i.indrelid
          JOIN pg_namespace n ON n.oid = t.relnamespace
          JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, pos) ON true
          JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
          WHERE n.nspname = ${f.namespace} AND t.relname = 'news_articles' AND idx.relname = ${index}
          ORDER BY k.pos`
        : sql<{ columnName: string }>`
          SELECT COLUMN_NAME AS columnName FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = ${f.namespace} AND TABLE_NAME = 'news_articles' AND INDEX_NAME = ${index}
          ORDER BY SEQ_IN_INDEX`
  return (await query.execute(f.db)).rows.map(({ columnName }) => columnName)
}

async function namingWorker(f: Fixture, format: 'snake_case' | 'UPPER_SNAKE_CASE' = 'snake_case') {
  const { dialect } = f
  const worker = await createZenlev({
    cwd: f.cwd,
    env: 'dynamic-test',
    adapter: createKyselyAdapter(f.db, dialect),
    store: { location: 'table', tableName: 'dynamic_migrations' },
    dynamicModels: f.options,
    lint: {
      presets: [],
      overrides: [
        {
          kinds: ['column'],
          identities: [`${dialect === 'sqlite' ? 'main' : f.namespace}.news_articles.*Label`],
          rules: { 'zenlev/naming/column-case': ['error', { format: 'PascalCase' }] },
        },
        {
          kinds: ['column'],
          identities: ['*.news_articles.*', '*.news_articles'],
          rules: {
            'zenlev/naming/identifier': [
              'warn',
              { deny: ['cover_title', 'obsolete', 'news_articles'] },
            ],
          },
        },
        {
          kinds: ['foreign-key'],
          identities: ['*.long_relations.*'],
          rules: {
            'zenlev/naming/foreign-key': ['error', { template: 'category_id' }],
            'zenlev/naming/constraint': ['error', { template: 'fk_{columns}' }],
          },
        },
        {
          kinds: ['column'],
          identities: ['*.case_models.*'],
          rules: { 'zenlev/naming/column-case': 'off' },
        },
      ],
      rules: {
        'zenlev/naming/table-case': ['error', { format }],
        'zenlev/naming/table-number': ['error', { form: 'plural' }],
        'zenlev/naming/column-case': ['error', { format }],
        'zenlev/naming/identifier': ['warn', { kinds: ['table'], prefix: 'cms-' }],
        'zenlev/naming/foreign-key': ['error', { template: '{name}_ref' }],
        'zenlev/keys/primary-name': [
          'error',
          { template: dialect === 'mysql' ? 'article_key' : '{name}' },
        ],
        'zenlev/naming/constraint': [
          'error',
          {
            templates: {
              index: (format === 'snake_case' ? 'idx_' : 'new_idx_') + '{table}_{columns}',
              'foreign-key': 'fk_{table}',
              'primary-key': 'pk_{table}',
            },
          },
        ],
      },
    },
    plugins: [lintPlugin()],
  })
  cleanups.push(() => worker.close())
  return worker.dynamicModels
}

for (const dialect of ['sqlite', 'postgresql', 'mysql'] as const) {
  const testDialect = test.skipIf(
    dialect === 'postgresql'
      ? !process.env.ZENLEV_TEST_POSTGRES_URL
      : dialect === 'mysql' && !process.env.ZENLEV_TEST_MYSQL_URL,
  )
  testDialect(`${dialect} validates physical names before applying them`, async () => {
    const f = await fixture(dialect, false, {}, true, 'content_key')
    const models = await namingWorker(f)
    await models.init()
    await expect(
      models
        .create({ kind: 'standalone', name: 'DuplicatePage' })
        .addField('coverTitle', { type: 'String' })
        .addField('cover_title', { type: 'String' })
        .save(),
    ).rejects.toThrow('Multiple dynamic fields map to physical column duplicate_pages.cover_title')
    await expect(
      models
        .create({ kind: 'delegate', base: 'Content', name: 'DuplicateChild' })
        .addField('contentKey', { type: 'String' })
        .save(),
    ).rejects.toThrow(
      'Multiple dynamic fields map to physical column duplicate_children.content_key',
    )
    expect((await models.status()).saved).toEqual([])
    if (dialect !== 'sqlite') {
      await expect(
        f.zenlev.dynamicModels
          .create({ kind: 'standalone', name: 'UnmappedRelation' })
          .addRelation('x'.repeat(63), { target: { kind: 'static', model: 'Category' } })
          .save(),
      ).rejects.toThrow('Unsupported dynamic database name: ' + 'x'.repeat(63) + 'Id')
      expect((await models.status()).saved).toEqual([])
    }
    expect(
      await models
        .create({ kind: 'standalone', name: 'LongRelation' })
        .addRelation('category', {
          target: { kind: 'static', model: 'Category' },
          fields: ['x'.repeat(63)],
        })
        .apply(),
    ).toMatchObject({ status: 'ok' })
  })

  testDialect(`${dialect} keeps naming diagnostics for surviving published fields`, async () => {
    const f = await fixture(dialect)
    const models = await namingWorker(f)
    await models.init()
    await models
      .create({ kind: 'standalone', name: 'NewsArticle' })
      .addField('coverTitle', { type: 'String' })
      .addField('obsolete', { type: 'String' })
      .addField('news_articles', { type: 'String' })
      .save()
    await models
      .alter({ name: 'NewsArticle' })
      .dropField('obsolete')
      .dropField('news_articles')
      .save()
    const warning = { severity: 'warn', ruleId: 'zenlev/naming/identifier' }
    const result = await models.sync()
    expect(result.status).toBe('ok')
    const diagnostics = result.applied[0]?.diagnostics ?? []
    expect(diagnostics.filter(({ ruleId }) => ruleId === warning.ruleId)).toMatchObject([
      { ...warning, objectKind: 'table' },
      { ...warning, objectKind: 'column', message: expect.stringContaining('cover_title') },
    ])
    if (dialect === 'mysql')
      expect(diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ruleId: 'zenlev/naming/constraint',
            severity: 'warn',
            objectKind: 'primary-key',
            message: expect.stringContaining('The final generated name is unavailable'),
          }),
        ]),
      )
  })

  testDialect(
    `${dialect} publishes lint-aligned physical names and preserves them across configuration changes`,
    async () => {
      const f = await fixture(dialect, false)
      const models = await namingWorker(f)
      await models.init()
      const key = shared('NewsArticle')
      await models
        .create({ kind: 'standalone', name: key.name })
        .addField('coverTitle', { type: 'String' })
        .addRelation('category', { target: { kind: 'static', model: 'Category' } })
        .save()
      const restarted = await namingWorker(f, 'UPPER_SNAKE_CASE')
      const warning = { severity: 'warn', ruleId: 'zenlev/naming/identifier' }
      expect(await restarted.sync()).toMatchObject({
        status: 'ok',
        applied: [
          {
            diagnostics: expect.arrayContaining([
              expect.objectContaining({ ...warning, objectKind: 'table' }),
              expect.objectContaining({
                ...warning,
                objectKind: 'column',
                message: expect.stringContaining('cover_title'),
              }),
            ]),
          },
        ],
      })
      expect(
        await restarted
          .alter({ name: key.name })
          .addField('draftLabel', {
            type: 'String',
            nullable: true,
          })
          .apply(),
      ).toMatchObject({ status: 'ok' })
      const table = (await f.db.introspection.getTables()).find(
        ({ name }) => name === 'news_articles',
      )
      expect(table?.columns.map(({ name }) => name)).toEqual([
        dialect === 'mysql' ? 'article_key' : 'pk_news_articles',
        'cover_title',
        'fk_news_articles_ref',
        'DraftLabel',
      ])
      expect(
        await restarted.withClient(undefined, (db) =>
          db.getDynamicModel(key).create({ data: { coverTitle: 'Cover', draftLabel: 'Draft' } }),
        ),
      ).toMatchObject({ coverTitle: 'Cover', draftLabel: 'Draft' })
    },
  )

  testDialect(
    `${dialect} applies the reviewed delegate names after configuration changes`,
    async () => {
      const f = await fixture(dialect, false, {}, true, 'content_key')
      const models = await namingWorker(f)
      await models.init()
      const delegate = shared('GalleryEntry')
      const exact = await models.createDynamicModel(delegate, {
        kind: 'delegate',
        base: 'Content',
        fields: { heroImage: { type: 'String', nullable: true } },
      })

      const restarted = await namingWorker(f, 'UPPER_SNAKE_CASE')
      const warning = { severity: 'warn', ruleId: 'zenlev/naming/identifier' }
      const applied = await restarted.apply(exact)
      expectApplied(applied)
      expect(applied.diagnostics).toEqual(
        expect.arrayContaining([expect.objectContaining({ ...warning, objectKind: 'table' })]),
      )
      const delegateSql = exact.changes
        .flatMap(({ sql }) => sql ?? [])
        .join(' ')
        .replace(/["`]/g, '')
      if (dialect !== 'mysql')
        expect(delegateSql).toContain('constraint pk_gallery_entries primary key (content_key)')
      expect(delegateSql).toContain('constraint fk_gallery_entries foreign key (content_key)')
      expect(
        await restarted.withClient(undefined, (db) =>
          db.getDynamicModel(delegate).create({ data: { workspace: 'a', heroImage: 'image' } }),
        ),
      ).toMatchObject({ heroImage: 'image' })
    },
  )

  testDialect(
    `${dialect} retains reused physical indexes across configuration changes`,
    async () => {
      const f = await fixture(dialect)
      const models = await namingWorker(f)
      await models.init()
      const key = shared('NewsArticle')
      expect(
        await models
          .create({ kind: 'standalone', name: key.name })
          .addField('coverTitle', { type: 'String' })
          .addIndex('byCover', { fields: ['coverTitle'] })
          .addRelation('category', { target: { kind: 'static', model: 'Category' } })
          .apply(),
      ).toMatchObject({ status: 'ok' })
      const restarted = await namingWorker(f, 'UPPER_SNAKE_CASE')
      expect(
        await restarted
          .alter({ name: key.name })
          .dropIndex('byCover')
          .addIndex('renamedLookup', { fields: ['coverTitle'] })
          .addIndex('byCategory', { fields: ['categoryId'] })
          .apply(),
      ).toMatchObject({ status: 'ok' })
      expect(await articleIndexColumns(f, 'idx_news_articles_cover_title')).toEqual(['cover_title'])
      expect(await articleIndexColumns(f, 'new_idx_news_articles_cover_title')).toEqual([])
      expect(await articleIndexColumns(f, 'new_idx_news_articles_fk_news_articles_ref')).toEqual([
        'fk_news_articles_ref',
      ])
      await expect(
        models
          .alter({ name: key.name })
          .dropIndex('renamedLookup')
          .dropField('coverTitle')
          .addField('cover_title', { type: 'String' })
          .apply(),
      ).rejects.toThrow('reuses an existing physical column')
    },
  )

  testDialect(`${dialect} renames the physical index when its definition changes`, async () => {
    const f = await fixture(dialect)
    const models = await namingWorker(f)
    await models.init()
    const key = shared('NewsArticle')
    expect(
      await models
        .create({ kind: 'standalone', name: key.name })
        .addField('coverTitle', { type: 'String' })
        .addField('draftLabel', { type: 'String', nullable: true })
        .addIndex('byCover', { fields: ['coverTitle'] })
        .apply(),
    ).toMatchObject({ status: 'ok' })
    const restarted = await namingWorker(f, 'UPPER_SNAKE_CASE')
    expect(
      await restarted
        .alter({ name: key.name })
        .alterIndex('byCover', {
          fields: ['draftLabel'],
        })
        .apply(),
    ).toMatchObject({ status: 'ok' })
    const revised = (await restarted.status()).definitions.find(
      ({ key: entry }) => entry.name === key.name,
    )
    const replacement = 'new_idx_news_articles_DraftLabel'
    expect(revised?.storageNames?.indexes.byCover).toBe(replacement)
    expect(await articleIndexColumns(f, replacement)).toEqual(['DraftLabel'])
    expect(await articleIndexColumns(f, 'idx_news_articles_cover_title')).toEqual([])
  })
}

test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'PostgreSQL reports a manually renamed dynamic index as drift',
  async () => {
    const f = await fixture('postgresql')
    const models = await namingWorker(f)
    await models.init()
    expect(
      await models
        .create({ kind: 'standalone', name: 'NewsArticle' })
        .addField('coverTitle', { type: 'String' })
        .addIndex('byCover', { fields: ['coverTitle'] })
        .apply(),
    ).toMatchObject({ status: 'ok' })
    expect(await models.verify()).toMatchObject({ drift: [] })
    await sql`ALTER INDEX idx_news_articles_cover_title RENAME TO manually_renamed_index`.execute(
      f.db,
    )
    expect(await models.verify()).toMatchObject({
      drift: [{ table: f.namespace + '.news_articles', reason: 'shape-mismatch' }],
    })
  },
)

test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'PostgreSQL distinguishes case when replacing a physical column',
  async () => {
    const f = await fixture('postgresql')
    const models = await namingWorker(f)
    await models.init()
    expect(
      await models
        .create({ kind: 'standalone', name: 'CaseModel' })
        .addField('label', { type: 'String', nullable: true })
        .apply(),
    ).toMatchObject({ status: 'ok' })
    expect(
      await models
        .alter({ name: 'CaseModel' })
        .dropField('label')
        .addField('Label', { type: 'String', nullable: true })
        .apply(),
    ).toMatchObject({ status: 'ok' })
  },
)

test('enforces configured naming restrictions without losing tenant table identity', async () => {
  const f = await fixture('sqlite')
  const service = await createZenlev({
    cwd: f.cwd,
    env: 'dynamic-test',
    adapter: createKyselyAdapter(f.db, 'sqlite'),
    store: { location: 'table', tableName: 'dynamic_migrations' },
    dynamicModels: f.options,
    lint: {
      presets: [],
      rules: {
        'zenlev/naming/table-case': ['error', { format: 'kebab-case' }],
        'zenlev/naming/identifier': [
          'error',
          { kinds: ['table'], prefix: 'cms-', suffix: '-data', deny: ['cms-blocked-data'] },
        ],
      },
    },
  })
  cleanups.push(() => service.close())
  const models = service.dynamicModels
  await models.init()
  await expect(models.create({ kind: 'standalone', name: 'Blocked' }).save()).rejects.toThrow(
    'must choose an allowed name',
  )
  expect((await models.status()).saved).toEqual([])
  expect(
    await models
      .fromJSON(
        ['alpha', 'beta'].map((owner) => ({
          name: 'TenantPage',
          owner,
          kind: 'standalone',
          fields: {},
        })),
      )
      .sync(),
  ).toMatchObject({ status: 'ok' })
  const names = (await models.status()).definitions.map(({ tableName }) => tableName)
  expect(new Set(names).size).toBe(2)
  expect(names.every((name) => /^cms-zlv-[\da-f]+-tenant-page-data$/.test(name))).toBe(true)
  expect((await f.db.introspection.getTables()).map(({ name }) => name)).toEqual(
    expect.arrayContaining(names),
  )
})

test('keeps the opt-in registry and actor permissions separate from static migration commands', async () => {
  const f = await fixture('sqlite', false, { tableName: '_custom_registry', namespace: 'models' })
  const disabled = await createZenlev({ cwd: f.cwd, adapter: createKyselyAdapter(f.db, 'sqlite') })
  cleanups.push(() => disabled.close())
  await expect(disabled.dynamicModels.init()).rejects.toThrow('not enabled')
  expect(
    (await f.zenlev.db.push({ dryRun: true, dropMissingTables: 'skip' })).changes.missingTables,
  ).not.toContainEqual(expect.objectContaining({ name: '_custom_registry' }))
  await f.db.schema
    .createTable('_custom_registry')
    .addColumn('id', 'text')
    .addColumn('payload', 'text')
    .execute()
  await expect(f.zenlev.dynamicModels.init()).rejects.toThrow('not initialized')
  await f.db.schema.dropTable('_custom_registry').execute()
  await f.zenlev.dynamicModels.init()
  await f.zenlev.dynamicModels.init()
  const conflict = await createZenlev({
    cwd: f.cwd,
    adapter: createKyselyAdapter(f.db, 'sqlite'),
    dynamicModels: f.options,
    store: { location: 'table', tableName: '_custom_registry' },
  })
  cleanups.push(() => conflict.close())
  await expect(conflict.dynamicModels.init()).rejects.toThrow('conflicts with migration ledger')

  const { dynamicModels } = f.zenlev
  expect(() => dynamicModels.forActor({ id: ' ' })).toThrow('Invalid dynamic model actor')
  const admin = dynamicModels.forActor(operator)
  const key = { name: 'Private', scope: { kind: 'tenant', owner: 'workspace' } } as const
  const editor = dynamicModels.forActor({ id: 'editor', owners: ['workspace'] })
  const spec = { kind: 'standalone', fields: { subject: { type: 'String' } } } as const
  await expect(admin.createDynamicModel(key, spec)).rejects.toThrow('cannot manage')
  await expect(editor.createDynamicModel(shared('Shared'), spec)).rejects.toThrow('cannot manage')
  await expect(editor.deleteDynamicModel(key)).rejects.toThrow('does not exist')
  const first = await editor.createDynamicModel(key, spec)
  const stale = await admin.createDynamicModel(shared('Shared'), spec)
  expect((await admin.status()).pending).toEqual([stale])
  expect((await editor.status()).pending).toEqual([first])
  await expect(admin.apply(first)).rejects.toThrow('unknown or unavailable')
  expectApplied(await editor.apply(first))
  await expect(admin.apply(stale)).rejects.toThrow('Stale dynamic migration')
  await expect(editor.createDynamicModel(key, spec)).rejects.toThrow('already exists')
  await expect(editor.updateDynamicModel(key, spec)).rejects.toThrow('unchanged')
  await expect(
    editor.updateDynamicModel(key, { kind: 'delegate', base: 'Content', fields: {} }),
  ).rejects.toThrow('cannot change its storage kind')
  const status = await dynamicModels.status()
  const plan = await f.zenlev.db.push({ dryRun: true, dropMissingTables: 'apply' })
  expect(JSON.stringify(plan.changes)).not.toContain(status.definitions[0]!.tableName)
  expect(JSON.stringify(plan.changes)).not.toContain('_custom_registry')
  expect((await f.zenlev.migrate.status({ namespace: ['models'] })).map(({ id }) => id)).toEqual([
    first.migrationId,
  ])
})

test('reports successful dynamic queries independently from the callback data', async () => {
  const f = await fixture('sqlite')
  const outcomes: string[] = []
  const zenlev = await createZenlev({
    cwd: f.cwd,
    adapter: createKyselyAdapter(f.db, 'sqlite'),
    dynamicModels: f.options,
    plugins: [
      definePlugin({
        name: 'capture-query-outcome',
        setup(api) {
          api.onAfterCommand((_context, result) => {
            outcomes.push(result.status)
          })
        },
      }),
    ],
  })
  cleanups.push(() => zenlev.close())
  await zenlev.dynamicModels.init()
  expect(await zenlev.dynamicModels.withClient(undefined, () => ({ status: 'failed' }))).toEqual({
    status: 'failed',
  })
  expect(outcomes).toEqual(['ok', 'ok'])
})

test('detects a configured registry name hidden from SQLite introspection', async () => {
  const f = await fixture('sqlite', false, { tableName: 'kysely_migration' })
  await f.zenlev.dynamicModels.init()
  await f.zenlev.dynamicModels.init()
  expect(await f.zenlev.dynamicModels.status()).toMatchObject({ revision: 0 })
})

test.skipIf(!process.env.ZENLEV_TEST_MYSQL_URL)(
  'recovers an empty interrupted MySQL registry but does not adopt existing rows',
  async () => {
    const f = await fixture('mysql')
    await f.db.schema
      .createTable(f.registry)
      .addColumn('id', 'varchar(64)', (column) => column.primaryKey())
      .addColumn('payload', sql`longtext`, (column) => column.notNull())
      .execute()
    await f.db.insertInto(f.registry).values({ id: 'unrelated', payload: '{}' }).execute()
    await expect(f.zenlev.dynamicModels.init()).rejects.toThrow('Refusing to adopt')
    await f.db.deleteFrom(f.registry).where('id', '=', 'unrelated').execute()
    await f.zenlev.dynamicModels.init()
    expect(await f.zenlev.dynamicModels.status()).toMatchObject({ revision: 0 })
  },
)

test('blocks cross-tenant base queries and generated inverse relations without row policies', async () => {
  const { zenlev } = await fixture('sqlite')
  const models = zenlev.dynamicModels
  await models.init()
  const owner = models.forActor({ id: 'owner', owners: ['alpha'] })
  const other = models.forActor({ id: 'other', owners: ['beta'] })
  const article = { name: 'Article', scope: { kind: 'tenant', owner: 'alpha' } } as const
  expect(
    await owner
      .fromJSON([
        {
          kind: 'delegate',
          base: 'Content',
          owner: 'alpha',
          name: 'Article',
          fields: {},
          relations: [{ name: 'category', target: { kind: 'static', model: 'Category' } }],
        },
      ])
      .sync(),
  ).toMatchObject({ status: 'ok' })
  const [definition] = (await owner.status()).definitions
  const inverse = 'zenlev_' + definition!.modelName + '_category'
  const row = await owner.withClient(undefined, (db) =>
    db.getDynamicModel(article).create({
      data: { workspace: 'alpha', category: { connect: { id: 'category' } } },
    }),
  )
  await owner.withClient(undefined, async (db) => {
    expect(await db.content!.findMany()).toHaveLength(1)
    expect(await db.category!.findMany({ include: { [inverse]: true } })).toMatchObject([
      { [inverse]: [{ id: row.id }] },
    ])
  })
  await other.withClient(undefined, async (db) => {
    expect(await db.category!.findMany()).toEqual([{ id: 'category' }])
    const include: Record<string, boolean> = {}
    const query = db.category!.findMany({ include })
    include[inverse] = true
    expect(await query).toEqual([{ id: 'category' }])
    expect(() => db.getDynamicModel(article)).toThrow('not available in this scope')
    await expect(db.content!.findMany()).rejects.toThrow('outside this scope')
    await expect(db.content!.delete({ where: { id: row.id } })).rejects.toThrow(
      'outside this scope',
    )
    for (const args of [
      { include: { [inverse]: true } },
      { select: { _count: { select: { [inverse]: true } } } },
      { where: { OR: [{ [inverse]: { some: { id: row.id } } }] } },
    ]) {
      await expect(db.category!.findMany(args)).rejects.toThrow('outside this scope')
    }
  })
  expect(
    await owner.withClient(undefined, (db) => db.getDynamicModel(article).findMany()),
  ).toHaveLength(1)
})

test('blocks static schema drops that would cascade into dynamic delegate rows', async () => {
  const f = await fixture('sqlite')
  const models = f.zenlev.dynamicModels
  await models.init()
  const key = shared('Article')
  expect(
    await models.create({ name: key.name, kind: 'delegate', base: 'Content' }).apply(),
  ).toMatchObject({ status: 'ok' })
  await models.withClient(undefined, (db) =>
    db.getDynamicModel(key).create({ data: { workspace: 'a' } }),
  )
  const [definition] = (await models.status()).definitions
  await Bun.write(
    resolve(f.cwd, 'before.zmodel'),
    'datasource db { provider = "sqlite" }\nmodel Content { id String @id }\nmodel Category { id String @id }',
  )
  await Bun.write(
    resolve(f.cwd, 'schema.zmodel'),
    `
datasource db { provider = "sqlite" }
model Category { id String @id }
`,
  )
  expect(await f.zenlev.db.push({ dropMissingTables: 'apply' })).toMatchObject({
    status: 'blocked',
    changes: {
      blockers: expect.arrayContaining([
        expect.objectContaining({ code: 'DROP_TABLE_DEPENDENCY', table: 'Content' }),
      ]),
    },
  })
  expect(await f.db.selectFrom(definition!.tableName).selectAll().execute()).toHaveLength(1)
  await expect(
    f.zenlev.migrate.create({
      fromSchema: 'before.zmodel',
      name: 'remove_base',
      dropMissingTables: 'apply',
    }),
  ).rejects.toThrow('A preserved table references the selected table drop')
})

test('blocks removing a static unique key used by a dynamic foreign key', async () => {
  const f = await fixture('sqlite')
  const models = f.zenlev.dynamicModels
  const path = resolve(f.cwd, 'schema.zmodel')
  const original = await Bun.file(path).text()
  await Bun.write(
    path,
    original.replace(
      'model Category { id String @id }',
      'model Category { id String @id slug String? @unique }',
    ),
  )
  await f.db.schema.alterTable('Category').addColumn('slug', 'text').execute()
  await f.db.schema.createIndex('category_slug').unique().on('Category').column('slug').execute()
  await models.init()
  expect(
    await models
      .create({ kind: 'standalone', name: 'Article' })
      .addRelation('category', {
        target: { kind: 'static', model: 'Category' },
        references: ['slug'],
      })
      .apply(),
  ).toMatchObject({ status: 'ok' })
  await Bun.write(
    path,
    original.replace(
      'model Category { id String @id }',
      'model Category { id String @id slug String? }',
    ),
  )
  expect(await f.zenlev.db.push({ dropMissingTables: 'apply' })).toMatchObject({
    status: 'blocked',
    changes: {
      blockers: expect.arrayContaining([
        expect.objectContaining({ code: 'INDEX_DEPENDENCY', table: 'Category' }),
      ]),
    },
  })
})

test('blocks static planning from taking ownership of missing registered storage', async () => {
  const f = await fixture('sqlite')
  const models = f.zenlev.dynamicModels
  await models.init()
  expect(await models.create({ name: 'Article', kind: 'standalone' }).apply()).toMatchObject({
    status: 'ok',
  })
  const [definition] = (await models.status()).definitions
  const table = definition!.tableName
  await f.db.schema.dropTable(table).execute()
  for (const spelling of [table, table.toUpperCase()]) {
    await Bun.write(
      resolve(f.cwd, 'schema.zmodel'),
      `
datasource db { provider = "sqlite" }
model Collision { id String @id @@map("${spelling}") }
`,
    )
    const plan = await f.zenlev.db.push({ dropMissingTables: 'apply' })
    expect(plan).toMatchObject({
      status: 'blocked',
      changes: {
        blockers: expect.arrayContaining([
          expect.objectContaining({ code: 'MANAGED_TABLE_OWNERSHIP', table }),
        ]),
      },
    })
  }
  expect(
    (await f.db.introspection.getTables()).some(({ name }) => name.toLowerCase() === table),
  ).toBe(false)
})

test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'blocks removal of a PostgreSQL unique index that backs a reordered foreign key',
  async () => {
    const f = await fixture('postgresql', false, { relationTargets: ['Parent'] })
    await sql`CREATE TABLE "Parent" (id TEXT PRIMARY KEY, a INTEGER NOT NULL, b INTEGER NOT NULL)`.execute(
      f.db,
    )
    await sql`CREATE UNIQUE INDEX parent_pair ON "Parent" (a, b)`.execute(f.db)
    const source = `
datasource db { provider = "postgresql" schemas = ["${f.namespace}"] defaultSchema = "${f.namespace}" }
model Parent {
  id String @id
  a Int
  b Int
  @@schema("${f.namespace}")
`
    const schema = resolve(f.cwd, 'schema.zmodel')
    await Bun.write(schema, source + '  @@unique([b, a])\n}')
    const models = f.zenlev.dynamicModels
    await models.init()
    expect(
      await models
        .create({ kind: 'standalone', name: 'Child' })
        .addRelation('parent', {
          target: { kind: 'static', model: 'Parent' },
          references: ['b', 'a'],
        })
        .apply(),
    ).toMatchObject({ status: 'ok' })
    await Bun.write(schema, source + '}')
    const result = await f.zenlev.db.push({ dryRun: true, dropMissingTables: 'skip' })
    expect(result.changes.blockers).toContainEqual(
      expect.objectContaining({ code: 'INDEX_DEPENDENCY', table: f.namespace + '.Parent' }),
    )
  },
)

test('generates a static schema migration when the dynamic registry owns no tables', async () => {
  const f = await fixture('sqlite')
  await f.zenlev.dynamicModels.init()
  const source = 'datasource db { provider = "sqlite" }\nmodel Category { id String @id'
  await Bun.write(resolve(f.cwd, 'before.zmodel'), source + ' }')
  await Bun.write(resolve(f.cwd, 'schema.zmodel'), source + '\nlabel String?\n}')
  const plan = await f.zenlev.migrate.create({
    name: 'category_label',
    fromSchema: 'before.zmodel',
  })
  expect(await Bun.file(plan.filePath).text()).toContain('label')
  expect(
    (await f.db.introspection.getTables()).find(({ name }) => name === 'Category')?.columns,
  ).toHaveLength(1)
})

test('refuses to remove delegate base rows with a mutating SQLite self-reference', async () => {
  const f = await fixture('sqlite', false, {}, true)
  const models = f.zenlev.dynamicModels
  const key = shared('Article')
  await models.init()
  expect(
    await models.create({ kind: 'delegate', base: 'Content', name: key.name }).apply(),
  ).toMatchObject({
    status: 'ok',
  })
  const child = await models.withClient(undefined, (db) =>
    db.getDynamicModel(key).create({ data: { workspace: 'a' } }),
  )
  await sql`ALTER TABLE "Content" ADD COLUMN "parentId" TEXT REFERENCES "content"("id") ON DELETE CASCADE`.execute(
    f.db,
  )
  await f.db
    .insertInto('Content')
    .values({
      id: 'retained',
      type: 'StaticPost',
      workspace: 'a',
      parentId: child.id,
    })
    .execute()
  await expect(models.forActor(operator).deleteDynamicModel(key)).rejects.toThrow(
    'self-referential',
  )
  expect(
    await f.db.selectFrom('Content').select('id').where('id', '=', 'retained').execute(),
  ).toEqual([{ id: 'retained' }])
})

for (const dialect of ['sqlite', 'postgresql'] as const) {
  test.skipIf(dialect === 'postgresql' && !process.env.ZENLEV_TEST_POSTGRES_URL)(
    `${dialect} checks only surviving delegate rows for a statement-end self-reference`,
    async () => {
      const f = await fixture(dialect, false, {}, true)
      const models = f.zenlev.dynamicModels
      const key = shared('DeletionGroup')
      await models.init()
      const admin = models.forActor(operator)
      expectApplied(
        await admin.apply(
          await admin.createDynamicModel(key, {
            kind: 'delegate',
            base: 'Content',
            fields: {},
          }),
        ),
      )
      const [parent, child] = await models.withClient(undefined, async (db) => {
        const subtype = db.getDynamicModel(key)
        return [
          await subtype.create({ data: { workspace: 'a' } }),
          await subtype.create({ data: { workspace: 'a' } }),
        ]
      })
      const action = dialect === 'sqlite' ? 'no action' : 'restrict'
      await f.db.schema
        .alterTable('Content')
        .addColumn('parentId', 'varchar(191)', (column) =>
          column.references('Content.id').onDelete(action),
        )
        .execute()
      await f.db
        .updateTable('Content')
        .set({ parentId: parent!.id })
        .where('id', '=', child!.id)
        .execute()
      await f.db
        .insertInto('Content')
        .values({
          id: 'survivor',
          type: 'StaticPost',
          workspace: 'a',
          parentId: parent!.id,
        })
        .execute()
      await expect(admin.deleteDynamicModel(key)).rejects.toThrow('inbound references')
      await f.db
        .updateTable('Content')
        .set({ parentId: null })
        .where('id', '=', 'survivor')
        .execute()
      expectApplied(
        await admin.apply(await admin.deleteDynamicModel(key, { retention: { table: 'destroy' } })),
      )
      expect(await f.db.selectFrom('Content').select('id').execute()).toEqual([{ id: 'survivor' }])
    },
  )
}

test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'refuses retained PostgreSQL deletion when the migration role cannot archive every row',
  async () => {
    const f = await fixture('postgresql')
    const models = f.zenlev.dynamicModels
    await models.init()
    expect(await models.create({ kind: 'standalone', name: 'Article' }).apply()).toMatchObject({
      status: 'ok',
    })
    const definitions = (await models.status()).definitions
    const article = definitions[0]!
    const base = { cwd: f.cwd, config: f.options, dialect: 'postgresql' } as const
    const actual = await compileDynamicSchema({ ...base, definitions })
    const desired = await compileDynamicSchema({ ...base, definitions: [] })
    const role = f.namespace + '_archive'
    const table = sql.id(f.namespace, article.tableName)
    await sql`CREATE ROLE ${sql.id(role)} NOLOGIN NOSUPERUSER NOBYPASSRLS`.execute(f.db)
    cleanups.unshift(async () => {
      const bootstrap = new Kysely({
        dialect: new PostgresDialect({ pool: new Pool({ connectionString: f.url! }) }),
      })
      try {
        await sql`DROP ROLE ${sql.id(role)}`.execute(bootstrap)
      } finally {
        await bootstrap.destroy()
      }
    })
    await f.db.insertInto(article.tableName).values({ id: 'hidden' }).execute()
    await sql`GRANT USAGE ON SCHEMA ${sql.id(f.namespace)} TO ${sql.id(role)}`.execute(f.db)
    await sql`ALTER TABLE ${table} OWNER TO ${sql.id(role)}`.execute(f.db)
    await sql`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`.execute(f.db)
    await sql`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`.execute(f.db)
    await f.db.transaction().execute(async (db) => {
      await sql`SET LOCAL ROLE ${sql.id(role)}`.execute(db)
      expect(await db.selectFrom(article.tableName).select('id').execute()).toEqual([])
      await expect(
        planDynamicDdl({
          db,
          dialect: 'postgresql',
          id: 'restricted-retention',
          actual,
          desired,
          previous: article,
          defaultRetention: undefined,
          retention: { table: 'retain' },
          applying: true,
        }),
      ).rejects.toThrow('row-level security limits visibility')
    })
    expect(await f.db.selectFrom(article.tableName).select('id').execute()).toEqual([
      { id: 'hidden' },
    ])
  },
)

test.skipIf(!process.env.ZENLEV_TEST_MYSQL_URL)(
  'keeps a supporting MySQL foreign key index when replacing and dropping a composite index',
  async () => {
    const f = await fixture('mysql')
    const models = f.zenlev.dynamicModels
    const ref = { name: 'Article' }
    await models.init()
    expect(
      await models
        .create({ ...ref, kind: 'standalone' })
        .addField('sortKey', { type: 'Int' })
        .addRelation('category', { target: { kind: 'static', model: 'Category' } })
        .addIndex('byCategory', { fields: ['categoryId', 'sortKey'] })
        .apply(),
    ).toMatchObject({ status: 'ok' })
    const article = (await models.status()).definitions[0]!
    expect(
      await models
        .alter(ref)
        .addField('nextSort', { type: 'Int', nullable: true })
        .alterIndex('byCategory', { fields: ['categoryId', 'nextSort'] })
        .apply(),
    ).toMatchObject({ status: 'ok', applied: [{ revision: 2 }] })
    expect(await models.alter(ref).dropIndex('byCategory').apply()).toMatchObject({
      status: 'ok',
      applied: [{ revision: 3 }],
    })
    const { rows } = await sql<{ columnName: string }>`
      SELECT column_name AS columnName FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = ${article.tableName}
        AND column_name IN ('categoryId', 'sortKey', 'nextSort')`.execute(f.db)
    expect(rows).toEqual([{ columnName: 'categoryId' }])
    expect(await models.verify()).toMatchObject({ ready: true, revision: 3 })
  },
)

test.skipIf(!process.env.ZENLEV_TEST_MYSQL_URL)(
  'creates a replacement MySQL index on existing foreign key columns before dropping its predecessor',
  async () => {
    const f = await fixture('mysql')
    const models = f.zenlev.dynamicModels
    const ref = { name: 'Article' }
    await models.init()
    expect(
      await models
        .create({ ...ref, kind: 'standalone' })
        .addField('sortKey', { type: 'Int' })
        .addRelation('category', { target: { kind: 'static', model: 'Category' } })
        .addIndex('lookup', { fields: ['categoryId', 'sortKey'] })
        .apply(),
    ).toMatchObject({ status: 'ok' })
    const result = await models
      .alter(ref)
      .alterIndex('lookup', { fields: ['categoryId'] })
      .apply()
    expect(result).toMatchObject({
      status: 'ok',
      applied: [{ changes: [{ kind: 'create-index' }, { kind: 'drop-index' }] }],
    })
  },
)

test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'protects the activated namespace and keeps same-named static tables visible',
  async () => {
    const f = await fixture('postgresql')
    const models = f.zenlev.dynamicModels
    await models.init()
    expect(await models.create({ name: 'Article', kind: 'standalone' }).apply()).toMatchObject({
      status: 'ok',
    })
    const [definition] = (await models.status()).definitions
    const external = f.namespace + '_external'
    const table = definition!.tableName
    await f.db.schema.createSchema(external).execute()
    cleanups.push(() => f.db.schema.dropSchema(external).cascade().execute())
    await f.db.schema
      .withSchema(external)
      .createTable(table)
      .addColumn('id', 'text', (column) => column.primaryKey())
      .execute()
    await Bun.write(
      resolve(f.cwd, 'schema.zmodel'),
      `
datasource db { provider = "postgresql" schemas = ["${external}", "${f.namespace}"] defaultSchema = "${external}" }
model Anchor { id String @id @@schema("${external}") }
`,
    )
    const plan = await f.zenlev.db.push({ dryRun: true, dropMissingTables: 'apply' })
    expect(plan.changes.missingTables.filter(({ name }) => name === table)).toEqual([
      { id: external + '.' + table, name: table, namespace: external, referencedBy: [] },
    ])
    await expect(models.withClient(undefined, () => undefined)).rejects.toThrow('namespace')
    const control = await f.db
      .selectFrom(f.registry)
      .select('payload')
      .where('id', '=', 'control')
      .executeTakeFirstOrThrow()
    const { tableNamespaces: _tableNamespaces, ...legacy } = JSON.parse(control.payload as string)
    await f.db
      .updateTable(f.registry)
      .set({ payload: JSON.stringify(legacy) })
      .where('id', '=', 'control')
      .execute()
    expect(await models.verify()).toMatchObject({
      ready: false,
      drift: [{ table: f.namespace + '.' + table, reason: 'shape-mismatch' }],
    })
    await expect(models.withClient(undefined, () => undefined)).rejects.toThrow('namespace')
  },
)

test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'queries the implicit public dynamic namespace with an application first search path',
  async () => {
    const f = await fixture('postgresql')
    const dataDialect = () =>
      new PostgresDialect({
        pool: new Pool({
          connectionString: f.url!,
          options: '-c search_path=' + f.namespace + ',public',
        }),
      })
    const connection = new Kysely({ dialect: dataDialect() })
    cleanups.push(() => connection.destroy())
    await Bun.write(
      resolve(f.cwd, 'schema.zmodel'),
      `datasource db { provider = "postgresql" schemas = ["${f.namespace}", "public"] }
model Category { id String @id @@schema("${f.namespace}") }`,
    )
    const zenlev = await createZenlev({
      cwd: f.cwd,
      adapter: createKyselyAdapter(connection, 'postgresql'),
      store: { location: 'table', tableName: 'dynamic_migrations' },
      dynamicModels: { ...f.options, clientOptions: () => ({ dialect: dataDialect() }) },
    })
    cleanups.push(() => zenlev.close())
    const models = zenlev.dynamicModels
    const owner = f.namespace
    const key = { name: 'ImplicitPublic', scope: { kind: 'tenant', owner } } as const
    await models.init()
    const admin = models.forActor({ id: 'editor', owners: [owner] })
    const plan = await admin.createDynamicModel(key, {
      kind: 'standalone',
      fields: { title: { type: 'String' } },
    })
    const table = plan.changes.find(({ kind }) => kind === 'create-table')!.table
    const physical = f.db.schema.withSchema('public')
    cleanups.push(() => physical.dropTable(table).ifExists().execute())
    expectApplied(await admin.apply(plan))
    expect(await models.verify()).toMatchObject({ ready: true })
    const row = await admin.withClient(undefined, (db) =>
      db.getDynamicModel(key).create({ data: { title: 'Found' } }),
    )
    expect(await f.db.withSchema('public').selectFrom(table).selectAll().execute()).toEqual([row])
  },
)

test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'finds a registry and protects legacy archives after the search path changes',
  async () => {
    const f = await fixture('postgresql')
    const models = f.zenlev.dynamicModels
    const key = shared('LegacyArticle')
    await models.init()
    expect(await models.create({ kind: 'standalone', name: key.name }).apply()).toMatchObject({
      status: 'ok',
    })
    const drop = await models.forActor(operator).deleteDynamicModel(key, {
      retention: { table: 'retain' },
    })
    const archive = drop.changes.find(({ archive }) => archive)!.archive!
    expectApplied(await models.apply(drop))
    for (const id of ['control', 'plan:' + drop.id]) {
      const row = await f.db
        .selectFrom(f.registry)
        .select('payload')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
      const { tableNamespaces: _tableNamespaces, ...legacy } = JSON.parse(row.payload as string)
      await f.db
        .updateTable(f.registry)
        .where('id', '=', id)
        .set({ payload: JSON.stringify(legacy) })
        .execute()
    }
    const next = f.namespace + '_next'
    await f.db.schema.createSchema(next).execute()
    cleanups.push(() => f.db.schema.dropSchema(next).cascade().execute())
    const connection = new Kysely({
      dialect: new PostgresDialect({
        pool: new Pool({
          connectionString: f.url!,
          options: '-c search_path=' + next + ',' + f.namespace,
        }),
      }),
    })
    cleanups.push(() => connection.destroy())
    await Bun.write(
      resolve(f.cwd, 'schema.zmodel'),
      `
datasource db { provider = "postgresql" schemas = ["${next}", "${f.namespace}"] defaultSchema = "${next}" }
model Anchor { id String @id @@schema("${next}") }
`,
    )
    const zenlev = await createZenlev({
      cwd: f.cwd,
      env: 'dynamic-test',
      adapter: createKyselyAdapter(connection, 'postgresql'),
      store: { location: 'table', tableName: 'dynamic_migrations' },
      dynamicModels: f.options,
    })
    cleanups.push(() => zenlev.close())
    await zenlev.dynamicModels.init()
    expect(await zenlev.dynamicModels.status()).toMatchObject({ revision: 2 })
    const plan = await zenlev.db.push({ dryRun: true, dropMissingTables: 'apply' })
    expect(plan.changes.missingTables.map(({ name }) => name)).toContain('Content')
    expect(plan.changes.missingTables.map(({ name }) => name)).not.toContain(archive)
    await connection.schema.withSchema(next).createTable(archive).addColumn('id', 'text').execute()
    await expect(zenlev.db.push({ dropMissingTables: 'apply' })).rejects.toThrow(
      'Inspect these tables before applying static changes: ' +
        f.namespace +
        '.' +
        archive +
        ', ' +
        next +
        '.' +
        archive,
    )
  },
)

test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'requires a fresh PostgreSQL preview when a legacy plan did not record its archive namespace',
  async () => {
    const f = await fixture('postgresql')
    const models = f.zenlev.dynamicModels
    const key = shared('LegacyArchive')
    await models.init()
    expect(await models.create({ kind: 'standalone', name: key.name }).apply()).toMatchObject({
      status: 'ok',
    })
    const table = (await models.status()).definitions[0]!.tableName
    await f.db.insertInto(table).values({ id: 'keep' }).execute()
    const deletion = await models.forActor(operator).deleteDynamicModel(key, {
      retention: { table: 'retain' },
    })
    const id = 'plan:' + deletion.id
    const plan = await f.db
      .selectFrom(f.registry)
      .select('payload')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const { tableNamespaces: _tableNamespaces, ...legacy } = JSON.parse(plan.payload as string)
    await f.db
      .updateTable(f.registry)
      .set({ payload: JSON.stringify(legacy) })
      .where('id', '=', id)
      .execute()
    expect(await models.apply(deletion)).toMatchObject({
      status: 'failed',
      migrations: [{ error: expect.stringContaining('archive namespace was not recorded') }],
    })
    expect(await f.db.selectFrom(table).select('id').execute()).toEqual([{ id: 'keep' }])
    const archive = deletion.changes.find(({ archive }) => archive)?.archive
    expect((await f.db.introspection.getTables()).some(({ name }) => name === archive)).toBe(false)
  },
)

test('preserves SQLite custom triggers and refuses a colliding physical table', async () => {
  const f = await fixture('sqlite')
  await f.zenlev.dynamicModels.init()
  const admin = f.zenlev.dynamicModels.forActor(operator)
  const key = shared('Triggered')
  const spec = { kind: 'standalone', fields: { title: { type: 'String' } } } as const
  const plan = await admin.createDynamicModel(key, spec)
  const table = plan.changes[0]!.table
  await f.db.schema.createTable(table).addColumn('foreign_id', 'text').execute()
  await expect(admin.createDynamicModel(key, spec)).rejects.toThrow('already belongs')
  await f.db.schema.dropTable(table).execute()
  expectApplied(await admin.apply(plan))
  await sql`CREATE TRIGGER keep_trigger AFTER INSERT ON ${sql.id(table)} BEGIN SELECT 1; END`.execute(
    f.db,
  )
  await expect(
    admin.updateDynamicModel(key, {
      ...spec,
      relations: [{ name: 'category', target: { kind: 'static', model: 'Category' } }],
    }),
  ).rejects.toThrow('triggers or inbound foreign keys')
  const present = await sql`SELECT name FROM sqlite_schema WHERE name = 'keep_trigger'`.execute(
    f.db,
  )
  expect(present.rows).toHaveLength(1)
  expect((await admin.status()).revision).toBe(plan.revision)
  await sql`CREATE INDEX custom_expression ON ${sql.id(table)} (lower(title))`.execute(f.db)
  await expect(admin.deleteDynamicModel(key)).rejects.toThrow('differs from its active definition')
})

test('resolves wildcard relation targets from the project ZModel path', async () => {
  const f = await fixture('sqlite')
  const custom = resolve(f.cwd, 'custom.zmodel')
  await Bun.write(custom, 'datasource db { provider = "sqlite" }\nmodel Custom { id String @id }')
  await f.db.schema
    .createTable('Custom')
    .addColumn('id', 'text', (column) => column.primaryKey())
    .execute()
  const zenlev = await createZenlev({
    cwd: f.cwd,
    schema: custom,
    adapter: createKyselyAdapter(f.db, 'sqlite'),
    dynamicModels: { relationTargets: '*' },
  })
  cleanups.push(() => zenlev.close())
  await zenlev.dynamicModels.init()
  const admin = zenlev.dynamicModels.forActor(operator)
  await expect(
    admin.createDynamicModel(shared('UnknownTarget'), {
      kind: 'standalone',
      fields: {},
      relations: [{ name: 'missing', target: { kind: 'static', model: 'Missing' } }],
    }),
  ).rejects.toThrow('Missing')
  const linked = shared('Linked')
  const plan = await admin.createDynamicModel(linked, {
    kind: 'standalone',
    fields: {},
    relations: [{ name: 'custom', target: { kind: 'static', model: 'Custom' } }],
  })
  expect(
    plan.changes.some(({ sql }) => sql?.some((statement) => statement.includes('"Custom"'))),
  ).toBe(true)
  expectApplied(await admin.apply(plan))
  const dependent = await admin.createDynamicModel(shared('Dependent'), {
    kind: 'standalone',
    fields: {},
    relations: [{ name: 'linked', target: { kind: 'dynamic', key: linked } }],
  })
  expectApplied(await admin.apply(dependent))
  expect(await zenlev.dynamicModels.verify()).toMatchObject({ ready: true, revision: 2 })
})

test('keeps an initialized registry out of SQLite baselines and initializes the destination separately', async () => {
  const f = await fixture('sqlite')
  await f.zenlev.migrate.create({ name: 'static', empty: true })
  expectApplied(await f.zenlev.migrate.apply())
  await f.zenlev.dynamicModels.init()
  await expect(f.zenlev.migrate.squash({ namespace: 'zenlev-dynamic' })).rejects.toThrow(
    'managed through dynamicModels',
  )
  const baseline = await f.zenlev.migrate.squash()
  expect(baseline.statements.join('\n')).not.toContain(f.registry)
  const db = new Kysely({ dialect: createBunSqliteDialect(new Database(':memory:')) })
  cleanups.push(() => db.destroy())
  const destination = await createZenlev({
    cwd: f.cwd,
    adapter: createKyselyAdapter(db, 'sqlite'),
    dynamicModels: f.options,
  })
  cleanups.push(() => destination.close())
  expectApplied(await destination.migrate.apply({ only: [baseline.migration!.id] }))
  await destination.dynamicModels.init()
  expect(await destination.dynamicModels.status()).toMatchObject({ revision: 0, definitions: [] })
})

test('reports a missing active table and missing ledger entry without repairing either', async () => {
  const f = await fixture('sqlite')
  await f.zenlev.dynamicModels.init()
  const admin = f.zenlev.dynamicModels.forActor(operator)
  const plan = await admin.createDynamicModel(shared('Lost'), { kind: 'standalone', fields: {} })
  expectApplied(await admin.apply(plan))
  const table = plan.changes[0]!.table
  await f.db.schema.dropTable(table).execute()
  await f.db.deleteFrom('dynamic_migrations').where('id', '=', plan.migrationId).execute()
  expect(await f.zenlev.dynamicModels.verify()).toMatchObject({
    ready: false,
    pending: [],
    drift: [{ table, reason: 'missing' }],
    ledgerIssues: [{ migrationId: plan.migrationId }],
  })
  expect(await f.zenlev.dynamicModels.push()).toMatchObject({
    status: 'blocked',
    recreated: [],
    issues: [{ message: expect.stringContaining('history requires reconciliation') }],
  })
  expect((await f.db.introspection.getTables()).some(({ name }) => name === table)).toBe(false)
})

test('blocks SQLite dynamic drops and repairs while implicit inbound keys remain', async () => {
  const f = await fixture('sqlite')
  const models = f.zenlev.dynamicModels
  const key = shared('Referenced')
  const admin = models.forActor(operator)
  await models.init()
  const plan = await admin.createDynamicModel(key, { kind: 'standalone', fields: {} })
  expectApplied(await admin.apply(plan))
  const table = plan.changes[0]!.table
  await sql`CREATE TABLE external_reference (ref text REFERENCES ${sql.id(table.toUpperCase())})`.execute(
    f.db,
  )
  await expect(admin.deleteDynamicModel(key)).rejects.toThrow('inbound foreign keys')

  // The absent principal no longer provides metadata for resolving an implicit primary key.
  await f.db.schema.dropTable(table).execute()
  expect(await models.push()).toMatchObject({
    status: 'failed',
    applied: [],
    recreated: [],
    issues: [{ key, message: expect.stringContaining('existing tables reference it') }],
  })
  expect((await models.verify()).drift).toEqual([{ table, reason: 'missing' }])
})

test('rejects unauthorized or invalid JSON publication atomically and scopes tenant work', async () => {
  const { zenlev } = await fixture('sqlite')
  const models = zenlev.dynamicModels
  await models.init()
  const actor = models.forActor({ id: 'user-a', owners: ['a'] })
  const valid = { name: 'Article', owner: 'a', kind: 'standalone', fields: {} }
  await expect(actor.fromJSON([valid, { ...valid, owner: 'b' }]).save()).rejects.toThrow('scope')
  await expect(actor.fromJSON([valid, valid]).save()).rejects.toThrow('Duplicate')
  await expect(
    actor.fromJSON([valid, { ...valid, name: 'Bad', fields: null }]).save(),
  ).rejects.toThrow('fields')
  expect((await models.verify()).saved).toEqual([])
  await models.create({ kind: 'standalone', name: 'Other', owner: 'b' }).save()
  await actor.fromJSON([valid]).save()
  expect((await actor.status()).saved.map(({ key }) => key.name)).toEqual(['Article'])
  expect(await actor.sync()).toMatchObject({ status: 'ok', applied: [{ revision: 1 }] })
  expect((await models.verify()).saved.map(({ key }) => key.name)).toEqual(['Other'])
  expect(await models.sync()).toMatchObject({ status: 'ok', applied: [{ revision: 2 }] })
})

test('preserves the staged revision and migration blockers when published work cannot apply', async () => {
  const id = 'a12345678901234567890123'
  const { cwd, zenlev } = await fixture('sqlite', false, { dependsOn: [id] })
  await Bun.write(
    resolve(cwd, 'migrations', id + '_prerequisite.ts'),
    `export const meta = { id: '${id}', name: 'prerequisite', namespace: 'default', createdAt: '2026-01-01T00:00:00Z' }
export async function up() {}`,
  )
  await zenlev.dynamicModels.init()
  const admin = zenlev.dynamicModels.forActor(operator)
  await admin.create({ kind: 'standalone', name: 'Blocked' }).save()
  const result = await admin.sync()
  expect(result).toMatchObject({
    status: 'failed',
    applied: [],
    issues: [
      {
        plan: { revision: 1 },
        result: { status: 'failed', plan: { blockers: [{ code: 'PENDING_PREREQUISITE' }] } },
      },
    ],
  })
  const { pending } = await admin.status()
  expect(pending).toHaveLength(1)
  await admin.alter({ name: 'Blocked' }).addField('subject', { type: 'String' }).save()
  await expect(admin.apply(pending[0]!)).rejects.toThrow('Saved dynamic definition changed')
  const retry = await admin.sync()
  expect(retry).toMatchObject({ status: 'failed' })
  const current = (await admin.status()).pending
  expect(current).toHaveLength(1)
  expectApplied(await zenlev.migrate.apply())
  expectApplied(await admin.apply(current[0]!))
  expect((await admin.status()).saved).toEqual([])
})

test('leaves unrelated work queued and reports a committed prefix', async () => {
  const f = await fixture('sqlite')
  const models = f.zenlev.dynamicModels
  await models.init()
  const existing = { name: 'Existing' }
  await models.create({ kind: 'standalone', ...existing }).apply()
  await models.withClient(undefined, (db) =>
    db.getDynamicModel(shared(existing.name)).create({ data: {} }),
  )
  await models.create({ kind: 'standalone', name: 'Unrelated' }).save()
  const changed = await models.alter(existing).addField('required', { type: 'String' }).apply()
  expect(changed).toMatchObject({
    status: 'failed',
    applied: [],
    issues: [{ message: expect.stringContaining('nullable') }],
  })
  expect((await models.status()).saved.map(({ key }) => key.name).sort()).toEqual([
    'Existing',
    'Unrelated',
  ])
  await models.create({ kind: 'standalone', name: 'AFirst' }).save()
  const partial = await models.sync()
  expect(partial).toMatchObject({
    status: 'partial',
    applied: [{ revision: 2 }],
    remaining: expect.arrayContaining([
      { id: expect.any(String), key: shared('Existing'), environment: 'dynamic-test' },
    ]),
  })
  const revised = await models.alter(existing).alterField('required', { nullable: true }).apply()
  expect(revised).toMatchObject({ status: 'ok', applied: [{ revision: 3 }] })
  expect((await models.status()).saved.map(({ key }) => key.name)).toEqual(['Unrelated'])
})

test('does not stage any changes when published models have cyclic creation dependencies', async () => {
  const { zenlev } = await fixture('sqlite')
  const models = zenlev.dynamicModels
  await models.init()
  await models
    .fromJSON([
      {
        name: 'First',
        kind: 'standalone',
        fields: {},
        relations: [{ name: 'second', target: { kind: 'dynamic', key: shared('Second') } }],
      },
      {
        name: 'Second',
        kind: 'standalone',
        fields: {},
        relations: [{ name: 'first', target: { kind: 'dynamic', key: shared('First') } }],
      },
    ])
    .save()
  expect(await models.sync()).toMatchObject({
    status: 'blocked',
    applied: [],
    issues: [{ message: expect.stringContaining('cyclic') }],
  })
  expect(await models.status()).toMatchObject({ revision: 0, pending: [] })
})

test('checks physical static prerequisites before creating any published tables', async () => {
  const f = await fixture('sqlite')
  const models = f.zenlev.dynamicModels
  await models.init()
  await f.db.schema.dropTable('Category').execute()
  const category = { name: 'category', target: { kind: 'static', model: 'Category' } } as const
  await expect(
    models.forActor(operator).createDynamicModel(shared('Unpublishable'), {
      kind: 'standalone',
      fields: {},
      relations: [category],
    }),
  ).rejects.toThrow('Dynamic table has a missing foreign key target: Category')
  await models.create({ name: 'AFirst', kind: 'standalone' }).save()
  await models
    .create({ name: 'ZDepends', kind: 'standalone' })
    .addRelation(category.name, { target: category.target })
    .save()
  expect(await models.sync()).toMatchObject({
    status: 'blocked',
    applied: [],
    issues: [{ message: 'Dynamic model requires a missing static table: Category' }],
  })
  expect(await models.status()).toMatchObject({ revision: 0, pending: [] })
  expect(
    (await f.db.introspection.getTables()).some(({ name }) => name.startsWith('zlv_dyn_')),
  ).toBe(false)
})

test('checks active repair prerequisites before a saved update removes the relation', async () => {
  const f = await fixture('sqlite')
  const models = f.zenlev.dynamicModels
  await models.init()
  expect(
    await models
      .fromJSON([
        { name: 'AFirst', kind: 'standalone', fields: {} },
        {
          name: 'ZDepends',
          kind: 'standalone',
          fields: {},
          relations: [{ name: 'category', target: { kind: 'static', model: 'Category' } }],
        },
      ])
      .sync(),
  ).toMatchObject({ status: 'ok' })
  const original = await models.status()
  for (const { tableName } of original.definitions) await f.db.schema.dropTable(tableName).execute()
  await f.db.schema.dropTable('Category').execute()
  await models.alter({ name: 'ZDepends' }).dropRelation('category').save()
  expect(await models.push()).toMatchObject({
    status: 'blocked',
    applied: [],
    recreated: [],
    issues: [{ message: 'Dynamic model requires a missing static table: Category' }],
  })
  expect(await models.status()).toMatchObject({
    revision: original.revision,
    pending: [],
    saved: [{ key: shared('ZDepends') }],
  })
  const live = await f.db.introspection.getTables()
  for (const { tableName } of original.definitions)
    expect(live.some(({ name }) => name === tableName)).toBe(false)
})

test.skipIf(!process.env.ZENLEV_TEST_MYSQL_URL)(
  'blocks an independent MySQL writer after archive copy and before column removal',
  async () => {
    const f = await fixture('mysql')
    const key = shared('RetainedField')
    const models = f.zenlev.dynamicModels
    await models.init()
    expect(
      await models
        .create({ name: key.name, kind: 'standalone' })
        .addField('value', { type: 'String' })
        .apply(),
    ).toMatchObject({ status: 'ok' })
    const [definition] = (await models.status()).definitions
    const source = definition!.tableName
    const row = await models.withClient(undefined, (db) =>
      db.getDynamicModel(key).create({ data: { value: 'protected' } }),
    )
    const drop = await models
      .forActor(operator)
      .updateDynamicModel(
        key,
        { kind: 'standalone', fields: {} },
        { retention: { column: 'retain' } },
      )
    const archive = drop.changes.find(({ kind }) => kind === 'archive')!
    const copy = archive.sql?.at(-1)
    expect(copy).toStartWith('INSERT INTO')
    const url = new URL(f.url!)
    url.pathname = '/' + f.namespace
    let writersBlocked = 0
    let interrupted = false
    const migrator = new Kysely({
      dialect: new MysqlDialect({ pool: createPool({ uri: url.href, connectionLimit: 1 }) }),
      async log(event) {
        if (event.level !== 'query') return
        if (!interrupted && event.query.sql.startsWith('LOCK TABLES ')) {
          interrupted = true
          throw new Error('Stopped after locking and before copying')
        }
        if (event.query.sql !== copy) return
        await f.db.connection().execute(async (writer) => {
          await sql`SET SESSION lock_wait_timeout = 1`.execute(writer)
          await expect(
            writer.updateTable(source).set({ value: 'late' }).where('id', '=', row.id).execute(),
          ).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' })
          writersBlocked += 1
        })
      },
    })
    cleanups.push(() => migrator.destroy())
    const worker = await createZenlev({
      cwd: f.cwd,
      env: 'dynamic-test',
      adapter: createKyselyAdapter(migrator, 'mysql'),
      store: { location: 'table', tableName: 'dynamic_migrations' },
      dynamicModels: f.options,
    })
    cleanups.push(() => worker.close())
    expect(await worker.dynamicModels.apply(drop)).toMatchObject({
      status: 'partial',
      migrations: [{ error: 'Stopped after locking and before copying' }],
    })
    const failed = await models.verify()
    const attemptId = failed.ledgerIssues.find(
      ({ migrationId }) => migrationId === drop.migrationId,
    )?.attemptId
    expect(attemptId).toBeString()
    await expect(
      worker.dynamicModels.recover({
        ...drop,
        mode: 'complete-retention',
        attemptId: attemptId!,
        evidence: 'Checked before any values were removed',
      }),
    ).rejects.toThrow('requires an interrupted MySQL retention change')
    await f.db.connection().execute(async (writer) => {
      await sql`SET SESSION lock_wait_timeout = 1`.execute(writer)
      expect(await writer.selectFrom(archive.archive!).selectAll().execute()).toEqual([])
      await writer
        .updateTable(source)
        .set({ value: 'updated before retry' })
        .where('id', '=', row.id)
        .execute()
    })
    expectApplied(
      await worker.dynamicModels.recover({
        ...drop,
        attemptId: attemptId!,
        evidence: 'Archive was empty and the source column still existed',
      }),
    )
    expect(writersBlocked).toBe(1)
    expect(await f.db.selectFrom(archive.archive!).selectAll().execute()).toEqual([
      { id: row.id, value: 'updated before retry' },
    ])
    expect(
      (await f.db.introspection.getTables())
        .find(({ name }) => name === source)
        ?.columns.map(({ name }) => name),
    ).toEqual(['id'])
  },
)

test.skipIf(!process.env.ZENLEV_TEST_MYSQL_URL)(
  'refuses MySQL repair when a foreign key still targets the missing table',
  async () => {
    const f = await fixture('mysql')
    const models = f.zenlev.dynamicModels
    await models.init()
    const key = shared('MissingParent')
    expect(await models.create({ kind: 'standalone', name: key.name }).apply()).toMatchObject({
      status: 'ok',
    })
    const source = (await models.status()).definitions[0]!.tableName
    const foreignSchema = f.namespace + '_foreign'
    await sql`CREATE DATABASE ${sql.id(foreignSchema)}`.execute(f.db)
    cleanups.push(async () => {
      await sql`DROP DATABASE ${sql.id(foreignSchema)}`.execute(f.db)
    })
    await sql`CREATE TABLE ${sql.id(foreignSchema, 'Reports')} (
      parent_id VARCHAR(191), FOREIGN KEY (parent_id) REFERENCES ${sql.id(f.namespace, source)} (id)
    )`.execute(f.db)
    await f.db.connection().execute(async (connection) => {
      await sql`SET FOREIGN_KEY_CHECKS = 0`.execute(connection)
      try {
        await connection.schema.dropTable(source).execute()
      } finally {
        await sql`SET FOREIGN_KEY_CHECKS = 1`.execute(connection)
      }
    })
    const account = 'zlv_repair_' + randomUUID().replaceAll('-', '').slice(0, 20)
    const password = randomUUID()
    await sql`CREATE USER ${account}@'%' IDENTIFIED BY ${password}`.execute(f.db)
    cleanups.push(async () => {
      await sql`DROP USER IF EXISTS ${account}@'%'`.execute(f.db)
    })
    await sql`GRANT ALL ON ${sql.id(f.namespace)}.* TO ${account}@'%'`.execute(f.db)
    await sql`GRANT PROCESS ON *.* TO ${account}@'%'`.execute(f.db)
    const uri = new URL(f.url!)
    uri.username = account
    uri.password = password
    uri.pathname = '/' + f.namespace
    const auth = await mysqlFixtureAuth(f.db)
    const restricted = new Kysely({
      dialect: new MysqlDialect({
        pool: createPool({ uri: uri.href, connectionLimit: 1, ...auth }),
      }),
    })
    cleanups.push(() => restricted.destroy())
    const worker = await createZenlev({
      cwd: f.cwd,
      env: 'dynamic-test',
      adapter: createKyselyAdapter(restricted, 'mysql'),
      store: { location: 'table', tableName: 'dynamic_migrations' },
      dynamicModels: f.options,
    })
    cleanups.push(() => worker.close())
    expect(await worker.dynamicModels.push()).toMatchObject({
      status: 'failed',
      recreated: [],
      issues: [
        { message: expect.stringContaining('MySQL inbound foreign keys are not fully visible') },
      ],
    })
    expect(await models.push()).toMatchObject({
      status: 'failed',
      recreated: [],
      issues: [{ message: expect.stringContaining('existing tables reference it') }],
    })
    expect((await models.verify()).drift).toEqual([
      { table: f.namespace + '.' + source, reason: 'missing' },
    ])
  },
)

test.skipIf(!process.env.ZENLEV_TEST_MYSQL_URL)(
  'adds MySQL foreign keys in a retained-column batch and rejects foreign key replacement',
  async () => {
    const f = await fixture('mysql')
    const models = f.zenlev.dynamicModels
    const admin = models.forActor(operator)
    const key = shared('RetainedRelations')
    const category = { kind: 'static', model: 'Category' } as const
    const retention = { column: 'retain' } as const
    await models.init()
    await models
      .create({ name: key.name, kind: 'standalone' })
      .addField('obsolete', { type: 'String' })
      .addField('nextObsolete', { type: 'String' })
      .apply()
    const created = await models.withClient(undefined, (db) =>
      db.getDynamicModel(key).create({ data: { obsolete: 'archive', nextObsolete: 'keep' } }),
    )
    const plan = await admin.updateDynamicModel(
      key,
      {
        kind: 'standalone',
        fields: { nextObsolete: { type: 'String' } },
        relations: [{ name: 'category', target: category }],
      },
      { retention },
    )
    expect(plan.changes.map(({ kind }) => kind)).toEqual(['archive', 'alter-table'])
    expect(plan.changes[1]).toMatchObject({
      operations: expect.arrayContaining(['drop-column', 'add-foreign-key']),
      sql: [expect.stringContaining('foreign key')],
    })
    expectApplied(await admin.apply(plan))
    const archive = plan.changes[0]!.archive!
    expect(await f.db.selectFrom(archive).selectAll().execute()).toEqual([
      { id: created.id, obsolete: 'archive' },
    ])

    await expect(
      admin.updateDynamicModel(
        key,
        {
          kind: 'standalone',
          fields: {},
          relations: [{ name: 'replacement', target: category }],
        },
        { retention },
      ),
    ).rejects.toThrow('Use separate MySQL revisions')
    expect(await models.verify()).toMatchObject({ ready: true, pending: [], drift: [] })
  },
)

test.skipIf(!process.env.ZENLEV_TEST_MYSQL_URL)(
  'audits manual MySQL retention completion without refreshing its archive',
  async () => {
    const f = await fixture('mysql')
    const key = shared('InterruptedRetention')
    const models = f.zenlev.dynamicModels
    await models.init()
    expect(
      await models
        .create({ name: key.name, kind: 'standalone' })
        .addField('first', { type: 'String' })
        .addField('second', { type: 'String' })
        .addField('label', { type: 'String' })
        .apply(),
    ).toMatchObject({ status: 'ok' })
    const [definition] = (await models.status()).definitions
    const source = definition!.tableName
    const row = await models.withClient(undefined, (db) =>
      db.getDynamicModel(key).create({
        data: { first: 'archived', second: 'original', label: 'kept' },
      }),
    )
    const plan = await models.forActor(operator).updateDynamicModel(
      key,
      {
        kind: 'standalone',
        fields: { label: { type: 'String' } },
        indexes: [['label']],
      },
      { retention: { column: 'retain' } },
    )
    const archive = plan.changes.find(({ kind }) => kind === 'archive')!.archive!
    const alteration = plan.changes.find(({ kind }) => kind === 'alter-table')?.sql?.[0]
    expect(alteration).toContain('drop column `first`, drop column `second`')
    expect(alteration).toContain('add index')
    const url = new URL(f.url!)
    url.pathname = '/' + f.namespace
    const migrator = new Kysely({
      dialect: new MysqlDialect({ pool: createPool({ uri: url.href, connectionLimit: 1 }) }),
      log(event) {
        if (event.level === 'query' && event.query.sql === alteration) {
          throw new Error('Lost confirmation after atomic alteration')
        }
      },
    })
    cleanups.push(() => migrator.destroy())
    const worker = await createZenlev({
      cwd: f.cwd,
      env: 'dynamic-test',
      adapter: createKyselyAdapter(migrator, 'mysql'),
      store: { location: 'table', tableName: 'dynamic_migrations' },
      dynamicModels: f.options,
    })
    cleanups.push(() => worker.close())
    expect(await worker.dynamicModels.apply(plan)).toMatchObject({
      status: 'partial',
      migrations: [{ error: 'Lost confirmation after atomic alteration' }],
    })
    const failed = await models.verify()
    expect(failed).toMatchObject({ ready: false, revision: 1, fenced: plan.id })
    const attemptId = failed.ledgerIssues.find(
      ({ migrationId }) => migrationId === plan.migrationId,
    )?.attemptId
    expect(attemptId).toBeString()
    const recovery = {
      ...plan,
      mode: 'complete-retention',
      attemptId: attemptId!,
      evidence: 'Inspected both retained values and the final source catalog',
    } as const
    await expect(
      models.recover({ ...plan, attemptId: attemptId!, evidence: 'Alteration committed' }),
    ).rejects.toThrow('requires manual recovery of the source and archive')
    await expect(models.recover({ ...recovery, attemptId: 'stale' })).rejects.toThrow(
      'current unresolved attempt',
    )
    const displaced = archive + '_inspection'
    await f.db.schema.alterTable(archive).renameTo(displaced).execute()
    await expect(models.recover(recovery)).rejects.toThrow('final catalog')
    await f.db.schema.createView(archive).as(f.db.selectFrom(displaced).selectAll()).execute()
    await expect(models.recover(recovery)).rejects.toThrow('final catalog')
    await f.db.schema.dropView(archive).execute()
    await f.db.schema.alterTable(displaced).renameTo(archive).execute()
    await f.db.schema.alterTable(source).addColumn('second', 'varchar(191)').execute()
    await expect(models.recover(recovery)).rejects.toThrow('final catalog')
    expect(await models.verify()).toMatchObject({ ready: false, fenced: plan.id })
    await f.db.schema.alterTable(source).dropColumn('second').execute()

    expectApplied(await models.recover(recovery))
    expect(await models.verify()).toMatchObject({ ready: true, revision: plan.revision })
    expect(await f.db.selectFrom(archive).selectAll().execute()).toEqual([
      { id: row.id, first: 'archived', second: 'original' },
    ])
    expect(await f.db.selectFrom(source).selectAll().execute()).toEqual([
      { id: row.id, label: 'kept' },
    ])
    expect(
      await f.db
        .selectFrom('dynamic_migrations_audit')
        .select(['action', 'evidence'])
        .where('migration_id', '=', plan.migrationId)
        .where('action', '=', 'recover-retry')
        .execute(),
    ).toEqual([{ action: 'recover-retry', evidence: recovery.evidence }])
  },
)

test('reconciles saved deletions in dependency order without dropping tables during publication', async () => {
  const f = await fixture('sqlite')
  const models = f.zenlev.dynamicModels
  const target = shared('AParent')
  const source = shared('ZChild')
  await models.init()
  const result = await models
    .fromJSON([
      { name: target.name, kind: 'standalone', fields: {} },
      {
        name: source.name,
        kind: 'standalone',
        fields: {},
        relations: [{ name: 'parent', target: { kind: 'dynamic', key: target } }],
      },
    ])
    .sync()
  expect(result).toMatchObject({ status: 'ok' })
  const active = (await models.status()).definitions
  const parentTable = active.find(({ key }) => key.name === target.name)!.tableName
  const childTable = active.find(({ key }) => key.name === source.name)!.tableName
  await models.drop({ name: source.name }).save()
  await models.drop({ name: target.name }).save()
  expect((await models.status()).definitions).toEqual(active)
  expect((await f.db.introspection.getTables()).map(({ name }) => name)).toContain(childTable)
  expect(await models.sync()).toMatchObject({
    status: 'ok',
    applied: [
      { changes: [{ kind: 'drop-table', table: childTable }] },
      { changes: [{ kind: 'drop-table', table: parentTable }] },
    ],
  })
  expect((await models.status()).definitions).toEqual([])
})

test('edits named builder members and keeps the saved queue scoped to its environment', async () => {
  const f = await fixture('sqlite')
  const models = f.zenlev.dynamicModels
  await models.init()
  const second = await createZenlev({
    cwd: f.cwd,
    env: 'different-environment',
    adapter: createKyselyAdapter(f.db, 'sqlite'),
    store: { location: 'table', tableName: 'dynamic_migrations' },
    dynamicModels: f.options,
  })
  cleanups.push(() => second.close())
  const ref = { name: 'Entry' }
  await models
    .create({ ...ref, kind: 'standalone' })
    .addField('title', { type: 'String' })
    .addField('description', { type: 'String', nullable: true })
    .addIndex('lookup', { fields: ['title'] })
    .addRelation('category', { target: { kind: 'static', model: 'Category' } })
    .save()
  expect(await second.dynamicModels.sync()).toMatchObject({ status: 'ok', applied: [] })
  expect((await second.dynamicModels.status()).saved).toEqual([])
  const applied = await models.sync()
  expect(applied.status).toBe('ok')
  const updated = await models
    .alter(ref)
    .alterIndex('lookup', { fields: ['description'] })
    .alterRelation('category', {
      target: { kind: 'static', model: 'Category' },
      fields: ['categoryRef'],
    })
    .apply()
  expect(updated.status).toBe('ok')
  const removed = await models
    .alter(ref)
    .dropIndex('lookup')
    .dropField('description')
    .dropRelation('category')
    .apply()
  expect(removed.status).toBe('ok')
  await expect(models.alter(ref).dropIndex('missing').save()).rejects.toThrow('Cannot drop')
  const match = [{ ...ref, kind: 'standalone', fields: { title: { type: 'String' } } }]
  expect(await models.fromJSON(match).sync()).toMatchObject({
    status: 'ok',
    applied: [],
    remaining: [],
  })
})

test('requires a replacement snapshot after another environment activates a newer definition', async () => {
  const f = await fixture('sqlite')
  const models = f.zenlev.dynamicModels
  await models.init()
  const second = await createZenlev({
    cwd: f.cwd,
    env: 'different-environment',
    adapter: createKyselyAdapter(f.db, 'sqlite'),
    store: { location: 'table', tableName: 'dynamic_migrations' },
    dynamicModels: f.options,
  })
  cleanups.push(() => second.close())
  const ref = { name: 'SharedEntry' }
  const optionalText = { type: 'String', nullable: true } as const
  expect(await models.create({ ...ref, kind: 'standalone' }).apply()).toMatchObject({
    status: 'ok',
  })
  const original = await models.alter(ref).addField('inQueue', optionalText).save()
  expect(
    await second.dynamicModels.alter(ref).addField('alreadyActive', optionalText).apply(),
  ).toMatchObject({ status: 'ok' })
  await expect(models.alter(ref).addField('next', optionalText).save()).rejects.toThrow(
    'publish a complete replacement',
  )
  expect((await models.status()).saved).toEqual(original)
  expect(
    await models
      .fromJSON([
        {
          ...ref,
          kind: 'standalone',
          fields: { inQueue: optionalText, alreadyActive: optionalText },
        },
      ])
      .sync(),
  ).toMatchObject({ status: 'ok', applied: [{ revision: 3 }] })
  expect((await models.status()).definitions[0]?.spec.fields).toEqual({
    alreadyActive: optionalText,
    inQueue: optionalText,
  })
})

for (const dialect of ['sqlite', 'postgresql', 'mysql'] as const) {
  const missing =
    dialect === 'postgresql'
      ? !process.env.ZENLEV_TEST_POSTGRES_URL
      : dialect === 'mysql' && !process.env.ZENLEV_TEST_MYSQL_URL
  describe.skipIf(missing)(`${dialect} dynamic model lifecycle`, () => {
    test('syncs published JSON in dependency order after restart, without migration files', async () => {
      const f = await fixture(dialect)
      const models = f.zenlev.dynamicModels
      await models.init()
      const parent = shared('Parent')
      const child = shared('Child')
      const relation = { name: 'parent', target: { kind: 'dynamic', key: parent } } as const
      const unrelated = await models.createDynamicModel(shared('Unapproved'), {
        kind: 'standalone',
        fields: {},
      })
      await models
        .fromJSON([
          {
            kind: 'delegate',
            base: 'Content',
            name: child.name,
            fields: { title: { type: 'String' } },
            relations: [relation],
          },
          { kind: 'standalone', name: parent.name, fields: {} },
        ])
        .save()
      expect(await models.verify()).toMatchObject({
        revision: 0,
        saved: [{ key: child }, { key: parent }],
        pending: [unrelated],
      })
      await f.zenlev.close()
      const worker = await createZenlev({
        cwd: f.cwd,
        env: 'dynamic-test',
        adapter: createKyselyAdapter(f.db, dialect),
        store: { location: 'table', tableName: 'dynamic_migrations' },
        dynamicModels: f.options,
      })
      cleanups.push(() => worker.close())
      const publisher = worker.dynamicModels
      const first = await publisher.sync()
      expect(first).toMatchObject({
        status: 'ok',
        applied: [{ revision: 1, environment: 'dynamic-test' }, { revision: 2 }],
      })
      await publisher.withClient(undefined, async (db) => {
        const linked = await db.getDynamicModel(parent).create({ data: {} })
        await db.getDynamicModel(child).create({
          data: { title: 'Draft', workspace: 'a', parent: { connect: { id: linked.id } } },
        })
        expect(
          await db.getDynamicModel(child).findMany({ include: { parent: true } }),
        ).toMatchObject([{ title: 'Draft', parent: { id: linked.id } }])
      })
      expect(await publisher.verify()).toMatchObject({ ready: true })
      expect(await publisher.sync()).toMatchObject({ status: 'ok', applied: [] })
      const entries = await worker.migrate.status({ namespace: ['zenlev-dynamic'] })
      expect(entries.map(({ id }) => id).sort()).toEqual(
        first.applied.map(({ migrationId }) => migrationId).sort(),
      )
      expect(await readdir(f.cwd)).not.toContain('migrations')
    }, 30_000)

    test('recreates a missing standalone table explicitly and reports empty storage', async () => {
      const f = await fixture(dialect)
      const models = f.zenlev.dynamicModels
      await models.init()
      await models.create({ kind: 'standalone', name: 'Lost' }).apply()
      const lost = (await models.status()).definitions[0]!
      await models.withClient(undefined, (db) => db.getDynamicModel(lost.key).create({ data: {} }))
      await f.db.schema.dropTable(lost.tableName).execute()
      expect(await models.sync()).toMatchObject({
        status: 'blocked',
        applied: [],
        issues: [{ key: lost.key, message: expect.stringContaining('missing') }],
      })
      const repair = await models.push()
      expect(repair).toMatchObject({
        status: 'ok',
        recreated: [lost.key],
        applied: [{ revision: 2 }],
      })
      const { meta } = await f.db
        .selectFrom('dynamic_migrations')
        .select('meta')
        .where('id', '=', repair.applied[0]!.migrationId)
        .executeTakeFirstOrThrow()
      expect(JSON.parse(meta as string)).toMatchObject({ custom: { zenlevDynamicRepair: true } })
      expect(
        await models.withClient(undefined, (db) => db.getDynamicModel(lost.key).findMany()),
      ).toEqual([])
      expect(await models.verify()).toMatchObject({ ready: true, revision: 2 })
      expect(await models.push()).toMatchObject({ status: 'ok', recreated: [], applied: [] })
    }, 30_000)

    test('refuses to recreate a missing delegate table while matching base rows remain', async () => {
      const f = await fixture(dialect)
      const models = f.zenlev.dynamicModels
      await models.init()
      await models.create({ kind: 'delegate', base: 'Content', name: 'LostChild' }).apply()
      const child = (await models.status()).definitions.find(({ key }) => key.name === 'LostChild')!
      await models.withClient(undefined, (db) =>
        db.getDynamicModel(child.key).create({ data: { workspace: 'a' } }),
      )
      await f.db.schema.dropTable(child.tableName).execute()
      expect(await models.push()).toMatchObject({
        status: 'failed',
        applied: [],
        recreated: [],
        issues: [{ key: child.key, message: expect.stringContaining('matching base rows') }],
      })
      expect((await models.status()).revision).toBe(1)
    }, 30_000)

    test('updates standalone columns and relations while retaining selected removed values', async () => {
      const f = await fixture(dialect)
      await f.zenlev.dynamicModels.init()
      const admin = f.zenlev.dynamicModels.forActor(operator)
      const key = shared('EvolvingTicket')
      expectApplied(
        await admin.apply(
          await admin.createDynamicModel(key, {
            kind: 'standalone',
            fields: { subject: { type: 'String' } },
            indexes: [['subject']],
          }),
        ),
      )
      const row = await admin.withClient(undefined, (db) =>
        db.getDynamicModel(key).create({ data: { subject: 'Archived subject' } }),
      )
      await expect(
        admin.updateDynamicModel(key, {
          kind: 'standalone',
          fields: { subject: { type: 'String' }, required: { type: 'String' } },
        }),
      ).rejects.toThrow('nullable')
      await expect(
        admin.updateDynamicModel(key, {
          kind: 'standalone',
          fields: { subject: { type: 'Int' } },
        }),
      ).rejects.toThrow('field types or tightening nullability')
      const add = await admin.updateDynamicModel(key, {
        kind: 'standalone',
        fields: { subject: { type: 'String' }, priority: { type: 'Int', nullable: true } },
        indexes: [['priority']],
        relations: [{ name: 'category', target: { kind: 'static', model: 'Category' } }],
      })
      expectApplied(await admin.apply(add))
      await admin.withClient(undefined, async (db) => {
        expect(await db.getDynamicModel(key).findUnique({ where: { id: row.id } })).toMatchObject({
          subject: 'Archived subject',
          priority: null,
        })
        await db.getDynamicModel(key).update({
          where: { id: row.id },
          data: { priority: 3, category: { connect: { id: 'category' } } },
        })
      })
      const remove = await admin.updateDynamicModel(
        key,
        {
          kind: 'standalone',
          fields: { priority: { type: 'Int', nullable: true } },
        },
        { retention: { default: 'destroy', column: 'retain' } },
      )
      const archive = remove.changes.find((change) => change.archive)?.archive
      expect(archive).toBeDefined()
      expectApplied(await admin.apply(remove))
      expect(await f.db.selectFrom(archive!).selectAll().execute()).toMatchObject([
        { id: row.id, subject: 'Archived subject', categoryId: 'category' },
      ])
      expect(
        await admin.withClient(undefined, (db) => db.getDynamicModel(key).findMany()),
      ).toMatchObject([{ id: row.id, priority: 3 }])
    }, 30_000)

    test('rejects schema drift after preview without applying partial dynamic changes', async () => {
      const f = await fixture(dialect)
      await f.zenlev.dynamicModels.init()
      const admin = f.zenlev.dynamicModels.forActor(operator)
      const key = shared('DriftTicket')
      expectApplied(
        await admin.apply(
          await admin.createDynamicModel(key, {
            kind: 'standalone',
            fields: { subject: { type: 'String' } },
          }),
        ),
      )
      const initial = await admin.status()
      const table = initial.definitions[0]!.tableName
      const plan = await admin.updateDynamicModel(key, {
        kind: 'standalone',
        fields: { subject: { type: 'String' }, added: { type: 'String', nullable: true } },
      })
      await f.db.schema.alterTable(table).addColumn('unexpected', 'text').execute()
      expect(await f.zenlev.dynamicModels.verify()).toMatchObject({
        ready: false,
        pending: [plan],
        drift: [{ reason: 'shape-mismatch' }],
      })
      expect(await admin.push()).toMatchObject({
        status: 'blocked',
        applied: [],
        recreated: [],
        issues: [{ key, message: expect.stringContaining('shape-mismatch') }],
      })
      const result = await admin.apply(plan)
      expect(result.status).not.toBe('ok')
      expect(result.migrations).toMatchObject([
        { status: 'failed', error: expect.stringContaining('catalog changed after preview') },
      ])
      expect((await admin.status()).revision).toBe(initial.revision)
      const columns = (await f.db.introspection.getTables())
        .find((item) => item.name === table)!
        .columns.map(({ name }) => name)
      expect(columns).toContain('unexpected')
      expect(columns).not.toContain('added')
    }, 30_000)

    test('applies an exact standalone plan and retains its rows on removal', async () => {
      const f = await fixture(dialect)
      await f.zenlev.dynamicModels.init()
      expect(await f.zenlev.dynamicModels.verify()).toMatchObject({ ready: true, revision: 0 })
      const admin = f.zenlev.dynamicModels.forActor(operator)
      const ticket = shared('Ticket')
      const staged = await admin.createDynamicModel(ticket, {
        kind: 'standalone',
        fields: { subject: { type: 'String' } },
        relations: [{ name: 'category', target: { kind: 'static', model: 'Category' } }],
      })
      expect(staged.namespace).toBe('zenlev-dynamic')
      expect(await f.zenlev.dynamicModels.verify()).toMatchObject({
        ready: false,
        pending: [staged],
        drift: [],
      })
      expect(staged.environment).toBe('dynamic-test')
      expect((await f.zenlev.migrate.apply()).migrations).toEqual([])
      expect((await admin.status()).definitions).toEqual([])
      expectApplied(await admin.apply(staged))
      const created = await admin.withClient(undefined, (db) =>
        db
          .getDynamicModel(ticket)
          .create({ data: { subject: 'Standalone', category: { connect: { id: 'category' } } } }),
      )
      expect(created.subject).toBe('Standalone')
      expect(
        await admin.withClient(undefined, (db) =>
          db.getDynamicModel(ticket).findMany({ include: { category: true } }),
        ),
      ).toMatchObject([{ subject: 'Standalone', category: { id: 'category' } }])

      const dropTicket = await admin.deleteDynamicModel(ticket, {
        retention: { default: 'retain' },
      })
      const archive = dropTicket.changes.find(({ archive }) => archive)?.archive
      expect(archive).toBeDefined()
      expectApplied(await admin.apply(dropTicket))
      expect(await f.db.selectFrom(archive!).selectAll().execute()).toMatchObject([
        { subject: 'Standalone' },
      ])
      expect((await admin.status()).definitions).toEqual([])
    }, 30_000)

    test('queries native delegate subtypes and retains child and matching base rows', async () => {
      const f = await fixture(dialect)
      await f.zenlev.dynamicModels.init()
      const admin = f.zenlev.dynamicModels.forActor(operator)
      const article = shared('Article')
      const articlePlan = await admin.createDynamicModel(article, {
        kind: 'delegate',
        base: 'Content',
        fields: { title: { type: 'String' } },
        relations: [{ name: 'category', target: { kind: 'static', model: 'Category' } }],
      })
      expectApplied(await admin.apply(articlePlan))
      expect(await f.zenlev.dynamicModels.verify()).toMatchObject({
        ready: true,
        revision: articlePlan.revision,
        pending: [],
        drift: [],
        ledgerIssues: [],
      })
      await admin.withClient(undefined, async (db) => {
        await db.getDynamicModel(article).create({
          data: { title: 'Dynamic', workspace: 'a', category: { connect: { id: 'category' } } },
        })
        await db.staticPost!.create({ data: { title: 'Static', workspace: 'a' } })
        const base = await db.content!.findMany({ orderBy: { id: 'asc' } })
        expect(base).toHaveLength(2)
        expect(base.map((row) => row.title).sort()).toEqual(['Dynamic', 'Static'])
        expect(
          await db.getDynamicModel(article).findMany({ include: { category: true } }),
        ).toMatchObject([{ category: { id: 'category' } }])
      })
      expect(
        (await f.zenlev.migrate.status({ namespace: ['zenlev-dynamic'] })).map(
          ({ status }) => status,
        ),
      ).toEqual(['applied'])
      await f.db.schema
        .createTable('PinnedContent')
        .addColumn('contentID', 'varchar(191)')
        .addForeignKeyConstraint('pinned_content_fk', ['contentID'], 'Content', ['id'], (foreign) =>
          foreign.onDelete('cascade'),
        )
        .execute()
      const active = (await f.db.selectFrom('Content').selectAll().execute()).find(
        ({ type }) => type !== 'StaticPost',
      )!
      await f.db.insertInto('PinnedContent').values({ contentID: active.id }).execute()
      await expect(admin.deleteDynamicModel(article)).rejects.toThrow('inbound references')
      await f.db.schema.dropTable('PinnedContent').execute()
      const dropArticle = await admin.deleteDynamicModel(article, {
        retention: { table: 'retain' },
      })
      const baseArchive = dropArticle.changes.find(
        ({ kind, table }) => kind === 'archive' && table === 'Content',
      )?.archive
      const childArchive = dropArticle.changes.find(
        ({ kind, table }) => kind === 'archive' && table !== 'Content',
      )?.archive
      expect(baseArchive).toBeDefined()
      expect(childArchive).toBeDefined()
      expectApplied(await admin.apply(dropArticle))
      expect(await f.db.selectFrom(baseArchive!).selectAll().execute()).toMatchObject([
        { id: active.id },
      ])
      expect(await f.db.selectFrom(childArchive!).selectAll().execute()).toMatchObject([
        { id: active.id, title: 'Dynamic' },
      ])
      expect(await f.db.selectFrom('Content').selectAll().execute()).toHaveLength(1)
      expect((await admin.status()).definitions).toEqual([])
    }, 30_000)

    test('enforces Access Policies only when the application installs PolicyPlugin', async () => {
      const f = await fixture(dialect, true)
      await f.zenlev.dynamicModels.init()
      const admin = f.zenlev.dynamicModels.forActor(operator)
      const key = shared('PolicyTicket')
      expect(
        (
          await admin.apply(
            await admin.createDynamicModel(key, {
              kind: 'standalone',
              fields: { workspace: { type: 'String' } },
            }),
          )
        ).status,
      ).toBe('ok')
      await admin.withClient(undefined, (db) =>
        db.getDynamicModel(key).create({ data: { workspace: 'a' } }),
      )
      await expect(
        admin.withClient(undefined, (db) =>
          db.getDynamicModel(key).create({ data: { workspace: 'b' } }),
        ),
      ).rejects.toThrow()
      const definition = (await admin.status()).definitions[0]!
      await f.db.insertInto(definition.tableName).values({ id: 'hidden', workspace: 'b' }).execute()
      expect(
        await admin.withClient(undefined, (db) => db.getDynamicModel(key).findMany()),
      ).toMatchObject([{ workspace: 'a' }])
    }, 30_000)
  })
}

test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'leaves static enum provisioning to PostgreSQL migrations',
  async () => {
    const f = await fixture('postgresql')
    const source = resolve(f.cwd, 'schema.zmodel')
    await Bun.write(
      source,
      (await Bun.file(source).text()) + '\nenum StaticStatus { OPEN CLOSED }\n',
    )
    await f.zenlev.dynamicModels.init()
    const admin = f.zenlev.dynamicModels.forActor(operator)
    const plan = await admin.createDynamicModel(shared('Independent'), {
      kind: 'standalone',
      fields: {},
    })
    expect(plan.changes.map(({ kind }) => kind)).toEqual(['create-table'])
    expectApplied(await admin.apply(plan))
    const type = await sql<{
      name: string | null
    }>`SELECT to_regtype('"StaticStatus"') AS name`.execute(f.db)
    expect(type.rows).toEqual([{ name: null }])
  },
)

test.skipIf(!process.env.ZENLEV_TEST_MYSQL_URL)(
  'MySQL reconciles interrupted DDL before resuming its exact revision',
  async () => {
    const f = await fixture('mysql')
    let failure: 'after-table' | 'before-index' | undefined
    const faulted = new Proxy(f.db, {
      get(target, property) {
        if (property === 'executeQuery')
          return async (query: CompiledQuery) => {
            const text = query.sql.toLowerCase()
            if (failure === 'before-index' && text.startsWith('create index')) {
              failure = undefined
              throw new Error('Interrupted before index commit')
            }
            const result = await target.executeQuery(query)
            if (
              failure === 'after-table' &&
              text.startsWith('create table') &&
              text.includes('zlv_dyn_')
            ) {
              failure = undefined
              throw new Error('Interrupted after table commit')
            }
            return result
          }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const zenlev = await createZenlev({
      cwd: f.cwd,
      env: 'dynamic-test',
      adapter: createKyselyAdapter(faulted, 'mysql'),
      store: { location: 'table', tableName: 'dynamic_migrations' },
      dynamicModels: f.options,
    })
    cleanups.push(() => zenlev.close())
    await zenlev.dynamicModels.init()
    const admin = zenlev.dynamicModels.forActor(operator)
    for (const mode of ['after-table', 'before-index'] as const) {
      const key = shared(mode === 'after-table' ? 'CommittedTable' : 'PendingIndex')
      await admin
        .create({ kind: 'standalone', name: key.name })
        .addField('subject', { type: 'String' })
        .addIndex('bySubject', { fields: ['subject'] })
        .save()
      failure = mode
      const sync = await admin.sync()
      expect(sync.status).toBe('failed')
      const { result } = sync.issues[0]!
      const plan = sync.issues[0]!.plan!
      expect(result?.status).toBe('partial')
      expect(result!.migrations).toMatchObject([
        { status: 'failed', error: expect.stringContaining('Interrupted') },
      ])
      expect((await admin.status()).fenced).toBe(plan.id)
      expect(await admin.push()).toMatchObject({
        status: 'blocked',
        applied: [],
        recreated: [],
        issues: expect.arrayContaining([{ message: expect.stringContaining('fenced') }]),
      })
      expect(await zenlev.dynamicModels.verify()).toMatchObject({
        ready: false,
        fenced: plan.id,
        ledgerIssues: [{ migrationId: plan.migrationId }],
      })
      const fencedPlan = await zenlev.db.push({ dryRun: true, dropMissingTables: 'apply' })
      expect(JSON.stringify(fencedPlan.changes)).not.toContain('zlv_dyn_')
      await expect(admin.withClient(undefined, () => undefined)).rejects.toThrow('fenced')
      await expect(
        admin.createDynamicModel(shared('Blocked'), { kind: 'standalone', fields: {} }),
      ).rejects.toThrow('fenced')
      const attemptId = async () => {
        const attempt = await f.db
          .selectFrom('dynamic_migrations')
          .select('attempt_id')
          .where('id', '=', plan.migrationId)
          .executeTakeFirstOrThrow()
        return attempt.attempt_id as string
      }
      await expect(
        admin.recover({ ...plan, attemptId: 'incorrect', evidence: 'Catalog inspected' }),
      ).rejects.toThrow('current unresolved attempt')
      if (mode === 'after-table') {
        const table = sql.id(plan.changes[0]!.table)
        await sql`ALTER TABLE ${table} MODIFY COLUMN subject integer NOT NULL`.execute(f.db)
        const drifted = await admin.recover({
          ...plan,
          attemptId: await attemptId(),
          evidence: 'Table exists',
        })
        expect(drifted.migrations).toMatchObject([
          { status: 'failed', error: expect.stringContaining('final catalog') },
        ])
        expect((await admin.status()).fenced).toBe(plan.id)
        expect((await admin.status()).definitions).toEqual([])
        await sql`ALTER TABLE ${table} MODIFY COLUMN subject varchar(191) NOT NULL`.execute(f.db)
      }
      expectApplied(
        await admin.recover({
          ...plan,
          attemptId: await attemptId(),
          evidence: 'Inspected committed table and pending index against catalog',
        }),
      )
      expect((await admin.status()).fenced).toBeUndefined()
      expect((await admin.status()).saved).toEqual([])
      await admin.withClient(undefined, (db) =>
        db.getDynamicModel(key).create({ data: { subject: 'Recovered' } }),
      )
      expect(
        await admin.withClient(undefined, (db) => db.getDynamicModel(key).findMany()),
      ).toMatchObject([{ subject: 'Recovered' }])
    }
  },
)

async function interruptMysqlDeletion(
  f: Fixture,
  plan: DynamicModelPlan,
  statement: string,
  verifyLockedCommit?: () => Promise<void>,
) {
  const uri = new URL(f.url!)
  uri.pathname = '/' + f.namespace
  let awaitingCommit = false
  const migrator = new Kysely({
    dialect: new MysqlDialect({ pool: createPool({ uri: uri.href, connectionLimit: 1 }) }),
    async log(event) {
      if (event.level !== 'query') return
      if (event.query.sql === statement) {
        if (verifyLockedCommit) {
          awaitingCommit = true
          return
        }
        throw new Error('Lost confirmation after destructive step')
      }
      if (awaitingCommit && event.query.sql === 'COMMIT') {
        await verifyLockedCommit!()
        throw new Error('Lost confirmation after destructive commit')
      }
    },
  })
  cleanups.push(() => migrator.destroy())
  const worker = await createZenlev({
    cwd: f.cwd,
    env: 'dynamic-test',
    adapter: createKyselyAdapter(migrator, 'mysql'),
    store: { location: 'table', tableName: 'dynamic_migrations' },
    dynamicModels: f.options,
  })
  cleanups.push(() => worker.close())
  expect(await worker.dynamicModels.apply(plan)).toMatchObject({
    status: 'partial',
    migrations: [{ error: expect.stringContaining('Lost confirmation') }],
  })
  expect((await sql`SELECT @@SESSION.autocommit AS enabled`.execute(migrator)).rows).toEqual([
    { enabled: 1 },
  ])
  const { attempt_id: attemptId } = await f.db
    .selectFrom('dynamic_migrations')
    .select('attempt_id')
    .where('id', '=', plan.migrationId)
    .executeTakeFirstOrThrow()
  return attemptId
}

for (const deletion of ['column', 'rows'] as const) {
  test.skipIf(!process.env.ZENLEV_TEST_MYSQL_URL)(
    `MySQL preserves replacement ${deletion} after an interrupted deletion`,
    async () => {
      const f = await fixture('mysql')
      const models = f.zenlev.dynamicModels
      const key = shared('InterruptedDeletion')
      await models.init()
      const builder = models.create(
        deletion === 'column'
          ? { kind: 'standalone', name: key.name }
          : { kind: 'delegate', base: 'Content', name: key.name },
      )
      if (deletion === 'column') builder.addField('obsolete', { type: 'String', nullable: true })
      expect(await builder.apply()).toMatchObject({ status: 'ok' })
      const [definition] = (await models.status()).definitions
      const table = definition!.tableName
      const row = await models.withClient(undefined, (db) =>
        db.getDynamicModel(key).create({
          data: deletion === 'column' ? { obsolete: 'original' } : { workspace: 'a' },
        }),
      )
      const baseRow =
        deletion === 'rows'
          ? await f.db
              .selectFrom('Content')
              .selectAll()
              .where('id', '=', row.id)
              .executeTakeFirstOrThrow()
          : undefined
      const admin = models.forActor(operator)
      const plan =
        deletion === 'column'
          ? await admin.updateDynamicModel(
              key,
              { kind: 'standalone', fields: {} },
              { retention: { column: 'destroy' } },
            )
          : await admin.deleteDynamicModel(key, { retention: { table: 'destroy' } })
      const step = plan.changes.find(
        ({ kind }) => kind === (deletion === 'column' ? 'drop-column' : 'delete-delegate-rows'),
      )!
      const verifyLockedCommit =
        deletion === 'rows'
          ? () =>
              f.db.connection().execute(async (writer) => {
                await sql`SET SESSION lock_wait_timeout = 1`.execute(writer)
                try {
                  await expect(
                    writer.insertInto('Content').values(baseRow!).execute(),
                  ).rejects.toThrow('Lock wait timeout exceeded')
                } finally {
                  await sql`SET SESSION lock_wait_timeout = DEFAULT`.execute(writer)
                }
              })
          : undefined
      const attemptId = await interruptMysqlDeletion(f, plan, step.sql![0]!, verifyLockedCommit)
      if (deletion === 'column') {
        await f.db.schema.alterTable(table).addColumn('obsolete', 'text').execute()
        await f.db
          .updateTable(table)
          .set({ obsolete: 'replacement' })
          .where('id', '=', row.id)
          .execute()
      } else {
        await f.db.insertInto('Content').values(baseRow!).execute()
      }
      const source = deletion === 'column' ? table : 'Content'
      const replacement = deletion === 'column' ? { id: row.id, obsolete: 'replacement' } : baseRow!
      await expect(
        models.recover({ ...plan, attemptId, evidence: 'Replacement data exists' }),
      ).rejects.toThrow('Cannot replay interrupted MySQL deletion')
      expect(await f.db.selectFrom(source).selectAll().execute()).toEqual([replacement])
      expect((await models.status()).fenced).toBe(plan.id)

      await sql`CREATE TABLE ${sql.id('PreservedReplacement')} AS SELECT * FROM ${sql.id(source)}`.execute(
        f.db,
      )
      if (deletion === 'column') {
        await f.db.schema.alterTable(table).dropColumn('obsolete').execute()
      } else {
        await f.db.deleteFrom('Content').where('id', '=', row.id).execute()
      }
      expectApplied(
        await models.recover({
          ...plan,
          attemptId,
          evidence: 'Preserved replacement data and reconciled the deletion',
        }),
      )
      expect(await f.db.selectFrom('PreservedReplacement').selectAll().execute()).toEqual([
        replacement,
      ])
      expect(await f.db.selectFrom(source).select('id').execute()).toEqual(
        deletion === 'column' ? [{ id: row.id }] : [],
      )
      expect((await models.status()).fenced).toBeUndefined()
    },
  )
}

for (const kind of ['standalone', 'delegate'] as const) {
  test.skipIf(!process.env.ZENLEV_TEST_MYSQL_URL)(
    `MySQL preserves replacement storage after an interrupted ${kind} drop`,
    async () => {
      const f = await fixture('mysql')
      const models = f.zenlev.dynamicModels
      const key = shared('InterruptedDrop')
      await models.init()
      const target = kind === 'delegate' ? { kind, base: 'Content' } : { kind }
      expect(await models.create({ ...target, name: key.name }).apply()).toMatchObject({
        status: 'ok',
      })
      if (kind === 'delegate') {
        await models.withClient(undefined, (db) =>
          db.getDynamicModel(key).create({ data: { workspace: 'a' } }),
        )
      }
      const plan = await models
        .forActor(operator)
        .deleteDynamicModel(key, { retention: { table: 'destroy' } })
      const drop = plan.changes.find(({ kind }) => kind === 'drop-table')!
      let attemptId = await interruptMysqlDeletion(f, plan, drop.sql![0]!)
      const baseRows = await f.db.selectFrom('Content').selectAll().execute()
      if (kind === 'delegate') {
        await f.db
          .insertInto('Content')
          .values({ ...baseRows[0]!, id: 'replacement-base' })
          .execute()
      }
      await f.db.schema.createTable(drop.table).addColumn('id', 'varchar(191)').execute()
      await f.db.insertInto(drop.table).values({ id: 'replacement' }).execute()
      await expect(
        models.recover({ ...plan, attemptId, evidence: 'A replacement table exists' }),
      ).rejects.toThrow('Cannot replay interrupted MySQL deletion')
      expect(await f.db.selectFrom(drop.table).selectAll().execute()).toEqual([
        { id: 'replacement' },
      ])
      expect((await models.status()).fenced).toBe(plan.id)

      await f.db.schema.alterTable(drop.table).renameTo('PreservedReplacement').execute()
      if (kind === 'delegate') {
        await expect(
          models.recover({ ...plan, attemptId, evidence: 'Preserved the replacement child' }),
        ).rejects.toThrow('Cannot replay interrupted MySQL deletion')
        const rows = await f.db.selectFrom('Content').select('id').orderBy('id').execute()
        expect(rows.map(({ id }) => id)).toEqual([baseRows[0]!.id, 'replacement-base'].sort())
        expect((await models.status()).fenced).toBe(plan.id)
        await sql`CREATE TABLE PreservedBaseRows AS SELECT * FROM Content`.execute(f.db)
        await f.db
          .deleteFrom('Content')
          .where(
            'id',
            'in',
            rows.map(({ id }) => id),
          )
          .execute()
        const recovery = await createZenlev({
          cwd: f.cwd,
          env: 'dynamic-test',
          adapter: createKyselyAdapter(f.db, 'mysql'),
          store: { location: 'table', tableName: 'dynamic_migrations' },
          dynamicModels: f.options,
          plugins: [
            definePlugin({
              name: 'insert-after-recovery-validation',
              setup(api) {
                api.onBeforeMigration(async () => {
                  await f.db
                    .insertInto('Content')
                    .values({ ...baseRows[0]!, id: 'late-base' })
                    .execute()
                })
              },
            }),
          ],
        })
        cleanups.push(() => recovery.close())
        expect(
          await recovery.dynamicModels.recover({
            ...plan,
            attemptId,
            evidence: 'Preserved the replacement child and rows visible during validation',
          }),
        ).toMatchObject({
          status: 'partial',
          migrations: [
            { error: expect.stringContaining('Cannot replay interrupted MySQL deletion') },
          ],
        })
        expect(await f.db.selectFrom('Content').select('id').execute()).toEqual([
          { id: 'late-base' },
        ])
        await sql`INSERT INTO PreservedBaseRows SELECT * FROM Content WHERE id = 'late-base'`.execute(
          f.db,
        )
        await f.db.deleteFrom('Content').where('id', '=', 'late-base').execute()
        const attempt = await f.db
          .selectFrom('dynamic_migrations')
          .select('attempt_id')
          .where('id', '=', plan.migrationId)
          .executeTakeFirstOrThrow()
        attemptId = attempt.attempt_id
      }
      expectApplied(
        await models.recover({ ...plan, attemptId, evidence: 'Preserved the replacement table' }),
      )
      expect(await f.db.selectFrom('PreservedReplacement').selectAll().execute()).toEqual([
        { id: 'replacement' },
      ])
      if (kind === 'delegate') {
        expect(await f.db.selectFrom('PreservedBaseRows').selectAll().execute()).toHaveLength(3)
      }
      expect(await f.db.selectFrom('Content').select('id').execute()).toEqual([])
      expect((await models.status()).fenced).toBeUndefined()
    },
  )
}

test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'PostgreSQL refuses delegated deletion with external-schema cascading references',
  async () => {
    const f = await fixture('postgresql')
    await f.zenlev.dynamicModels.init()
    const admin = f.zenlev.dynamicModels.forActor(operator)
    const key = shared('ReferencedArticle')
    expectApplied(
      await admin.apply(
        await admin.createDynamicModel(key, {
          kind: 'delegate',
          base: 'Content',
          fields: { title: { type: 'String' } },
        }),
      ),
    )
    const row = await admin.withClient(undefined, (db) =>
      db.getDynamicModel(key).create({ data: { title: 'Keep', workspace: 'a' } }),
    )
    const external = f.namespace + '_external'
    await sql`CREATE SCHEMA ${sql.id(external)}`.execute(f.db)
    cleanups.push(async () => {
      await sql`DROP SCHEMA ${sql.id(external)} CASCADE`.execute(f.db)
    })
    await sql`CREATE TABLE ${sql.id(external, 'references_content')} (id TEXT PRIMARY KEY, content_id VARCHAR(191) NOT NULL REFERENCES ${sql.id(f.namespace, 'Content')}(id) ON DELETE CASCADE)`.execute(
      f.db,
    )
    await f.db
      .insertInto(external + '.references_content')
      .values({ id: 'keep', content_id: row.id })
      .execute()
    await expect(admin.deleteDynamicModel(key)).rejects.toThrow('inbound references')
    expect(
      await f.db
        .selectFrom(external + '.references_content')
        .selectAll()
        .execute(),
    ).toEqual([{ id: 'keep', content_id: row.id }])
    expect(await f.db.selectFrom('Content').selectAll().execute()).toHaveLength(1)
  },
)

test.skipIf(!process.env.ZENLEV_TEST_POSTGRES_URL)(
  'PostgreSQL RLS protects standalone and delegate rows without PolicyPlugin',
  async () => {
    const role = 'zlv_role_' + randomUUID().replaceAll('-', '').slice(0, 16)
    const f = await fixture('postgresql')
    await sql`CREATE ROLE ${sql.id(role)} NOLOGIN NOSUPERUSER NOBYPASSRLS`.execute(f.db)
    cleanups.unshift(async () => {
      const connection = new Kysely<any>({
        dialect: new PostgresDialect({ pool: new Pool({ connectionString: f.url! }) }),
      })
      try {
        await sql`DROP ROLE ${sql.id(role)}`.execute(connection)
      } finally {
        await connection.destroy()
      }
    })
    await sql`GRANT USAGE ON SCHEMA ${sql.id(f.namespace)} TO ${sql.id(role)}`.execute(f.db)
    const tablePolicy = async (
      db: Kysely<any>,
      table: string,
      predicate: ReturnType<typeof sql>,
    ) => {
      await sql`ALTER TABLE ${sql.id(table)} ENABLE ROW LEVEL SECURITY`.execute(db)
      await sql`CREATE POLICY workspace_rows ON ${sql.id(table)} USING (${predicate}) WITH CHECK (${predicate})`.execute(
        db,
      )
      await sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ${sql.id(table)} TO ${sql.id(role)}`.execute(
        db,
      )
    }
    const ownPredicate = sql`${sql.id('workspace')} = current_setting('zenlev.workspace', true)`
    await tablePolicy(f.db, 'Content', ownPredicate)
    const zenlev = await createZenlev({
      cwd: f.cwd,
      env: 'dynamic-test',
      adapter: createKyselyAdapter(f.db, 'postgresql'),
      store: { location: 'table', tableName: 'dynamic_migrations' },
      dynamicModels: {
        ...f.options,
        clientOptions: () => ({
          dialect: new PostgresDialect({
            pool: new Pool({
              connectionString: f.url!,
              max: 1,
              options: '-c search_path=public,' + f.namespace + ' -c role=' + role,
            }),
          }),
        }),
        postgresRls: {
          async migrate({ db, next, previous, changes, repair }) {
            if (!next || previous) return
            if (repair) expect(changes.map(({ kind }) => kind)).toContain('create-table')
            const predicate =
              next.spec.kind === 'standalone'
                ? ownPredicate
                : sql`EXISTS (SELECT 1 FROM ${sql.id('Content')} WHERE ${sql.id('Content', 'id')} = ${sql.id(next.tableName, 'id')} AND ${sql.id('Content', 'workspace')} = current_setting('zenlev.workspace', true))`
            await tablePolicy(db, next.tableName, predicate)
          },
          async bind(db, auth) {
            if (auth === 'inspect') {
              expect(await db.introspection.getTables()).toEqual(
                expect.arrayContaining([expect.objectContaining({ name: f.registry })]),
              )
              await db.transaction().execute(async () => {})
            }
            await sql`SELECT set_config('zenlev.workspace', ${typeof auth === 'string' ? auth : ''}, true)`.execute(
              db,
            )
          },
        },
      },
    })
    cleanups.push(() => zenlev.close())
    await zenlev.dynamicModels.init()
    await sql`GRANT SELECT ON ${sql.id(f.registry)} TO ${sql.id(role)}`.execute(f.db)
    const admin = zenlev.dynamicModels.forActor(operator)
    await expect(admin.withClient('inspect', () => undefined)).rejects.toThrow('cannot control')
    await admin.withClient('a', async () => {
      const lock = await sql<{ available: boolean }>`SELECT pg_catalog.pg_try_advisory_xact_lock(
        pg_catalog.hashtextextended('zenlev:dynamic:' || pg_catalog.to_regclass(pg_catalog.quote_ident(${f.registry}))::oid::text, 0)
      ) AS available`.execute(f.db)
      expect(lock.rows[0]?.available).toBe(false)
    })
    for (const kind of ['standalone', 'delegate'] as const) {
      const key = shared(kind === 'standalone' ? 'RlsTicket' : 'RlsArticle')
      const fields = kind === 'standalone' ? { workspace: { type: 'String' as const } } : {}
      const spec = kind === 'standalone' ? { kind, fields } : { kind, base: 'Content', fields }
      expectApplied(await admin.apply(await admin.createDynamicModel(key, spec)))
      await admin.withClient('a', (db) =>
        db.getDynamicModel(key).create({ data: { workspace: 'a' } }),
      )
      await admin.withClient('b', (db) =>
        db.getDynamicModel(key).create({ data: { workspace: 'b' } }),
      )
      expect(await admin.withClient('a', (db) => db.getDynamicModel(key).findMany())).toHaveLength(
        1,
      )
      expect(await admin.withClient(undefined, (db) => db.getDynamicModel(key).findMany())).toEqual(
        [],
      )
      await expect(
        admin.withClient('a', (db) => db.getDynamicModel(key).create({ data: { workspace: 'b' } })),
      ).rejects.toThrow()
      const definition = (await admin.status()).definitions.find(
        (item) => item.key.name === key.name,
      )!
      const direct = new Kysely<any>({
        dialect: new PostgresDialect({
          pool: new Pool({
            connectionString: f.url!,
            options: '-c search_path=' + f.namespace + ' -c role=' + role,
          }),
        }),
      })
      try {
        await direct.transaction().execute(async (tx) => {
          await sql`SELECT set_config('zenlev.workspace', 'a', true)`.execute(tx)
          expect(await tx.selectFrom(definition.tableName).selectAll().execute()).toHaveLength(1)
        })
        expect(await direct.selectFrom(definition.tableName).selectAll().execute()).toEqual([])
        const roleFlags = await direct.executeQuery<{ rolsuper: boolean; rolbypassrls: boolean }>(
          CompiledQuery.raw(
            'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
          ),
        )
        expect(roleFlags.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false })
      } finally {
        await direct.destroy()
      }
      if (kind === 'standalone') {
        await f.db.schema.dropTable(definition.tableName).execute()
        expect(await admin.push()).toMatchObject({ status: 'ok', recreated: [key] })
        expect(await admin.withClient('a', (db) => db.getDynamicModel(key).findMany())).toEqual([])
        await admin.withClient('b', (db) =>
          db.getDynamicModel(key).create({ data: { workspace: 'b' } }),
        )
        expect(await admin.withClient('a', (db) => db.getDynamicModel(key).findMany())).toEqual([])
        expect(
          await admin.withClient('b', (db) => db.getDynamicModel(key).findMany()),
        ).toHaveLength(1)
      }
    }
  },
)

for (const retention of ['retain', 'destroy'] as const) {
  test.skipIf(!process.env.ZENLEV_TEST_MYSQL_URL)(
    `MySQL ${retention} delegate deletion rejects references inserted after preflight`,
    async () => {
      const f = await fixture('mysql')
      const models = f.zenlev.dynamicModels
      await models.init()
      const key = shared('GuardedArticle')
      expect(
        await models.create({ kind: 'delegate', base: 'Content', name: key.name }).apply(),
      ).toMatchObject({ status: 'ok' })
      const row = await models.withClient(undefined, (db) =>
        db.getDynamicModel(key).create({ data: { workspace: 'a' } }),
      )
      const child = (await models.status()).definitions.find(
        ({ key: candidate }) => candidate.name === key.name,
      )!.tableName
      await f.db.schema
        .createTable('LateReference')
        .addColumn('content_id', 'varchar(191)')
        .addForeignKeyConstraint(
          'late_reference_fk',
          ['content_id'],
          'Content',
          ['id'],
          (constraint) => constraint.onDelete('cascade'),
        )
        .execute()
      const plan = await models
        .forActor(operator)
        .deleteDynamicModel(key, { retention: { table: retention } })
      const uri = new URL(f.url!)
      uri.pathname = '/' + f.namespace
      let inserted = false
      const migrator = new Kysely({
        dialect: new MysqlDialect({ pool: createPool({ uri: uri.href, connectionLimit: 1 }) }),
        async log(event) {
          if (event.level !== 'query' || inserted) return
          // The fence write follows catalog preflight and precedes archive preparation and locks.
          const fenced = event.query.parameters.some(
            (value) => typeof value === 'string' && value.includes('"fence":"' + plan.id + '"'),
          )
          if (!fenced) return
          inserted = true
          await f.db.insertInto('LateReference').values({ content_id: row.id }).execute()
        },
      })
      cleanups.push(() => migrator.destroy())
      const worker = await createZenlev({
        cwd: f.cwd,
        env: 'dynamic-test',
        adapter: createKyselyAdapter(migrator, 'mysql'),
        store: { location: 'table', tableName: 'dynamic_migrations' },
        dynamicModels: f.options,
      })
      cleanups.push(() => worker.close())
      expect(await worker.dynamicModels.apply(plan)).toMatchObject({
        status: 'partial',
        migrations: [{ status: 'failed', error: expect.stringContaining('inbound references') }],
      })
      expect(inserted).toBe(true)
      expect(await f.db.selectFrom('LateReference').selectAll().execute()).toEqual([
        { content_id: row.id },
      ])
      expect(
        await f.db.selectFrom('Content').select('id').where('id', '=', row.id).execute(),
      ).toEqual([{ id: row.id }])
      expect(await f.db.selectFrom(child).select('id').execute()).toEqual([{ id: row.id }])
      for (const archive of plan.changes.flatMap(({ archive }) => (archive ? [archive] : []))) {
        expect(await f.db.selectFrom(archive).selectAll().execute()).toEqual([])
      }
      expect((await models.status()).fenced).toBe(plan.id)
    },
  )
}

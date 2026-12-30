import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Kysely } from 'kysely'
import { createKyselyAdapter } from '../../src/database'
import { createCommandService, type CommandContext } from '../../src/engine'
import { definePlugin, type ZenlevPlugin } from '../../src/plugins'
import { discoverMigrations } from '../../src/migrate/files'
import {
  apply,
  applyRegistryMigration,
  recover,
  resolveHash,
  reshapeHash,
  type RegistryMigration,
} from '../../src/migrate/execution'
import { prepareAuthoring, status } from '../../src/migrate/inspection'
import { rollback } from '../../src/migrate/rollback'
import { squash } from '../../src/migrate/baseline'
import { createStore } from '../../src/migrate/store'
import { createBunSqliteDialect } from '../fixtures/sqlite'

let cwd: string
let raw: Database
let db: Kysely<any>
let service: Awaited<ReturnType<typeof createCommandService>>

beforeEach(async () => {
  setSystemTime(new Date('2026-12-07T12:00:00.000Z'))
  spyOn(performance, 'now').mockReturnValue(0)
  cwd = await mkdtemp(resolve(import.meta.dir, '../.zenlev-registry-source-'))
  raw = new Database(':memory:')
  db = new Kysely({ dialect: createBunSqliteDialect(raw) })
})

afterEach(async () => {
  await service?.close()
  await db.destroy()
  await rm(cwd, { recursive: true, force: true })
  mock.restore()
  setSystemTime()
})

async function fixture(plugins: readonly ZenlevPlugin<any>[] = [], transactionalDdl = true) {
  const adapter = { ...createKyselyAdapter(db, 'sqlite'), transactionalDdl }
  service = await createCommandService({ cwd, adapter, plugins })
  const source: RegistryMigration = {
    migration: {
      id: 'dynamicrevision',
      name: 'dynamic_revision',
      namespace: 'zenlev-dynamic',
      createdAt: '2026-12-07T12:00:00.000Z',
      filePath: 'registry:dynamicrevision',
      hash: 'a'.repeat(64),
      custom: { zenlevDynamic: true },
      up() {
        throw new Error('File handler must not run')
      },
    },
    verify: mock(async () => {}),
    up: mock(
      async (
        _context: Parameters<RegistryMigration['up']>[0],
        session: Parameters<RegistryMigration['up']>[1],
      ) => {
        expect(session.physical.isTransaction).toBe(transactionalDdl)
        await session.physical.schema.createTable('registered').addColumn('id', 'text').execute()
      },
    ),
  }
  const apply = () => service.run((context) => applyRegistryMigration(context, async () => source))
  return { source, apply, store: createStore(adapter) }
}

test('executes a registry revision and ledger transition on one transaction without a file', async () => {
  const f = await fixture()
  expect((await f.apply()).status).toBe('ok')
  expect(f.source.verify).toHaveBeenCalledTimes(3)
  expect(f.source.up).toHaveBeenCalledTimes(1)
  expect((await f.store.read())[0]).toMatchObject({
    meta: { id: 'dynamicrevision', namespace: 'zenlev-dynamic' },
    status: 'applied',
    hash: 'a'.repeat(64),
  })
  expect((await f.apply()).status).toBe('ok')
  expect(f.source.up).toHaveBeenCalledTimes(1)
})

test('does not report an omitted registry migration as successfully applied', async () => {
  const f = await fixture([
    definePlugin({
      name: 'omit-plan',
      setup(api) {
        api.onPlan((_context, plan) => ({ ...plan, migrations: [] }))
      },
    }),
  ])
  expect((await f.apply()).status).toBe('failed')
  expect(f.source.up).not.toHaveBeenCalled()
  expect(await f.store.read()).toEqual([])
})

test('does not report a vetoed registry migration as successfully applied', async () => {
  const f = await fixture([
    definePlugin({
      name: 'veto-revision',
      setup(api) {
        api.onBeforeMigration(() => false)
      },
    }),
  ])
  expect(await f.apply()).toMatchObject({ status: 'failed', migrations: [{ status: 'skipped' }] })
  expect(f.source.up).not.toHaveBeenCalled()
  expect(await f.store.read()).toEqual([])
})

test('rolls physical changes back with the registry migration ledger on a transactional failure', async () => {
  const f = await fixture()
  const source = {
    ...f.source,
    async up(
      _context: Parameters<RegistryMigration['up']>[0],
      session: Parameters<RegistryMigration['up']>[1],
    ) {
      await session.physical.schema.createTable('rolled_back').addColumn('id', 'text').execute()
      throw new Error('Registry activation failed')
    },
  }
  const result = await service.run((context) => applyRegistryMigration(context, async () => source))
  expect(result.status).toBe('failed')
  expect(result.migrations[0]?.error).toBe('Registry activation failed')
  expect(raw.query("SELECT name FROM sqlite_master WHERE name = 'rolled_back'").get()).toBeNull()
  expect(await f.store.read()).toEqual([])
})

test('rechecks registry integrity after before hooks and before any writes', async () => {
  let stale = false
  const f = await fixture([
    definePlugin({
      name: 'change-revision',
      setup(api) {
        api.onBeforeMigration(() => {
          stale = true
        })
      },
    }),
  ])
  const source = {
    ...f.source,
    async verify() {
      if (stale) throw new Error('Stale registry revision')
    },
  }
  const result = await service.run((context) => applyRegistryMigration(context, async () => source))
  expect(result.status).toBe('failed')
  expect(f.source.up).not.toHaveBeenCalled()
  expect(await f.store.read()).toEqual([])
})

test('blocks registry revisions whose prerequisite is not applied', async () => {
  const f = await fixture()
  const source = {
    ...f.source,
    migration: { ...f.source.migration, dependsOn: ['missingprovision'] },
  }
  await expect(
    service.run((context) => applyRegistryMigration(context, async () => source)),
  ).rejects.toThrow('references missing migration')
  expect(f.source.up).not.toHaveBeenCalled()
})

test('keeps applied registry history visible but protects it from file migration mutations', async () => {
  const f = await fixture()
  await f.apply()
  expect(await service.run((context) => status(context, {}))).toMatchObject([
    { id: 'dynamicrevision', namespace: 'zenlev-dynamic', status: 'applied' },
  ])
  expect((await service.run((context) => apply(context, {}))).migrations).toEqual([])
  await expect(
    service.run((context) => resolveHash(context, { id: 'dynamicrevision' })),
  ).rejects.toThrow('Registry-owned hashes')
  await expect(
    service.run((context) =>
      reshapeHash(context, { id: 'dynamicrevision', accept: 'b'.repeat(64) }),
    ),
  ).rejects.toThrow('Registry-owned hashes')
  await expect(
    service.run((context) =>
      recover(context, {
        action: 'retry',
        id: 'dynamicrevision',
        attemptId: 'attempt',
        actor: 'operator',
        reason: 'reviewed',
        evidence: 'catalog checked',
      }),
    ),
  ).rejects.toThrow('dynamicModels recovery')
  await expect(
    service.run((context) => rollback(context, { id: 'dynamicrevision', mode: 'cascade' })),
  ).rejects.toThrow('forward dynamicModels change')
  await expect(service.run((context) => squash(context, { dryRun: true }))).rejects.toThrow(
    'registry-owned',
  )
  await expect(
    service.run((context) => prepareAuthoring(context, { supersedes: ['dynamicrevision'] })),
  ).rejects.toThrow('cannot supersede registry-owned history')
})

test('rejects unowned registry sources before execution', async () => {
  const f = await fixture()
  const source = { ...f.source, migration: { ...f.source.migration, custom: {} } }
  await expect(
    service.run((context) => applyRegistryMigration(context, async () => source)),
  ).rejects.toThrow('require dynamic ownership')
  expect(f.source.up).not.toHaveBeenCalled()
})

test('reserves the configured dynamic namespace from normal file authoring', async () => {
  const f = await fixture()
  await service.run(async (context) => {
    const scoped = { ...context, config: { ...context.config, dynamicModels: {} } }
    const validate = await prepareAuthoring(scoped, {})
    expect(() => validate(f.source.migration)).toThrow('managed through dynamicModels')
    expect(() =>
      validate({ ...f.source.migration, custom: {}, namespace: 'zenlev-dynamic' }),
    ).toThrow('managed through dynamicModels')
  })
})

test('rejects the registry namespace before authoring a rollback file', async () => {
  await fixture()
  const id = 'a12345678901234567890123'
  await Bun.write(
    resolve(cwd, 'migrations', id + '_ordinary.ts'),
    `
export const meta = { id: '${id}', name: 'ordinary', namespace: 'default', createdAt: '2026-01-01T00:00:00Z' }
export async function up() {}
export async function down() {}
`,
  )
  expect((await service.run((context) => apply(context, {}))).status).toBe('ok')
  await service.run(async (context) => {
    const scoped = {
      ...context,
      config: { ...context.config, dynamicModels: { namespace: 'reserved' } },
    }
    const before = (await readdir(resolve(cwd, 'migrations'))).sort()
    await expect(
      rollback(scoped, { id, mode: 'compensate', namespace: 'reserved' }),
    ).rejects.toThrow('managed through dynamicModels')
    expect((await readdir(resolve(cwd, 'migrations'))).sort()).toEqual(before)
    expect(
      (await rollback(scoped, { id, mode: 'compensate', namespace: 'ordinary' })).migration,
    ).toMatchObject({ namespace: 'ordinary' })
  })
})

test('rejects reserved historical cascade sources and preserves the migration inventory', async () => {
  const f = await fixture()
  const root = 'a23456789012345678901234'
  const reserved = 'b23456789012345678901234'
  const leaf = 'c23456789012345678901234'
  const migrations = resolve(cwd, 'migrations')
  await Bun.write(
    resolve(migrations, root + '_ordinary_root.ts'),
    `export const meta = { id: '${root}', name: 'ordinary_root', namespace: 'ordinary', createdAt: '2026-01-01T00:00:00Z' }\nexport async function up() {}\nexport async function down() {}`,
  )
  const reservedPath = resolve(migrations, reserved + '_historical_reserved.ts')
  await Bun.write(
    reservedPath,
    `export const meta = { id: '${reserved}', name: 'historical_reserved', namespace: 'reserved', createdAt: '2026-01-02T00:00:00Z', dependsOn: ['${root}'] }\nexport async function up() {}\nexport async function down() {}`,
  )
  await Bun.write(
    resolve(migrations, leaf + '_ordinary_leaf.ts'),
    `export const meta = { id: '${leaf}', name: 'ordinary_leaf', namespace: 'ordinary', createdAt: '2026-01-03T00:00:00Z', dependsOn: ['${reserved}'] }\nexport async function up() {}\nexport async function down() {}`,
  )
  expect((await service.run((context) => apply(context, {}))).status).toBe('ok')
  const source = await Bun.file(reservedPath).text()
  await Bun.write(
    reservedPath,
    source
      .replace("namespace: 'reserved'", "namespace: 'ordinary'")
      .replace(
        'export async function down() {}',
        `export async function down() { throw new Error('reserved source down ran') }`,
      ),
  )
  const rollbackId = 'd23456789012345678901234'
  await Bun.write(
    resolve(migrations, rollbackId + '_handwritten_rollback.ts'),
    `export const meta = { id: '${rollbackId}', name: 'handwritten_rollback', namespace: 'ordinary', createdAt: '2026-01-04T00:00:00Z', rollback: { mode: 'compensate', target: '${reserved}', reversals: ['${reserved}'] } }\nexport async function up() {}\nexport async function down() {}`,
  )
  const before = (await readdir(migrations)).sort()
  const withReservedNamespace = (context: CommandContext): CommandContext => ({
    ...context,
    config: { ...context.config, dynamicModels: { namespace: 'reserved' } },
  })
  await expect(
    service.run((context) =>
      rollback(withReservedNamespace(context), {
        id: root,
        mode: 'cascade',
        namespace: 'ordinary',
      }),
    ),
  ).rejects.toThrow('managed through dynamicModels')
  await expect(
    service.run((context) =>
      rollback(withReservedNamespace(context), {
        id: reserved,
        mode: 'compensate',
        namespace: 'ordinary',
      }),
    ),
  ).rejects.toThrow('managed through dynamicModels')
  await expect(
    service.run((context) =>
      rollback(withReservedNamespace(context), {
        id: leaf,
        mode: 'compensate',
        namespace: 'reserved',
      }),
    ),
  ).rejects.toThrow('managed through dynamicModels')
  const ledger = await f.store.read()
  await expect(
    service.run((context) =>
      apply(withReservedNamespace(context), { only: [rollbackId], dryRun: true }),
    ),
  ).rejects.toThrow('managed through dynamicModels')
  expect(await f.store.read()).toEqual(ledger)
  await expect(
    service.run((context) => apply(withReservedNamespace(context), { only: [rollbackId] })),
  ).rejects.toThrow('managed through dynamicModels')
  expect(await f.store.read()).toEqual(ledger)
  expect((await readdir(migrations)).sort()).toEqual(before)
})

test('uses ledger ownership when local rollback metadata differs', async () => {
  const f = await fixture()
  await f.apply()
  const path = resolve(cwd, 'migrations', 'dynamicrevision_ordinary_lookalike.ts')
  await Bun.write(
    path,
    `export const meta = { id: 'dynamicrevision', name: 'ordinary_lookalike', namespace: 'ordinary', createdAt: '2026-12-07T12:00:00.000Z', custom: {} }\nexport async function up() {}\nexport async function down() {}`,
  )
  const before = (await readdir(resolve(cwd, 'migrations'))).sort()
  await expect(
    service.run((context) => rollback(context, { id: 'dynamicrevision', mode: 'compensate' })),
  ).rejects.toThrow('Registry-owned migrations require a forward dynamicModels change')
  expect((await readdir(resolve(cwd, 'migrations'))).sort()).toEqual(before)
  await rm(path)
})

test('blocks a reserved local namespace even when the changed down hash was accepted', async () => {
  const f = await fixture()
  const id = 'e23456789012345678901234'
  const path = resolve(cwd, 'migrations', id + '_historical.ts')
  await Bun.write(
    path,
    `export const meta = { id: '${id}', name: 'historical', namespace: 'ordinary', createdAt: '2026-01-01T00:00:00Z' }\nexport async function up() {}\nexport async function down() {}`,
  )
  expect((await service.run((context) => apply(context, {}))).status).toBe('ok')
  const source = await Bun.file(path).text()
  await Bun.write(path, source.replace("namespace: 'ordinary'", "namespace: 'reserved'"))
  const [updated] = await discoverMigrations(resolve(cwd, 'migrations'))
  expect(updated?.id).toBe(id)
  await service.run(async (context) => {
    const adapter = context.adapter!
    const store = createStore(adapter, context.config.store)
    await store.withLock((owner) =>
      adapter.transaction((session) =>
        store.acceptHash(session, owner, id, updated!.hash, {
          actor: 'test',
          reason: 'Accept the changed historical source metadata',
        }),
      ),
    )
  })
  expect((await f.store.read()).find((record) => record.meta.id === id)?.acceptedHashes).toContain(
    updated!.hash,
  )
  const before = (await readdir(resolve(cwd, 'migrations'))).sort()
  await expect(
    service.run((context) =>
      rollback(
        {
          ...context,
          config: { ...context.config, dynamicModels: { namespace: 'reserved' } },
        },
        { id, mode: 'compensate', namespace: 'ordinary' },
      ),
    ),
  ).rejects.toThrow('managed through dynamicModels')
  expect((await readdir(resolve(cwd, 'migrations'))).sort()).toEqual(before)
})

test('rolls activation back while retaining unresolved nontransactional DDL after finalize fails', async () => {
  const f = await fixture([], false)
  await db.schema.createTable('activation').addColumn('revision', 'integer').execute()
  const source: RegistryMigration = {
    ...f.source,
    async finalize(session) {
      expect(session.physical.isTransaction).toBe(true)
      await session.physical.insertInto('activation').values({ revision: 1 }).execute()
      throw new Error('Finalization failed')
    },
  }
  const result = await service.run((context) => applyRegistryMigration(context, async () => source))
  expect(result.status).toBe('partial')
  expect(raw.query("SELECT name FROM sqlite_master WHERE name = 'registered'").get()).not.toBeNull()
  expect(await db.selectFrom('activation').selectAll().execute()).toEqual([])
  expect((await f.store.read())[0]).toMatchObject({ status: 'failed', unresolvedAttempt: true })
})

test('sends registry SQL evidence to write hooks instead of reading a virtual migration file', async () => {
  const observed = mock((_plan: unknown) => {})
  const f = await fixture([
    definePlugin({
      name: 'registry-write-evidence',
      setup(api) {
        api.onBeforeWrite((_context, plan) => {
          observed(plan)
        })
      },
    }),
  ])
  const source: RegistryMigration = {
    ...f.source,
    writePlan: {
      command: 'db push',
      statements: ['CREATE TABLE registered (id TEXT)'],
      affected: ['registered'],
      desired: {
        dialect: 'sqlite',
        sourcePath: '<registry>',
        namespaces: [],
        tables: [],
        enums: [],
        unsupported: [],
        warnings: [],
      },
    },
  }
  expect(
    (await service.run((context) => applyRegistryMigration(context, async () => source))).status,
  ).toBe('ok')
  expect(observed).toHaveBeenCalledWith({ ...source.writePlan, transactional: true })
  expect(source.writePlan).not.toHaveProperty('transactional')
})

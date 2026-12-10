import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ZenStackClient } from '@zenstackhq/orm'
import { sql } from 'kysely'
import { compileDynamicSchema } from '../../../src/dynamic/schema'
import { createZenStackTestSuite } from '../../../src/testing/suite'
import { createNativeProvisioner } from '../../fixtures/native'

const urls = {
  postgresql: process.env.ZENLEV_TEST_POSTGRES_URL,
  mysql: process.env.ZENLEV_TEST_MYSQL_URL,
}

function provisioner(kind: 'postgresql' | 'mysql') {
  return createNativeProvisioner(kind, urls[kind]!, {
    prefix: 'zenlev_suite_',
    postgresOptions: '-c search_path=public',
  })
}

for (const kind of ['postgresql', 'mysql'] as const) {
  for (const mode of ['schema', 'migrations'] as const) {
    test.skipIf(!urls[kind])(
      kind + ' suite isolates ' + mode + ' bootstrap and local ledger',
      async () => {
        const cwd = await mkdtemp(resolve(import.meta.dir, '.zenlev-suite-native-'))
        const physical = await provisioner(kind)
        let suite: Awaited<ReturnType<typeof createZenStackTestSuite>> | undefined
        try {
          await Bun.write(
            resolve(cwd, 'schema.zmodel'),
            'datasource db { provider = "' +
              kind +
              '" }\nmodel Item { id Int @id\n value String\n @@map("items") }',
          )
          await Bun.write(
            resolve(cwd, 'migrations', 'aa_items.ts'),
            `export const meta = { id: 'aa', name: 'items', namespace: 'default', createdAt: '2026-12-10T12:00:00.000Z' }
export async function up(ctx) {
 await ctx.db.kysely.schema.createTable('items').addColumn('id','integer',c=>c.primaryKey()).addColumn('value','text',c=>c.notNull()).execute()
 await ctx.db.kysely.schema.createTable('migration_only').addColumn('id','integer',c=>c.primaryKey()).execute()
}`,
          )
          const { schema } = await compileDynamicSchema({
            cwd,
            config: {},
            definitions: [],
            dialect: kind,
          })
          const current = await createZenStackTestSuite({
            schema,
            backend: kind,
            provision: physical.provision,
            bootstrap:
              mode === 'schema'
                ? { mode, zmodel: 'schema.zmodel', cwd }
                : { mode, config: { cwd } },
            createClient({ schema, dialect }) {
              const client = new ZenStackClient(schema, { dialect })
              return { client, dispose: () => client.$disconnect() }
            },
          })
          suite = current
          const first = await current.open()
          const second = await current.open()
          await first.client.item!.create({ data: { id: 1, value: 'first only' } })
          expect(await second.client.item!.count()).toBe(0)
          if (mode === 'migrations') {
            await sql`INSERT INTO migration_only (id) VALUES (1)`.execute(first.client.$qbRaw)
            expect(
              (await sql`SELECT id FROM migration_only`.execute(second.client.$qbRaw)).rows,
            ).toEqual([])
            if (kind === 'mysql') {
              const tables = await sql<{
                TABLE_SCHEMA: string
              }>`SELECT TABLE_SCHEMA FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()`.execute(
                first.client.$qbRaw,
              )
              expect(tables.rows.length).toBeGreaterThan(2)
              expect(
                tables.rows.every((row) => row.TABLE_SCHEMA === physical.targets[0]!.name),
              ).toBe(true)
            }
          }
          await first.close()
          expect(await second.client.item!.count()).toBe(0)
          await current.close()
          expect(physical.targets).toHaveLength(2)
          for (const target of physical.targets)
            expect(target).toMatchObject({ released: true, dropped: true })
        } finally {
          try {
            await suite?.close()
          } finally {
            try {
              await physical.close()
            } finally {
              await rm(cwd, { recursive: true, force: true })
            }
          }
        }
      },
    )
  }
}

test.skipIf(!urls.mysql)(
  'mysql suite disposes a failed partially applied migration target',
  async () => {
    const cwd = await mkdtemp(resolve(import.meta.dir, '.zenlev-suite-mysql-failure-'))
    const physical = await provisioner('mysql')
    let suite: Awaited<ReturnType<typeof createZenStackTestSuite>> | undefined
    try {
      await Bun.write(
        resolve(cwd, 'schema.zmodel'),
        'datasource db { provider = "mysql" }\nmodel Item { id Int @id }',
      )
      await Bun.write(
        resolve(cwd, 'migrations', 'aa_partial.ts'),
        `export const meta = { id: 'aa', name: 'partial', namespace: 'default', createdAt: '2026-12-10T12:00:00.000Z' }
export async function up(ctx) {
 await ctx.db.kysely.schema.createTable('partial').addColumn('id','integer',c=>c.primaryKey()).execute()
 throw new Error('partial migration failure')
}`,
      )
      const { schema } = await compileDynamicSchema({
        cwd,
        config: {},
        definitions: [],
        dialect: 'mysql',
      })
      suite = await createZenStackTestSuite({
        schema,
        backend: 'mysql',
        provision: physical.provision,
        bootstrap: { mode: 'migrations', config: { cwd } },
        createClient({ schema, dialect }) {
          const client = new ZenStackClient(schema, { dialect })
          return { client, dispose: () => client.$disconnect() }
        },
      })
      await expect(suite.open()).rejects.toThrow('partial migration failure')
      expect(physical.targets).toHaveLength(1)
      expect(physical.targets[0]).toMatchObject({ released: true, dropped: true })
      const databases =
        await sql`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${physical.targets[0]!.name}`.execute(
          physical.admin,
        )
      expect(databases.rows).toEqual([])
    } finally {
      try {
        await suite?.close()
      } finally {
        try {
          await physical.close()
        } finally {
          await rm(cwd, { recursive: true, force: true })
        }
      }
    }
  },
)

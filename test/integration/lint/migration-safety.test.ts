import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Kysely } from 'kysely'
import {
  createKyselyAdapter,
  createZenlev,
  definePlugin,
  lintPlugin,
  lintProject,
} from '../../../src'
import { authorMigration } from '../../../src/migrate/files'
import { createBunSqliteDialect } from '../../fixtures/sqlite'

const lint = {
  dialect: 'postgresql',
  presets: ['migration-safety'],
  zmodel: false,
  catalog: { dialect: 'postgresql', read: () => ({ nodes: [], gaps: [] }) },
}

test('offline inspection never loads handlers and does not assume transaction ownership', async () => {
  const cwd = await mkdtemp(join(import.meta.dir, '.safety-'))
  try {
    await Bun.write(
      join(cwd, 'migrations/aaaa_index.ts'),
      `
      throw new Error('private_safety_literal')
      export async function up(ctx) {
        await ctx.db.schema.createIndex('ix').on('items').column('id').execute()
        await ctx.db.executeQuery(dynamic('private_safety_literal'))
      }
    `,
    )
    const result = await lintProject({ cwd, lint })
    expect(result.status).toBe('ok')
    expect(result.diagnostics.map((d) => d.ruleId)).toContain('zenlev/postgres/index-concurrency')
    expect(result.coverage.gaps.length).toBeGreaterThan(0)
    expect(JSON.stringify(result)).not.toContain('private_safety_literal')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('before-write errors veto the selected handler while warnings permit it', async () => {
  const cwd = await mkdtemp(join(import.meta.dir, '.safety-'))
  const sqlite = new Database(':memory:')
  const db = new Kysely({ dialect: createBunSqliteDialect(sqlite) })
  // Keep the ledger and DDL disposable. Only the lint hook sees PostgreSQL semantics.
  const plugin = definePlugin({
    name: 'postgres-policy',
    setup(api) {
      return lintPlugin().setup({
        ...api,
        onBeforeWrite(inspect) {
          api.onBeforeWrite((context, plan, project) =>
            inspect(context, plan, {
              ...project,
              adapter: { ...project.adapter, dialect: 'postgresql' },
            }),
          )
        },
      })
    },
  })
  try {
    sqlite.run('CREATE TABLE items (id integer)')
    await authorMigration(
      join(cwd, 'migrations'),
      {
        name: 'index_items',
        upBody: "await ctx.db.schema.createIndex('ix').on('items').column('id').execute()",
      },
      { now: () => new Date('2026-11-21T12:00:00.000Z'), createId: () => 'aaaa' },
    )
    for (const create of ['error', 'warn'] as const) {
      const zenlev = await createZenlev({
        cwd,
        adapter: createKyselyAdapter(db, 'sqlite'),
        plugins: [plugin],
        lint: {
          ...lint,
          rules: { 'zenlev/postgres/index-concurrency': ['warn', { variants: { create } }] },
        },
      })
      try {
        const result = await zenlev.migrate.apply()
        expect(result.diagnostics).toContainEqual(
          expect.objectContaining({
            ruleId: 'zenlev/postgres/index-concurrency',
            severity: create,
          }),
        )
        expect(result.status).toBe(create === 'error' ? 'failed' : 'ok')
        expect(sqlite.query("SELECT name FROM sqlite_schema WHERE name = 'ix'").all()).toHaveLength(
          create === 'error' ? 0 : 1,
        )
      } finally {
        await zenlev.close()
      }
    }
  } finally {
    await db.destroy()
    await rm(cwd, { recursive: true, force: true })
  }
})

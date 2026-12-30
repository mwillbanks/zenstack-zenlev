import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Kysely } from 'kysely'
import { createKyselyAdapter, createZenlev, lintPlugin } from '../../../src'
import { operationRule } from '../../../src/lint/operations/rules'
import { variantSchema } from '../../../src/lint/rules/definitions'
import { authorMigration } from '../../../src/migrate/files'
import { createBunSqliteDialect } from '../../fixtures/sqlite'

for (const mode of ['error', 'warn', 'gap'] as const) {
  test('operation variant before migration handlers: ' + mode, async () => {
    const cwd = await mkdtemp(join(import.meta.dir, '.zenlev-variant-'))
    const sqlite = new Database(':memory:')
    const db = new Kysely({ dialect: createBunSqliteDialect(sqlite) })
    const check = operationRule(
      { schema: variantSchema(['create']), messages: { risk: 'Check the operation' } },
      ({ operation }, emit) => {
        if (operation.anchor.name === 'second')
          emit({
            hazard: 'risk',
            variant: 'create',
            messageId: 'risk',
            specificity: 1,
            gap: mode === 'gap',
          })
      },
    )
    try {
      for (const [id, name] of [
        ['aaaa', 'first'],
        ['bbbb', 'second'],
      ] as const)
        await authorMigration(
          join(cwd, 'migrations'),
          {
            name,
            upBody:
              "await ctx.db.schema.createTable('" + name + "').addColumn('id', 'text').execute()",
            dependsOn: id === 'bbbb' ? ['aaaa'] : [],
          },
          { now: () => new Date('2026-11-21T12:00:00Z'), createId: () => id },
        )
      const zenlev = await createZenlev({
        cwd,
        adapter: createKyselyAdapter(db, 'sqlite'),
        plugins: [lintPlugin()],
        lint: {
          presets: [],
          plugins: [{ meta: { name: 'probe' }, rules: { check } }],
          rules: {
            'probe/check': ['warn', { variants: { create: mode === 'warn' ? 'warn' : 'error' } }],
          },
        },
      })
      try {
        const result = await zenlev.migrate.apply()
        expect(result.diagnostics).toContainEqual(
          expect.objectContaining({
            ruleId: 'probe/check',
            severity: mode === 'error' ? 'error' : 'warn',
          }),
        )
        expect(result.status).toBe(mode === 'error' ? 'failed' : 'ok')
        expect(
          sqlite.query("SELECT name FROM sqlite_master WHERE name IN ('first','second')").all(),
        ).toHaveLength(mode === 'error' ? 0 : 2)
      } finally {
        await zenlev.close()
      }
    } finally {
      await db.destroy()
      await rm(cwd, { recursive: true, force: true })
    }
  })
}

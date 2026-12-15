import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Kysely } from 'kysely'
import { createKyselyAdapter, createZenlev } from '../../src'
import { hashMigrationContent } from '../../src/migrate/files'
import { createBunSqliteDialect } from '../fixtures/sqlite'
import { analyzeRollout, type RolloutProject } from '../../src/rollout/project'
import { exportRollout } from '../../src/rollout/export'

const createdAt = '2026-12-15T00:00:00Z'
const project: RolloutProject = {
  version: 1,
  groups: ['pre-deploy', 'post-deploy'],
  environments: [
    { name: 'preview', applied: ['v1'] },
    { name: 'production', applied: [] },
  ],
  migrations: [
    {
      id: 'v1',
      name: 'old',
      namespace: 'pre-deploy',
      createdAt,
      upBody: '  await ctx.db.user.findMany()',
      reviewed: true,
    },
    {
      id: 'v2',
      name: 'replacement',
      namespace: 'pre-deploy',
      createdAt,
      supersedes: ['v1'],
      upBody: '  await ctx.db.user.findMany()',
      reviewed: true,
    },
    {
      id: 'v3',
      name: 'followup',
      namespace: 'post-deploy',
      createdAt,
      dependsOn: ['v1'],
      upBody: '  await ctx.db.user.findMany()',
      reviewed: true,
    },
  ],
}

test('resolves replacements and schedules each environment independently of input order', () => {
  for (const migrations of [project.migrations, [...project.migrations].reverse()]) {
    const analysis = analyzeRollout({ ...project, migrations })
    expect(analysis.graph?.replacements.get('v1')).toBe('v2')
    expect(analysis.graph?.nodes.get('v3')?.dependencies).toEqual(['v2'])
    expect(
      analysis.environments.map(({ applied, steps }) => [
        applied,
        steps.map((step) => step.migrationIds),
      ]),
    ).toEqual([
      [['v1'], [['v2'], ['v3']]],
      [[], [['v2'], ['v3']]],
    ])
  }
  const withTransitive = analyzeRollout({
    ...project,
    migrations: [
      ...project.migrations,
      {
        id: 'v4',
        name: 'later',
        createdAt,
        namespace: 'pre-deploy',
        supersedes: ['v2'],
      },
    ],
  })
  expect(withTransitive.graph?.replacements.get('v1')).toBe('v4')
  expect(withTransitive.graph?.nodes.get('v3')?.dependencies).toEqual(['v4'])
})

test('reports missing references, cycles, replacement conflicts and duplicate IDs', () => {
  const [v1, v2, v3] = project.migrations
  for (const [migrations, message] of [
    [[v1!, { ...v3!, dependsOn: ['unknown'] }], /missing migration/],
    [[{ ...v1!, dependsOn: ['v3'] }, v3!], /cycle/],
    [[v1!, v2!, { ...v3!, supersedes: ['v1'], dependsOn: [] }], /Conflicting replacements/],
    [[v1!, v1!], /Duplicate migration/],
  ] as const) {
    expect(
      analyzeRollout({ ...project, migrations, environments: [] }).diagnostics[0]?.message,
    ).toMatch(message)
  }
})

test('reports group reentry and leaves IDs intact when a namespace is renamed', () => {
  const [v1, , v3] = project.migrations
  const analysis = analyzeRollout({
    ...project,
    groups: ['renamed', 'post-deploy'],
    environments: [project.environments[1]!],
    migrations: [
      { ...v1!, namespace: 'renamed' },
      v3!,
      { ...v1!, id: 'v4', name: 'last', namespace: 'renamed', dependsOn: ['v3'] },
    ],
  })
  expect(analysis.diagnostics.map((item) => item.code)).toContain('GROUP_REENTRY')
  expect(
    analysis.environments[0]?.steps.map((step) => [step.namespace, step.migrationIds]),
  ).toEqual([
    ['renamed', ['v1']],
    ['post-deploy', ['v3']],
    ['renamed', ['v4']],
  ])
})

test('exports gated commands, literal source, drafts and optional manual workflow', () => {
  const result = exportRollout({ ...project, workflow: true })
  expect(JSON.parse(result.files['rollout.json']!)).toEqual({ ...project, workflow: true })
  expect(result.files['migrations/v2_replacement.ts']).toContain('satisfies MigrationMeta')
  expect(result.files['historical/v1_old.ts']).toContain('satisfies MigrationMeta')
  expect(result.files['migrations/v1_old.ts']).toBeUndefined()
  expect(result.files['rollout.md']).toContain('Never overwrite a ledger-registered migration file')
  expect(result.files['rollout.md']).toContain(
    '--env preview --namespace pre-deploy --only v2 --plan-only',
  )
  const workflowPath = '.github/workflows/zenlev-rollout.yml'
  const workflow = Bun.YAML.parse(result.files[workflowPath]!) as {
    on: Record<string, unknown>
    permissions: Record<string, string>
    jobs: { plan: { steps: { run?: string }[] } }
  }
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
  expect(workflow.permissions).toEqual({ contents: 'read' })
  const commands = workflow.jobs.plan.steps.flatMap(({ run }) =>
    (run ?? '').split('\n').filter((line) => line.includes('migrate apply')),
  )
  expect(commands).toHaveLength(4)
  expect(commands.every((line) => line.includes('--plan-only'))).toBe(true)
  expect(exportRollout(project).files[workflowPath]).toBeUndefined()
  const draft = exportRollout({
    ...project,
    workflow: true,
    migrations: project.migrations.map((value) =>
      value.id === 'v2' ? { ...value, upBody: ' // fill in later' } : value,
    ),
  })
  expect(draft.files['drafts/v2_replacement.ts.txt']).toContain('throw new Error')
  expect(draft.files['migrations/v1_old.ts']).toBeUndefined()
  expect(draft.files['migrations/v3_followup.ts']).toBeUndefined()
  expect(draft.files['.github/workflows/zenlev-rollout.yml']).toBeUndefined()
})

test('keeps reviewed prerequisites runnable when their namespace also contains drafts', () => {
  const { files } = exportRollout({
    ...project,
    workflow: true,
    migrations: [
      ...project.migrations,
      { id: 'v4', name: 'draft', namespace: 'pre-deploy', createdAt },
      { ...project.migrations[2]!, id: 'v5', name: 'waiting', dependsOn: ['v4'] },
    ],
  })
  const instructions = files['rollout.md']!
  expect(instructions).toContain('Drafts excluded: v4.')
  expect(instructions).toContain('Drafts excluded: v5.')
  expect(instructions).toContain('Confirm prerequisites are applied: v2.')
  for (const output of [instructions, files['.github/workflows/zenlev-rollout.yml']!]) {
    const commands = output.split('\n').filter((line) => line.includes('--plan-only'))
    expect(commands).toHaveLength(4)
    expect(commands[0]).toContain('--namespace pre-deploy --only v2 --plan-only')
    expect(commands[1]).toContain('--namespace post-deploy --only v3 --plan-only')
    expect(output).not.toContain('--only v4')
    expect(output).not.toContain('--only v5')
  }
})

test('requires review and excludes obvious no-op bodies even after review', () => {
  const [first] = project.migrations
  for (const migration of [
    { ...first!, reviewed: false },
    ...['return', '{}', '/* comment */ return;', 'void ctx; // TODO', ';;'].map((upBody) => ({
      ...first!,
      upBody,
    })),
  ]) {
    const { files } = exportRollout({ ...project, migrations: [migration], environments: [] })
    expect(files['migrations/v1_old.ts']).toBeUndefined()
    expect(files['drafts/v1_old.ts.txt']).toContain('throw new Error')
  }
})

test('rejects unsafe project names, archive paths and workflow data', () => {
  const [first] = project.migrations
  for (const invalid of [
    { ...project, version: 2 },
    { ...project, groups: ['../archive'] },
    { ...project, migrations: [{ ...first!, name: '../archive' }] },
    { ...project, environments: [{ name: 'prod; sh', applied: [] }] },
    { ...project, workflow: 'pull_request' },
    { ...project, migrations: [{ ...first!, reviewed: 'yes' }] },
  ]) {
    expect(() => exportRollout(invalid as RolloutProject)).toThrow()
  }
})

test('actual SQLite plans match the export before and after replacing applied history', async () => {
  const directory = await mkdtemp(join(import.meta.dir, '.zenlev-rollout-'))
  const createTable =
    "await ctx.db.schema.createTable('accounts').addColumn('id', 'integer').execute()"
  const replacement =
    "await ctx.db.schema.createTable('accounts').ifNotExists().addColumn('id', 'integer').execute()"
  const dropTable = "await ctx.db.schema.dropTable('accounts').execute()"
  const insert = "await ctx.db.kysely.insertInto('accounts').values({ id: 1 }).execute()"
  const migrations = project.migrations.map((migration, index) => ({
    ...migration,
    upBody: [createTable, replacement, insert][index]!,
    ...(migration.id === 'v1' ? { downBody: dropTable } : {}),
  }))
  const exported = exportRollout({ ...project, migrations })
  const historical = exported.files['historical/v1_old.ts']!
  const original = '// Canonical source with different author bytes.\n' + historical
  const analysis = analyzeRollout({ ...project, migrations })

  try {
    for (const environment of analysis.environments) {
      const cwd = join(directory, environment.name)
      const db = new Kysely<any>({ dialect: createBunSqliteDialect(new Database(':memory:')) })
      const engine = await createZenlev({ cwd, adapter: createKyselyAdapter(db, 'sqlite') })
      try {
        const originalPath = join(cwd, 'migrations/v1_old.ts')
        if (environment.applied.length) {
          await Bun.write(originalPath, original)
          expect((await engine.migrate.apply()).status).toBe('ok')
        } else {
          await Bun.write(originalPath, historical)
        }
        for (const [path, source] of Object.entries(exported.files)) {
          if (path.startsWith('migrations/')) await Bun.write(join(cwd, path), source)
        }
        const early = await engine.migrate.apply({ namespace: ['post-deploy'], planOnly: true })
        expect(early.plan.blockers.map((blocker) => blocker.code)).toEqual(['PENDING_PREREQUISITE'])
        for (const step of environment.steps) {
          const selection = { namespace: [step.namespace], only: step.migrationIds }
          const preview = await engine.migrate.apply({ ...selection, planOnly: true })
          expect(preview.plan.blockers).toEqual([])
          expect(preview.plan.migrations.map((migration) => migration.id)).toEqual([
            ...step.migrationIds,
          ])
          expect((await engine.migrate.apply(selection)).status).toBe('ok')
        }
        expect(await db.selectFrom('accounts').selectAll().execute()).toEqual([{ id: 1 }])
        if (environment.applied.length) {
          expect(await Bun.file(originalPath).text()).toBe(original)
          const entry = (await engine.migrate.status()).find(({ id }) => id === 'v1')
          expect(entry).toMatchObject({
            status: 'applied',
            hash: hashMigrationContent(original),
            appliedHash: hashMigrationContent(original),
          })
        }
      } finally {
        await engine.close()
        await db.destroy()
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

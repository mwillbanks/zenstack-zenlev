import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { lintProject } from '../../src'
import { createLintRunner } from '../../src/lint/runner'
import { parseSqlLintInput } from '../../src/lint/source'
import type { LintConfig } from '../../src/lint/types'

const replacement = `
ALTER TABLE public."MixedCase"
  DROP CONSTRAINT owner_fk,
  ADD CONSTRAINT owner_fk FOREIGN KEY (owner_id) REFERENCES public.owners(id) ON DELETE CASCADE;
`
const config: LintConfig = {
  presets: [],
  rules: {
    'zenlev/keys/foreign-key-index': 'error',
    'zenlev/naming/table-case': 'error',
    'zenlev/postgres/rls': ['error', { force: true }],
  },
}

test('constraint replacement uses declared index evidence in offline migration lint', async () => {
  const cwd = await mkdtemp(join(import.meta.dir, '.constraint-delta-'))
  try {
    await Bun.write(
      join(cwd, 'schema.zmodel'),
      `
datasource db { provider = "postgresql" }
model Item {
  id String @id
  ownerId String @map("owner_id")
  @@map("MixedCase")
  @@index([ownerId], map: "owner_idx")
}
`,
    )
    await Bun.write(
      join(cwd, 'migrations', 'm1_replace_constraint.ts'),
      "import { sql } from 'kysely'\nexport async function up(db: unknown) { await sql`" +
        replacement +
        '`.execute(db) }\n',
    )
    const lint = {
      ...config,
      overrides: [{ origins: ['zmodel'], rules: { 'zenlev/naming/table-case': 'off' } }],
    } satisfies LintConfig
    const result = await lintProject({ cwd, lint }, { maxWarnings: 0 })
    expect(result).toMatchObject({ status: 'ok', diagnostics: [], coverage: { gaps: [] } })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('constraint replacement retains physical table state and detects a dropped backing index', async () => {
  const source = { path: '<fixture>', line: 1, column: 1 }
  const baseline = await parseSqlLintInput(
    `CREATE TABLE public."MixedCase" (owner_id text, CONSTRAINT owner_fk UNIQUE (owner_id));
     ALTER TABLE public."MixedCase" ENABLE ROW LEVEL SECURITY;
     ALTER TABLE public."MixedCase" FORCE ROW LEVEL SECURITY;
    `,
    'postgresql',
    source,
  )
  const delta = await parseSqlLintInput(replacement, 'postgresql', source)
  const run = await createLintRunner(config, process.cwd())
  const result = await run([{ ...delta, context: baseline.nodes }])
  expect(result.coverage.gaps).toEqual([])
  expect(result.diagnostics.map((finding) => finding.ruleId)).toEqual([
    'zenlev/keys/foreign-key-index',
  ])
  const disableRls = await parseSqlLintInput(
    'ALTER TABLE public."MixedCase" DISABLE ROW LEVEL SECURITY',
    'postgresql',
    source,
  )
  const disabled = await run([
    { ...delta, nodes: [...delta.nodes, ...disableRls.nodes], context: baseline.nodes },
  ])
  expect(disabled.diagnostics.map((finding) => finding.ruleId)).toContain('zenlev/postgres/rls')
})

test('constraint replacement reports missing index evidence without inventing table state', async () => {
  const delta = await parseSqlLintInput(replacement, 'postgresql', {
    path: '<fixture>',
    line: 1,
    column: 1,
  })
  const run = await createLintRunner(config, process.cwd())
  const result = await run([delta], { maxWarnings: 0 })
  expect(result.status).toBe('failed')
  expect(result.diagnostics).toEqual([])
  expect(result.coverage.gaps.map((gap) => gap.ruleId)).toEqual(['zenlev/keys/foreign-key-index'])
})

test('unnamed PostgreSQL constraint additions are treated as constraint-only deltas', async () => {
  const input = await parseSqlLintInput(
    'ALTER TABLE public.orders ADD CHECK (amount > 0)',
    'postgresql',
    { path: '<fixture>', line: 1, column: 1 },
  )

  expect(input.nodes).toContainEqual(
    expect.objectContaining({ kind: 'table', name: 'orders', constraintOnly: true }),
  )
  expect(input.nodes).toContainEqual(
    expect.objectContaining({ kind: 'check', table: 'orders', generated: true }),
  )
})

test('unnamed ZModel indexes provide migration foreign-key coverage evidence', async () => {
  const cwd = await mkdtemp(join(import.meta.dir, '.constraint-index-context-'))
  try {
    await Bun.write(
      join(cwd, 'schema.zmodel'),
      `
datasource db { provider = "postgresql" }
model Item {
  id String @id
  ownerId String @map("owner_id")
  @@map("MixedCase")
  @@index([ownerId])
}
`,
    )
    await Bun.write(
      join(cwd, 'migrations', 'm1_add_constraint.ts'),
      "import { sql } from 'kysely'\nexport async function up(db: unknown) { await sql`" +
        replacement.replace(
          'DROP CONSTRAINT owner_fk,\n  ADD CONSTRAINT owner_fk',
          'ADD CONSTRAINT owner_fk',
        ) +
        '`.execute(db) }\n',
    )

    const result = await lintProject(
      {
        cwd,
        lint: {
          presets: [],
          rules: { 'zenlev/keys/foreign-key-index': 'error' },
        },
      },
      { maxWarnings: 0 },
    )

    expect(result).toMatchObject({ status: 'ok', diagnostics: [], coverage: { gaps: [] } })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { lintProject } from '../../src'
import type { LintConfig, LintRuleContext, LintResult } from '../../src/lint/types'

let cwd: string
beforeEach(async () => {
  cwd = await mkdtemp(join(import.meta.dir, '.fingerprints-'))
})
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

const fingerprints = (result: LintResult) =>
  result.diagnostics.map(({ fingerprint }) => fingerprint)

test('keeps findings and gaps on unrelated models stable when a policy changes', async () => {
  const lint: LintConfig = {
    presets: [],
    migrations: false,
    plugins: [
      {
        meta: { name: 'fixture' },
        rules: {
          scope: {
            meta: { messages: { pending: 'Review this declaration' } },
            create(context: LintRuleContext) {
              return {
                'zenstack-policy': (node) => context.report({ node, messageId: 'pending' }),
                model: (node) => context.gap('Review model scope', node),
              }
            },
          },
        },
      },
    ],
    rules: { 'fixture/scope': 'error' },
  }
  const check = async (condition: string) => {
    await Bun.write(
      join(cwd, 'schema.zmodel'),
      `
datasource db { provider = "sqlite" }
plugin policy { provider = "@zenstackhq/plugin-policy" }
model First {
  id String @id
  @@allow('read', ${condition})
}
model Second {
  id String @id
  @@allow('read', false)
}
`,
    )
    return lintProject({ cwd, lint })
  }
  const before = await check('false')
  const after = await check('id != ""\n    && id != "missing"')
  expect(before.diagnostics).toHaveLength(2)
  expect(before.coverage.gaps).toHaveLength(2)
  expect(after.diagnostics).toHaveLength(2)
  expect(after.coverage.gaps).toHaveLength(2)
  expect(fingerprints(after)[0]).not.toBe(fingerprints(before)[0])
  expect(fingerprints(after)[1]).toBe(fingerprints(before)[1])
  expect(after.coverage.gaps[0]?.fingerprint).not.toBe(before.coverage.gaps[0]?.fingerprint)
  expect(after.coverage.gaps[1]?.fingerprint).toBe(before.coverage.gaps[1]?.fingerprint)
})

test('keeps exact raw-query exceptions when another raw query changes', async () => {
  const lint: LintConfig = {
    presets: [],
    zmodel: false,
    migrations: false,
    source: ['application.ts'],
    rules: { 'zenlev/queries/no-raw': 'error' },
  }
  const check = async (first: string, config = lint) => {
    await Bun.write(
      join(cwd, 'application.ts'),
      `
import { ZenStackClient } from '@zenstackhq/orm'
const db = new ZenStackClient({})
await db.$queryRaw(${first})
await db.$queryRaw("SELECT 2")
await db.$queryRaw("SELECT 2")
`,
    )
    return lintProject({ cwd, lint: config })
  }
  const before = await check('"SELECT 1"')
  expect(before.diagnostics).toHaveLength(3)
  expect(new Set(fingerprints(before)).size).toBe(3)
  const [first, second] = before.diagnostics
  const { path, line, column, endLine, endColumn, fingerprint } = second!.source!
  const legacy = createHash('sha256')
    .update(
      JSON.stringify([
        path,
        line,
        column,
        endLine,
        endColumn,
        fingerprint,
        second!.ruleId,
        second!.identity,
      ]),
    )
    .digest('hex')
  const legacyConfig = {
    ...lint,
    exceptions: [{ ruleId: second!.ruleId, fingerprint: legacy, reason: 'Previously reviewed' }],
  }
  expect((await check('"SELECT 1"', legacyConfig)).suppressed).toBe(1)
  expect((await check('"SELECT 3"', legacyConfig)).staleExceptions).toHaveLength(1)
  const after = await check('\n  "SELECT 3"\n', {
    ...lint,
    exceptions: [first!, second!].map(({ ruleId, fingerprint }) => ({
      ruleId,
      fingerprint: fingerprint!,
      reason: 'Reviewed raw query',
    })),
  })
  expect(after.suppressed).toBe(1)
  expect(after.staleExceptions).toHaveLength(1)
  expect(after.diagnostics).toHaveLength(2)
  expect(fingerprints(after)[0]).not.toBe(first!.fingerprint)
  expect(fingerprints(after)[1]).toBe(fingerprints(before)[2])
})

test.each([
  ['non-null callee', (sql: string) => 'db.$queryRaw!(' + JSON.stringify(sql) + ')'],
  ['cast tag', (sql: string) => '(db.$queryRaw as Callable)`' + sql + '`'],
])('reopens a coverage exception when a %s changes its SQL', async (_name, invocation) => {
  const lint: LintConfig = {
    presets: [],
    zmodel: false,
    migrations: false,
    source: ['application.ts'],
  }
  const check = async (sql: string, config = lint) => {
    await Bun.write(
      join(cwd, 'application.ts'),
      "import db from 'unresolved-fixture'\n" + invocation(sql),
    )
    return lintProject({ cwd, lint: config })
  }
  const before = await check('SELECT 1')
  expect(before.coverage.gaps).toHaveLength(1)
  const { ruleId, fingerprint } = before.coverage.gaps[0]!
  const exceptions = [{ ruleId, fingerprint, reason: 'Reviewed query text' }]
  const after = await check('SELECT 2', { ...lint, exceptions })
  expect(after.staleExceptions).toEqual(exceptions)
  expect(after.coverage.gaps).toHaveLength(1)
  expect(after.coverage.gaps[0]?.fingerprint).not.toBe(fingerprint)
})

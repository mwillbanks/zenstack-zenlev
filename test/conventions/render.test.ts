import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createManifest } from '../../src/conventions/manifest'
import { renderConventions } from '../../src/conventions'
import { createLintRunner } from '../../src/lint/runner'
import type { LintConfig } from '../../src/lint/types'
import { node } from '../lint/rules/fixtures'

const tableCase = 'zenlev/naming/table-case'
const policies = 'zenlev/zenstack/policies'
const rls = 'zenlev/postgres/rls'
const raw = 'zenlev/queries/no-raw'

test('generates identical bytes regardless of map key order and repeated runs', () => {
  const first = createManifest({
    rules: { [tableCase]: 'off', [rls]: ['warn', { enabled: true, force: false }] },
  })
  const second = createManifest({
    rules: { [rls]: ['warn', { force: false, enabled: true }], [tableCase]: 'off' },
  })
  const expected = renderConventions(first)
  expect(renderConventions(first)).toEqual(expected)
  expect(renderConventions(second)).toEqual(expected)
  for (const artifact of Object.values(expected)) {
    expect(artifact.endsWith('\n')).toBe(true)
    expect(artifact).not.toContain('\r')
  }
})

test('escapes documentary prose without generating configuration for custom reviews', () => {
  const hostile = '<script>alert(1)</script> | [link](javascript:test) {1}\r\n# injected'
  const manifest = createManifest({
    annotations: { [tableCase]: { rationale: hostile, exceptions: [hostile] } },
    manual: {
      approval: {
        title: hostile,
        status: 'required',
        rationale: hostile,
        review: hostile,
        examples: ['before\r\n````\r\nafter'],
        exceptions: [hostile],
      },
      discussion: { title: 'Discussion', status: 'advisory', rationale: 'Why', review: 'How' },
    },
  })
  const { markdown, typescript } = renderConventions(manifest)
  expect(markdown).not.toContain(hostile)
  expect(markdown).not.toContain('<script>')
  expect(markdown).not.toContain('\n# injected')
  expect(markdown).not.toContain('\r')
  expect(markdown).toContain('&#124;')
  expect(markdown).toContain('`````text\nbefore\n````\nafter\n`````')
  expect(markdown).toContain('Manual review — required')
  expect(markdown).toContain('Manual review — advisory')
  expect(typescript).not.toContain('exceptions')
  expect(typescript).not.toContain('approval')
})

test('reports scope and evidence for ordered overrides and standalone checks', () => {
  const manifest = createManifest({
    clientMode: 'standalone',
    dialects: ['postgresql', 'sqlite'],
    sourceGlobs: ['src/**/two  spaces.ts'],
    presets: ['recommended'],
    rules: { [rls]: 'off' },
    overrides: [
      {
        files: ['db/two  spaces.sql'],
        rules: { [rls]: ['warn', { explicitWriteCheck: true, tables: ['two  spaces'] }] },
      },
      { origins: ['catalog'], dialects: ['postgresql'], rules: { [rls]: 'error' } },
    ],
  })
  const { markdown, typescript } = renderConventions(manifest)
  expect(markdown).toContain('Standalone Kysely')
  expect(markdown).toContain('Lint — error')
  expect(markdown).toContain('Lint — warning')
  expect(markdown).toContain('Disabled')
  expect(markdown).toContain('PostgreSQL RLS state')
  expect(markdown).toContain('zenlev lint --live')
  expect(markdown).toContain('last matching override')
  expect(markdown).toContain('two&#92;u0020&#92;u0020spaces')
  expect(markdown).toContain('...projectLintSettings.rules, ...lint.rules')
  expect(markdown).toContain('...(projectLintSettings.overrides ?? []), ...lint.overrides')
  expect(markdown).toContain('...(projectLintSettings.presets ?? []), ...lint.presets')
  expect(markdown).toContain('...(projectLintSettings.source ?? []), ...lint.source')
  expect(typescript).not.toContain('no-direct-kysely')
  expect(typescript).toContain('"zmodel": false')
  expect(typescript).not.toContain('"dialect":')
  expect(typescript.indexOf('"files"')).toBeLessThan(typescript.indexOf('"origins"'))
})

test('loads the typed export and runs real lint visitors', async () => {
  const { typescript } = renderConventions(
    createManifest({ presets: ['recommended', 'access'], sourceGlobs: ['src/**/*.ts'] }),
  )
  const cwd = await mkdtemp(join(import.meta.dir, '.zenlev-render-'))
  try {
    const path = join(cwd, 'zenlev.lint.ts')
    await Bun.write(path, typescript)
    const module = (await import(path)) as { lint: LintConfig }
    const lint = await createLintRunner(module.lint, cwd)
    const result = await lint([
      {
        nodes: [
          node('table', 'MixedCase', { action: 'create' }),
          node('model', 'Orders', {
            origin: 'zmodel',
            table: 'orders',
          }),
          node('zenstack-policy', 'allow', {
            origin: 'zmodel',
            table: 'orders',
            command: 'read',
            using: 'true',
          }),
          node('application-query', '$qbRaw', { origin: 'application', type: 'raw' }),
        ],
        capabilities: ['tables', 'rls', 'policies', 'queries'],
        gaps: [],
      },
    ])
    expect(result.diagnostics.map(({ ruleId }) => ruleId)).toEqual(
      expect.arrayContaining([tableCase, policies, rls, raw]),
    )
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

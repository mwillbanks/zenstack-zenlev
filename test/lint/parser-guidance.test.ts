import { expect, test } from 'bun:test'
import { resolveSettings } from '../../src/conventions/catalog'
import { createLintRunner } from '../../src/lint/runner'
import { parseSqlLintInput } from '../../src/lint/source'
import type { LintConfig } from '../../src/lint/types'

const guides = new URL('../../website/content/docs/guides/', import.meta.url)

test('migration guidance separates source, structured writes and SQLite catalog coverage', async () => {
  for (const path of ['_skills/zenlev-linting/SKILL.md', 'linting.mdx']) {
    const text = await Bun.file(new URL(path, guides)).text()
    expect(text).not.toContain("It needs `oxc-parser` and the dialect's SQL parser at runtime.")
    expect(text).toContain('Migration source requires `oxc-parser`')
    expect(text).toContain('Aligned generated operations need no SQL parser')
    expect(text).toContain('Missing SQL parsers produce coverage warnings')
    expect(text).toContain('PRAGMA')
    expect(text).toContain('stored table definition')
  }
})

test('the published migration policy resolves in the builder and runtime', async () => {
  const guide = await Bun.file(new URL('linting.mdx', guides)).text()
  const example = guide.split('## Migration safety')[1]?.split('```json\n')[1]?.split('```')[0]
  if (!example) throw new Error('Missing migration safety configuration')
  const { lint }: { lint: LintConfig } = JSON.parse(example)
  const { rules } = resolveSettings(lint)
  expect(rules['zenlev/naming/model-case']?.severity).toBe('error')
  expect(rules['zenlev/postgres/lock-budget']?.severity).toBe('error')
  expect(rules['zenlev/postgres/statement-budget']?.severity).toBe('off')
  expect(rules['zenlev/objects/operation-policy']?.options[0]).toMatchObject({
    variants: { dropTable: 'error', addColumn: 'off' },
  })
  const run = await createLintRunner(lint, '.')
  const input = await parseSqlLintInput(
    'ALTER TABLE orders ADD COLUMN note text; DROP TABLE app.orders',
    'postgresql',
    { path: 'example.sql', line: 1, column: 1 },
  )
  expect(input.gaps).toEqual([])
  const { diagnostics } = await run([input])
  expect(diagnostics.filter((d) => d.ruleId === 'zenlev/objects/operation-policy')).toMatchObject([
    { severity: 'error', identity: 'app.orders' },
  ])
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ ruleId: 'zenlev/sql/authored-qualification', severity: 'warn' }),
  )
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ ruleId: 'zenlev/postgres/lock-budget', severity: 'error' }),
  )
  expect(diagnostics.some((d) => d.ruleId === 'zenlev/postgres/statement-budget')).toBe(false)
})

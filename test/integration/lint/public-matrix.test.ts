import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { lintProject } from '../../../src'

import {
  safetyLint,
  matrixSql,
  invalidSql,
  matrixLint,
  safetyIds,
} from '../../fixtures/lint-safety'

test('isolates parallel consumer runs and reports every safety family without executing SQL', async () => {
  const cwd = await mkdtemp(join(import.meta.dir, '.matrix-'))
  try {
    await Bun.write(join(cwd, 'changes.sql'), matrixSql)
    await Bun.write(join(cwd, 'invalid.sql'), invalidSql)
    const config = { cwd, lint: matrixLint }
    const inspect = () => lintProject(config)
    const [first, second, legacy] = await Promise.all([
      inspect(),
      inspect(),
      lintProject({ cwd, lint: { ...config.lint, presets: [], rules: {} } }),
    ])
    expect(first).toEqual(second)
    expect(await inspect()).toEqual(first)
    expect(legacy.diagnostics).toEqual([])
    expect(first.status).toBe('failed')
    expect(JSON.stringify(first)).not.toContain('private_safety_literal')
    expect([...new Set(first.diagnostics.map((d) => d.ruleId))].sort()).toEqual(safetyIds)
    for (const finding of first.diagnostics) {
      expect(finding.source?.line).toBeGreaterThan(0)
      expect(finding.message.length).toBeGreaterThan(0)
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test.each(['mysql', 'sqlite'])('keeps PostgreSQL advice out of %s inspection', async (dialect) => {
  const cwd = await mkdtemp(join(import.meta.dir, '.portable-'))
  try {
    const run = async (sql: string) => {
      await Bun.write(join(cwd, 'changes.sql'), sql)
      return lintProject({ cwd, lint: { ...safetyLint, dialect } })
    }
    const result = await run(
      'CREATE TABLE t(id int); ALTER TABLE t ADD COLUMN x int NOT NULL; CREATE INDEX ix ON t(id); DROP TABLE t',
    )
    expect(result.diagnostics.some((d) => d.ruleId.startsWith('zenlev/postgres/'))).toBeFalse()
    const ids = result.diagnostics.map((d) => d.ruleId)
    expect(ids).toContain('zenlev/objects/operation-policy')
    expect(ids).toContain('zenlev/columns/type-preference')
    expect(ids).toContain('zenlev/sql/authored-qualification')
    expect(ids.includes('zenlev/sql/retry-safety')).toBe(dialect === 'mysql')
    expect(result.status).toBe('ok')
    expect((await run('')).diagnostics).toEqual([])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

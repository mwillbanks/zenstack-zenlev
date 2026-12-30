import { test, expect } from 'bun:test'
import type { LintConfig } from '../../../src/lint/types'
import { resolveSettings } from '../../../src/conventions/catalog'
import { createLintRunner } from '../../../src/lint/runner'
import { parseSqlLintInput } from '../../../src/lint/source/sql'
import { createHash } from 'node:crypto'
const profiles: readonly LintConfig[] = [
  {},
  { presets: [] },
  { presets: ['recommended'] },
  { presets: ['naming'] },
  { presets: ['objects'] },
  { presets: ['access'] },
  { presets: ['objects', 'access', 'naming'] },
  { presets: [], rules: { 'zenlev/naming/identifier': ['warn', {}] } },
  { overrides: [{ kinds: ['table'], rules: { 'zenlev/naming/table-case': 'off' } }] },
  {
    exceptions: [
      { ruleId: 'zenlev/naming/table-case', identity: 'badname', reason: 'compatibility' },
    ],
  },
]
// Whole-result digests captured before adding ordered evidence, including exact fingerprints.
const baseline = [
  '3908d7903e8b4c335c955afe48a18c2f1cf2f16bb15924ed737e31fb560faba6',
  'e8a5c031af397674495cab93880ae28c1b97bb52671fb46302d3cc9cdfa30885',
  '3908d7903e8b4c335c955afe48a18c2f1cf2f16bb15924ed737e31fb560faba6',
  '9dde0cae787959d70f3daa566eaff3792fd1fbc1dbd756f0c79ef70d63f32cd9',
  '23e72f6adc08dcd0035045e9d2904b1290ae8289de527f3b067ca9bcfc5948fd',
  '1a7e0ad45c4df1e61e30d1b9b410972fbd340dee3a0a11eca748c0779fd583f5',
  'f797f1ae71ecf5804803ff02ea5414c16014d0f99cd3639911f45908c4925b0d',
  '940592f7936ec5b0ccc6f749baa5d6cb6e661f4cf18f03dbcfcd406388843ff6',
  'd76f98a1771fe8141b129d4517e27c6230cd97ba49e2004be7c87ff47fdf0b36',
  '82f3fafe364b04d18e10968b1292706ce8aa1f3d65c32082031de0f8253a4dd6',
]
test('preserves legacy settings, exceptions, findings and warning budgets', async () => {
  const input = await parseSqlLintInput(
    'CREATE TABLE BadName(id int);CREATE INDEX "OddName" ON users(id); CREATE DATABASE sample',
    'postgresql',
    { path: 'sample.sql', line: 1, column: 1 },
  )
  for (const profile of profiles) {
    const run = await createLintRunner(profile, process.cwd())
    const result = await run([input])
    const strict = await run([input], { maxWarnings: 0 })
    const actual = {
      settings: resolveSettings(profile),
      result,
      strict,
      writeVeto: result.diagnostics.some((d) => d.severity === 'error'),
    }
    expect(createHash('sha256').update(JSON.stringify(actual)).digest('hex')).toBe(
      baseline[profiles.indexOf(profile)]!,
    )
  }
})

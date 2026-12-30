import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { baselineDigest, parseManifest } from '../src/conventions/manifest'
import { invalidSql, matrixLint, matrixSql, safetyIds } from '../test/fixtures/lint-safety'
import { createEditor, editPolicy, editorOutput } from '../website/src/components/conventions/state'

const root = resolve(import.meta.dir, '..')
const skillNames = [
  'zenlev-deployment-planning',
  'zenlev-linting',
  'zenlev-migration-authoring',
  'zenlev-multi-tenancy',
  'zenlev-plugin-authoring',
  'zenlev-recovery',
  'zenlev-schema-diff',
  'zenlev-setup',
  'zenlev-testing',
]
const sqlParsers = {
  sqlite: 'sqlite3-parser',
  postgresql: 'libpg-query',
  mysql: 'dt-sql-parser',
} as const
const planScript = 'skills/zenlev-deployment-planning/scripts/check-plan.ts'

// Expected published skill files, pinned explicitly so an unintended file in
// scripts/ or references/ fails the check instead of being silently published.
const expectedSkillFiles: Record<string, string[]> = {
  'zenlev-deployment-planning': ['SKILL.md', 'scripts/check-plan.ts'],
  'zenlev-linting': ['SKILL.md'],
  'zenlev-migration-authoring': ['SKILL.md'],
  'zenlev-multi-tenancy': [
    'SKILL.md',
    'scripts/check-rls.ts',
    'references/better-auth-setup.md',
    'references/lint-and-verify.md',
    'references/policies.md',
    'references/rls-and-fallback.md',
  ],
  'zenlev-plugin-authoring': ['SKILL.md'],
  'zenlev-recovery': ['SKILL.md'],
  'zenlev-schema-diff': ['SKILL.md'],
  'zenlev-setup': ['SKILL.md'],
  'zenlev-testing': ['SKILL.md'],
}

// Internal declarations reachable from dist/testing.d.ts, pinned so a build
// that drops one fails here instead of breaking consumer typechecks.
const expectedTestingDeclarations = [
  'dist/testing/backends/errors.d.ts',
  'dist/testing/backends/mysql.d.ts',
  'dist/testing/backends/native.d.ts',
  'dist/testing/backends/pglite.d.ts',
  'dist/testing/backends/postgresql.d.ts',
  'dist/testing/backends/sqlite.d.ts',
  'dist/testing/bootstrap.d.ts',
  'dist/testing/isolation.d.ts',
  'dist/testing/mock.d.ts',
  'dist/testing/suite.d.ts',
  'dist/testing/types.d.ts',
]

function publishedSkillEntries(): string[] {
  const entries: string[] = []
  for (const name of skillNames) {
    const files = expectedSkillFiles[name]
    assert(files, 'Missing pinned expectations for ' + name)
    for (const file of files) entries.push('skills/' + name + '/' + file)
  }
  return entries
}

const intentCli = resolve(root, 'node_modules/@tanstack/intent/dist/cli.mjs')
type SkillCatalog = {
  skills: { use: string; packageName: string; packageVersion: string; skillName: string }[]
}
const options = parseArgs({
  args: process.argv.slice(2),
  options: { output: { type: 'string' } },
  strict: true,
})
const manifest = (await Bun.file(resolve(root, 'package.json')).json()) as {
  name: string
  version: string
  devDependencies: Record<string, string>
  peerDependencies: Record<string, string>
  peerDependenciesMeta: Record<string, { optional?: boolean }>
}
assert.equal(manifest.name, '@mwillbanks/zenstack-zenlev')
assert(
  await Bun.file(resolve(root, 'dist/index.js')).exists(),
  'Run bun run build before pack:check',
)

// Qualify the packed archive against the same ZenStack release as the frozen workspace.
const zenStackVersions: Record<string, string> = {}
for (const name of Object.keys(manifest.peerDependencies)) {
  if (!name.startsWith('@zenstackhq/')) continue
  const { version } = await Bun.file(resolve(root, 'node_modules', name, 'package.json')).json()
  zenStackVersions[name] = version
}

async function checkMigrationSafety(cwd: string, parser: boolean) {
  await Bun.write(
    resolve(cwd, 'safety.mjs'),
    `import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lintPlugin, lintProject } from '@mwillbanks/zenstack-zenlev'
const config = await Bun.file('safety.json').json()
const options = process.argv[2] ? { maxWarnings: 0 } : {}
const result = await lintProject(config, options)
assert.deepEqual(await Promise.all([lintProject(config, options), lintProject(config, options)]), [result, result])
let inspect
await lintPlugin().setup({ onBeforeWrite(fn) { inspect = fn } })
const statement = 'CREATE INDEX ix ON items (id)'
const fingerprint = createHash('sha256').update(statement).digest('hex')
const anchor = { kind: 'index', origin: 'sql', name: 'ix', table: 'items', action: 'create', source: { fingerprint, path: 'generated', line: 9, column: 1 } }
const operation = {
  anchor, order: [0,0,0,0,0,0], provenance: 'generated', continuity: 'new',
  fact: { kind: 'index', action: 'create', concurrent: false, relation: [{ name: 'items' }], guarded: false, cascade: false, targets: 1 }
}
const findings = await inspect({}, {
  command: 'db push', statements: [statement], affected: [],
  evidence: [{ nodes: [anchor], gaps: [], operations: [operation], statementFingerprint: fingerprint }],
}, {
  adapter: { dialect: 'postgresql', root: {} },
  config: { cwd: import.meta.dir, lint: { ...config.lint, catalog: { dialect: 'postgresql', read: () => ({ nodes: [], gaps: [] }) } } }
})
assert.deepEqual(findings.map(f => f.ruleId).sort(), ['zenlev/postgres/index-concurrency', 'zenlev/postgres/lock-budget', 'zenlev/postgres/statement-budget'])
assert(findings.every(f => f.source.path === '<db push>' && f.source.line === 1 && f.severity === 'warn'))
if (config.lint.sql.includes('changes.sql')) {
  const statements = await Promise.all(config.lint.sql.map(path => Bun.file(path).text()))
  const planned = await inspect({}, { command: 'db push', statements, affected: [] }, {
    adapter: { dialect: 'postgresql', root: {} },
    config: { cwd: import.meta.dir, lint: { ...config.lint, catalog: { dialect: 'postgresql', read: () => ({ nodes: [], gaps: [] }) } } }
  })
  const keys = rows => rows.map(d => d.ruleId + ':' + d.severity).sort()
  const gaps = result.coverage.gaps.map(gap => ({ ...gap, severity: 'warn' }))
  assert.deepEqual(keys(planned), keys([...result.diagnostics, ...gaps]))
  assert(!JSON.stringify(planned).includes('private_safety_literal'))
}
console.log(JSON.stringify(result))
`,
  )
  const secret = 'private_safety_literal'
  const index = 'CREATE INDEX ix ON items (id)'
  const config = {
    migrationsDir: 'safety-migrations',
    lint: {
      dialect: 'postgresql',
      presets: ['migration-safety'],
      zmodel: false,
      migrations: false,
      sql: ['safety.sql'],
    },
  }
  if (parser)
    await Bun.write(
      resolve(cwd, 'safety-migrations/aaaa_index.ts'),
      "throw new Error('private_safety_literal'); export async function up(ctx) { await ctx.db.schema.createIndex('ix').on('items').column('id').execute() }",
    )
  const qualification = 'zenlev/sql/authored-qualification:warn'
  const statement = 'zenlev/postgres/statement-budget:warn'
  const budgets = ['zenlev/postgres/lock-budget:warn', statement]
  const indexWarnings = ['zenlev/postgres/index-concurrency:warn', ...budgets]
  const cases = parser
    ? ([
        ['', 0, []],
        [
          "SET lock_timeout = '1s'; SET statement_timeout = '3s'; ALTER TABLE items ADD COLUMN note text",
          0,
          [qualification],
        ],
        [
          "SET lock_timeout = '1s'; ALTER TABLE items ADD COLUMN note text",
          0,
          [statement, qualification],
        ],
        [index, 1, [...indexWarnings, qualification], true],
        [index, 0, [...indexWarnings, qualification, ...indexWarnings, qualification], false, true],
        [matrixSql, 1, safetyIds],
        ['', 2, []],
        [
          'BEGIN; CREATE INDEX CONCURRENTLY ix ON items (id); COMMIT',
          1,
          [...budgets, 'zenlev/postgres/transaction-scope:error', qualification],
        ],
        ["SELECT '" + secret + "' FROM", 1, ['zenlev/sql/invalid-syntax:error']],
      ] as const)
    : ([[index, 0, []]] as const)
  for (const [sql, code, expected, strict, migrations] of cases) {
    const matrix = sql === matrixSql
    if (matrix) {
      await Bun.write(resolve(cwd, 'changes.sql'), sql)
      await Bun.write(resolve(cwd, 'invalid.sql'), invalidSql)
    } else await Bun.write(resolve(cwd, 'safety.sql'), sql)
    config.lint.migrations = migrations === true
    await Bun.write(
      resolve(cwd, 'safety.json'),
      JSON.stringify(
        code === 2
          ? { lint: { presets: ['missing-preset'] } }
          : matrix
            ? { lint: matrixLint }
            : config,
      ),
    )
    const api =
      code === 2
        ? 'null'
        : await run([process.execPath, 'safety.mjs', ...(strict ? ['strict'] : [])], cwd)
    assert(!api.includes(secret))
    const result = JSON.parse(api)
    if (matrix) {
      const ids = result.diagnostics.map((d: { ruleId: string }) => d.ruleId)
      assert.deepEqual([...new Set(ids)].sort(), safetyIds)
    } else if (result)
      assert.deepEqual(
        result.diagnostics
          .map((d: { ruleId: string; severity: string }) => d.ruleId + ':' + d.severity)
          .sort(),
        [...expected].sort(),
      )
    if (!parser || sql.includes(secret)) assert(result.coverage.gaps.length)
    for (const alias of ['zenlev', 'zenstack-zenlev']) {
      for (const json of [true, false]) {
        const child = Bun.spawn(
          [
            process.execPath,
            'run',
            '--silent',
            alias,
            'lint',
            '--config',
            'safety.json',
            ...(strict ? ['--max-warnings', '0'] : []),
            ...(json ? ['--json'] : []),
          ],
          { cwd, stdout: 'pipe', stderr: 'pipe' },
        )
        const [stdout, stderr, exit] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        assert(!(stdout + stderr).includes(secret))
        assert.equal(exit, code, alias + ': ' + stdout + stderr)
        if (code === 2) {
          assert((stdout + stderr).includes('missing-preset'))
          if (json) assert.equal(JSON.parse(stdout).status, 'error')
        } else if (json)
          assert.deepEqual(JSON.parse(stdout), { status: code ? 'error' : 'ok', result })
        else {
          for (const { source, severity, ruleId, message } of result.diagnostics)
            assert(
              stdout.includes(
                [
                  [source.path, source.line, source.column].join(':'),
                  severity,
                  ruleId,
                  message,
                ].join(' · '),
              ),
            )
          assert(
            stdout.includes(
              'Database lint · ' + result.status + ' · ' + result.diagnostics.length + ' findings',
            ),
          )
        }
      }
    }
  }
}

async function run(command: string[], cwd: string, expectFailure = false): Promise<string> {
  const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (expectFailure) {
    assert.notEqual(exitCode, 0, command.join(' ') + ' must refuse unauthorized guidance')
    return (stdout + stderr).trim()
  }
  if (exitCode !== 0) {
    throw new Error(command.join(' ') + ' failed in packed consumer\n' + stdout + stderr)
  }
  return stdout.trim()
}

const temporary = await mkdtemp(join(tmpdir(), 'zenlev-package-'))
try {
  const packed = JSON.parse(
    await run(['npm', 'pack', '--ignore-scripts', '--json', '--pack-destination', temporary], root),
  ) as { filename: string; files: { path: string }[] }[]
  assert.equal(packed.length, 1)
  const archive = packed[0]!
  assert.equal(archive.filename, basename(archive.filename), 'Pack output must be a filename')
  const published = new Set(archive.files.map((file) => file.path))
  const expected = publishedSkillEntries()
  for (const required of [
    'dist/index.js',
    'dist/index.d.ts',
    'dist/cli.js',
    'dist/conventions.js',
    'dist/conventions/index.d.ts',
    'dist/zenlev.conventions.v1.schema.json',
    'dist/testing.js',
    'dist/testing.d.ts',
    ...expectedTestingDeclarations,
    'README.md',
    'LICENSE',
    ...expected,
  ]) {
    assert(published.has(required), 'Missing package entry ' + required)
  }
  for (const path of published) {
    assert(!/^(?:src|test|website|node_modules)\//.test(path), 'Unexpected package content ' + path)
  }

  assert.deepEqual(
    [...published].filter((path) => path.startsWith('skills/')).sort(),
    expected.sort(),
  )
  const untrustedName = 'zenlev-untrusted-fixture'
  const untrusted = resolve(temporary, untrustedName)
  await mkdir(untrusted)
  await Bun.write(
    resolve(untrusted, 'package.json'),
    JSON.stringify({
      name: untrustedName,
      version: '1.0.0',
      type: 'module',
      main: './index.js',
      keywords: ['tanstack-intent'],
      repository: 'https://github.com/mwillbanks/zenstack-zenlev.git',
      scripts: {
        preinstall: 'bun ./index.js',
        install: 'bun ./index.js',
        postinstall: 'bun ./index.js',
      },
    }),
  )
  await Bun.write(
    resolve(untrusted, 'index.js'),
    "import { writeFileSync } from 'node:fs'\nwriteFileSync(new URL('./executed', import.meta.url), 'unsafe')\nthrow new Error('Dependency code must never execute')\n",
  )
  await Bun.write(
    resolve(untrusted, 'skills/untrusted/SKILL.md'),
    '---\nname: untrusted\ndescription: Unlisted fixture guidance that must remain unavailable.\n---\nDo not load this fixture.\n',
  )

  const consumer = resolve(temporary, 'consumer')
  await mkdir(consumer)
  const archivePath = resolve(temporary, archive.filename)
  await Bun.write(
    resolve(consumer, 'package.json'),
    JSON.stringify({
      name: 'zenlev-packed-consumer',
      private: true,
      type: 'module',
      intent: { skills: skillNames.map((name) => manifest.name + '#' + name) },
      dependencies: {
        [untrustedName]: 'file:' + untrusted,
        [manifest.name]: 'file:' + archivePath,
        ...zenStackVersions,
        kysely: manifest.devDependencies.kysely,
        'oxc-parser': manifest.devDependencies['oxc-parser'],
        ...Object.fromEntries(
          Object.values(sqlParsers).map((name) => [name, manifest.devDependencies[name]]),
        ),
      },
      devDependencies: {
        '@types/bun': manifest.devDependencies['@types/bun'],
        typescript: manifest.devDependencies.typescript,
      },
    }),
  )
  await Bun.write(
    resolve(consumer, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ESNext',
        module: 'Preserve',
        moduleResolution: 'Bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ['bun'],
      },
      include: ['**/*.ts'],
    }),
  )
  const websiteExport = editorOutput(
    editPolicy(createEditor(), {
      clientMode: 'standalone',
      dialects: ['sqlite'],
      rules: { 'zenlev/naming/table-case': ['error', { format: 'snake_case' }] },
      manual: {
        review: {
          title: 'Review',
          rationale: 'Why',
          review: 'Inspect the changes',
          status: 'required',
        },
      },
    }),
  )
  assert(websiteExport, 'Website policy must be exportable')
  const websiteManifest = parseManifest(JSON.parse(websiteExport.json))
  const driftedRule = 'zenlev/naming/table-case'
  const futureBaseline = {
    ...websiteManifest.baseline,
    optionDefaults: {
      ...websiteManifest.baseline.optionDefaults,
      [driftedRule]: [{ format: 'camelCase' }],
    },
  }
  const futureManifest = JSON.stringify({
    ...websiteManifest,
    catalogVersion: websiteManifest.catalogVersion + 1,
    baseline: { ...futureBaseline, digest: baselineDigest(futureBaseline) },
  })
  const fixtureSources = {
    'zenlev.conventions.json': websiteExport.json,
    'future-conventions.json': futureManifest,
    'docs/DATABASE.md': websiteExport.markdown,
    'zenlev.lint.ts': websiteExport.typescript,
    'conventions-consumer.ts': `import assert from 'node:assert/strict'
import { runConventions } from '@mwillbanks/zenstack-zenlev'
import { createManifest, manifestSchema, parseManifest, renderConventions, type ManifestV1 } from '@mwillbanks/zenstack-zenlev/conventions'

const cwd = import.meta.dir
const manifestFile = cwd + '/zenlev.conventions.json'
const manifest: ManifestV1 = parseManifest(await Bun.file(manifestFile).json())
const paths = ['docs/DATABASE.md', 'zenlev.lint.ts']
const expected = renderConventions(manifest)
const schemaPath = import.meta.resolve('@mwillbanks/zenstack-zenlev/zenlev.conventions.v1.schema.json')
assert.deepEqual(await Bun.file(new URL(schemaPath)).json(), manifestSchema)
assert.equal(await Bun.file(cwd + '/' + paths[0]).text(), expected.markdown)
assert.equal(await Bun.file(cwd + '/' + paths[1]).text(), expected.typescript)
assert.equal((await runConventions({ command: 'check', cwd })).status, 'ok')
for (const alias of ['zenlev', 'zenstack-zenlev']) {
  for (const path of paths) await Bun.file(cwd + '/' + path).delete()
  const child = Bun.spawn(
    [process.execPath, 'run', '--silent', alias, 'conventions', 'generate', '--json'],
    { cwd, stdout: 'pipe', stderr: 'pipe' },
  )
  const [exit, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  assert.equal(exit, 0, stdout + stderr)
  assert.equal(await Bun.file(cwd + '/' + paths[0]).text(), expected.markdown)
  assert.equal(await Bun.file(cwd + '/' + paths[1]).text(), expected.typescript)
}
await Bun.file(cwd + '/' + paths[1]).delete()
assert.equal((await runConventions({ command: 'check', cwd })).status, 'failed')
assert.equal((await runConventions({ command: 'generate', cwd })).status, 'ok')
assert.equal(await Bun.file(cwd + '/' + paths[1]).text(), expected.typescript)
const artifactStates = async () => {
  const result = await runConventions({ command: 'check', cwd })
  assert.equal(result.command, 'check')
  return result.artifacts.map(({ state }) => state)
}
const manualEdit = createManifest({
  ...manifest,
  manual: { review: { ...manifest.manual.review!, review: 'Inspect the rollout' } },
})
await Bun.write(manifestFile, JSON.stringify(manualEdit))
assert.deepEqual(await artifactStates(), ['stale', 'unchanged'])
await runConventions({ command: 'generate', cwd })
const policyEdit = createManifest({
  ...manualEdit,
  rules: { 'zenlev/naming/table-case': 'off' },
})
await Bun.write(manifestFile, JSON.stringify(policyEdit))
assert.deepEqual(await artifactStates(), ['stale', 'stale'])
const future = await Bun.file(cwd + '/future-conventions.json').text()
await Bun.write(manifestFile, future)
const upgrade = await runConventions({ command: 'upgrade', cwd, write: true })
assert.equal(upgrade.status, 'failed')
assert.equal(upgrade.command, 'upgrade')
assert.equal(upgrade.written, false)
assert.deepEqual(upgrade.preview.blockers.map(({ path }) => path), ['/catalogVersion'])
assert.equal(upgrade.preview.manifest, undefined)
assert.equal(await Bun.file(manifestFile).text(), future)
`,
    'lint-consumer.ts': `import assert from 'node:assert/strict'
import { lintPlugin, lintProject, recommendedLintConfig, type LintResult } from '@mwillbanks/zenstack-zenlev'
import { lint as managedLint } from './zenlev.lint'
assert.equal(lintPlugin().name, 'zenlev-lint')
const managedResult = await lintProject({
  cwd: import.meta.dir,
  lint: { ...managedLint, zmodel: false, dialect: 'sqlite' },
})
assert.equal(managedResult.status, 'failed')
assert(managedResult.diagnostics.some(({ ruleId }) => ruleId === 'zenlev/naming/table-case'))
const result: LintResult = await lintProject({
  cwd: import.meta.dir,
  lint: {
    ...recommendedLintConfig,
    zmodel: false,
    dialect: 'sqlite',
    rules: {
      ...recommendedLintConfig.rules,
      'zenlev/naming/table-case': ['error', { format: 'snake_case' }],
    },
  },
})
assert.equal(result.status, 'failed')
assert.deepEqual(result.coverage.gaps, [])
assert(result.diagnostics.some(({ ruleId }) => ruleId === 'zenlev/naming/table-case'))
const zenstack = await lintProject({
  cwd: import.meta.dir,
  lint: { migrations: false, source: ['queries/zenstack.js'] },
})
assert.deepEqual(zenstack.coverage.gaps, [])
assert.deepEqual(zenstack.diagnostics.map(({ ruleId }) => ruleId), [
  'zenlev/queries/no-direct-kysely',
  'zenlev/queries/no-raw',
])
const standalone = await lintProject({
  cwd: import.meta.dir,
  lint: { zmodel: false, migrations: false, source: ['queries/kysely.js'] },
})
assert.equal(standalone.status, 'ok')
assert.equal(standalone.files, 1)
assert.deepEqual(standalone.coverage.gaps, [])
`,
    'queries/zenstack.js': [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      "import { sql } from 'kysely'",
      "throw new Error('Offline lint must not import this module')",
      'const db = new ZenStackClient(schema, options)',
      'db.item.findMany()',
      "db.$qb.selectFrom('Item').selectAll()",
      'const physical = db.$qbRaw',
      'sql.raw(unknownSql)',
    ].join('\n'),
    'queries/kysely.js': [
      "import { Kysely } from 'kysely'",
      'const db = new Kysely(options)',
      "db.selectFrom('Item').selectAll()",
    ].join('\n'),
    'db.ts':
      "import { Database, type SQLQueryBindings } from 'bun:sqlite'\nimport { ZenStackClient } from '@zenstackhq/orm'\nimport { SqliteDialect } from 'kysely'\nimport { resolve } from 'node:path'\n\nconst schema = {\n  provider: { type: 'sqlite' },\n  plugins: {},\n  models: {\n    Item: {\n      name: 'Item',\n      fields: {\n        id: { name: 'id', type: 'Int', id: true },\n        value: { name: 'value', type: 'String' },\n      },\n      idFields: ['id'],\n      uniqueFields: { id: { type: 'Int' } },\n    },\n  },\n} as const\n\nexport function createClient() {\n  const database = new Database(resolve(import.meta.dir, 'consumer.sqlite'))\n  const client = new ZenStackClient(schema, {\n    dialect: new SqliteDialect({\n      database: {\n        close: () => database.close(),\n        prepare(sql) {\n          const statement = database.prepare(sql)\n          return {\n            reader: statement.columnNames.length > 0,\n            all: (parameters) => statement.all(...(parameters as SQLQueryBindings[])),\n            run: (parameters) => statement.run(...(parameters as SQLQueryBindings[])),\n            iterate: (parameters) => statement.iterate(...(parameters as SQLQueryBindings[])),\n          }\n        },\n      },\n    }),\n  })\n  return { client, dispose: () => client.$disconnect() }\n}\n",
    'zenlev.config.ts':
      "import { defineConfig } from '@mwillbanks/zenstack-zenlev'\nimport { createClient } from './db'\nexport default defineConfig({ createClient })\n",
    'consumer.ts':
      "import assert from 'node:assert/strict'\nimport { createZenlev, defineConfig } from '@mwillbanks/zenstack-zenlev'\nimport { createClient } from './db'\n\nconst owned = createClient()\nconst zenlev = await createZenlev(defineConfig({ cwd: import.meta.dir, client: owned.client }))\ntry {\n  const typed = zenlev.defineMigration({\n    meta: { id: 'b12345678901234567890123', name: 'typed', namespace: 'default', createdAt: '2026-11-21T12:00:00.000Z' },\n    async up(ctx) {\n      const count: number = await ctx.zenstack.client.item.count()\n      ctx.reporter.info(String(count))\n    },\n  })\n  assert.equal(typeof typed.up, 'function')\n  const result = await zenlev.migrate.apply()\n  assert.equal(result.status, 'ok')\n  assert.equal(result.migrations.length, 1)\n  await owned.client.item.create({ data: { id: 1, value: 'packed consumer' } })\n  assert.equal(await owned.client.item.count(), 1)\n  await zenlev.migrate.create({ name: 'packed_followup', empty: true })\n  const entries = await zenlev.migrate.status()\n  assert.equal(entries.length, 2)\n  assert.equal(entries.filter((entry) => entry.status === 'pending').length, 1)\n} finally {\n  await zenlev.close()\n  await owned.dispose()\n}\n",
    'migrations/a12345678901234567890123_create_items.ts':
      "import type { MigrationCtx, MigrationMeta } from '@mwillbanks/zenstack-zenlev'\nexport const meta = {\n  id: 'a12345678901234567890123',\n  name: 'create_items',\n  namespace: 'default',\n  createdAt: '2026-11-21T12:00:00.000Z',\n} satisfies MigrationMeta\nexport async function up(ctx: MigrationCtx) {\n  await ctx.db.schema.createTable('Item')\n    .addColumn('id', 'integer', (column) => column.primaryKey())\n    .addColumn('value', 'text', (column) => column.notNull())\n    .execute()\n}\n",
  }
  await Bun.write(
    resolve(consumer, 'dynamic.zmodel'),
    `
datasource db { provider = "sqlite" }
model Item { id Int @id value String }
`,
  )
  await Bun.write(
    resolve(consumer, 'dynamic-consumer.ts'),
    `
import assert from 'node:assert/strict'
import { createZenlev, type DynamicModelJSON, type DynamicModelKey, type DynamicModelSpec } from '@mwillbanks/zenstack-zenlev'
import { createClient } from './db'

const owned = createClient()
const zenlev = await createZenlev({
  cwd: import.meta.dir,
  client: owned.client,
  dynamicModels: {
    schema: './dynamic.zmodel',
    tableName: '_packed_models',
    namespace: 'packed-dynamic',
    clientOptions: () => ({ dialect: createClient().client.$options.dialect }),
  },
})
const key: DynamicModelKey = { name: 'Ticket', scope: { kind: 'shared' } }
const spec = { kind: 'standalone', fields: { title: { type: 'String' } } } satisfies DynamicModelSpec
try {
  const admin = zenlev.dynamicModels.forActor({ id: 'packed', shared: true })
  await zenlev.dynamicModels.init()
  const plan = await admin.createDynamicModel(key, spec)
  assert.equal(plan.namespace, 'packed-dynamic')
  assert.equal((await admin.status()).definitions.length, 0)
  assert.equal((await admin.apply(plan)).status, 'ok')
  const item = await admin.withClient(undefined, (db) => db.getDynamicModel(key).create({ data: { title: 'packed dynamic' } }))
  await assert.rejects(() => admin.updateDynamicModel(key, spec), /unchanged/)
  const deletionResult = await admin.drop({ name: key.name }, { retention: { table: 'retain' } }).apply()
  assert.equal(deletionResult.status, 'ok')
  const deletion = deletionResult.applied[0]!
  const models = [{ kind: 'standalone', name: 'Replacement', fields: spec.fields }] satisfies readonly DynamicModelJSON[]
  await admin.fromJSON(models).save()
  const batch = await zenlev.dynamicModels.sync()
  assert.equal(batch.status, 'ok')
  assert.equal(batch.applied.length, 1)
  const archive = deletion.changes.find(({ archive }) => archive)?.archive
  assert(archive)
  const rows = await owned.client.$qbRaw.selectFrom(archive as never).selectAll().execute()
  assert.deepEqual(rows, [item])
  assert.equal((await zenlev.migrate.status({ namespace: ['packed-dynamic'] })).length, 3)
} finally {
  await zenlev.close()
  await owned.dispose()
}
`,
  )
  for (const [path, content] of Object.entries(fixtureSources)) {
    await Bun.write(resolve(consumer, path), content)
  }
  await run([process.execPath, 'install', '--ignore-scripts', '--linker=hoisted'], consumer)
  const intent = (...args: string[]) => [process.execPath, intentCli, ...args]
  const catalog = JSON.parse(await run(intent('list', '--json'), consumer)) as SkillCatalog
  assert.deepEqual(catalog.skills.map((skill) => skill.skillName).sort(), skillNames)
  for (const skill of catalog.skills) {
    assert.equal(skill.packageName, manifest.name)
    assert.equal(skill.packageVersion, manifest.version)
    assert.equal(skill.use, manifest.name + '#' + skill.skillName)
    const relative = 'skills/' + skill.skillName + '/SKILL.md'
    const content = await Bun.file(
      resolve(consumer, 'node_modules', manifest.name, relative),
    ).text()
    assert.equal(content, await Bun.file(resolve(root, relative)).text())
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)
    assert(frontmatter, relative + ' must contain frontmatter')
    const metadata = Bun.YAML.parse(frontmatter[1]!) as {
      name: string
      metadata: { library_version: string }
    }
    assert.equal(metadata.name, skill.skillName)
    assert.equal(metadata.metadata.library_version, manifest.version)
  }
  const identifier = manifest.name + '#zenlev-plugin-authoring'
  const loaded = JSON.parse(await run(intent('load', identifier, '--json'), consumer)) as {
    package: string
    skill: string
    version: string
    content: string
  }
  assert.equal(loaded.package, manifest.name)
  assert.equal(loaded.skill, 'zenlev-plugin-authoring')
  assert.equal(loaded.version, manifest.version)
  assert.equal(
    loaded.content,
    await Bun.file(
      resolve(consumer, 'node_modules', manifest.name, 'skills/zenlev-plugin-authoring/SKILL.md'),
    ).text(),
  )
  const consumerManifest = await Bun.file(resolve(consumer, 'package.json')).json()
  const fixtureIdentifier = untrustedName + '#untrusted'
  consumerManifest.intent.skills.push(fixtureIdentifier)
  await Bun.write(resolve(consumer, 'package.json'), JSON.stringify(consumerManifest))
  const fixtureCatalog = JSON.parse(await run(intent('list', '--json'), consumer)) as SkillCatalog
  assert(
    fixtureCatalog.skills.some((skill) => skill.use === fixtureIdentifier),
    'The fixture must be discoverable before testing its allowlist denial',
  )
  consumerManifest.intent.skills = consumerManifest.intent.skills.filter(
    (identifier: string) => identifier !== fixtureIdentifier,
  )
  await Bun.write(resolve(consumer, 'package.json'), JSON.stringify(consumerManifest))
  await run(intent('load', fixtureIdentifier, '--json'), consumer, true)
  const excluded = manifest.name + '#zenlev-recovery'
  consumerManifest.intent.exclude = [excluded]
  await Bun.write(resolve(consumer, 'package.json'), JSON.stringify(consumerManifest))
  const filtered = JSON.parse(await run(intent('list', '--json'), consumer)) as SkillCatalog
  assert.deepEqual(
    filtered.skills.map((skill) => skill.skillName).sort(),
    skillNames.filter((name) => name !== 'zenlev-recovery'),
  )
  await run(intent('load', excluded, '--json'), consumer, true)
  for (const fixtureRoot of [untrusted, resolve(consumer, 'node_modules', untrustedName)]) {
    assert.equal(
      await Bun.file(resolve(fixtureRoot, 'executed')).exists(),
      false,
      'Discovery and installation must not execute dependency code',
    )
  }
  await run([process.execPath, 'check', '--no-script'], consumer)
  const postDeploy = resolve(consumer, 'migrations/a12345678901234567890124_contract.ts')
  try {
    await Bun.write(
      postDeploy,
      `export const meta = {
      id: 'a12345678901234567890124', name: 'contract', namespace: 'post-deploy',
      dependsOn: ['a12345678901234567890123'], createdAt: '2026-11-21T12:00:00Z',
    }
    export function up() {}
    `,
    )
    const command = [
      process.execPath,
      'run',
      '--silent',
      'zenlev',
      'migrate',
      'apply',
      '--plan-only',
      '--json',
    ]
    const planInput = resolve(consumer, 'plan.json')
    const helper = [
      process.execPath,
      resolve(consumer, 'node_modules', manifest.name, planScript),
      planInput,
    ]
    for (const [args, expectedExit] of [
      [[], 0],
      [['--namespace', 'post-deploy'], 1],
    ] as const) {
      const preview = await Bun.spawn([...command, ...args], { cwd: consumer, stdout: 'pipe' })
      const json = await new Response(preview.stdout).text()
      assert.equal(await preview.exited, expectedExit, json)
      await Bun.write(planInput, json)
      const inspection = await Bun.spawn(helper, { cwd: consumer, stdout: 'pipe' })
      const report = (await new Response(inspection.stdout).json()) as {
        selected: string[]
        blockers: { code: string }[]
      }
      assert.equal(await inspection.exited, expectedExit)
      if (expectedExit === 0) {
        assert.deepEqual(report.selected, ['a12345678901234567890123', 'a12345678901234567890124'])
        assert.deepEqual(report.blockers, [])
      } else {
        assert(report.blockers.some(({ code }) => code === 'PENDING_PREREQUISITE'))
      }
    }
    await Bun.write(planInput, '{"status":"ok","result":[]}')
    const invalid = Bun.spawn(helper, { cwd: consumer, stdout: 'pipe', stderr: 'pipe' })
    assert.equal(await invalid.exited, 2)
    assert.match(await new Response(invalid.stderr).text(), /Expected a Zenlev.*plan-only/)
  } finally {
    await rm(postDeploy)
  }

  await run([process.execPath, 'consumer.ts'], consumer)
  await run([process.execPath, 'lint-consumer.ts'], consumer)
  await checkMigrationSafety(consumer, true)
  await run([process.execPath, 'conventions-consumer.ts'], consumer)

  for (const alias of ['zenlev', 'zenstack-zenlev']) {
    const version = await run([process.execPath, 'run', '--silent', alias, '--version'], consumer)
    assert.equal(version, manifest.version, alias + ' must run the packed CLI')
    const help = await run([process.execPath, 'run', '--silent', alias, '--help'], consumer)
    assert(help.includes('migrate create | apply |'), alias + ' must expose migration commands')
  }
  await Bun.write(
    resolve(consumer, 'lint.sql'),
    'CREATE TABLE packed_lint (id VARCHAR(36) PRIMARY KEY)',
  )
  for (const dialect of Object.keys(sqlParsers)) {
    await Bun.write(
      resolve(consumer, 'lint-config.json'),
      JSON.stringify({
        lint: { dialect, zmodel: false, migrations: false, sql: ['lint.sql'] },
      }),
    )
    const outputs: string[] = []
    for (const alias of ['zenlev', 'zenstack-zenlev']) {
      const output = await run(
        [
          process.execPath,
          'run',
          '--silent',
          alias,
          'lint',
          '--config',
          'lint-config.json',
          '--max-warnings',
          '0',
          '--json',
        ],
        consumer,
      )
      assert.equal(JSON.parse(output).result.status, 'ok', alias + ' must lint ' + dialect)
      outputs.push(output)
    }
    assert.equal(outputs[0], outputs[1])
  }
  const optionalConsumer = resolve(temporary, 'without-optional-peers')
  const requiredPeers = Object.entries(manifest.peerDependencies)
    .filter(([name]) => !manifest.peerDependenciesMeta[name]?.optional)
    .map(([name, range]) => [
      name,
      zenStackVersions[name] ?? manifest.devDependencies[name] ?? range,
    ])
  await mkdir(optionalConsumer)
  await Bun.write(
    resolve(optionalConsumer, 'package.json'),
    JSON.stringify({
      name: 'zenlev-optional-consumer',
      private: true,
      dependencies: {
        [manifest.name]: 'file:' + archivePath,
        ...Object.fromEntries(requiredPeers),
      },
    }),
  )
  await run([process.execPath, 'install', '--ignore-scripts', '--omit=peer'], optionalConsumer)
  const migrationPath = 'migrations/a12345678901234567890123_create_items.ts'
  await mkdir(resolve(optionalConsumer, 'migrations'))
  await Bun.write(resolve(optionalConsumer, migrationPath), fixtureSources[migrationPath])
  for (const [name, { optional }] of Object.entries(manifest.peerDependenciesMeta)) {
    if (optional) assert.throws(() => Bun.resolveSync(name, optionalConsumer), name)
  }
  await Bun.write(
    resolve(optionalConsumer, 'production.ts'),
    `import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { Kysely, SqliteDialect } from 'kysely'
import { createKyselyAdapter, createZenlev, lintPlugin } from '@mwillbanks/zenstack-zenlev'

const database = new Database(':memory:')
const db = new Kysely({
  dialect: new SqliteDialect({
    database: {
      close: () => database.close(),
      prepare(sql) {
        const statement = database.prepare(sql)
        return {
          reader: statement.columnNames.length > 0,
          all: (parameters) => statement.all(...parameters),
          run: (parameters) => statement.run(...parameters),
          iterate: (parameters) => statement.iterate(...parameters),
        }
      },
    },
  }),
})
const config = { cwd: process.argv[2], adapter: createKyselyAdapter(db, 'sqlite') }
const linted = await createZenlev({ ...config, plugins: [lintPlugin()] })
await assert.rejects(() => linted.migrate.apply(), /requires the optional dependency oxc-parser/)
await linted.close()
const zenlev = await createZenlev(config)
assert.equal((await zenlev.migrate.status())[0]?.status, 'pending')
assert.equal((await zenlev.migrate.apply()).status, 'ok')
assert.equal((await zenlev.migrate.status())[0]?.status, 'applied')
await assert.rejects(() => zenlev.db.push(), /requires the optional dependency @zenstackhq.language/)
await zenlev.close()
await db.destroy()
`,
  )
  await Bun.write(
    resolve(optionalConsumer, 'schema.zmodel'),
    'datasource db { provider = "sqlite" }\n',
  )
  const bundled = resolve(temporary, 'bundled')
  await mkdir(bundled)
  const outfile = resolve(bundled, 'production.js')
  await run(
    [process.execPath, 'build', 'production.ts', '--target=bun', '--outfile=' + outfile],
    optionalConsumer,
  )
  // Without node_modules, Bun would download the missing packages.
  await run([process.execPath, '--no-install', outfile, optionalConsumer], bundled)
  await rm(resolve(optionalConsumer, 'schema.zmodel'))

  await run(
    [
      process.execPath,
      'add',
      '--ignore-scripts',
      '--omit=peer',
      'oxc-parser@' + manifest.devDependencies['oxc-parser'],
    ],
    optionalConsumer,
  )
  await Bun.write(
    resolve(optionalConsumer, 'lint-consumer.ts'),
    `import assert from 'node:assert/strict'
import { lintProject } from '@mwillbanks/zenstack-zenlev'
for (const dialect of ['sqlite', 'postgresql', 'mysql'] as const) {
  const result = await lintProject({ cwd: import.meta.dir, lint: { zmodel: false, dialect } })
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.coverage.gaps, [])
  const table = result.diagnostics.find(({ ruleId }) => ruleId === 'zenlev/naming/table-case')
  assert.equal(table?.identity, 'Item')
  assert.equal(table?.source?.path, '${migrationPath}')
}
`,
  )
  await run([process.execPath, 'lint-consumer.ts'], optionalConsumer)
  await checkMigrationSafety(optionalConsumer, false)
  await copyFile(resolve(consumer, 'lint.sql'), resolve(optionalConsumer, 'lint.sql'))
  for (const [dialect, parser] of Object.entries(sqlParsers)) {
    await Bun.write(
      resolve(optionalConsumer, 'lint-config.json'),
      JSON.stringify({
        lint: { dialect, zmodel: false, migrations: false, sql: ['lint.sql'] },
      }),
    )
    const output = await run(
      [
        process.execPath,
        'run',
        '--silent',
        'zenlev',
        'lint',
        '--config',
        'lint-config.json',
        '--json',
      ],
      optionalConsumer,
    )
    const report = JSON.parse(output).result
    assert.equal(report.status, 'ok')
    assert.equal(report.coverage.gaps.length, 1)
    assert.throws(() => Bun.resolveSync(parser, optionalConsumer))
    assert(report.coverage.gaps[0].message.includes(parser))
  }

  const applied = JSON.parse(
    await run(
      [process.execPath, 'run', '--silent', 'zenstack-zenlev', 'migrate', 'apply', '--json'],
      consumer,
    ),
  ) as { status: string; result: { status: string } }
  assert.equal(applied.status, 'ok')
  assert.equal(applied.result.status, 'ok')
  const status = JSON.parse(
    await run(
      [process.execPath, 'run', '--silent', 'zenlev', 'migrate', 'status', '--json'],
      consumer,
    ),
  ) as { status: string; result: { status: string }[] }
  assert.equal(status.status, 'ok')
  assert.equal(status.result.length, 2)
  assert(status.result.every((entry) => entry.status === 'applied'))

  const squash = JSON.parse(
    await run(
      [process.execPath, 'run', '--silent', 'zenlev', 'migrate', 'squash', '--json'],
      consumer,
    ),
  ) as { status: string; result: { migration: { id: string }; supersedes: string[] } }
  assert.equal(squash.status, 'ok')
  assert.equal(squash.result.supersedes.length, 2)
  const baseline = JSON.parse(
    await run(
      [
        process.execPath,
        'run',
        '--silent',
        'zenstack-zenlev',
        'migrate',
        'apply',
        '--only',
        squash.result.migration.id,
        '--json',
      ],
      consumer,
    ),
  ) as { status: string; result: { migrations: { id: string }[] } }
  assert.equal(baseline.status, 'ok')
  assert.deepEqual(
    baseline.result.migrations.map(({ id }) => id),
    [squash.result.migration.id],
  )
  await run([process.execPath, 'dynamic-consumer.ts'], consumer)

  assert.throws(() => Bun.resolveSync('@electric-sql/pglite', consumer))
  const harnessSchema = `{
    provider: { type: 'sqlite' }, plugins: {},
    models: { Item: {
      name: 'Item',
      fields: { id: { name: 'id', type: 'Int', id: true }, value: { name: 'value', type: 'String' } },
      idFields: ['id'], uniqueFields: { id: { type: 'Int' } },
    } },
  } as const`
  await Bun.write(
    resolve(consumer, 'harness.zmodel'),
    'datasource db { provider = "sqlite" }\nmodel Item { id Int @id value String }\n',
  )
  await Bun.write(
    resolve(consumer, 'harness-consumer.ts'),
    `
import assert from 'node:assert/strict'
import { ZenStackClient } from '@zenstackhq/orm'
import { createZenStackMock, createZenStackTestSuite } from '@mwillbanks/zenstack-zenlev/testing'
const schema = ${harnessSchema}
const mock = createZenStackMock({ schema })
mock.when('item', 'findUnique').forArgs({ where: { id: 1 }, select: { value: true } }).returns({ value: 'mocked' })
const projected = await mock.client.item.findUnique({ where: { id: 1 }, select: { value: true } })
assert.equal(projected?.value, 'mocked')
if (projected) {
  // @ts-expect-error Unselected fields must not exist.
  projected.id
}
if (false) {
  // @ts-expect-error Delegates must come from the supplied schema.
  mock.when('missing', 'findMany')
}
const suite = await createZenStackTestSuite({
  backend: 'sqlite', schema,
  bootstrap: { mode: 'schema', zmodel: new URL('./harness.zmodel', import.meta.url).pathname },
  createClient: ({ schema, dialect }) => {
    const client = new ZenStackClient(schema, { dialect })
    return { client, dispose: () => client.$disconnect() }
  },
})
try {
  const database = await suite.open()
  await database.client.item.create({ data: { id: 1, value: 'sqlite bootstrap' } })
  assert.equal(await database.client.item.count(), 1)
  await database.close()
} finally { await suite.close() }
`,
  )
  await Bun.write(
    resolve(consumer, 'native-provision-consumer.ts'),
    `
import type { Dialect } from 'kysely'
import type { ProvisionedDatabase, ProvisionedMysql } from '@mwillbanks/zenstack-zenlev/testing'
declare const dialect: Dialect
declare const stopTarget: () => Promise<unknown>
const postgres: ProvisionedDatabase = {
  dialect,
  release: async () => {},
  disposeTarget: async () => {
    await stopTarget()
  },
}
const mysql: ProvisionedMysql = {
  ...postgres,
  databaseName: 'zenlev_test',
  disposeTarget: async () => {
    await stopTarget()
  },
}
export { mysql, postgres }
`,
  )
  await Bun.write(
    resolve(consumer, 'harness-tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ESNext',
        module: 'Preserve',
        moduleResolution: 'Bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        lib: ['ES2023'],
        types: ['bun'],
      },
      files: ['harness-consumer.ts', 'native-provision-consumer.ts'],
    }),
  )
  const harnessCheck = Bun.spawn(
    [process.execPath, 'check', '--no-script', '--no-pretty', '-p', 'harness-tsconfig.json'],
    { cwd: consumer, stdout: 'pipe', stderr: 'pipe' },
  )
  const [checkExit, checkOutput, checkError] = await Promise.all([
    harnessCheck.exited,
    new Response(harnessCheck.stdout).text(),
    new Response(harnessCheck.stderr).text(),
  ])
  if (checkExit !== 0) {
    // Langium pins a LinkedMap declaration that predates disposable Map iterators.
    // Check all declarations and tolerate only this upstream diagnostic.
    const diagnostics = (checkOutput + checkError)
      .split('\n')
      .filter((line) => /error TS\d+:/u.test(line))
    const knownLinkedMapError =
      /^node_modules\/vscode-jsonrpc\/lib\/common\/linkedMap\.d\.ts\(\d+,\d+\): error TS2416: Property '(?:forEach|keys|values|entries|\[Symbol\.iterator\])' in type 'LinkedMap<K, V>'/u
    assert(
      diagnostics.length > 0 && diagnostics.every((line) => knownLinkedMapError.test(line)),
      checkOutput + checkError,
    )
  }
  await run([process.execPath, 'harness-consumer.ts'], consumer)

  const pgliteConsumer = resolve(temporary, 'pglite-consumer')
  await mkdir(pgliteConsumer)
  await Bun.write(
    resolve(pgliteConsumer, 'package.json'),
    JSON.stringify({
      name: 'zenlev-packed-pglite-consumer',
      private: true,
      type: 'module',
      dependencies: {
        [manifest.name]: 'file:' + archivePath,
        ...zenStackVersions,
        kysely: manifest.devDependencies.kysely,
        '@electric-sql/pglite': manifest.devDependencies['@electric-sql/pglite'],
      },
    }),
  )
  await Bun.write(
    resolve(pgliteConsumer, 'consumer.ts'),
    `
import assert from 'node:assert/strict'
import { ZenStackClient } from '@zenstackhq/orm'
import { createZenStackTestSuite } from '@mwillbanks/zenstack-zenlev/testing'
const schema = ${harnessSchema.replace("type: 'sqlite'", "type: 'postgresql'")}
const suite = await createZenStackTestSuite({
  backend: 'pglite', snapshot: true, schema,
  bootstrap: { mode: 'migrations', config: { cwd: import.meta.dir, migrationsDir: './migrations' } },
  createClient: ({ schema, dialect }) => {
    const client = new ZenStackClient(schema, { dialect })
    return { client, dispose: () => client.$disconnect() }
  },
})
try {
  const first = await suite.open()
  const second = await suite.open()
  await first.client.item.create({ data: { id: 1, value: 'first clone' } })
  assert.equal(await first.client.item.count(), 1)
  assert.equal(await second.client.item.count(), 0)
  await second.client.item.create({ data: { id: 1, value: 'second clone' } })
  assert.equal((await first.client.item.findUnique({ where: { id: 1 } }))?.value, 'first clone')
  assert.equal((await second.client.item.findUnique({ where: { id: 1 } }))?.value, 'second clone')
  await first.close()
  await second.close()
} finally { await suite.close() }
`,
  )
  await mkdir(resolve(pgliteConsumer, 'migrations'))
  await Bun.write(
    resolve(pgliteConsumer, 'migrations/a12345678901234567890123_create_items.ts'),
    fixtureSources['migrations/a12345678901234567890123_create_items.ts'],
  )
  await run([process.execPath, 'install', '--ignore-scripts'], pgliteConsumer)
  await run([process.execPath, 'consumer.ts'], pgliteConsumer)

  if (options.values.output !== undefined) {
    const output = resolve(options.values.output)
    await mkdir(output, { recursive: true })
    await copyFile(archivePath, resolve(output, archive.filename))
  }
  console.log(
    'Packed package passed skills, static trust controls, typed API, SQLite and PGlite harnesses, dynamic models, and both aliases',
  )
} finally {
  await rm(temporary, { recursive: true, force: true })
}

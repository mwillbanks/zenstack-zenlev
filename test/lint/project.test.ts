import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  lintProject,
  recommendedLintConfig,
  testLintRule,
  type LintConfig,
  type LintRule,
} from '../../src'
import { runCli } from '../../src/cli'
import { createLintRunner } from '../../src/lint/runner'
import { readZModelLintInput } from '../../src/lint/zmodel'
import { loadSchemaModel } from '../../src/schema/model'

let cwd: string
beforeEach(async () => {
  cwd = await mkdtemp(join(import.meta.dir, '.zenlev-lint-'))
})
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

function write(path: string, content: string | object) {
  return Bun.write(join(cwd, path), typeof content === 'string' ? content : JSON.stringify(content))
}

const datasource = 'datasource db { provider = "sqlite" }\n'

for (const dialect of ['sqlite', 'mysql', 'postgresql'] as const) {
  test('normalizes physical ZModel evidence for ' + dialect, async () => {
    await write(
      'schema.zmodel',
      `
      datasource db { provider = "${dialect}" }
      enum Status { ACTIVE @map("active") @@map("status_values") }
      model Item {
        id String @id(map: "item_pk") @default(uuid())
        status Status @default(ACTIVE)
        createdAt DateTime @default(now()) @map("created_at")
        label String @unique
        @@index([status])
        @@map("items")
      }
    `,
    )
    const input = await readZModelLintInput({ cwd })
    expect(input.nodes.find((node) => node.kind === 'model')?.identity).toBe(
      dialect === 'postgresql' ? 'public.Item' : 'Item',
    )
    const column = (name: string) =>
      input.nodes.find((node) => node.kind === 'column' && node.name === name)!
    expect(column('id').default).toBeUndefined()
    expect(column('created_at').default).toBe('CURRENT_TIMESTAMP')
    expect(column('status').default).toBe("'active'")
    expect(column('status').type).toBe(
      dialect === 'sqlite' ? 'text' : dialect === 'mysql' ? "enum('active')" : 'status_values',
    )
    expect(input.nodes).toContainEqual(
      expect.objectContaining({ kind: 'primary-key', name: 'item_pk', explicit: true }),
    )
    expect(input.nodes).toContainEqual(
      expect.objectContaining({
        kind: 'enum-value',
        name: 'active',
        table: 'status_values',
        ...(dialect === 'postgresql' ? { schema: 'public' } : {}),
      }),
    )
    expect(input.nodes.filter(({ kind }) => kind === 'unique' || kind === 'index')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'unique', nameKnown: false }),
        expect.objectContaining({ kind: 'index', nameKnown: false }),
      ]),
    )
  })
}

test('escapes mapped table components in ZenStack policy identities', async () => {
  await write(
    'schema.zmodel',
    datasource +
      `
plugin policy { provider = "@zenstackhq/plugin-policy" }
model Item {
  id String @id
  @@allow('read', true)
  @@map("billing.items")
}
`,
  )
  const input = await readZModelLintInput({ cwd })
  expect(input.nodes.find((node) => node.kind === 'zenstack-policy')?.identity).toMatch(
    /^"billing\.items"\.@@allow#\d+$/,
  )
})

test('loads ZenStack AST and reports model, mapped column, and PK problems with source ranges', async () => {
  await write(
    'schema.zmodel',
    datasource +
      `
model badModel {
  key Int @id @default(autoincrement()) @map("BadKey")
  displayName String @map("display_name")
  ignored String? @ignore
  @@map("BadTable")
}
`,
  )
  const result = await lintProject({ cwd })
  expect(result.status).toBe('failed')
  expect(result.files).toBe(1)
  expect(result.diagnostics.map(({ ruleId }) => ruleId).sort()).toEqual([
    'zenlev/keys/no-sequential',
    'zenlev/keys/primary-name',
    'zenlev/naming/column-case',
    'zenlev/naming/model-case',
    'zenlev/naming/table-case',
  ])
  const finding = result.diagnostics.find(({ ruleId }) => ruleId === 'zenlev/naming/column-case')!
  expect(finding).toMatchObject({
    identity: 'BadTable.BadKey',
    source: { path: 'schema.zmodel', line: 4 },
  })
  expect(finding.fingerprint).toMatch(/^[0-9a-f]{64}$/)
  const config: LintConfig = {
    exceptions: [
      { ruleId: finding.ruleId, fingerprint: finding.fingerprint!, reason: 'Existing column' },
    ],
  }
  expect((await lintProject({ cwd, lint: config })).suppressed).toBe(1)
  await write('schema.zmodel', datasource + 'model Item { id String @id @@map("items") }\n')
  const revised = await lintProject({ cwd, lint: config }, { maxWarnings: 0 })
  expect(revised).toMatchObject({
    diagnostics: [],
    staleExceptions: config.exceptions,
    status: 'failed',
  })
  expect(recommendedLintConfig.rules?.['zenlev/naming/table-case']).toBe('error')
})

test('reads imported models, mixins, relations, enum members, constraints and policies', async () => {
  await write(
    'related.zmodel',
    `
enum State {
  ACTIVE
}
type Audited {
  createdAt DateTime @map("created_at")
}
model Owner {
  id String @id
  items Item[]
  @@map("owners")
}
model Item with Audited {
  id String @id @default(cuid())
  ownerId String @map("owner_id")
  owner Owner @relation(fields: [ownerId], references: [id])
  state State @default(ACTIVE)
  badge String @unique
  @@index([ownerId])
  @@allow('read', true)
  @@allow('create,update', ownerId != '')
  @@map("items")
}
`,
  )
  await write(
    'schema.zmodel',
    'import "./related"\n' +
      datasource +
      '\nplugin policy { provider = "@zenstackhq/plugin-policy" }\n',
  )
  const zmodel = await readZModelLintInput({ cwd })
  expect(zmodel.nodes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'column',
        name: 'created_at',
        source: expect.objectContaining({ path: join(cwd, 'related.zmodel') }),
      }),
      expect.objectContaining({
        kind: 'foreign-key',
        columns: ['owner_id'],
        targetTable: 'owners',
        targetColumns: ['id'],
      }),
      expect.objectContaining({ kind: 'enum-value', name: 'ACTIVE' }),
      expect.objectContaining({ kind: 'index', columns: ['owner_id'] }),
      expect.objectContaining({ kind: 'unique', columns: ['badge'] }),
      expect.objectContaining({ kind: 'zenstack-policy', command: 'read', using: 'true' }),
      expect.objectContaining({ kind: 'zenstack-policy', command: 'create,update' }),
    ]),
  )
  const audited = await lintProject({
    cwd,
    lint: {
      presets: [],
      rules: {
        'zenlev/zenstack/policies': [
          'error',
          { include: ['Item'], commands: ['create', 'read', 'update'], noBroad: true },
        ],
      },
    },
  })
  expect(audited.diagnostics).toEqual([
    expect.objectContaining({
      ruleId: 'zenlev/zenstack/policies',
      message: 'Replace the unconditional ZenStack allow policy.',
    }),
  ])
})

test('loads offline config without the client module and lints migration source without imports', async () => {
  await write('zenlev.config.json', {
    clientModule: './missing.ts',
    lint: { dialect: 'sqlite', zmodel: false, sql: ['sql/*.sql'] },
  })
  await write(
    'migrations/aaaa_items.ts',
    `
throw new Error('Migration modules must stay unevaluated')
export const meta = {}
export async function up(ctx: any) {
  await ctx.db.schema.createTable('wrongTable').addColumn('id', 'text', (col: any) => col.primaryKey()).execute()
}
export async function down(ctx: any) {
  const { sql } = await import('kysely')
  await sql.raw(dynamicSql).execute(ctx.db.kysely)
}
`,
  )
  await write('sql/table.sql', 'CREATE TABLE foo (wrong_key INTEGER PRIMARY KEY)')
  const result = await lintProject({ cwd })
  expect(result.files).toBe(2)
  expect(result.diagnostics.map(({ ruleId }) => ruleId)).toContain('zenlev/keys/no-sequential')
  expect(result.diagnostics.map(({ ruleId }) => ruleId)).toContain('zenlev/naming/table-case')
  expect(result.coverage.gaps.length).toBeGreaterThan(0)
  await expect(lintProject({ cwd }, { live: true })).rejects.toThrow()
})

test('validates rule settings and resolves the plugin relative to its config layer', async () => {
  await write('package.json', {
    zenlev: {
      lint: {
        zmodel: false,
        rules: { 'zenlev/naming/table-case': 'warn' },
        dialect: 'sqlite',
        sql: ['input.sql'],
      },
    },
  })
  await write('input.sql', 'CREATE TABLE "BadTable" (id TEXT PRIMARY KEY)')
  await write('nested/settings.json', {
    lint: {
      plugins: [{ specifier: './rule.ts', name: 'project' }],
      rules: { 'project/custom': ['error', 'prohibited'] },
      overrides: [
        {
          files: ['*.sql'],
          kinds: ['table'],
          origins: ['sql'],
          dialects: ['sqlite'],
          identities: ['Bad*'],
          rules: { 'project/custom': 'warn' },
        },
        { files: ['input.sql'], rules: { 'project/custom': ['error', 'blocked'] } },
      ],
    },
  })
  await write(
    'nested/rule.ts',
    `
export default {
  meta: { name: 'example' },
  rules: { custom: { meta: { schema: [{ type: 'string' }], messages: { message: '{{ word }} {{ name }}' } },
    create(ctx: any) { return { table(node: any) {
      ctx.report({ node, messageId: 'message', data: { word: ctx.options[0], name: node.name } })
    } } } } },
}
`,
  )
  const result = await lintProject({ cwd }, {}, 'nested/settings.json')
  expect(result.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        ruleId: 'project/custom',
        severity: 'error',
        message: 'blocked BadTable',
      }),
      expect.objectContaining({ ruleId: 'zenlev/naming/table-case', severity: 'warn' }),
    ]),
  )
  await expect(
    lintProject(
      { cwd, lint: { rules: { 'project/custom': ['error', 1] } } },
      {},
      'nested/settings.json',
    ),
  ).rejects.toThrow('Invalid lint options')
})

test.each([
  [{ presets: ['missing'] }, 'Unknown lint preset'],
  [{ rules: { 'missing/rule': 'warn' } }, 'Unknown lint rule'],
  [{ rules: { 'zenlev/naming/table-case': 'maybe' } }, 'Invalid severity'],
  [{ rules: { 'zenlev/naming/table-case': ['error', {}, 'second'] } }, 'Invalid lint options'],
  [{ zmodel: 'no' }, 'must be a boolean'],
  [{ migrations: 3 }, 'must be a boolean'],
  [{ dialect: false }, 'must be a nonempty string'],
  [{ sql: 31 }, 'must contain nonempty strings'],
  [{ overrides: 'bad' }, 'must be an array'],
  [{ overrides: [{ origins: ['missing'], rules: {} }] }, 'Invalid lint override origin'],
  [{ catalog: { dialect: 'sqlite' } }, 'must declare a dialect'],
  [{ exceptions: [{ ruleId: 'zenlev/keys/primary-name', reason: '' }] }, 'Invalid lint exception'],
  [{ plugins: [{ meta: { name: 'zenlev' }, rules: {} }] }, 'Invalid or duplicate lint plugin'],
  [{ plugins: [{ meta: { name: 'example' }, rules: { 'invalid key': {} } }] }, 'Invalid lint rule'],
  [{ plugins: [{ specifier: '' }] }, 'must be a nonempty string'],
] as const)('validates lint config %j', async (lint, message) => {
  await expect(createLintRunner(lint as unknown as LintConfig, cwd)).rejects.toThrow(message)
})

test('tests custom rule visitors, scope and coverage through the packaged API', async () => {
  const rule: LintRule = {
    meta: { messages: { invalid: '{{name}} is invalid' } },
    create(context) {
      return {
        '*': (node) => {
          context.gap('Unsupported property', node)
          context.report({ node, messageId: 'invalid', data: { name: node.name } })
        },
      }
    },
  }
  const node = { kind: 'table', name: 'legacy', origin: 'catalog' as const }
  expect(
    await testLintRule(rule, { nodes: [node], gaps: [], capabilities: ['tables'] }),
  ).toMatchObject({
    status: 'failed',
    diagnostics: [{ ruleId: 'test/rule', message: 'legacy is invalid', identity: 'legacy' }],
    coverage: { capabilities: ['tables'], gaps: [{ message: 'test/rule: Unsupported property' }] },
  })
  await expect(
    testLintRule(
      {
        meta: { messages: {} },
        create: ({ report }) => ({ table: (item) => report({ node: item, messageId: 'missing' }) }),
      },
      { nodes: [node], gaps: [] },
    ),
  ).rejects.toThrow('Unknown message')
})

test.each(['postgresql', 'sqlite'] as const)(
  'checks offline index drops in %s',
  async (dialect) => {
    await write(
      'schema.sql',
      `
    CREATE TABLE customers (id INT PRIMARY KEY);
    CREATE TABLE items (customer_id INT REFERENCES customers(id));
    CREATE INDEX items_customer ON items(customer_id);
    DROP INDEX items_customer;
  `,
    )
    const result = await lintProject({
      cwd,
      lint: {
        zmodel: false,
        migrations: false,
        dialect,
        sql: ['schema.sql'],
        presets: [],
        rules: { 'zenlev/keys/foreign-key-index': 'error' },
      },
    })
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ ruleId: 'zenlev/keys/foreign-key-index', severity: 'error' }),
    ])
  },
)

test('accounts for concurrent and multi-index PostgreSQL drops', async () => {
  await write(
    'schema.sql',
    `
    CREATE TABLE customers (id INT PRIMARY KEY);
    CREATE TABLE items (customer_id INT REFERENCES customers(id));
    CREATE INDEX CONCURRENTLY first_index ON items(customer_id);
    CREATE INDEX second_index ON items(customer_id);
    CREATE INDEX third_index ON items(customer_id);
    DROP INDEX CONCURRENTLY IF EXISTS first_index;
    DROP INDEX second_index, third_index;
  `,
  )
  const result = await lintProject({
    cwd,
    lint: {
      zmodel: false,
      migrations: false,
      dialect: 'postgresql',
      sql: ['schema.sql'],
      presets: [],
      rules: { 'zenlev/keys/foreign-key-index': 'error' },
    },
  })
  expect(result.diagnostics).toEqual([
    expect.objectContaining({ ruleId: 'zenlev/keys/foreign-key-index', severity: 'error' }),
  ])
})

test('blocks definite SQL routine calls when configured', async () => {
  await write('database/routines.sql', 'SELECT app.forbidden_routine();')
  const config: LintConfig = {
    zmodel: false,
    dialect: 'postgresql',
    sql: ['database/*.sql'],
    rules: {
      'zenlev/objects/restricted': ['error', { kinds: ['function'], actions: ['call'] }],
    },
  }
  const result = await lintProject({ cwd, lint: config })
  expect(result.diagnostics).toEqual([
    expect.objectContaining({
      ruleId: 'zenlev/objects/restricted',
      identity: 'app.forbidden_routine',
    }),
  ])
  await write('database/routines.sql', 'SELECT forbidden_routine();')
  const unresolved = await lintProject({ cwd, lint: config }, { maxWarnings: 0 })
  expect(unresolved.status).toBe('failed')
  expect(unresolved.diagnostics).toEqual([])
  expect(unresolved.coverage.gaps).toHaveLength(1)
})

test('suppresses a documented coverage gap and still fails the warning budget for a real gap', async () => {
  await write('schema.sql', 'ALTER TABLE orders FORCE ROW LEVEL SECURITY;')
  await write('calls.sql', 'SELECT forbidden_routine();')
  const reviewed: LintConfig = {
    zmodel: false,
    migrations: false,
    dialect: 'postgresql',
    sql: ['schema.sql'],
    presets: [],
    rules: { 'zenlev/postgres/rls': ['error', { enabled: true, force: true }] },
  }
  expect(
    (await lintProject({ cwd, lint: reviewed }, { maxWarnings: 0 })).coverage.gaps,
  ).toHaveLength(1)
  expect(
    await lintProject(
      {
        cwd,
        lint: {
          ...reviewed,
          exceptions: [
            {
              ruleId: 'zenlev/postgres/rls',
              identity: 'orders',
              reason: 'Enabled state is declared on the following statement in this migration.',
            },
          ],
        },
      },
      { maxWarnings: 0 },
    ),
  ).toMatchObject({ status: 'ok', suppressed: 1, staleExceptions: [], coverage: { gaps: [] } })
  const missed = await lintProject(
    {
      cwd,
      lint: {
        ...reviewed,
        exceptions: [
          {
            ruleId: 'zenlev/postgres/rls',
            identity: 'other',
            reason: 'This object is not the table with the unavailable enabled state.',
          },
        ],
      },
    },
    { maxWarnings: 0 },
  )
  expect(missed.status).toBe('failed')
  expect(missed.coverage.gaps).toHaveLength(1)
  expect(missed.staleExceptions).toHaveLength(1)
  expect(
    await lintProject(
      {
        cwd,
        lint: {
          zmodel: false,
          migrations: false,
          dialect: 'postgresql',
          sql: ['calls.sql'],
          presets: [],
          rules: {},
          exceptions: [
            {
              ruleId: 'zenlev/coverage',
              identity: 'forbidden_routine',
              reason: 'The migration role search_path resolves this function.',
            },
          ],
        },
      },
      { maxWarnings: 0 },
    ),
  ).toMatchObject({ status: 'ok', suppressed: 1, staleExceptions: [], coverage: { gaps: [] } })
})

test('reports distinct fingerprints for gaps on the same object and source', async () => {
  await write('schema.sql', 'CREATE POLICY visible ON orders USING (true);')
  const config: LintConfig = {
    zmodel: false,
    migrations: false,
    dialect: 'postgresql',
    sql: ['schema.sql'],
    presets: [],
    rules: { 'zenlev/postgres/rls': ['error', { force: true }] },
  }
  const initial = await lintProject({ cwd, lint: config })
  expect(initial.coverage.gaps).toHaveLength(2)
  const [first, second] = initial.coverage.gaps
  expect(first!.ruleId).toBe('zenlev/postgres/rls')
  expect(first!.fingerprint).toMatch(/^[a-f0-9]{64}$/)
  expect(second!.fingerprint).not.toBe(first!.fingerprint)
  const result = await lintProject(
    {
      cwd,
      lint: {
        ...config,
        exceptions: [
          { ruleId: first!.ruleId, fingerprint: first!.fingerprint!, reason: 'Reviewed' },
        ],
      },
    },
    { maxWarnings: 0 },
  )
  expect(result).toMatchObject({
    status: 'failed',
    suppressed: 1,
    staleExceptions: [],
    coverage: { gaps: [second] },
  })
})

test('applies exact object exceptions and leaves warnings available to CI', async () => {
  await write('schema.zmodel', datasource + 'model Row { id String @id @@map("BadTable") }')
  expect(
    await lintProject(
      {
        cwd,
        lint: {
          rules: { 'zenlev/naming/table-case': 'warn' },
          exceptions: [
            {
              ruleId: 'zenlev/naming/table-case',
              identity: 'BadTable',
              reason: 'Stable legacy API',
            },
          ],
        },
      },
      { maxWarnings: 0 },
    ),
  ).toMatchObject({ status: 'ok', suppressed: 1 })
  expect(
    (
      await lintProject(
        { cwd, lint: { rules: { 'zenlev/naming/table-case': 'warn' } } },
        { maxWarnings: 0 },
      )
    ).status,
  ).toBe('failed')
})

test('reports stable CLI status and keeps migration client initialization out of offline lint', async () => {
  await write('schema.zmodel', datasource + 'model Item { id String @id }')
  const stdout: string[] = []
  const stderr: string[] = []
  const cli = (args: string[]) =>
    runCli(['--cwd', cwd, 'lint', ...args], {
      create: async () => {
        throw new Error('Offline lint must avoid the migration service')
      },
      stdout: (value) => {
        stdout.push(value)
      },
      stderr: (value) => {
        stderr.push(value)
      },
    })
  expect(await cli(['--json'])).toBe(1)
  expect(JSON.parse(stdout[0]!)).toMatchObject({ status: 'error', result: { status: 'failed' } })
  expect(await cli([])).toBe(1)
  expect(stdout[1]).toContain('zenlev/naming/table-case')
  expect(await cli(['--max-warnings=-1'])).toBe(2)
  expect(stderr[0]).toContain('nonnegative integer')
  expect(await cli(['--unexpected'])).toBe(2)
  await write('schema.zmodel', datasource + 'model Item { id String @id @@map("items") }')
  expect(await cli(['--max-warnings', '0'])).toBe(0)
  await write(
    'zenlev.config.ts',
    `
    export default {
      lint: {
        catalog: {
          dialect: 'custom',
          connect({ name }) { return { physical: { name }, dispose() {} } },
          read({ physical }) { return { nodes: [], gaps: [], capabilities: [physical.name] } },
        },
      },
    }
  `,
  )
  expect(await cli(['--live', '--env', 'staging', '--json'])).toBe(0)
  expect(JSON.parse(stdout.at(-1)!).result.coverage.capabilities).toEqual(['staging'])
})

test('resolves optional ZModel, views, computed fields and PostgreSQL native types', async () => {
  expect(await readZModelLintInput({ cwd }, true)).toEqual({ nodes: [], gaps: [] })
  await expect(readZModelLintInput({ cwd })).rejects.toThrow('Schema file not found')
  await write(
    'schema.zmodel',
    `
datasource db { provider = "postgresql" }
model Owner {
  id String @id @db.Uuid
  items Item[]
  views OwnerView[]
  @@map("owners")
}
model Item {
  id String @id @default(dbgenerated("nextval('ids')"))
  owners Owner[]
  computedName String @computed
  @@map("items")
}
view OwnerView {
  id String @unique
  owners Owner[]
  @@map("owner_views")
}
`,
  )
  const result = await readZModelLintInput({ cwd })
  expect(result.nodes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'schema', name: 'public' }),
      expect.objectContaining({ kind: 'column', table: 'owners', name: 'id', type: 'uuid' }),
      expect.objectContaining({ kind: 'column', table: 'items', name: 'id', sequential: true }),
      expect.objectContaining({ kind: 'view', name: 'owner_views' }),
      expect.objectContaining({ kind: 'field', name: 'computedName' }),
    ]),
  )
  expect(result.nodes.some(({ kind, name }) => kind === 'column' && name === 'computedName')).toBe(
    false,
  )
  expect(result.gaps.some(({ message }) => message.includes('generated join table'))).toBe(true)
  await expect(lintProject({ cwd, lint: { dialect: 'sqlite' } })).rejects.toThrow('does not match')
})

test('keeps a self one-to-many with an explicit foreign key out of join-table coverage', async () => {
  await write(
    'schema.zmodel',
    `
datasource db { provider = "postgresql" }
model Organization {
  id String @id
  parentOrganizationId String? @map("organization_id")
  parent Organization? @relation("OrganizationTree", fields: [parentOrganizationId], references: [id], map: "fk_organizations_organization_id")
  children Organization[] @relation("OrganizationTree")
  @@map("organizations")
}
`,
  )
  const result = await readZModelLintInput({ cwd })
  expect(result.gaps.filter(({ message }) => message.includes('generated join table'))).toEqual([])
  expect(result.nodes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'foreign-key',
        columns: ['organization_id'],
        targetTable: 'organizations',
        targetColumns: ['id'],
      }),
    ]),
  )
  await write(
    'schema.zmodel',
    `
datasource db { provider = "postgresql" }
model Person {
  id String @id
  friends Person[] @relation("Friends")
  friendOf Person[] @relation("Friends")
  @@map("people")
}
`,
  )
  const many = await readZModelLintInput({ cwd })
  expect(many.gaps.some(({ message }) => message.includes('generated join table'))).toBe(true)
})

test('pairs named relations between the same models in lint and schema planning', async () => {
  await write(
    'schema.zmodel',
    `
datasource db { provider = "postgresql" }
model User {
  id String @id
  posts Post[] @relation("Owned")
  liked Post[] @relation("Likes")
}
model Post {
  id String @id
  ownerId String
  owner User @relation("Owned", fields: [ownerId], references: [id])
  likers User[] @relation("Likes")
}
`,
  )
  const lint = await readZModelLintInput({ cwd })
  const schema = await loadSchemaModel({ cwd })
  expect(lint.gaps.filter(({ message }) => message.includes('generated join table'))).toHaveLength(
    2,
  )
  expect(schema.unsupported.filter(({ code }) => code === 'IMPLICIT_MANY_TO_MANY')).toHaveLength(2)
})

test('scopes dynamic lint fingerprint exceptions to a single object kind', async () => {
  const ruleId = 'zenlev/naming/identifier'
  const lint: LintConfig = { presets: [], rules: { [ruleId]: ['warn', { deny: ['orders'] }] } }
  const shared = {
    name: 'orders',
    table: 'orders',
    schema: 'main',
    source: { path: '<db push>', line: 1, column: 1 },
    origin: 'zmodel',
  } as const
  const input = [
    {
      includeObjectKind: true,
      nodes: [
        { ...shared, kind: 'table' },
        { ...shared, kind: 'column' },
      ],
      gaps: [],
    },
  ] as const
  const run = await createLintRunner(lint, cwd)
  const result = await run([...input])
  expect(result.diagnostics).toMatchObject([
    { identity: 'main.orders', objectKind: 'column' },
    { identity: 'main.orders', objectKind: 'table' },
  ])
  const fingerprint = result.diagnostics[0]!.fingerprint!
  expect(fingerprint).toMatch(/^[a-f0-9]{64}$/)
  const withException = await createLintRunner(
    { ...lint, exceptions: [{ ruleId, fingerprint, reason: 'Review one object' }] },
    cwd,
  )
  expect(await withException([...input])).toMatchObject({
    diagnostics: [{ objectKind: 'table' }],
    suppressed: 1,
  })
})

test('keeps proven catalog row security facts for a ZModel write candidate', async () => {
  const run = await createLintRunner(
    { presets: [], rules: { 'zenlev/postgres/rls': ['error', { force: true }] } },
    cwd,
  )
  const result = await run([
    {
      nodes: [{ kind: 'table', name: 'orders', dialect: 'postgresql', origin: 'zmodel' }],
      gaps: [],
      context: [
        {
          kind: 'rls',
          name: 'orders',
          table: 'orders',
          dialect: 'postgresql',
          origin: 'catalog',
          enabled: false,
          forced: false,
        },
      ],
    },
  ])
  expect(result.diagnostics.map(({ message }) => message)).toEqual([
    'Enable row-level security on orders.',
    'Force row-level security on orders.',
  ])
  expect(result.coverage.gaps).toEqual([])
})

test('does not report unavailable row security for ZModel tables', async () => {
  await write(
    'schema.zmodel',
    `
datasource db { provider = "postgresql" }
model Item {
  id String @id @map("id")
  @@map("items")
}
`,
  )
  const result = await lintProject(
    {
      cwd,
      lint: {
        presets: [],
        rules: {
          'zenlev/postgres/rls': [
            'error',
            { enabled: true, force: true, explicitUsing: true, explicitWriteCheck: true },
          ],
        },
      },
    },
    { maxWarnings: 0 },
  )
  expect(result.diagnostics).toEqual([])
  expect(result.coverage.gaps.filter(({ message }) => message.includes('RLS'))).toEqual([])
  expect(result.status).toBe('ok')
})

test('does not assign ignored models partial indexes to live models sharing a table', async () => {
  for (const declarations of [
    'model Ignored { id Int @id @@index([id]) @@indexWhere(predicate: "id > 0") @@map("shared") @@ignore } ' +
      'model Live { id Int @id @@index([id]) @@map("shared") }',
    'model Live { id Int @id @@index([id]) @@map("shared") } ' +
      'model Ignored { id Int @id @@index([id]) @@indexWhere(predicate: "id > 0") @@map("shared") @@ignore }',
  ]) {
    await write(
      'schema.zmodel',
      datasource.replace('sqlite', 'postgresql') +
        'attribute @@indexWhere(predicate: String) ' +
        declarations,
    )
    const input = await readZModelLintInput({ cwd })
    expect(input.nodes.filter((node) => node.kind === 'index')).toEqual([
      expect.objectContaining({ name: 'shared', partial: false }),
    ])
  }
})

test('plain SQLite ZModel integer PK implies a rowid sequence', async () => {
  await write('schema.zmodel', datasource + 'model Item { id Int @id @@map("items") }')
  expect((await lintProject({ cwd })).diagnostics).toEqual([
    expect.objectContaining({ ruleId: 'zenlev/keys/no-sequential' }),
  ])
})

test('takes an anonymous scanner exception from JSON and marks it stale after source edits', async () => {
  const config = {
    zmodel: false,
    migrations: false,
    dialect: 'sqlite',
    sql: ['bad.sql'],
  }
  await write('lint.json', { lint: config })
  await write('bad.sql', 'CREATE TABLE')
  let stdout = ''
  const cli = () =>
    runCli(['lint', '--cwd', cwd, '--config', 'lint.json', '--json', '--max-warnings', '0'], {
      stdout: (value) => {
        stdout = value
      },
    })
  expect(await cli()).toBe(1)
  const [gap] = JSON.parse(stdout).result.coverage.gaps
  expect(gap.ruleId).toBe('zenlev/coverage')
  expect(gap.identity).toBeUndefined()
  expect(gap.fingerprint).toMatch(/^[a-f0-9]{64}$/)
  expect(gap.fingerprint).not.toBe(gap.source.fingerprint)
  const exceptions = [{ ruleId: gap.ruleId, fingerprint: gap.fingerprint, reason: 'Reviewed' }]
  await write('lint.json', { lint: { ...config, exceptions } })
  expect(await cli(), stdout).toBe(0)
  await write('bad.sql', 'CREATE TABLE ')
  expect(await cli()).toBe(1)
  expect(JSON.parse(stdout).result.staleExceptions).toEqual(exceptions)
})

test('prints coverage gaps and stale exceptions in plain CLI output', async () => {
  await write('lint.json', {
    lint: {
      zmodel: false,
      sql: ['bad.sql'],
      dialect: 'sqlite',
      exceptions: [
        { ruleId: 'zenlev/naming/table-case', reason: 'Retired name', identity: 'old_table' },
      ],
    },
  })
  await write('bad.sql', 'CREATE TABLE')
  const lines: string[] = []
  const code = await runCli(['lint', '--cwd', cwd, '--config', 'lint.json'], {
    stdout: (value) => {
      lines.push(value)
    },
  })
  expect(code).toBe(0)
  expect(lines[0]).toContain('zenlev/coverage')
  expect(lines[0]).toContain('Stale exception')
})

test('prints trusted sink uses and stale trusted sinks in plain CLI output', async () => {
  await write('lint.json', {
    lint: {
      zmodel: false,
      migrations: false,
      source: ['app.ts'],
      trustedSinks: [
        { module: 'auth-library', export: 'adapter', reason: 'Adapter receives the client' },
        { module: 'auth-library', export: 'retired', reason: 'No longer used' },
      ],
    },
  })
  await Bun.write(
    join(cwd, 'app.ts'),
    [
      "import { ZenStackClient } from '@zenstackhq/orm'",
      "import { adapter } from 'auth-library'",
      'adapter(new ZenStackClient(schema, options))',
    ].join('\n'),
  )
  const lines: string[] = []
  await runCli(['lint', '--cwd', cwd, '--config', 'lint.json'], {
    stdout: (value) => {
      lines.push(value)
    },
  })
  expect(lines[0]).toContain('Stale trusted sink · auth-library · retired')
  expect(lines[0]).toContain('1 trusted sink uses')
})

test('resolves partial migration column alterations from the ZModel column state', async () => {
  await write(
    'schema.zmodel',
    'datasource db { provider = "postgresql" }\nmodel Item {\n  id String @id @db.Uuid\n  isActive Boolean @map("is_active")\n  @@map("items")\n}\n',
  )
  await write(
    'migrations/aaaa_items.ts',
    `export const meta = {}
export async function up(ctx: any) {
  await ctx.db.schema.withSchema('public').alterTable('items').renameColumn('active', 'is_active').execute()
  await ctx.db.schema.withSchema('public').alterTable('items').alterColumn('is_active', (col: any) => col.setNotNull()).execute()
}
`,
  )
  const lint: LintConfig = {
    rules: { 'zenlev/columns/conventions': ['error', { types: ['boolean'], prefixes: ['is_'] }] },
  }
  const result = await lintProject({ cwd, migrationsDir: 'migrations', lint })
  expect(
    result.coverage.gaps.filter(({ message }) => message.includes('Column type is unavailable')),
  ).toEqual([])
  expect(
    result.diagnostics.filter(({ ruleId }) => ruleId === 'zenlev/columns/conventions'),
  ).toEqual([])
})

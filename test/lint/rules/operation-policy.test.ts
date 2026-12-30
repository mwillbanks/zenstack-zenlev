import { expect, test } from 'bun:test'
import { createLintRunner } from '../../../src/lint/runner'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { replayOperations } from '../../../src/lint/operations/replay'
import { recordStatementEvidence, readStatementEvidence } from '../../../src/schema/diff/evidence'
import { parseSqlLintInput, readMigrationLintInputs } from '../../../src/lint/source'

const id = 'zenlev/objects/operation-policy'
const source = { path: 'migration.sql', line: 1, column: 1 }
const cases = [
  [
    'dropColumn',
    'ALTER TABLE t DROP COLUMN a, DROP COLUMN b',
    'ALTER TABLE t ALTER a DROP DEFAULT',
    2,
  ],
  ['dropDatabase', 'DROP DATABASE IF EXISTS otherdb', 'ALTER DATABASE otherdb RENAME TO d', 1],
  [
    'dropDefault',
    'ALTER TABLE t ALTER a DROP DEFAULT',
    'ALTER TABLE t ALTER a SET DEFAULT false',
    1,
  ],
  ['dropFunction', 'DROP FUNCTION f(int), f(text)', 'ALTER FUNCTION f(int) RENAME TO g', 2],
  ['dropNotNull', 'ALTER TABLE t ALTER a DROP NOT NULL', 'ALTER TABLE t ALTER a SET NOT NULL', 1],
  ['dropTable', 'DROP TABLE IF EXISTS a,b CASCADE', 'CREATE TABLE a(i int)', 2],
  ['dropTrigger', 'DROP TRIGGER t ON a; DROP TRIGGER t ON b', 'ALTER TABLE a DISABLE TRIGGER t', 2],
  ['dropType', 'DROP TYPE mood,color', "ALTER TYPE mood ADD VALUE 'ok'", 2],
  ['dropView', 'DROP VIEW a,b RESTRICT', 'CREATE OR REPLACE VIEW a AS SELECT 1', 2],
  ['renameColumn', 'ALTER TABLE a RENAME COLUMN x TO y', 'ALTER TABLE a RENAME TO b', 1],
  ['renameTable', 'ALTER TABLE a RENAME TO b', 'ALTER TABLE a RENAME x TO y', 1],
  ['truncateCascade', 'TRUNCATE a,b CASCADE', 'TRUNCATE a RESTRICT', 2],
  ['dropSchema', 'DROP SCHEMA a,b CASCADE', 'ALTER TABLE a SET SCHEMA b', 2],
  ['dropSequence', 'DROP SEQUENCE a,b', 'ALTER SEQUENCE a RESTART', 2],
  ['dropDomain', 'DROP DOMAIN a,b', 'ALTER DOMAIN a DROP CONSTRAINT c', 2],
  [
    'dropConstraint',
    'ALTER TABLE a DROP CONSTRAINT x, DROP CONSTRAINT y',
    'ALTER TABLE a VALIDATE CONSTRAINT x',
    2,
  ],
  [
    'dropExpression',
    'ALTER TABLE t ALTER a DROP EXPRESSION',
    'ALTER TABLE t ALTER a DROP DEFAULT',
    1,
  ],
  ['renameObject', 'ALTER INDEX a RENAME TO b', 'ALTER TABLE a RENAME TO b', 1],
  ['moveSchema', 'ALTER TABLE a SET SCHEMA s', 'ALTER TABLE a RENAME TO b', 1],
  [
    'alterIdentity',
    'ALTER TABLE t ALTER a SET GENERATED ALWAYS, ALTER b DROP IDENTITY',
    'ALTER TABLE t ALTER a SET DEFAULT 1',
    2,
  ],
  ['dropExtension', 'DROP EXTENSION a,b CASCADE', 'ALTER EXTENSION a DROP TABLE b', 2],
  [
    'setExpression',
    'ALTER TABLE t ALTER a SET EXPRESSION AS (x+1)',
    'ALTER TABLE t ALTER a DROP EXPRESSION',
    1,
  ],
  ['dropIndex', 'DROP INDEX IF EXISTS a,b', 'REINDEX INDEX a', 2],
  [
    'setDefault',
    'ALTER TABLE t ALTER a SET DEFAULT false',
    'ALTER TABLE t ADD a bool DEFAULT false',
    1,
  ],
  [
    'disableTrigger',
    'ALTER TABLE t DISABLE TRIGGER named, DISABLE TRIGGER USER, DISABLE TRIGGER ALL',
    'ALTER TABLE t ENABLE TRIGGER named',
    3,
  ],
  [
    'replicaIdentity',
    'ALTER TABLE t REPLICA IDENTITY FULL, REPLICA IDENTITY USING INDEX k',
    'ALTER TABLE t ALTER a DROP IDENTITY',
    2,
  ],
  ['replaceView', 'CREATE OR REPLACE VIEW v AS SELECT 1', 'CREATE VIEW v AS SELECT 1', 1],
  [
    'replaceFunction',
    "CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1'",
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1'",
    1,
  ],
  [
    'addEnumValue',
    "ALTER TYPE mood ADD VALUE 'ok' BEFORE 'good'",
    "ALTER TYPE mood RENAME VALUE 'ok' TO 'fine'",
    1,
  ],
  ['addAttribute', 'ALTER TYPE pair ADD ATTRIBUTE a int', "ALTER TYPE mood ADD VALUE 'ok'", 1],
  [
    'addColumn',
    'ALTER TABLE t ADD COLUMN a int, ADD COLUMN b int',
    'CREATE TABLE t(a int,b int)',
    2,
  ],
  [
    'detachInheritance',
    'ALTER TABLE child NO INHERIT parent',
    'ALTER TABLE t DETACH PARTITION child',
    1,
  ],
  ['sequenceStart', 'ALTER SEQUENCE s START WITH 5', 'ALTER SEQUENCE s RENAME TO b', 1],
  ['sequenceRestart', 'ALTER SEQUENCE s RESTART WITH 5', 'ALTER SEQUENCE s START WITH 5', 1],
  ['sequenceValues', 'ALTER SEQUENCE s INCREMENT BY 2', 'ALTER SEQUENCE s RESTART', 1],
  ['extensionUpdate', 'ALTER EXTENSION x UPDATE', 'CREATE EXTENSION x', 1],
  [
    'extensionMembership',
    'ALTER EXTENSION x ADD TABLE t; ALTER EXTENSION x DROP TABLE t',
    'CREATE EXTENSION x',
    2,
  ],
  ['extensionOptions', 'ALTER EXTENSION x SET SCHEMA s', 'CREATE EXTENSION x', 1],
] as const

async function inspect(
  variant: string,
  sql: string,
  dialect = 'postgresql',
  targetVersion?: string,
) {
  const variants = Object.fromEntries(
    cases.map(([name]) => [name, name === variant ? 'error' : 'off']),
  )
  const run = await createLintRunner({ presets: [], rules: { [id]: ['warn', { variants }] } }, '.')
  const input = await parseSqlLintInput(sql, dialect, source)
  if (dialect === 'postgresql') {
    expect(input.operations?.length).toBeGreaterThan(0)
    expect(
      input.operations?.some((op) => op.fact.kind === 'unknown' && op.fact.reason !== 'semantics'),
    ).toBe(false)
  }
  return run([
    {
      ...input,
      ...(targetVersion ? { targetVersion } : {}),
    },
  ])
}
for (const [variant, positive, control, count] of cases) {
  test('selects only ' + variant, async () => {
    const result = await inspect(variant, positive, 'postgresql', '18')
    expect(result.diagnostics).toHaveLength(count)
    expect(new Set(result.diagnostics.map((d) => d.fingerprint)).size).toBe(count)
    expect(result.diagnostics.every((d) => d.severity === 'error')).toBe(true)
    const negative = await inspect(variant, control, 'postgresql', '18')
    expect(negative.coverage.gaps.filter((gap) => gap.ruleId === id)).toEqual([])
    expect(negative.diagnostics).toEqual([])
  })
}

test('respects PostgreSQL syntax boundaries without assuming an unknown target supports them', async () => {
  for (const [variant, clause, first] of [
    ['alterIdentity', 'ALTER a SET GENERATED ALWAYS', 10],
    ['addColumn', 'ADD x int GENERATED ALWAYS AS IDENTITY', 10],
    ['addColumn', 'ADD x int GENERATED ALWAYS AS (v) STORED', 12],
    ['dropExpression', 'ALTER a DROP EXPRESSION', 13],
    ['setExpression', 'ALTER a SET EXPRESSION AS (v+1)', 17],
    ['addColumn', 'ADD x int GENERATED ALWAYS AS (v) VIRTUAL', 18],
  ] as const) {
    for (const version of [undefined, first - 1, first, first + 1]) {
      const result = await inspect(
        variant,
        'ALTER TABLE t ' + clause,
        'postgresql',
        version?.toString(),
      )
      const supported = version !== undefined && version >= first
      expect(result.diagnostics).toHaveLength(supported ? 1 : 0)
      expect(result.coverage.gaps.filter((g) => g.ruleId === id)).toHaveLength(supported ? 0 : 1)
    }
  }
})

test('keeps overloaded and parent-qualified identities and resolves severity after filtering', async () => {
  const input = await parseSqlLintInput(
    'DROP FUNCTION f(int),f(text); DROP TABLE a,b CASCADE; DROP TRIGGER t ON a; DROP TRIGGER t ON b',
    'postgresql',
    source,
  )
  const broad = 'zenlev/objects/restricted'
  const run = await createLintRunner(
    {
      presets: [],
      rules: {
        [id]: ['warn', { variants: { dropTable: 'off' } }],
        [broad]: [
          'error',
          { kinds: ['function', 'table', 'trigger'], actions: ['drop'], allow: ['f(int)'] },
        ],
      },
    },
    '.',
  )
  expect((await run([input])).diagnostics.map((d) => [d.ruleId, d.identity, d.severity])).toEqual([
    [id, 'f(int)', 'warn'],
    [id, 'f(text)', 'error'],
    [broad, 'a', 'error'],
    [broad, 'b', 'error'],
    [id, 'a.t', 'error'],
    [id, 'b.t', 'error'],
  ])
  const byLanguage = await createLintRunner(
    {
      presets: [],
      rules: { [broad]: ['error', { kinds: ['function'], actions: ['drop'], languages: ['sql'] }] },
    },
    '.',
  )
  expect((await byLanguage([input])).coverage.gaps.filter((g) => g.ruleId === broad)).toHaveLength(
    2,
  )
})

test('keeps database transaction illegality independent from policy', async () => {
  const scope = 'zenlev/postgres/transaction-scope'
  const run = await createLintRunner(
    { presets: [], rules: { [scope]: 'error', [id]: 'warn' } },
    '.',
  )
  const input = await parseSqlLintInput('DROP DATABASE IF EXISTS db', 'postgresql', source)
  expect((await run([{ ...input, transactional: true }])).diagnostics.map((d) => d.ruleId)).toEqual(
    [id, scope],
  )
  expect(
    (await run([{ ...input, transactional: false }])).diagnostics.map((d) => d.ruleId),
  ).toEqual([id])
})

test('moves qualified relation evidence through rename and schema changes', async () => {
  const input = await parseSqlLintInput(
    'BEGIN; CREATE TABLE app.a(id int); ALTER TABLE app.a ADD CONSTRAINT c CHECK(id>0); ALTER TABLE app.a RENAME TO b; ALTER TABLE app.b SET SCHEMA next; CREATE INDEX i ON next.b(id)',
    'postgresql',
    source,
  )
  const frame = replayOperations([input], {}).at(-1)!
  expect([...frame.before.fresh]).toEqual(['["next","b"]'])
  expect([...frame.before.validation.keys()]).toEqual(['["next","b"]:c'])
  expect(frame.before.tables.get('["next","b"]')?.columns.has('id')).toBe(true)
})

test('uses only equivalent portable syntax after parser acceptance', async () => {
  for (const dialect of ['sqlite', 'mysql']) {
    for (const [variant, sql] of [
      ['dropTable', 'DROP TABLE IF EXISTS t'],
      ['dropView', 'DROP VIEW v'],
      ['addColumn', 'ALTER TABLE t ADD COLUMN a int'],
      ['renameTable', 'ALTER TABLE t RENAME TO u'],
      ['renameColumn', 'ALTER TABLE t RENAME COLUMN a TO b'],
      ['dropColumn', 'ALTER TABLE t DROP COLUMN a'],
    ] as const)
      expect((await inspect(variant, sql, dialect)).diagnostics, sql).toHaveLength(1)
    expect((await inspect('dropColumn', 'DROP TABLE t', dialect)).diagnostics).toEqual([])
  }
  expect((await inspect('dropTable', 'DROP TABLE db.a,db.b', 'mysql')).diagnostics).toHaveLength(2)
  expect(
    (await inspect('dropDefault', 'ALTER TABLE t ALTER COLUMN a DROP DEFAULT', 'mysql'))
      .diagnostics,
  ).toHaveLength(1)
  expect((await inspect('dropColumn', 'ALTER TABLE t DROP INDEX i', 'mysql')).diagnostics).toEqual(
    [],
  )
})

test('selects builder and generated changes from authored operations', async () => {
  const run = await createLintRunner({ presets: [], rules: { [id]: 'warn' } }, '.')
  const directory = await mkdtemp(join(tmpdir(), 'zenlev-policy-'))
  try {
    const file = join(directory, 'migration.ts')
    await Bun.write(
      file,
      `export async function up(ctx){
    await ctx.db.schema.alterTable('t').dropColumn('a').execute()
    await ctx.db.schema.alterTable('t').renameColumn('x','y').execute()
    await ctx.db.schema.alterTable('t').renameTo('u').execute()
    await ctx.db.schema.alterTable('u').alterColumn('y',c=>c.dropDefault()).execute()
    await ctx.db.schema.alterTable('u').alterColumn('y',c=>c.setDefault(false)).execute()
    await ctx.db.schema.alterTable('u').alterColumn('y',c=>c.dropNotNull()).execute()
  }`,
    )
    const builder = await readMigrationLintInputs(file, 'postgresql', ['up'])
    expect((await run([builder])).diagnostics.map((d) => d.message.split(' ')[2])).toEqual([
      'dropColumn.',
      'renameColumn.',
      'renameTable.',
      'dropDefault.',
      'setDefault.',
      'dropNotNull.',
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  const node = {
    kind: 'column',
    table: 't',
    name: 'x',
    origin: 'sql',
    dialect: 'postgresql',
    action: 'alter',
  } as const
  for (const [values, variant] of [
    [{ default: undefined }, 'dropDefault'],
    [{ default: 'false' }, 'setDefault'],
    [{ nullable: true }, 'dropNotNull'],
  ] as const) {
    const generated = readStatementEvidence({
      kind: 'alter-column',
      id: 't.x',
      warnings: [],
      up: [
        recordStatementEvidence(
          {
            sql:
              'ALTER TABLE t ALTER COLUMN x ' +
              (variant === 'dropDefault'
                ? 'DROP DEFAULT'
                : variant === 'setDefault'
                  ? 'SET DEFAULT false'
                  : 'DROP NOT NULL'),
            parameters: [],
          },
          [{ ...node, ...values }],
        ),
      ],
    })
    expect((await run(generated)).diagnostics[0]?.message).toContain(variant)
  }
})

test('recognizes multiword drop targets and canonical function array signatures', async () => {
  for (const [variant, kind] of [
    ['dropTable', 'FOREIGN TABLE'],
    ['dropView', 'MATERIALIZED VIEW'],
  ] as const) {
    const result = await inspect(variant, 'DROP ' + kind + ' IF EXISTS app.a, app.b CASCADE')
    expect(result.diagnostics.map((d) => d.identity)).toEqual(['app.a', 'app.b'])
  }
  const result = await inspect('dropFunction', 'DROP FUNCTION app.f(integer[]), app.f(app.t[][])')
  expect(result.diagnostics.map((d) => d.identity)).toEqual([
    'app.f(integer[])',
    'app.f(app.t[][])',
  ])
})

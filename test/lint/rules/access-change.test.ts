import { expect, test } from 'bun:test'
import { createLintRunner } from '../../../src/lint/runner'
import { parseSqlLintInput } from '../../../src/lint/source'
import { accessOperations } from '../../../src/lint/postgresql/access'
import type { OperationFact } from '../../../src/lint/operations/types'
import { parse } from 'libpg-query'

const access = 'zenlev/postgres/access-change'
const option = 'zenlev/postgres/option-change'
const source = { path: 'access.sql', line: 1, column: 1 }
async function inspect(sql: string, dialect: 'postgresql' | 'sqlite' | 'mysql' = 'postgresql') {
  const run = await createLintRunner(
    { presets: [], rules: { [access]: 'warn', [option]: 'warn' } },
    '.',
  )
  return run([await parseSqlLintInput(sql, dialect, source)])
}

test('preserves target lists, direction, membership and delegation rights', async () => {
  const sql = `GRANT SELECT,UPDATE ON app.a, app.b TO r,s WITH GRANT OPTION;
REVOKE SELECT ON app.a FROM r;
GRANT editor,reader TO r;
REVOKE editor FROM r;
REVOKE GRANT OPTION FOR SELECT ON app.b FROM s;
REVOKE ADMIN OPTION FOR reader FROM r;
GRANT USAGE ON SCHEMA app TO PUBLIC;
GRANT ALL ON FUNCTION app.f(int) TO r;
GRANT USAGE ON TYPE app.status TO r;`
  const result = await inspect(sql)
  expect(result.diagnostics.map((d) => d.message.split(' ')[3])).toEqual([
    'grantPrivilege',
    'grantPrivilege',
    'revokePrivilege',
    'grantMembership',
    'grantMembership',
    'revokeMembership',
    'revokeOption',
    'revokeOption',
    'grantPrivilege',
    'grantPrivilege',
    'grantPrivilege',
  ])
  const facts: OperationFact[] = []
  for (const row of (await parse(sql)).stmts!)
    accessOperations(row.stmt!, [], (fact) => facts.push(fact))
  expect(result.diagnostics[9]?.identity).toBe('app.f(int)')
  expect(facts[0]).toMatchObject({
    privileges: ['select', 'update'],
    options: ['grant'],
    recipients: ['r', 's'],
  })
  expect(facts[7]).toMatchObject({ options: ['admin'], recipients: ['r'] })
  expect(result.diagnostics.slice(0, 2).map((d) => d.identity)).toEqual(['app.a', 'app.b'])
})

test('retains each policy clause and all opposing row security edits', async () => {
  const result = await inspect(`CREATE POLICY p ON a; CREATE POLICY p ON b;
ALTER POLICY p ON a TO r USING(true) WITH CHECK(false);
ALTER POLICY p ON b TO r;
ALTER POLICY p ON b USING(false);
DROP POLICY p ON a;DROP POLICY p ON b;
ALTER TABLE a ENABLE ROW LEVEL SECURITY;
ALTER TABLE a DISABLE ROW LEVEL SECURITY;
ALTER TABLE a FORCE ROW LEVEL SECURITY;
ALTER TABLE a NO FORCE ROW LEVEL SECURITY;`)
  expect(result.diagnostics.map((d) => d.message.split(' ')[3])).toEqual([
    'createPolicy',
    'createPolicy',
    'policyRoles',
    'policyUsing',
    'policyCheck',
    'policyRoles',
    'policyUsing',
    'dropPolicy',
    'dropPolicy',
    'enableRls',
    'disableRls',
    'forceRls',
    'removeForce',
  ])
  expect(result.diagnostics.slice(7, 9).map((d) => d.identity)).toEqual(['a.p', 'b.p'])
})

test('keeps configuration scopes, signatures and attribute operations without storing values', async () => {
  const result = await inspect(`ALTER FUNCTION app.f(int) STABLE SET search_path=secret_schema;
ALTER FUNCTION app.f(text) RESET search_path;
ALTER VIEW v SET (security_barrier=true);
ALTER VIEW v RESET (security_barrier);
ALTER ROLE r LOGIN PASSWORD 'seeded_password';
ALTER ROLE r IN DATABASE d SET lock_timeout=10;
ALTER ROLE ALL IN DATABASE d RESET ALL;
ALTER DATABASE d CONNECTION LIMIT 3;
ALTER DATABASE d SET statement_timeout=20;
ALTER DATABASE d RESET statement_timeout;
ALTER SYSTEM SET application_name='seeded_app';
ALTER SYSTEM RESET ALL;`)
  expect(result.diagnostics.map((d) => d.identity)).toEqual([
    'app.f(int)',
    'app.f(int)',
    'app.f(text)',
    'v',
    'v',
    'r',
    'r',
    'r',
    'ALL',
    'd',
    'd',
    'd',
    'system',
    'system',
  ])
  expect(JSON.stringify(result)).not.toMatch(/seeded_password|secret_schema|seeded_app/)
  expect(
    (
      await inspect(`ALTER ROLE r RENAME TO r2;
ALTER DATABASE d OWNER TO r;ALTER FUNCTION f(int) OWNER TO r;
ALTER FUNCTION f(int) RENAME TO g; CREATE OR REPLACE VIEW v AS SELECT 1;
ALTER VIEW v OWNER TO r; SET lock_timeout=1;`)
    ).diagnostics,
  ).toEqual([])
})

test('requires independent transaction and current budget checks with both policies off', async () => {
  const run = await createLintRunner({ presets: ['migration-safety'] }, '.')
  const input = await parseSqlLintInput(
    'ALTER ROLE r SET lock_timeout=1;ALTER DATABASE d SET statement_timeout=1;ALTER SYSTEM RESET ALL;ALTER TABLE a ADD COLUMN k int',
    'postgresql',
    source,
  )
  const result = await run([{ ...input, transactional: true }])
  expect(
    result.diagnostics.find((d) => d.ruleId === 'zenlev/postgres/transaction-scope')?.source
      ?.column,
  ).toBe(74)
  const checked = [
    access,
    option,
    'zenlev/postgres/transaction-scope',
    'zenlev/postgres/lock-budget',
    'zenlev/postgres/statement-budget',
  ]
  expect(result.diagnostics.map((d) => d.ruleId).filter((id) => checked.includes(id))).toEqual([
    'zenlev/postgres/transaction-scope',
    'zenlev/postgres/lock-budget',
    'zenlev/postgres/statement-budget',
  ])
})

test('honors per-variant selection and legacy restrictions', async () => {
  const run = await createLintRunner(
    {
      presets: [],
      rules: {
        [access]: ['warn', { variants: { dropPolicy: 'off', createPolicy: 'error' } }],
        [option]: ['warn', { variants: { role: 'off', database: 'error' } }],
        'zenlev/objects/restricted': ['warn', { kinds: ['policy'], actions: ['create', 'drop'] }],
      },
    },
    '.',
  )
  const result = await run([
    await parseSqlLintInput(
      'CREATE POLICY p ON t;DROP POLICY p ON t;ALTER ROLE r LOGIN;ALTER DATABASE d RESET ALL',
      'postgresql',
      source,
    ),
  ])
  expect(result.diagnostics.filter((d) => d.ruleId === 'zenlev/objects/restricted')).toHaveLength(2)
  expect(result.diagnostics.filter((d) => d.severity === 'error').map((d) => d.ruleId)).toEqual([
    access,
    option,
  ])
  expect(result.diagnostics).toHaveLength(4)
})

test('keeps persistent actions separate from transaction scope and effective RLS state', async () => {
  const input = await parseSqlLintInput(
    "ALTER ROLE r IN DATABASE d RESET ALL;ALTER DATABASE d SET lock_timeout=5;ALTER ROLE r LOGIN;ALTER SYSTEM SET application_name='hidden_value'",
    'postgresql',
    source,
  )
  expect(input.operations?.map((o) => o.fact)).toMatchObject([
    { kind: 'option', variant: 'role', action: 'reset', database: 'd' },
    { kind: 'option', variant: 'database', action: 'set' },
    { kind: 'option', variant: 'role', action: 'attribute' },
    { kind: 'option', variant: 'system', action: 'set' },
  ])
  expect(JSON.stringify(input.operations)).not.toContain('hidden_value')
  const run = await createLintRunner(
    { presets: [], rules: { [access]: 'warn', 'zenlev/postgres/transaction-scope': 'error' } },
    '.',
  )
  expect((await run([{ ...input, transactional: false }])).diagnostics).toEqual([])
  expect(
    (
      await run([
        {
          nodes: [
            {
              origin: 'catalog',
              kind: 'rls',
              dialect: 'postgresql',
              name: 'items',
              table: 'items',
              enabled: true,
              source,
            },
          ],
          gaps: [],
        },
      ])
    ).diagnostics,
  ).toEqual([])
})

test('ignores missing targets and other dialects', async () => {
  const facts: OperationFact[] = []
  for (const stmt of [
    { GrantStmt: { objects: [{}] } },
    { DropStmt: { removeType: 'OBJECT_POLICY' } },
    { AlterDatabaseSetStmt: {} },
  ])
    accessOperations(stmt as Parameters<typeof accessOperations>[0], [], (fact) => facts.push(fact))
  expect(facts).toEqual([])
  for (const dialect of ['sqlite', 'mysql'] as const)
    expect(
      (await inspect('GRANT SELECT ON t TO r; ALTER ROLE r LOGIN;', dialect)).diagnostics,
    ).toEqual([])
})

test('tracks default privileges and SQL role names', async () => {
  const sql =
    'ALTER DEFAULT PRIVILEGES IN SCHEMA app, audit GRANT SELECT ON TABLES TO PUBLIC; ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM CURRENT_USER; ALTER ROLE ALL RESET ALL; GRANT USAGE ON SCHEMA app TO SESSION_USER, CURRENT_ROLE, "ROLESPEC_PUBLIC"'
  const input = await parseSqlLintInput(sql, 'postgresql', source)
  expect(input.operations?.map((op) => op.fact)).toMatchObject([
    {
      variant: 'grantPrivilege',
      recipients: ['PUBLIC'],
      privileges: ['select'],
      relation: [{ name: 'app' }],
    },
    { variant: 'grantPrivilege', recipients: ['PUBLIC'], relation: [{ name: 'audit' }] },
    { variant: 'revokePrivilege', recipients: ['CURRENT_USER'] },
    { variant: 'role', relation: [{ name: 'ALL' }] },
    { variant: 'grantPrivilege', recipients: ['SESSION_USER', 'CURRENT_ROLE', 'ROLESPEC_PUBLIC'] },
  ])
  expect((await inspect(sql)).diagnostics).toHaveLength(5)
})

test('distinguishes each default privilege owner and schema', async () => {
  const sql =
    'ALTER DEFAULT PRIVILEGES FOR ROLE alice, bob IN SCHEMA app, audit GRANT SELECT ON TABLES TO PUBLIC'
  const { diagnostics } = await inspect(sql)
  expect(diagnostics.map((d) => d.identity)).toEqual([
    'app.DEFAULT PRIVILEGES FOR ROLE alice',
    'audit.DEFAULT PRIVILEGES FOR ROLE alice',
    'app.DEFAULT PRIVILEGES FOR ROLE bob',
    'audit.DEFAULT PRIVILEGES FOR ROLE bob',
  ])
  expect(new Set(diagnostics.map((d) => d.fingerprint)).size).toBe(4)
})

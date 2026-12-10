---
name: zenlev-testing
description: Use when designing or fixing ZenStack V3 unit, database, migration, policy, PGlite, PostgreSQL, or MySQL tests with Zenlev.
license: MIT
compatibility: Requires Bun and an installed Zenlev package.
metadata:
  type: core
  library: '@mwillbanks/zenstack-zenlev'
---

# Test ZenStack code from its schema

Use the generated ZenStack schema as the source of truth. Choose the cheapest test surface that proves the behavior. Do not copy application table definitions into test fixtures.

## Choose the test mode

| Behavior under test                                                  | Use                              |
| -------------------------------------------------------------------- | -------------------------------- |
| Application branching around a model call                            | `createZenStackMock({ schema })` |
| ORM behavior for a SQLite application                                | Fresh in-memory SQLite suite     |
| PostgreSQL-compatible SQL, transaction, and ZenStack policy behavior | PGlite suite                     |
| Native PostgreSQL driver, role, or RLS behavior                      | Disposable PostgreSQL database   |
| MySQL SQL, driver, implicit DDL commit, or transaction behavior      | Disposable MySQL database        |

Mocks script generated operations. They do not emulate filters, relational queries, constraints, policy evaluation, transactions, or persistence. Move those assertions to the database backend.

## Database test workflow

1. Inspect the generated schema, application client factory, policy plugin, custom functions, and migration configuration.
2. Choose one backend that matches the app provider and behavior. Never translate PostgreSQL or MySQL tests into SQLite.
3. Choose bootstrap explicitly:
   - Use `mode: 'schema'` to apply a ZModel to a fresh, dialect-matched test database.
   - Use `mode: 'migrations'` to replay the authoritative migration history. Do not push the current model first or create application tables in a prerequisite hook.
4. Configure `createClient({ schema, dialect, purpose })` to use the generated schema and injected test dialect. Preserve application policy plugins and computed fields for behavior tests. Return `{ client, dispose }`.
5. Use `beforeBootstrap` only for environment prerequisites such as roles or extensions. Use typed seed helpers for application data; prefer ORM creates so schema changes expose missing required fields.
6. Use `parityZmodel` after migration replay when model-owned schema drift must fail setup. Parity is read-only and does not cover migration-owned objects or unsupported catalog features.
7. Open a separate test database for each isolated scope and always close it. Close the suite after tests finish. On PGlite, use `snapshot: true` for expensive common setup; the suite creates independent clones from an in-memory template. Never share one PGlite instance across concurrent tests.
8. For native PostgreSQL RLS tests, create test roles and use a non-bypass role. ZenStack policies are enforced by the application client and are not equivalent to native RLS.

## MySQL specifics

Use real MySQL. Supply a fresh selected test database with `databaseName`; the harness checks the selected database and its visible catalog before bootstrap. The provisioning account must be able to see all objects in that database. The migration ledger stays in that database. MySQL DDL may commit implicitly, so discard an owned target after failed setup. See the [`mysql-memory-server` package](https://www.npmjs.com/package/mysql-memory-server) for a server that downloads and runs a real MySQL binary.

`mysql-memory-server` is an optional consumer-side fixture for real MySQL. It may download a MySQL binary on first use. The provisioner must release the pool before stopping its owned server. On preflight rejection the harness releases the pool but does not call `disposeTarget()`. Track and dispose only resources the provisioner created. A caller-managed server or container is also valid; provision and dispose a dedicated database and use test-scoped credentials. Zenlev does not provision production infrastructure.

## Mock workflow

1. Create a mock from the application's generated schema.
2. Script only the specific model operation the application decision needs.
3. Use `forArgs` to witness the type of a selection-specific result. It does not match runtime arguments.
4. Reset the mock between tests. Unconfigured operations should remain loud failures.
5. Do not use mocked responses to claim database, query, policy, migration, or transaction behavior.

Callback transaction stubs provide no atomicity or rollback. Do not treat them as database tests.

## Isolation and proof

Prefer fresh databases. Use `database.withRollback(callback)` only when code uses its scoped transaction client and does not start conflicting top-level transactions. Use `database.reset({ tables: [{ schema, name }] })` only for PostgreSQL, with explicit test-owned tables; it protects Zenlev ledger tables, uses `RESTRICT`, rejects unlisted foreign-key dependents, and atomically reruns the application seed. It requires serial tests and never cascades. MySQL DDL may commit implicitly; use fresh targets for DDL.

PGlite and in-memory SQLite each use one connection per database. Inside a transaction callback, use only its scoped client and scoped `$qb`, including in application helpers. Awaiting a root-client, root Kysely, or `$qbRaw` query there deadlocks on the transaction's connection. Use a separate database when the test needs an independent connection.

For each database test, assert the resulting state and the denial path where applicable. Keep native server and process tests bounded, and close every client, pool, and owned target in teardown. Use fixed time and deferred gates in unit tests; do not add real sleeps to make simulated behavior pass.

Link: [Zenlev testing guide](https://mwillbanks.github.io/zenstack-zenlev/docs/guides/testing).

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

Test old readers, compatible dual writers, parity, new readers, and rollback before retiring a field. Exercise a replacement backfill both with and without the archived version's effects.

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
6. Use `parityZmodel` after migration replay when model-owned schema drift must fail setup. Parity is read-only and does not cover migration-owned objects or unsupported catalog features. PostgreSQL `CHECK`, `EXCLUDE`, and deferrable constraints become `UNSUPPORTED_SCHEMA` warnings, not failures; list intended ones by name in `parityAcceptedConstraints`.
7. Open a separate test database for each isolated scope and always close it. Close the suite after tests finish. On PGlite, use `snapshot: true` for expensive common setup; the suite creates independent clones from an in-memory template. Never share one PGlite instance across concurrent tests. PGlite is a single session, so it cannot test advisory locks held by another connection, lock waits, `LISTEN`/`NOTIFY`, or concurrent-transaction isolation; put those tests in a native PostgreSQL container cohort with two connections. On PGlite, cast an array parameter to an array type (e.g. `$1::text[]`) only when SQL-array semantics are required; arrays inferred as `text` lose array-literal formatting. A JS array may instead represent a single JSON value — bind it with `::jsonb` and preserve the current pass-through.
8. For native PostgreSQL RLS tests, create test roles and use a non-bypass role. ZenStack policies are enforced by the application client and are not equivalent to native RLS.

## MySQL specifics

Use real MySQL with a fresh selected database (`databaseName`) and a provisioning account that can see all of its objects. Discard an owned target after failed setup instead of assuming rollback removed DDL. Use [`mysql-memory-server`](https://www.npmjs.com/package/mysql-memory-server) or a caller-managed server/container, but only with a dedicated database and test-scoped credentials.

Release the pool before stopping an owned server, and dispose only resources the provisioner created. See the [testing guide](https://mwillbanks.github.io/zenstack-zenlev/docs/guides/testing) for provisioner lifecycle details.

## Mock workflow

1. Create a mock from the application's generated schema.
2. Script only the specific model operation the application decision needs.
3. Use `forArgs` to witness the type of a selection-specific result. It does not match runtime arguments.
4. Reset the mock between tests. Unconfigured operations should remain loud failures.
5. Do not use mocked responses to claim database, query, policy, migration, or transaction behavior.

Callback transaction stubs provide no atomicity or rollback. Call `mock.enableTransaction()` before using `$transaction` callback stubs, and read recorded history with `mock.calls(delegate, operation)`. Do not treat them as database tests.

## Isolation and proof

Prefer fresh databases. Use `database.withRollback(callback)` only when code uses its scoped transaction client and does not start conflicting top-level transactions. Use `database.reset({ tables: [{ schema, name }] })` only for PostgreSQL (including PGlite), in serial tests, with explicit test-owned tables. Use fresh MySQL targets for DDL. See the [testing guide](https://mwillbanks.github.io/zenstack-zenlev/docs/guides/testing) for scoped-client and reset semantics.

Inside a transaction callback, use only the scoped client and its scoped `$qb`, including in application helpers. Use a separate database when the test needs an independent connection.

For each database test, assert the resulting state and the denial path where applicable. Keep native server and process tests bounded, and close every client, pool, and owned target in teardown. Use fixed time and deferred gates in unit tests; do not add real sleeps to make simulated behavior pass.

Link: [Zenlev testing guide](https://mwillbanks.github.io/zenstack-zenlev/docs/guides/testing).

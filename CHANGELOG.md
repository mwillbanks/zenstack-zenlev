# Changelog

All notable changes to Zenlev are documented here.

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0) and uses semantic versioning.

## [Unreleased]

## [0.8.0] - 2026-12-30

### Added

- Opt into `migration-safety` to catch unsafe migration operations before deployment. Configure individual risks as warnings or write-blocking errors and review coverage gaps when evidence is incomplete.

## [0.7.0] - 2026-12-21

### Changed

- Run migrations in production without lint, terminal, ZModel, or telemetry packages. `oxc-parser`, `@zenstackhq/language`, `@mwillbanks/tuil`, `@mwillbanks/tuil-cell`, and the `@opentelemetry/*` packages are now optional peers that load on first use. Package managers no longer install them for you: add `oxc-parser` to lint migrations or application source or to use `lintPlugin()`, `@zenstackhq/language` to read a ZModel schema, and the OpenTelemetry packages to enable telemetry. A feature whose package is missing stops with an error that names it. A missing SQL parser is still a coverage warning. Terminal output is plain text without Tuil.
- Update `typebox` to 1.4.10. The optional `oxc-parser` peer is `^0.163.0` and `@opentelemetry/exporter-trace-otlp-http` is `^0.303.0`.

### Fixed

- Bundle or compile an application that does not install every optional package. A missing optional package, such as a SQL parser for another dialect, no longer fails the build.
- `createKyselyAdapter` accepts an untyped `Kysely` instance with Kysely 0.29.10.

## [0.6.0] - 2026-12-18

### Added

- Build database conventions and staged migration plans in the browser. Generate and check the conventions handbook and lint policy from the same versioned manifest in CI.
- Test bootstrap parity (`parityZmodel`) passes PostgreSQL `CHECK`, `EXCLUDE`, and deferrable constraints that ZModel cannot express and reports each one as an `UNSUPPORTED_SCHEMA` warning naming the constraint. List accepted names in `parityAcceptedConstraints` to silence them. Parity still fails when modelled attributes such as foreign key targets, actions, columns, or unique columns differ. `db push` still blocks these tables.
- Reset an ephemeral database with `zenlev.db.reset()` or `zenlev db reset`: drops the schemas (PostgreSQL) or tables the ZModel declares plus the migration store, so `migrate apply` runs as on a first deploy. Recreated PostgreSQL schemas keep their owner and schema-level grants. It refuses unless the caller passes `confirm: true` or `--force` and the environment sets `environments.<env>.allowReset: true`, supports `dryRun`, and runs through the command lifecycle so plugins can veto it.
- `readLedger(db, { namespace, store })` reads applied migration ids, hashes, statuses, and timestamps from an existing ZenStack client or Kysely adapter without project config. It returns an empty list before the ledger exists and never creates ledger tables.

### Changed

- Update the `typebox` runtime dependency to 1.4.9, and test against ZenStack 3.10.5 and `mysql2` 3.26.6. The ZenStack peer range stays `^3.10.0`, so consumers need no upgrade.
- Document that PGlite is a single session and cannot test two-session behavior such as advisory locks, with a native PostgreSQL container example that asserts a lock conflict from a second connection.
- `migrate reshape` accepts several IDs (`--id a,b`) or a dependency range (`--from` and its descendants, `--to` and its ancestors, like `migrate apply`) and accepts each changed observed local hash under one lock and one transaction, so replacing a baseline and its applied dependents no longer passes through states that fail integrity checks. Any failure accepts nothing. Single-ID reshape is unchanged.

### Fixed

- `migrate create --from-schema` and `db push` emit `@default(dbgenerated("..."))` expressions verbatim as the column default for the schema's provider, such as `DEFAULT gen_random_uuid()` on PostgreSQL. MySQL and SQLite expressions are parenthesized as those databases require. Empty expressions, and expressions with a `;`, a comment, a top-level comma, or unbalanced parentheses or quotes outside a string literal, still require a manual migration because they would change the column definition.
- Schema-mode test bootstrap creates tables with `dbgenerated("...")` column defaults, so models using database defaults such as `gen_random_uuid()` can bootstrap test databases from the ZModel.
- Resolve application database values through typed helper parameters, function types, utility, union, and intersection types, type aliases and interfaces in any scope, inherited interface members, generic constraints, workspace package re-exports, `Reflect.get`, and typed map lookups. Database values passed to helpers in linted files, or to exports declared in the new `lint.trustedSinks` option with a reason, are covered; unused trusted sinks count as warnings. Executed query rows, Kysely node factories, and keyed collections no longer produce false coverage gaps, tagged SQL template execution reports `no-raw`, and raw client access on an unresolvable type is reported as a coverage gap instead of passing silently.
- Application query rules no longer report read-only access to schema-qualified `pg_catalog` and `information_schema` tables through an inline `$qbRaw.selectFrom` chain, a Kysely `sql` template, or `$queryRaw`. `$qb` rewrites unmodelled catalog tables to the default schema, so these reads need the low-level path; writes, locks, fragments, and mixed application tables are still reported.
- `naming/constraint` derives the PostgreSQL default `<table>_pkey` name for an unnamed primary key, uses it for `{name}` templates, and reports a coverage gap when a relation in the same schema (unqualified names resolve to `public`) already held that name when the key was created.
- Lint Kysely and SQL migrations as table deltas: `alterTable` renames, constraint drops, column type, nullability and default changes, and PostgreSQL row-level security alterations no longer read as new tables; type aliases and SQL default expressions compare as one value; column and key rules resolve partial alterations from the latest known column state; and builder identifiers count as quoted only when their spelling requires it.

## [0.5.1] - 2026-12-11

### Fixed

- Keep ZModel and application lint fingerprints stable when unrelated declarations or queries change. Existing exact exceptions can still match their original source.
- Analyze supported PostgreSQL constraint-only ALTER statements as changes to existing tables. Reuse index evidence and keep missing catalog facts separate from proven violations.

## [0.5.0] - 2026-12-11

### Added

- Add typed ZenStack mocks and isolated SQLite, PGlite, PostgreSQL, and MySQL test suites that bootstrap from ZModel or replay Zenlev migrations. Check native database catalogs before taking ownership of disposable targets.
- Ship the multi-tenancy Agent Skill through TanStack Intent. It covers the better-auth adapter, RLS-backed tenant isolation with scoped clients, access-control policies, and an RLS configuration checker.
- Implement Dynamic Models allowing standalone and delegated runtime models through Zenlev's programmatic migration engine.

### Fixed

- Validate configuration values (store location and names, client and adapter shapes, lint and namespace fields) when settings are normalized instead of failing later inside migration execution.
- Compare MySQL column and enum identities case-insensitively during schema parity checks, matching MySQL's column-name semantics, and report duplicate physical tables on the existing-schema side.
- Harden test-suite shutdown and table reset: backend cleanup failures are preserved for both the opener and `suite.close()`, reset snapshots its table list synchronously and re-checks table identity under a lock before truncating.
- Analyze Kysely `createIndex().where()` and `.nullsNotDistinct()` builder chains as lint evidence instead of reporting them as unsupported. Partial indexes now carry `partial: true` so they stay visible to naming checks without satisfying foreign-key index coverage, and a dynamic predicate keeps the index node with a narrowed gap.
- Analyze Kysely `createIndex().using()` and expression index columns as lint evidence: a non-B-tree `using()` records `indexType` and `partial: true`, and an expression column keeps the index node with only its named columns, `partial: true`, and `columnsKnown: false` so naming checks gap instead of inventing a name from incomplete columns. Neither shape can satisfy foreign-key index coverage; the same evidence is recorded for indexes read from SQL and live catalogs.
- Support PostgreSQL partial and `NULLS NOT DISTINCT` unique indexes in schema diffs: live catalogs read them, ZModels declare them with the `@@nullsNotDistinct()` and `@@indexWhere(predicate: ...)` custom attributes placed after `@@index`/`@@unique`, and generated migrations emit the matching builder modifiers.

## [0.4.3] - 2026-12-07

### Changed

- Use OpenTelemetry OTLP/HTTP trace exporter 0.302.x when enabling HTTP trace export.

### Fixed

- Generate the versioned changelog and website release notes in the Release Please commit so the release pull request needs no manual version edits.
- Recognize foreign key coverage from leading plain columns in PostgreSQL B-tree expression indexes. Exclude expression keys and included columns from coverage.
- Match the named opposite of each ZModel relation. A one-to-many no longer reports an implicit join table when the same models share another relation.
- Report a rule ID and exception fingerprint for every coverage gap, including gaps without a source location or object identity. An exact exception removes the gap from the warning budget; unmatched gaps and stale exceptions still count.
- Skip native row-level security checks on ZModel-only evidence. Keep checks backed by SQL migrations or the live catalog, including during schema writes.
- Analyze PostgreSQL array column types in Kysely schema builders, including qualified custom types in static `sql` fragments. Type assertions do not make unsupported Kysely strings executable.
- Read `schema.createSchema()`, including `ifNotExists()`, as schema evidence.

## [0.4.0] - 2026-11-26

### Added

- Check selected application TypeScript and JavaScript for allowed query styles, direct Kysely access, raw SQL, and optional schema changes. Keep migrations exempt from application policy.

### Fixed

- Package versioned agent skills without requiring a separate source review record.

## [0.3.0] - 2026-11-24

### Added

- Ship a TanStack Intent skill for multi-tenancy with better-auth: schema and adapter setup, RLS-backed tenant isolation, access-control policy wiring, scoped clients, and RLS lint checks.
- Ship offline and live database linting with recommended ZModel mapping and primary-key rules, configurable conventions, and lint rule plugins.
- Add `lintPlugin()` and a final-plan write hook that can reject migration apply and schema push before user SQL executes.
- Document lint adoption, catalog capabilities, rule configuration, custom plugins, and reviewed exceptions.
- Ship the database linting skill and publish an individual configuration and example page for every built-in rule.

### Changed

- Represent supported Kysely migration builders and generated schema push statements as structured lint evidence before SQL rendering.
- Use Oxc to inspect TypeScript migrations and TypeBox to validate JSON Schema rule options.
- Let consumers select compatible ZenStack and OpenTelemetry peers. Tuil declares the React requirement. Install the optional parser peer for each dialect that needs SQL analysis.

### Fixed

- Preserve constraint, index, and policy identities when checking planned changes against the database catalog.
- Track foreign-key index coverage after index drops in offline lint and write plans.
- Report class, member, and legacy parameter decorators that can run during migration import.
- Warn about opaque migration imports and check SQL executed while computing import arguments.
- Report gaps in column, constraint, and routine metadata without treating unknown values as policy violations.
- Preserve schema definitions and object dependencies when diffing SQLite, PostgreSQL, and MySQL catalogs.
- Respect MySQL namespace case modes and preserve integer default precision during schema comparison.

## [0.2.0] - 2026-11-23

### Added

- Ship six versioned Agent Skills through TanStack Intent. They cover setup, migration authoring, deployment planning, schema diffs, recovery, and plugins.
- Bundle an offline inspector that summarizes selected migrations, blockers, and warnings from a saved JSON plan.
- Publish an Agent Skills guide, documentation sitemap, `robots.txt`, and `llms.txt`.
- Add GitHub forms for bug reports, feature requests, documentation improvements, and support questions.

### Changed

- Expand installation and contributor guidance. Document when schema scaffolding writes to the ledger and how to verify exact recovery identities.
- Upgrade to OpenTelemetry JavaScript SDK 3 and preserve environment-selected sampling and span limits. The declared Node.js minimum is 22.15.

### Fixed

- Publish the qualified npm tarball through GitHub Actions and support publication recovery from an existing release tag.

## [0.1.0] - 2026-11-23

### Added

- Apply TypeScript migrations with ZenStack V3 clients or a standalone Kysely adapter.
- Plan migration dependencies across deployment stages with namespaces, explicit dependency edges, and superseding migrations.
- Generate cascade and compensation rollbacks and recover reconciled migration attempts.
- Preview and apply schema changes for SQLite, PostgreSQL, and MySQL.
- Squash reviewed migration history into a baseline for existing and fresh environments.
- Run either `zenlev` or `zenstack-zenlev` and request structured JSON for automation.

# Changelog

All notable changes to Zenlev are documented here.

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0) and uses semantic versioning.

## [Unreleased]

### Added

- Ship the multi-tenancy Agent Skill through TanStack Intent. It covers the better-auth adapter, RLS-backed tenant isolation with scoped clients, access-control policies, and an RLS configuration checker.
- Implement Dynamic Models allowing standalone and delegated runtime models through Zenlev's programmatic migration engine.
- Register optional standalone and delegated runtime models through Zenlev's programmatic migration engine.
- Verify dynamic migration revisions and active database tables with the read-only `dynamicModels.verify()` API.
- Set `dynamicModels.relationTargets: '*'` to allow relations to any supported static ZenStack model without listing model names.
- Publish dynamic definitions through fluent builders or JSON. Reconcile saved definitions with `dynamicModels.sync()`, or explicitly repair missing tables with `dynamicModels.push()`; repairs apply migrations, report empty replacements, and then reconcile saved work.
- Keep other tenants' dynamic definitions out of scoped ZenStack queries, including base and inverse relation queries. Block static schema diffs from dropping tables that managed dynamic tables reference.
- Require a fresh preview before applying a PostgreSQL retention plan with no recorded archive schema. Keep the dynamic migration namespace reserved during rollback.
- Require MySQL `LOCK TABLES` for retained copies and delegate deletion. Show retained-column changes as one alteration and recheck delegate references before deletion. Audit manual completion of interrupted retention without rewriting archives.
- Require MySQL `PROCESS` for delegate deletion and missing-table repair to detect foreign keys hidden by table-level permissions.
- Refuse to replay an interrupted MySQL deletion while its target table, column, or rows still exist. Reconcile the target before retrying.
- Use configured lint rules for new dynamic database names. Preserve names already saved, staged, or applied when rules change.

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

<p align="center">
  <img src="https://raw.githubusercontent.com/mwillbanks/zenstack-zenlev/main/logo.svg" alt="Zenlev migration graph logo" width="164" />
</p>

<h1 align="center">Zenlev</h1>

<p align="center">Database engineering for ZenStack V3 · Linting and migrations for standalone Kysely.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@mwillbanks/zenstack-zenlev"><img src="https://img.shields.io/npm/v/@mwillbanks/zenstack-zenlev" alt="npm version" /></a>
  <a href="https://github.com/mwillbanks/zenstack-zenlev/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/mwillbanks/zenstack-zenlev/ci.yml?branch=main" alt="main build status" /></a>
  <a href="https://github.com/mwillbanks/zenstack-zenlev/pulls?q=is%3Apr+is%3Aopen+label%3Adependencies"><img src="https://img.shields.io/github/issues-pr-raw/mwillbanks/zenstack-zenlev/dependencies?label=dependency%20updates" alt="Open dependency update pull requests" /></a>
  <a href="https://app.codecov.io/gh/mwillbanks/zenstack-zenlev"><img src="https://img.shields.io/codecov/c/github/mwillbanks/zenstack-zenlev/main" alt="Measured main line coverage" /></a>
</p>

## What is Zenlev?

Zenlev is a Bun-native database engineering toolkit for **ZenStack V3**. Use **standalone Kysely** for database linting and migrations. Adopt linting or testing without replacing your current migration runner.

## Quick start

Use Bun 1.4.4 or later. Zenlev supports ZenStack ORM 3.10 or later within major version 3 and Kysely 0.29.

```sh
bun add -d @mwillbanks/zenstack-zenlev
bun run zenlev --help
```

[Getting started](https://mwillbanks.github.io/zenstack-zenlev/docs/guides/quick-start) covers installation and project setup. Use a regular dependency instead of `-d` when Zenlev runs in production.

Applying migrations needs only Zenlev and Kysely. Lint, ZModel schemas, telemetry, and styled terminal output use [optional packages](https://mwillbanks.github.io/zenstack-zenlev/docs/guides/quick-start#optional-packages) that you install when you need them.

### Linting

Check configured rules offline. Fail CI on warnings as well as errors.

```sh
bun run zenlev lint --max-warnings 0
```

[Check application queries for raw SQL →](https://mwillbanks.github.io/zenstack-zenlev/docs/quick-start/linting)

Add `presets: ['recommended', 'migration-safety']` under `lint` to [check migration operations](https://mwillbanks.github.io/zenstack-zenlev/docs/guides/linting#migration-safety) without replacing recommended checks.

### Testing

Use your generated ZenStack schema to simulate a missing user without a database.

```ts
import { createZenStackMock } from '@mwillbanks/zenstack-zenlev/testing'

const mock = createZenStackMock({ schema })
mock
  .when('user', 'findUnique')
  .forArgs({ where: { id: 'user-1' } })
  .returns(null)
```

[Write and run a typed mock test →](https://mwillbanks.github.io/zenstack-zenlev/docs/quick-start/testing)

### Migrations

Preview a release window against your configured database without running migration handlers.

```sh
bun run zenlev migrate apply --namespace predeploy --plan-only
```

[Create and preview a TypeScript migration →](https://mwillbanks.github.io/zenstack-zenlev/docs/quick-start/migrations)

### Agent Skills

With TanStack Intent installed and the setup skill allowed, load guidance from your installed version.

```sh
bun run intent load '@mwillbanks/zenstack-zenlev#zenlev-setup'
```

[Install Intent and allow your first skill →](https://mwillbanks.github.io/zenstack-zenlev/docs/quick-start/agent-skills)

### Dynamic tables

Register a runtime model through an authorized operator. Saving the definition does not apply the table change.

```ts
await admin
  .create({ kind: 'standalone', name: 'Ticket', owner: 'workspace-a' })
  .addField('subject', { type: 'String' })
  .save()
```

[Register, sync and verify a dynamic table →](https://mwillbanks.github.io/zenstack-zenlev/docs/quick-start/dynamic-tables)

## More resources

[Database conventions builder](https://mwillbanks.github.io/zenstack-zenlev/tools/conventions) · [Namespace planner](https://mwillbanks.github.io/zenstack-zenlev/tools/namespaces) · [SQL parser setup](https://mwillbanks.github.io/zenstack-zenlev/docs/guides/linting#install-a-parser-for-sql-text-and-sqlite-catalogs) · [Plugins and telemetry](https://mwillbanks.github.io/zenstack-zenlev/docs/reference/plugins-telemetry)

## Moving from Prisma Migrate

Verify that the existing database matches your expected schema and stop the old migration runner. Preserve the Prisma ledger and start a separate Zenlev ledger for new changes. Establish a reviewed baseline when fresh databases need to bootstrap the existing schema. [Adoption guide](https://mwillbanks.github.io/zenstack-zenlev/docs/guides/adoption)

## Documentation and contributing

- [Documentation](https://mwillbanks.github.io/zenstack-zenlev/docs)
- [CLI reference](https://mwillbanks.github.io/zenstack-zenlev/docs/reference/commands)
- [TypeScript API reference](https://mwillbanks.github.io/zenstack-zenlev/docs/reference/api)
- [Changelog](https://github.com/mwillbanks/zenstack-zenlev/blob/main/CHANGELOG.md)
- [Contributing](https://github.com/mwillbanks/zenstack-zenlev/blob/main/CONTRIBUTING.md)
- [Security](https://github.com/mwillbanks/zenstack-zenlev/blob/main/SECURITY.md)

Released under the [MIT license](https://github.com/mwillbanks/zenstack-zenlev/blob/main/LICENSE).

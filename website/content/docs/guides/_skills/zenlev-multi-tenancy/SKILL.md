---
name: zenlev-multi-tenancy
description: >-
  Use this skill whenever the user is building, reviewing, or hardening a
  multi-tenant (organization/tenant-scoped) app with ZenStack V3 and better-auth —
  even if they never say "multi-tenancy", "RLS", or "organizations". Covers the
  better-auth ZenStack adapter and schema setup (custom table/column names,
  additional fields, plugin tables), PolicyPlugin + $setAuth, PostgreSQL RLS-backed
  tenant isolation with a SET LOCAL plugin, with* scoped-client HOFs, access-control
  policies (write, query, post-update, field-level), and RLS lint checks.
license: MIT
compatibility: Requires Bun, ZenStack V3, and an installed Zenlev package.
metadata:
  type: core
  library: '@mwillbanks/zenstack-zenlev'
---

# Multi-tenancy with better-auth and ZenStack

Multi-tenancy here means tenant/organization isolation. Access Policies are the
primary check; RLS is the safety net for databases that support it. Never create
database roles, connections, or transaction managers to fake isolation — one core
client, one pool, and the configured auth sets the scope.

## The shape of the solution

```ts
const core = createClient(/* schema */)

let policy

export function withPolicy() {
  if (policy) return policy
  // `dangerouslyAllowRawSql` is required for the SET LOCAL setter in the RLS plugin
  // (references/rls-and-fallback.md). It applies to EVERY query on the policy client —
  // not just the RLS plugin's trusted setter — so raw SQL must never run through
  // `policy` outside `$withRLSScope`. Keep raw SQL restricted to that trusted path.
  policy = core.$use(new PolicyPlugin({ dangerouslyAllowRawSql: true })).$use(withRLSPlugin()) // see references/rls-and-fallback.md
  return policy
}
```

- The core client is created once, in a singleton, and is the only connection owner.
- The policy client is derived from the core client and kept in the singleton.
- The auth-scoped client is built per request from the session
  (`policy.$setAuth(userContext)`) and is never cached — caching one in the
  singleton binds one user's or organization's context to every request.
- Other `with*` scoped clients are derived from the core client when needed.
- Every scoped client runs through the same pool and the same ZenStack client.

## The workflow

1. **Configure better-auth** — load [references/better-auth-setup.md](references/better-auth-setup.md):
   the ZenStack adapter, custom table/column names, additional fields, and the Organization plugin.
   Run the CLI for the database schema, then push the ZModel changes through Zenlev.
2. **Enable the policy plugin** — load [references/policies.md](references/policies.md):
   declare the `auth()` type in ZModel, then `@@deny` the tenant boundary and `@@allow` owner/admin access. Add post-update and field-level rules where needed.
3. **Add RLS for PostgreSQL** — load [references/rls-and-fallback.md](references/rls-and-fallback.md):
   write tenant/user-level RLS policies with admin/platform bypass, then wrap the ORM in the SET LOCAL plugin — `set_config(..., true)` inside a transaction, never per-tenant roles or connections.
4. **Fallback for non-RLS databases** — the `with*` scoped-client HOF pattern in that same reference.
5. **Lint the schema** — load [references/lint-and-verify.md](references/lint-and-verify.md):
   enable the `zenlev/postgres/rls` rule with the required options, and verify with the bundled script.
6. **Verify** — same reference: preview, lint, and exercise the scoped client against a disposable database.

## Available scripts

- `scripts/check-rls.ts` — validates the `zenlev/postgres/rls` lint configuration.
  Usage: `bun scripts/check-rls.ts [CONFIG_JSON|-]`. Exit 0 = ok, 1 = gaps, 2 = invalid input.
  Input is JSON: either the full lint config (`{ "lint": { "rules": { "zenlev/postgres/rls": ["error", { ... }] } } }`)
  or just the rule options object (`{ "enabled": true, "force": true, ... }`).
  Use `-` or no argument to read from stdin: `cat config.json | bun scripts/check-rls.ts -`.

## Gotchas

- Raw SQL (`$queryRaw`, `$executeRaw`, the `sql` tag) bypasses access control entirely —
  never use it for tenant data. With `dangerouslyAllowRawSql: true` on the policy
  client, raw SQL is reachable on every query through that client, not just inside
  `$withRLSScope` — do not use it outside the trusted scope setter.
- RLS is for tenant/organization isolation, not for every user boundary. Keep Access
  Policies as the enforcement layer.
- Admins and platform/management tenants bypass RLS by design; do not let platform
  contexts read tenant data by accident.
- Don't hand-edit generated better-auth schema files — regenerate them.

## Verify

- `bun run zenlev migrate apply --plan-only --json` — confirm the plan.
- `bun run zenlev lint --max-warnings 0` — confirm the RLS rules pass.
- Run `bun scripts/check-rls.ts <config.json>` (or `cat config.json | bun scripts/check-rls.ts -`) — confirm the lint config.
- Build the auth-scoped client per request and confirm cross-organization reads are filtered and writes are denied.
- Exercise the scoped client against a disposable database: cross-org reads filtered,
  writes denied, `SET LOCAL` scoped to the transaction, admin bypass works.

- [better-auth + ZenStack integration](https://zenstack.dev/docs/recipe/auth-integration/better-auth)
- [Access control](https://zenstack.dev/docs/orm/access-control)
- [better-auth database concepts](https://better-auth.com/docs/beta/concepts/database)
- [ZenStack plugins](https://zenstack.dev/docs/orm/plugins)
- [Database linting](https://mwillbanks.github.io/zenstack-zenlev/docs/guides/linting)

# RLS-backed isolation and the scoped-HOF fallback

RLS is the tenant/organization safety net; Access Policies are the primary check.
RLS is meant for tenant/organization isolation — do not push everything into RLS.

## Banned patterns (do not do these)

- Creating database roles or connections per tenant.
- Connecting/disconnecting or re-authenticating per tenant.
- Writing transaction managers, dialect modifiers, or save-point helpers to fake
  isolation — Access Policies plus RLS already define the boundary.
- Putting tenant filters in every call site — one scoped client or one plugin does it.

## RLS plugin (PostgreSQL)

Write RLS policies in SQL on tenant tables. Tenant level:

```sql
CREATE POLICY tenant_isolation ON "Todo"
  USING (organization_id::text = current_setting('app.organization_id'))
  WITH CHECK (organization_id::text = current_setting('app.organization_id'));
```

User level (where applicable):

```sql
CREATE POLICY user_isolation ON "Todo"
  USING (user_id::text = current_setting('app.user_id'));
```

Admins and platform/management tenants bypass RLS — e.g. a role or setting that makes
the policy evaluate true for platform contexts. Do not ship a policy that lets
platform contexts read tenant data by accident.

The plugin wraps ORM work in a transaction and issues `SET LOCAL` from the configured
auth, so scope never leaks past the transaction:

```ts
import { definePlugin } from '@zenstackhq/orm'

export function withRLSPlugin() {
  return definePlugin({
    id: 'rls',
    client: {
      $withRLSScope: async function (scope, work) {
        return this.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.organization_id', ${scope.organizationId}, true)`
          await tx.$executeRaw`SELECT set_config('app.user_id', ${scope.userId}, true)`
          return work(tx)
        })
      },
    },
  })
}
```

`set_config(..., true)` sets the variable for the current transaction, which gives
`SET LOCAL` semantics. Route all tenant data access through this scope. The plugin is
derived from the core client — same pool, same API.

## Non-RLS fallback: scoped HOFs

For databases without RLS (or background processes that cannot carry auth), wrap the
core client in a `with*` HOF that isolates the context without `$setAuth`:

```ts
export function withOrganization(core, organizationId, work) {
  const scoped = core.$use(withOrganizationScope(organizationId))
  return scoped.$transaction((tx) => work(tx))
}
```

The scoped client is derived from the core client — it never opens a second
connection. `withOrganization`/`withTenant`/`withUser` exist for background/batch work
where `$setAuth` would be inappropriate.

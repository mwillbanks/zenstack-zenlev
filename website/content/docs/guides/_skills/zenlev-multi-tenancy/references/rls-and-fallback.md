# RLS-backed isolation and the scoped-HOF fallback

RLS is the tenant/organization safety net; Access Policies are the primary check.
RLS is meant for tenant/organization isolation — do not push everything into RLS.

## Banned patterns (do not do these)

- Creating database roles or connections per tenant.
- Connecting/disconnecting or re-authenticating per tenant.
- Writing transaction managers, dialect modifiers, or save-point helpers to fake
  isolation — Access Policies plus RLS already define the boundary.
- Putting tenant filters in every call site — one scoped client or one plugin does it.

## RLS policies (PostgreSQL)

Enable and force RLS before the policies — without it the table owner bypasses the
policies and the isolation never applies:

```sql
ALTER TABLE "Todo" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Todo" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "Todo"
  USING (organization_id::text = current_setting('app.organization_id'))
  WITH CHECK (organization_id::text = current_setting('app.organization_id'));
```

User-level restriction must be inside the tenant boundary — PostgreSQL ORs
permissive policies, so a standalone `user_id` predicate would OR-leak across
tenants:

```sql
CREATE POLICY user_isolation ON "Todo"
  USING (
    organization_id::text = current_setting('app.organization_id')
    AND user_id::text = current_setting('app.user_id')
  )
  WITH CHECK (
    organization_id::text = current_setting('app.organization_id')
    AND user_id::text = current_setting('app.user_id')
  );
```

Admins and platform/management tenants bypass RLS by design — give the policy an
explicit platform branch keyed on its own setting, never a blanket bypass:

```sql
CREATE POLICY tenant_isolation ON "Todo"
  USING (
    organization_id::text = current_setting('app.organization_id')
    OR current_setting('app.platform', true) = 'true'
  )
  WITH CHECK (
    organization_id::text = current_setting('app.organization_id')
    OR current_setting('app.platform', true) = 'true'
  );
```

Use `current_setting('app.platform', true)` with the second argument so an unset
setting reads as NULL instead of throwing. Do not ship a policy that lets platform
contexts read tenant data by accident — platform bypass should be explicit and
rare.

## RLS plugin

The plugin wraps ORM work in a transaction and issues `SET LOCAL` from the configured
auth, so scope never leaks past the transaction. The `set_config(..., true)` call
sets the variable for the current transaction, which gives `SET LOCAL` semantics.
Raw SQL here is the trusted scope setter only — it needs the `PolicyPlugin` option
`dangerouslyAllowRawSql: true` configured explicitly, and nothing else should use raw
SQL against tenant data:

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
          if (scope.platform) await tx.$executeRaw`SELECT set_config('app.platform', 'true', true)`
          return work(tx)
        })
      },
    },
  })
}
```

Route all tenant data access through this scope with a request wrapper:

```ts
export async function withTenantRequest(scope, work) {
  const policy = withPolicy() // core + PolicyPlugin + RLS plugin, kept in the singleton
  const userDb = policy.$setAuth({
    userId: scope.userId,
    organizationId: scope.organizationId,
    organizationRole: scope.organizationRole,
  })
  return userDb.$withRLSScope(
    { organizationId: scope.organizationId, userId: scope.userId, platform: scope.platform },
    work,
  )
}
```

Note the auth-scoped client is built per request from the session — it is never
cached in the singleton.

## Non-RLS fallback: scoped HOFs

For databases without RLS (or background processes that cannot carry auth), wrap the
core client in a `with*` HOF that isolates the context without `$setAuth`:

```ts
import { definePlugin } from '@zenstackhq/orm'

export function withOrganizationScope(organizationId) {
  return definePlugin({
    id: 'organization-scope',
    onQuery: async ({ model, operation, args, proceed }) => {
      const next = { ...args }
      const a = next as Record<string, any>
      if (operation === 'create') {
        // Force the tenant column onto the created row.
        a.data = { ...a.data, organizationId }
      } else if (operation === 'findUnique' || operation === 'findUniqueOrThrow') {
        // Unique lookups keep their caller-supplied filter — forcing a non-unique
        // tenant field into the where clause is not valid, so they pass through.
        return proceed(a)
      } else {
        // Reads and bulk mutations force the tenant filter into the where clause.
        a.where = { ...(a.where ?? {}), organizationId }
      }
      return proceed(a)
    },
  })
}

export function withOrganization(core, organizationId, work) {
  const scoped = core.$use(withOrganizationScope(organizationId))
  return scoped.$transaction((tx) => work(tx))
}
```

The scoped client is derived from the core client — it never opens a second
connection. `withOrganization`/`withTenant`/`withUser` exist for background/batch work
where `$setAuth` would be inappropriate.

Limits of the minimal implementation: it forces the filter on ORM reads and bulk
mutations (`findMany`, `findFirst`, `updateMany`, `deleteMany`, `count`, `create`).
It passes unique lookups through, and does not constrain raw SQL or `$qb`-level
queries — those still need explicit filters or the RLS path.

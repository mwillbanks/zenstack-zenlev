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
policies and the isolation never applies. Every policy targets `app_user` so the
roles match the `allowedRoles: ["app_user"]` lint rule — do not omit `TO` or add
other roles:

```sql
ALTER TABLE "Todo" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Todo" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "Todo" TO app_user
  USING (
    organization_id::text = current_setting('app.organization_id')
    AND user_id::text = current_setting('app.user_id')
  )
  WITH CHECK (
    organization_id::text = current_setting('app.organization_id')
    AND user_id::text = current_setting('app.user_id')
  );
```

The tenant and user predicates live in ONE policy. PostgreSQL ORs permissive policies,
so a separate tenant-only policy would admit every row in the organization — even
rows for other users.

Admins and platform/management tenants bypass RLS by design — extend the policy with
an explicit platform branch keyed on its own setting, never a blanket bypass:

```sql
ALTER POLICY tenant_isolation ON "Todo" TO app_user
  USING (
    (organization_id::text = current_setting('app.organization_id')
      AND user_id::text = current_setting('app.user_id'))
    OR current_setting('app.platform', true) = 'true'
  )
  WITH CHECK (
    (organization_id::text = current_setting('app.organization_id')
      AND user_id::text = current_setting('app.user_id'))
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
core client in a `with*` HOF that isolates the context without `$setAuth`.

The scoped HOF is only meaningful for tenant-bearing models: pass the list of tenant
model names (the models with an `organizationId` column). Models without the column
are not scoped — plain writes pass through, but relation includes or selects on them
are rejected, so a scope-A query such as `organization.findMany({ include: { todos: true } })`
cannot return organization B and its todos.

```ts
import { definePlugin } from '@zenstackhq/orm'

const NESTED_WRITE_OPS = [
  'create',
  'createMany',
  'connectOrCreate',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
  'connect',
  'disconnect',
  'set',
]

function assertNoNestedTenantWrite(data, operation) {
  for (const [key, value] of Object.entries(data ?? {})) {
    if (value && typeof value === 'object') {
      const child = value as Record<string, unknown>
      if (NESTED_WRITE_OPS.some((op) => child[op] !== undefined)) {
        throw new Error(
          `${operation}: nested tenant-bearing write via "${key}" is not allowed through the scoped HOF; ` +
            'write the parent and children separately or use the RLS path',
        )
      }
    }
  }
}

function assertTenantData(data, organizationId, operation) {
  if (data == null) return
  const explicit = (data as Record<string, unknown>).organizationId
  if (explicit !== undefined && explicit !== organizationId) {
    throw new Error(
      `${operation}: refusing to change organizationId from "${organizationId}" to "${explicit}" through the scoped HOF`,
    )
  }
}

export function withOrganizationScope(organizationId, tenantModels) {
  if (organizationId === undefined || organizationId === null || organizationId === '') {
    throw new Error('withOrganizationScope requires a non-empty organizationId')
  }
  const tenants = new Set(tenantModels)
  return definePlugin({
    id: 'organization-scope',
    onQuery: async ({ model, operation, args, proceed }) => {
      const a = { ...args } as Record<string, any>

      // Nested tenant-bearing writes are rejected on every model, before any
      // passthrough — the ORM creates child rows without another onQuery call.
      if (a.data !== undefined) assertNoNestedTenantWrite(a.data, operation)

      // Relation includes or selects on any model are rejected — the included rows
      // never invoke this hook, so they could cross tenants.
      if (a.include !== undefined || a.select !== undefined) {
        throw new Error(
          `${model}: relation includes/selects are not scoped by the HOF — ` +
            'use scalar reads, or route nested queries through the RLS path',
        )
      }

      // Non-tenant models are not scoped — plain writes pass through.
      if (!tenants.has(model)) {
        if (
          operation === 'create' ||
          operation === 'createMany' ||
          operation === 'createManyAndReturn'
        ) {
          assertTenantData(a.data, organizationId, operation)
        }
        return proceed(a)
      }

      switch (operation) {
        case 'create':
        case 'createMany':
        case 'createManyAndReturn': {
          // createMany has no where clause — force the tenant onto each row's data.
          const rows = operation === 'create' ? [a.data] : Array.isArray(a.data) ? a.data : [a.data]
          const scoped = rows.map((row) => {
            assertTenantData(row, organizationId, operation)
            return { ...row, organizationId }
          })
          a.data = operation === 'create' ? scoped[0] : scoped
          break
        }
        case 'findUnique':
        case 'findUniqueOrThrow':
        case 'update':
        case 'upsert':
        case 'delete':
          // Unique-keyed ops take a unique-constraint where clause — a tenant field
          // cannot be added to it. Reject instead of silently leaking or failing.
          throw new Error(
            `${operation} is not supported through the scoped HOF for tenant-bearing model "${model}"; ` +
              'use findFirst/findMany/updateMany/deleteMany with an explicit where, or route through the RLS path',
          )
        case 'updateMany':
        case 'updateManyAndReturn':
        case 'deleteMany':
          assertTenantData(a.data, organizationId, operation)
          a.where = { ...(a.where ?? {}), organizationId }
          break
        default:
          // Reads and other bulk mutations force the tenant filter into the where clause.
          a.where = { ...(a.where ?? {}), organizationId }
      }
      return proceed(a)
    },
  })
}

export function withOrganization(core, tenantModels, organizationId, work) {
  const scoped = core.$use(withOrganizationScope(organizationId, tenantModels))
  return scoped.$transaction((tx) => work(tx))
}
```

The scoped client is derived from the core client — it never opens a second
connection. `withOrganization`/`withTenant`/`withUser` exist for background/batch work
where `$setAuth` would be inappropriate. The `tenantModels` argument is the list of
model names with an `organizationId` column.

Limits of the minimal implementation: the HOF forces the tenant filter only on
tenant-bearing models and only where the operation supports it. Unique-keyed
operations (`findUnique`/`findUniqueOrThrow`/`update`/`upsert`/`delete`) are rejected —
a unique where clause cannot take a tenant filter. Nested tenant-bearing child writes
are rejected on every model — the plugin never rewrites a child's `organizationId` to
the scope. Relation includes or selects are rejected — the included rows never invoke
this hook. `createMany`/`createManyAndReturn` force `organizationId` onto each row's
`data` since they have no `where`. It still does not constrain raw SQL or `$qb`-level
queries — those still need explicit filters or the RLS path.

# better-auth setup

## Adapter

Use the ZenStack adapter so better-auth talks to the same ORM the app uses:

```ts
import { betterAuth } from 'better-auth'
import { zenstackAdapter } from '@zenstackhq/better-auth'
import { db } from './db' // the core client — the adapter bypasses policies; better-auth enforces its own membership checks

export const auth = betterAuth({
  database: zenstackAdapter(db, { provider: 'postgresql' }),
})
```

## Custom table and column names

Core schema: `modelName` and `fields` in the auth config.

```ts
export const auth = betterAuth({
  user: {
    modelName: 'users',
    fields: { name: 'full_name', email: 'email_address' },
  },
  session: {
    modelName: 'user_sessions',
    fields: { userId: 'user_id' },
  },
})
```

Type inference keeps the original field names (`user.name`, not `user.full_name`).
Plugin tables: use the `schema` property in the plugin config.

```ts
twoFactor({
  schema: {
    user: {
      fields: {
        twoFactorEnabled: 'two_factor_enabled',
      },
    },
    twoFactor: {
      fields: {
        secret: 'two_factor_secret',
        backupCodes: 'two_factor_backup_codes',
      },
    },
  },
})
```

## Additional fields

`additionalFields` on `user`/`session` adds type-safe fields. Each entry takes:

- `type` — e.g. `"string"`, or an enum tuple like `["user", "admin"]`.
- `required` — boolean.
- `defaultValue` — JavaScript-layer default only; the database column stays optional.
- `input` — does API input/profile mapping populate it? Set `false` for server-owned
  fields (e.g. `role`); provider values are ignored and only `defaultValue` initializes.
- `returned` — whether the field appears in response bodies. Independent of `input`.

```ts
export const auth = betterAuth({
  user: {
    additionalFields: {
      role: { type: ['user', 'admin'], required: false, defaultValue: 'user', input: false },
      lang: { type: 'string', required: false, defaultValue: 'en' },
    },
  },
})
```

## Organization plugin

Enable the Organization plugin, run the CLI to generate the additional models and
fields, then map the session to a user context:

```ts
// The only error this catch may swallow: the caller's membership is gone.
// Everything else (outages, config errors) must propagate.
function isMembershipError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /not a member|not a member of the organization|membership/i.test(message)
}

export async function userContextFromRequest(headers: Headers) {
  // Store the response first — getSession can return null, and reading
  // response.session before the null check throws.
  const response = await auth.api.getSession({ headers })
  if (!response) return null
  const session = response.session
  if (!session) return null

  const organizationId = session.activeOrganizationId // may be null

  // Skip the lookup entirely when no organization is active — a null
  // organizationId is a legitimate state, not an error.
  if (!organizationId) {
    return {
      userId: session.userId,
      organizationId: null,
      organizationRole: null,
    }
  }

  // Pass the captured organizationId explicitly so the role comes from the same
  // organization — reading the active organization again would race a concurrent
  // active-organization switch. getActiveMemberRole returns the caller's role
  // directly, without the membershipLimit slice getFullOrganization can truncate.
  // If the caller's membership was removed, getActiveMemberRole throws — treat
  // that one error as the org-less case; rethrow everything else.
  let organizationRole = null
  try {
    const roleData = await auth.api.getActiveMemberRole({
      query: { organizationId },
      headers,
    })
    organizationRole = roleData?.role ?? null
  } catch (error) {
    if (isMembershipError(error)) {
      return {
        userId: session.userId,
        organizationId: null,
        organizationRole: null,
      }
    }
    throw error
  }

  return {
    userId: session.userId,
    organizationId,
    organizationRole,
  }
}

// Per request: build the auth-scoped client from the session — never cache it.
// Build it from the policy-enabled client so Access Policies enforce scoping.
// For RLS-backed work, run it through $withRLSScope so the transaction-local RLS
// context is set — a plain $setAuth client never sets it.
export async function authenticatedDb(headers: Headers) {
  const userContext = await userContextFromRequest(headers)
  if (!userContext) return null
  const policy = withPolicy() // core + PolicyPlugin (+ RLS plugin), kept in the singleton
  return policy.$setAuth(userContext)
}

// For RLS-backed work, run tenant queries through $withRLSScope — a plain
// $setAuth client never sets the transaction-local RLS context. Use the
// withTenantRequest wrapper from references/rls-and-fallback.md.
```

`authenticatedDb` builds the request client from `withPolicy()` — the policy-enabled
client — not a core-only `db`. Without `PolicyPlugin`, `$setAuth` does nothing and
access control is not enforced. The adapter stays wired to the core client (see the
adapter example above): better-auth writes to its own tables, which are not
tenant-scoped data.

Run the better-auth CLI (`auth@latest generate` or `migrate`) for the database schema,
then push the matching ZModel changes through the ZenStack migration workflow.

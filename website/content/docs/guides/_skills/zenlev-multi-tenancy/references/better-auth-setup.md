# better-auth setup

## Adapter

Use the ZenStack adapter so better-auth talks to the same ORM the app uses:

```ts
import { betterAuth } from 'better-auth'
import { zenstackAdapter } from '@zenstackhq/better-auth'
import { db } from './db' // the core client — better-auth writes to its own tables, not tenant data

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

  // Pass the captured organizationId explicitly so org id and role come from
  // the same organization — reading the active organization again would race
  // a concurrent active-organization switch.
  const org = await auth.api.getFullOrganization({
    query: { organizationId },
    headers,
  })
  const organizationRole = org?.members.find((m) => m.userId === session.userId)?.role ?? null

  return {
    userId: session.userId,
    organizationId,
    organizationRole,
  }
}

// Per request: build the auth-scoped client from the session — never cache it.
// Build it from the policy-enabled client so Access Policies enforce scoping.
export async function authenticatedDb(headers: Headers) {
  const userContext = await userContextFromRequest(headers)
  if (!userContext) return null
  const policy = withPolicy() // core + PolicyPlugin (+ RLS plugin), kept in the singleton
  return policy.$setAuth(userContext)
}
```

`authenticatedDb` builds the request client from `withPolicy()` — the policy-enabled
client — not a core-only `db`. Without `PolicyPlugin`, `$setAuth` does nothing and
access control is not enforced. The adapter stays wired to the core client (see the
adapter example above): better-auth writes to its own tables, which are not
tenant-scoped data.

Run the better-auth CLI (`auth@latest generate` or `migrate`) for the database schema,
then push the matching ZModel changes through the ZenStack migration workflow.

# Access control policies

Enable the policy plugin in ZModel and on the client — without it, rules are
documentation, not enforcement.

## Auth type

Declare the shape of `auth()` in ZModel so policy rules can reference it:

```
type Auth {
  userId            String @id
  organizationId    String?
  organizationRole  String?
  @@auth
}
```

`organizationId` is optional (`String?`) because better-auth's
`session.activeOrganizationId` can be `null` — a user with no active organization is a
legitimate state. Do not declare it non-nullable.

## Model policies

Keep the tenant column nullable and assign it in application code — `@default(auth().organizationId)`
is a `DEFAULT_EXPRESSION`, which Zenlev's diff migration workflow reports and blocks on every
later push, so it is not a supported default here:

```
model Todo {
  ...
  organization    Organization? @relation(fields: [organizationId], references: [id], onDelete: Cascade)
  organizationId  String?       @map("organization_id")

  @@deny ('all', auth().organizationId == null || organizationId == null || auth().organizationId != organizationId)
  @@allow ('all', auth().userId == ownerId || auth().organizationRole == 'owner' || auth().organizationRole == 'admin')
  @@allow ('post-update', auth().organizationId == organizationId && before().organizationId == organizationId)
  @@deny ('post-update', before().organizationId != organizationId)
}
```

The application sets `organizationId` in the create path (e.g. from the auth context) —
the tenant column is never left to a database default.

The null checks are required:

- `auth().organizationId == null` — the request has no active organization. The deny
  rule fires, so the row is never reachable — do not fall through to an allow rule.
- `organizationId == null` — the row has no tenant. `auth().organizationId !=
organizationId` evaluates to NULL for such a row, which would not deny it. The
  explicit check closes the gap.

The post-update rules are not optional: without a post-update check, an authorized
user can update an A row's `organizationId` to B and the row silently transfers
tenants. Include the post-update allow/deny pair with the model example.

A `@default(auth().organizationId)` is a `DEFAULT_EXPRESSION` — Zenlev's diff
migration workflow reports it and blocks on every later push, even after the SQL has
been applied. Assign the tenant in application code — a supported database default
cannot derive the caller's active organization, so an omitted `organizationId` could
be assigned to a fixed or unrelated tenant.

## Querying

After `$setAuth`, queries are scoped automatically. Raw SQL (`$queryRaw`, `$executeRaw`,
the `sql` tag) bypasses access control entirely — never use it for tenant data.
`$qb` is filtered for reads and mutations; joins and sub-queries are filtered too.

## Post-update rules

Conditions that must hold after an update — use `before()` for the pre-update entity.
The plugin starts a post-update check as allowed (`true`) and then applies the
`@@deny` rules — a deny-only post-update rule blocks matching rows and lets the rest
through. Add an explicit `@@allow ('post-update', ...)` when you need a positive
post-update condition, for example to require the tenant to stay fixed:

```
@@allow ('post-update', auth().organizationId == organizationId && before().organizationId == organizationId)
@@deny ('post-update', before().organizationId != organizationId)
```

With a nullable `auth().organizationId`, `auth().organizationId == organizationId` is
FALSE for an org-less request, so the allow never fires there — the update is denied,
which is correct. Note that the `zenlev/zenstack/policies` lint rule's `postUpdate: true`
requires an explicit post-update policy — an `all` allow does not satisfy it.

## Field-level policies

Per-field control with `@allow`/`@deny` on fields (read/update only; cannot be
defined on relation or computed fields):

```
model Todo {
  ...
  organizationId  String?  @deny ('update', auth().organizationId == null || organizationId == null || auth().organizationId != organizationId)
}
```

Field-level policies are in preview in ZenStack V3 — review against the docs before
adopting.

# Access control policies

Enable the policy plugin in ZModel and on the client — without it, rules are
documentation, not enforcement.

## Auth type

Declare the shape of `auth()` in ZModel so policy rules can reference it:

```
type Auth {
  userId            String @id
  organizationId    String
  organizationRole  String?
  @@auth
}
```

## Model policies

Make the tenant column non-nullable and deny rows that are outside the tenant —
including rows with a NULL tenant column, which would otherwise slip through:

```
model Todo {
  ...
  organization    Organization @relation(fields: [organizationId], references: [id], onDelete: Cascade)
  organizationId  String        @default(auth().organizationId) @map("organization_id")

  @@deny ('all', organizationId == null || auth().organizationId != organizationId)
  @@allow ('all', auth().userId == ownerId || auth().organizationRole == 'owner' || auth().organizationRole == 'admin')
}
```

The null check is required: `auth().organizationId != organizationId` evaluates to
NULL when the column is NULL, and the row would slip past the deny rule.

## Querying

After `$setAuth`, queries are scoped automatically. Raw SQL (`$queryRaw`, `$executeRaw`,
the `sql` tag) bypasses access control entirely — never use it for tenant data.
`$qb` is filtered for reads and mutations; joins and sub-queries are filtered too.

## Post-update rules

Conditions that must hold after an update — use `before()` for the pre-update entity.
A deny-only post-update rule is not enough: when any post-update rule exists, at
least one `@@allow` must evaluate true for the update to succeed. `@@allow ('all', ...)`
does **not** satisfy the post-update check — add an explicit post-update allow:

```
@@allow ('post-update', auth().organizationId == organizationId && before().organizationId == organizationId)
@@deny ('post-update', before().organizationId != organizationId)
```

## Field-level policies

Per-field control with `@allow`/`@deny` on fields (read/update only; cannot be
defined on relation or computed fields):

```
model Todo {
  ...
  organizationId  String  @deny ('update', auth().organizationId != organizationId)
}
```

Field-level policies are in preview in ZenStack V3 — review against the docs before
adopting.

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

## Model policies

Tenant boundary with `@@deny`, then owner/admin access with `@@allow`:

```
model Todo {
  ...
  organization    Organization? @relation(fields: [organizationId], references: [id], onDelete: Cascade)
  organizationId  String?      @default(auth().organizationId)

  @@deny ('all', auth().organizationId != organizationId)
  @@allow ('all', auth().userId == ownerId || auth().organizationRole == 'owner' || auth().organizationRole == 'admin')
}
```

## Querying

After `$setAuth`, queries are scoped automatically. Raw SQL (`$queryRaw`, `$executeRaw`,
the `sql` tag) bypasses access control entirely — never use it for tenant data.
`$qb` is filtered for reads and mutations; joins and sub-queries are filtered too.

## Post-update rules

Conditions that must hold after an update — use `before()` for the pre-update entity:

```
@@deny ('post-update', before().organizationId != organizationId)
```

If any post-update rule exists, at least one `@@allow` must evaluate true for the
update to succeed.

## Field-level policies

Per-field control with `@allow`/`@deny` on fields (read/update only; cannot be
defined on relation or computed fields):

```
model Todo {
  ...
  organizationId  String?  @deny ('update', auth().organizationId != organizationId)
}
```

Field-level policies are in preview in ZenStack V3 — review against the docs before
adopting.

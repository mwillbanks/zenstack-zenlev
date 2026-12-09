# RLS lint config and verification

## Lint config

Enable the `postgres/rls` rule with explicit predicates and roles:

```jsonc
{
  "lint": {
    "rules": {
      "postgres/rls": [
        "error",
        {
          "tables": ["*"],
          "enabled": true,
          "force": true,
          "explicitWriteCheck": true,
          "explicitUsing": true,
          "noBroad": true,
          "allowedRoles": ["app_user"],
          "defaultDeny": true,
          "roles": ["app_user"],
          "commands": ["select", "insert", "update", "delete"],
        },
      ],
    },
  },
}
```

- `explicitWriteCheck` — requires a `WITH CHECK` predicate on insert/update policies.
- `explicitUsing` — requires a `USING` predicate on select/update/delete policies.
- `noBroad` — rejects unrestricted (`true`) predicates.
- `defaultDeny` — requires a permissive policy for each configured command/role.
- `allowedRoles` — scopes policies to the expected roles.

## Verify

1. `bun run zenlev migrate apply --plan-only --json` — confirm the plan.
2. `bun run zenlev lint --max-warnings 0` — confirm the RLS rules pass.
3. Exercise the scoped client against a disposable database: cross-organization reads
   are filtered, writes are denied, `SET LOCAL` stays scoped to the transaction,
   and admin/platform bypass works.
4. Register `lintPlugin()` to enforce lint on apply/push.

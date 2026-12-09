# RLS lint config and verification

## Lint config

Enable the `zenlev/postgres/rls` rule with explicit predicates and roles. The
registered rule ID is `zenlev/postgres/rls` — the bare `postgres/rls` key fails with
`Unknown lint rule`:

```jsonc
{
  "lint": {
    "rules": {
      "zenlev/postgres/rls": [
        "error",
        {
          "tables": ["*"],
          "enabled": true,
          "force": true,
          "explicitWriteCheck": true,
          "explicitUsing": true,
          "noBroad": true,
          "allowedRoles": ["app_user"],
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
- `allowedRoles` — scopes policies to the expected roles.
- `roles`/`commands` — drives per-command, per-role coverage: a table with RLS enabled
  and forced but no applicable permissive policy is reported.
- `defaultDeny: true` is the deny-all option: it skips the coverage checks entirely
  and permits a table with no policies. Do not set it when coverage is required —
  omit it (or set it `false`) and let `roles`/`commands` drive the checks.

## Verify

1. `bun run zenlev migrate apply --plan-only --json` — confirm the plan.
2. `bun run zenlev lint --max-warnings 0` — confirm the RLS rules pass.
3. `bun scripts/check-rls.ts <config.json>` — confirm the lint config (or `cat config.json | bun scripts/check-rls.ts -`).
4. Exercise the scoped client against a disposable database: cross-organization reads
   are filtered, writes are denied, `SET LOCAL` stays scoped to the transaction,
   and admin/platform bypass works.
5. Register `lintPlugin()` to enforce lint on apply/push.

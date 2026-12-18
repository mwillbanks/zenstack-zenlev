import { sql, type RawBuilder } from 'kysely'
import type { CommandContext } from '../engine'
import { database } from '../migrate/execution'
import { createStore } from '../migrate/store'
import type { DatabaseAdapter, DatabaseSession } from '../types'
import { alignCatalogSchema } from './catalog'
import { loadSchemaModel } from './model'

export interface ResetOptions {
  /** Required with an environment that sets `allowReset` before anything is dropped. */
  readonly confirm?: boolean
  readonly dryRun?: boolean
}

export interface ResetTarget {
  readonly kind: 'schema' | 'database' | 'table'
  readonly name: string
  readonly namespace?: string
  readonly owner: 'model' | 'store'
}

export interface ResetResult {
  readonly status: 'planned' | 'reset'
  readonly targets: readonly ResetTarget[]
}

function guard(context: CommandContext, options: ResetOptions): void {
  if (options.dryRun) return
  if (options.confirm !== true) throw new Error('Database reset requires confirm: true or --force')
  if (context.config.environments?.[context.env.name]?.allowReset !== true) {
    throw new Error(
      'Database reset is not allowed in environment ' +
        JSON.stringify(context.env.name) +
        '. Set environments.' +
        context.env.name +
        '.allowReset to true.',
    )
  }
}

interface ResetPlan {
  readonly targets: readonly ResetTarget[]
  /** Owner and grants to restore on recreated PostgreSQL schemas. */
  readonly restore: readonly RawBuilder<unknown>[]
}

async function schemaPrivileges(
  adapter: DatabaseAdapter,
  schemas: readonly string[],
): Promise<RawBuilder<unknown>[]> {
  if (schemas.length === 0) return []
  const rows = await sql<{
    name: string
    owner: string
    grantee: string | null
    privilege: string | null
    grantable: boolean | null
  }>`
    SELECT n.nspname AS name, pg_catalog.pg_get_userbyid(n.nspowner) AS owner,
      CASE WHEN a.grantee = 0 THEN NULL ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
      a.privilege_type AS privilege, a.is_grantable AS grantable
    FROM pg_catalog.pg_namespace n
    LEFT JOIN LATERAL (
      SELECT * FROM pg_catalog.aclexplode(n.nspacl) acl WHERE acl.grantee <> n.nspowner
    ) a ON true
    WHERE n.nspname IN (${sql.join(schemas)})
    ORDER BY 1, 3, 4
  `.execute(adapter.root.physical)
  return rows.rows.flatMap(({ name, owner, grantee, privilege, grantable }, index) => [
    ...(rows.rows[index - 1]?.name === name
      ? []
      : [sql`ALTER SCHEMA ${sql.id(name)} OWNER TO ${sql.id(owner)}`]),
    ...(privilege && /^(USAGE|CREATE)$/.test(privilege)
      ? [
          sql`GRANT ${sql.raw(privilege)} ON SCHEMA ${sql.id(name)} TO ${grantee === null ? sql.raw('PUBLIC') : sql.id(grantee)}${sql.raw(grantable ? ' WITH GRANT OPTION' : '')}`,
        ]
      : []),
  ])
}

async function plan(
  context: CommandContext,
  adapter: DatabaseAdapter,
  store: ReturnType<typeof createStore>,
): Promise<ResetPlan> {
  const desired = await loadSchemaModel({
    cwd: context.env.cwd,
    excludeViews: true,
    ...(context.config.schema === undefined ? {} : { schema: context.config.schema }),
  })
  if (adapter.dialect !== desired.dialect)
    throw new Error('ZModel provider does not match the configured client')
  const model = await alignCatalogSchema(adapter.root.physical, desired)
  const storeNamespace = store.tables[0]!.namespace
  // A MySQL store database that is the connection's own database holds application tables too.
  const sharedDatabase =
    adapter.dialect === 'mysql' &&
    storeNamespace ===
      (await sql<{ name: string }>`SELECT DATABASE() AS name`.execute(adapter.root.physical))
        .rows[0]?.name
  // A PostgreSQL store schema that the ZModel also declares is recreated as a model schema.
  const sharedSchema =
    adapter.dialect === 'postgresql' &&
    storeNamespace !== undefined &&
    model.namespaces.includes(storeNamespace)
  const storeTargets: ResetTarget[] =
    storeNamespace === undefined || sharedDatabase || sharedSchema
      ? store.tables.map(({ name, namespace }) => ({
          kind: 'table',
          name,
          ...(namespace === undefined ? {} : { namespace }),
          owner: 'store',
        }))
      : [
          {
            kind: adapter.dialect === 'mysql' ? 'database' : 'schema',
            name: storeNamespace,
            owner: 'store',
          },
        ]
  const modelTargets: ResetTarget[] =
    adapter.dialect === 'postgresql'
      ? model.namespaces
          .filter((name) => sharedSchema || name !== storeNamespace)
          .map((name) => ({ kind: 'schema', name, owner: 'model' }))
      : model.tables.map((table) => ({
          kind: 'table',
          name: table.name,
          ...(table.namespace === undefined ? {} : { namespace: table.namespace }),
          owner: 'model',
        }))
  const restore =
    adapter.dialect === 'postgresql'
      ? await schemaPrivileges(
          adapter,
          modelTargets.map(({ name }) => name),
        )
      : []
  return { targets: [...modelTargets, ...storeTargets], restore }
}

function statements(dialect: string, targets: readonly ResetTarget[]): RawBuilder<unknown>[] {
  const table = (target: ResetTarget) =>
    sql.id(...(target.namespace === undefined ? [target.name] : [target.namespace, target.name]))
  const tables = targets.filter((target) => target.kind === 'table')
  return [
    // SQLite runs an implicit DELETE per dropped table, so references between dropped tables must be checked at commit.
    ...(dialect === 'sqlite' && tables.length > 0 ? [sql`PRAGMA defer_foreign_keys = ON`] : []),
    // MySQL resolves foreign keys between tables named in one DROP statement.
    ...(dialect === 'mysql' && tables.length > 0
      ? [sql`DROP TABLE IF EXISTS ${sql.join(tables.map(table))}`]
      : tables.map((target) => sql`DROP TABLE IF EXISTS ${table(target)}`)),
    ...targets.flatMap((target) =>
      target.kind === 'schema'
        ? [
            sql`DROP SCHEMA IF EXISTS ${sql.id(target.name)} CASCADE`,
            ...(target.owner === 'model' ? [sql`CREATE SCHEMA ${sql.id(target.name)}`] : []),
          ]
        : target.kind === 'database'
          ? [sql`DROP DATABASE IF EXISTS ${sql.id(target.name)}`]
          : [],
    ),
  ]
}

/** Drop the schemas or tables the ZModel declares and the migration store, so apply starts fresh. */
export async function reset(context: CommandContext, options: ResetOptions): Promise<ResetResult> {
  guard(context, options)
  const adapter = database(context)
  const store = createStore(adapter, context.config.store)
  const { targets, restore } = await plan(context, adapter, store)
  if (options.dryRun) return { status: 'planned', targets }
  const run = async (session: DatabaseSession) => {
    if ((await store.lockInfo(session))?.owner)
      throw new Error('Migration ledger is locked by another owner')
    for (const statement of [...statements(adapter.dialect, targets), ...restore])
      await statement.execute(session.physical)
  }
  if (adapter.transactionalDdl) await adapter.transaction(run)
  else {
    const warning = {
      code: 'REDUCED_TRANSACTION_SAFETY' as const,
      message: 'MySQL DDL may commit implicitly. A failed reset may leave partial changes.',
    }
    context.notifyWarning(warning)
    await context.plugins.warning(warning)
    await run(adapter.root)
  }
  return { status: 'reset', targets }
}

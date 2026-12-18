import { resolve } from 'node:path'
import { sql } from 'kysely'
import { normalizeProjectConfig } from '../config'
import type { ZenStackClientLike } from '../database'
import { createResolvedCommandService } from '../engine'
import { apply } from '../migrate/execution'
import { inspectModelParity, push } from '../schema/commands'
import type { StoreConfig, ZenlevConfig } from '../types'
import type { TestBootstrap, TestMigrationConfig } from './types'

const migrationKeys = new Set([
  'cwd',
  'env',
  'migrationsDir',
  'store',
  'namespaces',
  'hashing',
  'plugins',
])

function messages(diagnostics: readonly { readonly message: string }[]): string[] {
  return diagnostics.map(({ message }) => message)
}

function requireMigrationConfig(config: TestMigrationConfig): void {
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw new TypeError('Test migration config must be an explicit object')
  for (const key of Object.keys(config)) {
    if (!migrationKeys.has(key))
      throw new TypeError('Unsupported test migration config field: ' + key)
  }
}

/** Keep every MySQL test ledger inside the disposable target database. */
export function testStoreConfig(provider: string, store?: StoreConfig): StoreConfig | undefined {
  if (store !== undefined && (!store || typeof store !== 'object' || Array.isArray(store)))
    throw new TypeError('store must be an object')
  if (provider !== 'mysql') return store
  if (
    (store?.location !== undefined && store.location !== 'table') ||
    store?.databaseName !== undefined ||
    store?.schemaName !== undefined
  ) {
    throw new TypeError('MySQL tests require a table ledger inside the disposable database')
  }
  return { ...store, location: 'table' }
}

function explicitConfig(client: ZenStackClientLike, bootstrap: TestBootstrap) {
  if (!bootstrap || (bootstrap.mode !== 'schema' && bootstrap.mode !== 'migrations'))
    throw new TypeError('Choose schema or migrations test bootstrap explicitly')
  if (
    bootstrap.mode === 'schema' &&
    (typeof bootstrap.zmodel !== 'string' || !bootstrap.zmodel.trim())
  )
    throw new TypeError('Test schema bootstrap requires an explicit nonempty ZModel path')
  const settings: TestMigrationConfig =
    bootstrap.mode === 'schema'
      ? bootstrap.cwd === undefined
        ? {}
        : { cwd: bootstrap.cwd }
      : bootstrap.config
  requireMigrationConfig(settings)
  const store = testStoreConfig(client.$schema.provider.type, settings.store)
  const config: ZenlevConfig = {
    ...settings,
    client,
    ...(store === undefined ? {} : { store }),
    ...(bootstrap.mode === 'schema' ? { schema: bootstrap.zmodel } : {}),
  }
  return normalizeProjectConfig(config, { defaultEnv: 'test' })
}

/** Bootstrap a fresh borrowed client without discovering project connection configuration. */
export async function bootstrapTestDatabase(
  client: ZenStackClientLike,
  bootstrap: TestBootstrap,
): Promise<string | void> {
  // Capture before any await: the command callback below runs after awaits and
  // must not re-read (potentially mutated) bootstrap fields.
  const mode = bootstrap.mode
  const parityZmodel = bootstrap.mode === 'migrations' ? bootstrap.parityZmodel : undefined
  const accepted = new Set(
    bootstrap.mode === 'migrations' ? (bootstrap.parityAcceptedConstraints ?? []) : [],
  )
  const config = explicitConfig(client, bootstrap)
  const service = await createResolvedCommandService(config)
  try {
    return await service.run(
      async (context) => {
        if (mode === 'schema') {
          const result = await push(context, { dropMissingTables: 'skip', excludeViews: false })
          if (result.status === 'blocked' && !result.error && result.changes.blockers.length) {
            throw new Error(
              'Test schema bootstrap is unsupported: ' +
                messages(result.changes.blockers).join('; '),
            )
          }
          if (result.status !== 'applied') {
            throw new Error(
              'Test schema bootstrap ' +
                result.status +
                ': ' +
                (result.error ??
                  messages([...result.changes.blockers, ...(result.diagnostics ?? [])]).join('; ')),
            )
          }
          return
        }
        let ledgerSchema: string | undefined
        // Fail-closed capture: apply() runs on its own root/transaction sessions
        // and exposes no transaction-scoped client here, so current_schema() is
        // read on $qbRaw before apply(). With pooled PostgreSQL sessions, that
        // session's search_path may differ from the session apply() ultimately
        // uses; the captured schema is only used to protect ledger tables
        // during reset, and a mismatch surfaces as unresolved protected tables
        // (an error) rather than truncating a wrong table. Capturing inside
        // apply()'s session would require restructuring that boundary.
        if (client.$schema.provider.type === 'postgresql' && config.store?.location === 'table') {
          const { rows } = await sql<{ name: string | null }>`
            SELECT pg_catalog.current_schema() AS name
          `.execute(client.$qbRaw)
          ledgerSchema = rows[0]?.name ?? undefined
          if (!ledgerSchema) throw new Error('Test migration ledger requires a PostgreSQL schema')
        }
        const result = await apply(context, {})
        if (result.status !== 'ok' || result.plan.blockers.length) {
          throw new Error(
            'Test migration bootstrap ' +
              result.status +
              ': ' +
              [
                ...messages(result.plan.blockers),
                ...result.migrations.flatMap(({ error }) => (error === undefined ? [] : [error])),
                ...messages(result.diagnostics ?? []),
              ].join('; '),
          )
        }
        if (parityZmodel !== undefined) {
          const inspection = await inspectModelParity(
            context,
            resolve(context.env.cwd, parityZmodel),
          )
          if (inspection.unsupported.length) {
            throw new Error(
              'Test schema parity coverage is unsupported: ' +
                messages(inspection.unsupported).join('; '),
            )
          }
          if (inspection.changes.operations.length || inspection.changes.blockers.length) {
            throw new Error(
              'Test schema parity drift: ' +
                [
                  ...inspection.changes.operations.map(({ id }) => id),
                  ...messages(inspection.changes.blockers),
                ].join('; '),
            )
          }
          for (const { message, constraint } of inspection.unmodelled) {
            if (accepted.has(constraint!)) continue
            const warning = {
              code: 'UNSUPPORTED_SCHEMA' as const,
              message: 'Test schema parity does not cover ' + message,
              details: { constraint: constraint! },
            }
            context.notifyWarning(warning)
            await context.plugins.warning(warning)
          }
        }
        return ledgerSchema
      },
      { name: 'test bootstrap', args: [], options: { mode } },
    )
  } finally {
    // This configuration borrows the caller's client and cannot enable telemetry exporters.
    await service.close()
  }
}

import { randomUUID } from 'node:crypto'
import type { CommandContext } from '../engine'
import { isDynamicNamespace } from '../dynamic/definition'
import type { PlannedMigrationHandler, WriteDiagnostic, WritePlan } from '../plugins'
import { baselineMode, buildGraph, planMigrations, rangeIds, type MigrationGraph } from './graph'
import { discoverMigrations, verifyMigrationFile, type LoadedMigration } from './files'
import { createStore, type MigrationStore, type RecoveryOptions } from './store'
import { activeDependentIds, assertRollbackSources, verifyReversals } from './rollback'
import { operationWarnings } from '../warnings'
import type {
  ApplyOptions,
  ApplyResult,
  DatabaseSession,
  MigrationCtx,
  MigrationIdentity,
  MigrationResult,
  Plan,
  Reporter,
  Warning,
} from '../types'

export function database(context: CommandContext) {
  const adapter = context.adapter
  if (!adapter) throw new Error('Configure a ZenStack client or a Kysely adapter for this command')
  return adapter
}

interface ExecutionOptions {
  readonly report?: Reporter
  readonly now?: () => number
  readonly registry?: (session: DatabaseSession) => Promise<RegistryMigration>
}

/** Internal executable source for one immutable, registry-owned migration revision. */
export interface RegistryMigration {
  readonly migration: LoadedMigration
  readonly writePlan?: WritePlan
  readonly diagnostics?: readonly WriteDiagnostic[]
  verify(session: DatabaseSession): Promise<void>
  up(context: MigrationCtx, session: DatabaseSession): Promise<void>
  finalize?(session: DatabaseSession): Promise<void>
}

export function applyRegistryMigration(
  context: CommandContext,
  load: (session: DatabaseSession) => Promise<RegistryMigration>,
): Promise<ApplyResult> {
  return apply(context, {}, { registry: load })
}

function registryOwned(migration: MigrationIdentity | { custom?: MigrationIdentity['custom'] }) {
  return migration.custom?.zenlevDynamic === true
}

function assertFileNamespace(context: CommandContext, migrations: readonly LoadedMigration[]) {
  const dynamic = context.config.dynamicModels
  if (
    migrations.some(
      (migration) => registryOwned(migration) || isDynamicNamespace(dynamic, migration.namespace),
    )
  ) {
    throw new Error('Registry-owned migrations must be managed through dynamicModels')
  }
}

function summaryError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function elapsed(now: () => number, start: number): number {
  return Math.max(0, Math.round(now() - start))
}

function validateReplacement(original: Plan, proposal: Plan, graph: MigrationGraph): Plan {
  if (proposal.transactional !== original.transactional || !Array.isArray(proposal.migrations)) {
    throw new Error('Plugin plan cannot change transaction mode or omit migration selection')
  }
  const eligible = new Map(original.migrations.map((migration) => [migration.id, migration]))
  const ordered = new Set<string>()
  const migrations = proposal.migrations.map(({ id }) => {
    const originalMigration = eligible.get(id)
    if (!originalMigration || ordered.has(id))
      throw new Error('Plugin plan selected an ineligible or duplicate migration: ' + id)
    if (graph.nodes.get(id)!.dependencies.some((dep) => eligible.has(dep) && !ordered.has(dep))) {
      throw new Error('Plugin plan omitted or reordered a pending prerequisite for ' + id)
    }
    ordered.add(id)
    return originalMigration
  })
  return {
    ...original,
    migrations,
    namespaces: [...new Set(migrations.map(({ namespace }) => namespace))].sort(),
    warnings: [
      ...original.warnings,
      ...proposal.warnings.filter(
        (warning) =>
          !original.warnings.some(
            (previous) => JSON.stringify(previous) === JSON.stringify(warning),
          ),
      ),
    ],
  }
}

export async function apply(
  context: CommandContext,
  options: ApplyOptions,
  runtime: ExecutionOptions = {},
): Promise<ApplyResult> {
  const adapter = database(context)
  const store = createStore(adapter, context.config.store)
  const reporter = runtime.report ?? context.reporter
  const plugins = context.plugins
  const now = runtime.now ?? (() => performance.now())

  const readPlan = (session: DatabaseSession) =>
    reporter.span('zenlev.plan', async () => {
      const files = await discoverMigrations(context.config.migrationsDir, context.config.hashing)
      assertFileNamespace(context, files)
      const registry = await runtime.registry?.(session)
      if (registry) {
        if (
          !registryOwned(registry.migration) ||
          registry.migration.baseline ||
          registry.migration.rollback
        ) {
          throw new Error(
            'Registry migrations require dynamic ownership without baseline or rollback metadata',
          )
        }
        await registry.verify(session)
      }
      const local = registry ? [...files, registry.migration] : files
      const history = await store.read(session)
      const registryIds = new Set(
        history.filter((record) => registryOwned(record.meta)).map((record) => record.meta.id),
      )
      if (
        files.some(
          (file) => registryIds.has(file.id) || file.supersedes?.some((id) => registryIds.has(id)),
        )
      ) {
        throw new Error('A file migration cannot replace or supersede registry-owned history')
      }
      await plugins.storeRead(
        history.map(({ meta, hash, status }) => ({
          id: meta.id,
          namespace: meta.namespace,
          hash,
          status,
        })),
      )
      const graph = buildGraph(
        local.map(({ up: _up, down: _down, ...identity }) => identity),
        history,
      )
      const selection = registry
        ? { namespace: [registry.migration.namespace], only: [registry.migration.id] }
        : options
      const original = planMigrations(graph, selection, adapter.transactionalDdl, adapter.dialect)
      const initial =
        adapter.dialect === 'mysql' && original.migrations.length > 0
          ? {
              ...original,
              warnings: original.warnings.map((warning) =>
                warning.code === 'REDUCED_TRANSACTION_SAFETY'
                  ? {
                      ...warning,
                      message: 'MySQL DDL may commit implicitly before the migration plan succeeds',
                    }
                  : warning,
              ),
            }
          : original
      const plan = await plugins.plan(initial, (proposal) =>
        validateReplacement(initial, proposal, graph),
      )
      for (const identity of plan.migrations) {
        if (identity.rollback) assertRollbackSources(graph, identity, context.config.dynamicModels)
      }
      return {
        local: new Map(local.map((migration) => [migration.id, migration])),
        graph,
        plan,
        registry,
      }
    })

  if (options.dryRun || options.planOnly) {
    const { plan } = await readPlan(adapter.root)
    return { plan, migrations: [], status: 'planned' }
  }

  return store.withLock(async (owner) => {
    const { graph, local, plan, registry } = await readPlan(adapter.root)
    const pinned = registry?.diagnostics ?? []
    const pinnedFindings = pinned.length ? { diagnostics: pinned } : {}
    if (plan.blockers.length > 0)
      return { plan, migrations: [], status: 'failed', ...pinnedFindings }
    if (registry && plan.migrations.length === 0) {
      const previous = graph.nodes.get(registry.migration.id)?.record
      const applied = previous?.status === 'applied' && previous.hash === registry.migration.hash
      return { plan, migrations: [], status: applied ? 'ok' : 'failed', ...pinnedFindings }
    }
    const handlers: PlannedMigrationHandler[] = []
    if (plugins.hasBeforeWrite) {
      for (const identity of plan.migrations) {
        const migration = local.get(identity.id)!
        const reversals = await loadReversals(migration, graph, local, context)
        for (const reversal of reversals) {
          const { up: _up, down: _down, custom: _custom, ...reversalIdentity } = reversal
          handlers.push({ migration: reversalIdentity, direction: 'down' })
        }
        if (!migration.baseline || baselineMode(graph, migration) === 'bootstrap') {
          const { custom: _custom, ...writeIdentity } = identity
          handlers.push({ migration: writeIdentity, direction: 'up' })
        }
      }
    }
    const diagnostics = [
      ...pinned,
      ...(await plugins.beforeWrite(
        {
          ...(registry?.writePlan ?? { command: 'migrate apply', handlers }),
          transactional: plan.transactional,
        },
        {
          config: context.config,
          adapter,
        },
      )),
    ]
    const findings = diagnostics.length ? { diagnostics } : {}
    if (diagnostics.some(({ severity }) => severity === 'error'))
      return { plan, migrations: [], status: 'failed', ...findings }
    for (const warning of plan.warnings) {
      context.notifyWarning(warning)
      await plugins.warning(warning)
    }
    for (const migration of plan.migrations) {
      if (migration.baseline) await store.accommodateBaseline(owner, migration)
    }
    const results: MigrationResult[] = []
    const reversed: MigrationIdentity[] = []
    const failed = new Set<string>()
    const runtimeWarnings: Warning[] = []
    const notify = (warning: Warning) => {
      if (
        runtimeWarnings.some(
          (previous) =>
            previous.code === warning.code && previous.migrationId === warning.migrationId,
        )
      )
        return
      runtimeWarnings.push(warning)
      context.notifyWarning(warning)
    }
    const migrationContext = (
      session: DatabaseSession,
      migration: MigrationIdentity,
      detect: boolean,
    ): MigrationCtx => {
      const kysely = detect
        ? session.kysely.withPlugin(operationWarnings(migration.id, notify))
        : session.kysely
      return {
        env: context.env,
        db: { kysely, schema: kysely.schema, dialect: { name: adapter.dialect } },
        zenstack: { client: session.client },
        reporter,
        migration,
      }
    }
    const execute = async (session: DatabaseSession) => {
      for (const identity of plan.migrations) {
        const dependencies = graph.nodes.get(identity.id)!.dependencies
        if (dependencies.some((id) => failed.has(id))) {
          failed.add(identity.id)
          results.push({ id: identity.id, status: 'skipped', durationMs: 0 })
          continue
        }
        const migration = local.get(identity.id)!
        const executed = { ...identity, dependsOn: dependencies }
        const start = now()
        let attempted = false
        try {
          const verify = () =>
            registry && migration.id === registry.migration.id
              ? registry.verify(session)
              : verifyMigrationFile(migration, context.config.hashing)
          await verify()
          const reversals = await loadReversals(migration, graph, local, context)
          const scoped = migrationContext(session, identity, true)
          if (!(await plugins.beforeMigration(scoped))) {
            failed.add(identity.id)
            results.push({ id: identity.id, status: 'skipped', durationMs: elapsed(now, start) })
            continue
          }
          await verify()
          await store.start(session, owner, executed, randomUUID())
          attempted = true
          await reporter.span('zenlev.migration', async (span) => {
            span.setAttribute('zenlev.migration.id', migration.id)
            for (const reversal of reversals) {
              await reversal.down!(plugins.scope(migrationContext(session, reversal, true)))
            }
            if (!migration.baseline || baselineMode(graph, migration) === 'bootstrap') {
              if (registry && migration.id === registry.migration.id) {
                await registry.up(plugins.scope(scoped), session)
              } else {
                await migration.up(plugins.scope(scoped))
              }
            }
          })
          const durationMs = elapsed(now, start)
          const complete = async (completionSession: DatabaseSession) => {
            if (registry && migration.id === registry.migration.id) {
              await registry.finalize?.(completionSession)
            }
            await store.apply(
              completionSession,
              owner,
              executed,
              reversals.map(({ id }) => id),
              durationMs,
            )
          }
          if (registry && !plan.transactional) await adapter.transaction(complete)
          else await complete(session)
          reversed.push(...reversals.map(({ up: _up, down: _down, ...reversal }) => reversal))
          results.push({ id: identity.id, status: 'applied', durationMs })
        } catch (error) {
          const durationMs = elapsed(now, start)
          if (!plan.transactional && attempted)
            await store.fail(session, owner, identity.id, durationMs)
          failed.add(identity.id)
          await plugins.error(error)
          results.push({
            id: identity.id,
            status: 'failed',
            durationMs,
            error: summaryError(error),
          })
          if (plan.transactional) throw error
          if (!options.continueOnFailure) break
        }
      }
    }

    let rolledBack = false
    if (plan.transactional) {
      try {
        await adapter.transaction(execute)
      } catch (error) {
        if (failed.size === 0) throw error
        rolledBack = true
      }
    } else {
      await execute(adapter.root)
    }
    const migrations = rolledBack
      ? results.map((result) =>
          result.status === 'applied' ? { ...result, status: 'rolled_back' as const } : result,
        )
      : results
    const actual = new Map(migrations.map((result) => [result.id, result]))
    for (const identity of plan.migrations) {
      const result = actual.get(identity.id)
      if (result)
        await plugins.afterMigration(migrationContext(adapter.root, identity, false), result)
    }
    for (const warning of runtimeWarnings) await plugins.warning(warning)
    const applied = plan.migrations.filter(({ id }) => actual.get(id)?.status === 'applied')
    if (applied.length > 0) await plugins.storeWrite({ applied, rolledBack: reversed })
    const skippedRegistry = registry && actual.get(registry.migration.id)?.status === 'skipped'
    return {
      plan: { ...plan, warnings: [...plan.warnings, ...runtimeWarnings] },
      migrations,
      status: rolledBack || skippedRegistry ? 'failed' : failed.size === 0 ? 'ok' : 'partial',
      ...findings,
    }
  })
}

async function loadReversals(
  migration: LoadedMigration,
  graph: MigrationGraph,
  local: ReadonlyMap<string, LoadedMigration>,
  context: CommandContext,
): Promise<LoadedMigration[]> {
  if (!migration.rollback) return []
  const { mode, target, reversals } = migration.rollback
  const active = activeDependentIds(graph, target)
  if (mode === 'cascade' && active.some((id) => !reversals.includes(id))) {
    throw new Error(
      'Rollback cascade omits active dependents: ' +
        active.filter((id) => !reversals.includes(id)).join(', '),
    )
  }
  if (mode === 'compensate' && (reversals.length !== 1 || reversals[0] !== target)) {
    throw new Error('Compensation must reverse only its target')
  }
  if (mode === 'compensate' && active.length > 0) {
    context.notifyWarning({
      code: 'ACTIVE_DEPENDENTS',
      migrationId: migration.id,
      message: 'Compensation leaves active dependents: ' + active.join(', '),
    })
  }
  return verifyReversals(
    graph,
    local,
    mode === 'cascade' ? [...active, target] : reversals,
    context.config.hashing,
    context.config.dynamicModels,
  )
}

export interface ResolveOptions {
  readonly id: string
  readonly hash?: string
  readonly reason?: string
  readonly actor?: string
}

export interface ReshapeOptions extends Omit<ResolveOptions, 'id'> {
  readonly id?: string
  readonly ids?: readonly string[]
  readonly from?: string
  readonly to?: string
  readonly accept?: string
  readonly drop?: string
}

function audit(options: Pick<ResolveOptions, 'reason' | 'actor'>) {
  return {
    actor: options.actor ?? process.env.USER ?? process.env.USERNAME ?? 'local-operator',
    ...(options.reason === undefined ? {} : { reason: options.reason }),
  }
}

export async function resolveHash(context: CommandContext, options: ResolveOptions) {
  const adapter = database(context)
  const store = createStore(adapter, context.config.store)
  return store.withLock(async (owner) => {
    const record = (await store.read()).find((item) => item.meta.id === options.id)
    if (record && registryOwned(record.meta)) {
      throw new Error('Registry-owned hashes must be managed through dynamicModels')
    }
    const local = await discoverMigrations(context.config.migrationsDir, context.config.hashing)
    const migration = local.find((item) => item.id === options.id)
    if (!migration)
      throw new Error('Cannot resolve a hash without a local migration: ' + options.id)
    if (options.hash !== undefined && options.hash !== migration.hash) {
      throw new Error('The supplied hash does not match the currently observed migration file')
    }
    await saveResolution(store, adapter.root, owner, migration, audit(options))
    return { id: migration.id, hash: migration.hash }
  })
}

async function saveResolution(
  store: MigrationStore,
  session: DatabaseSession,
  owner: string,
  migration: MigrationIdentity,
  info: ReturnType<typeof audit>,
): Promise<void> {
  await store.acceptHash(session, owner, migration.id, migration.hash, info)
}

export async function reshapeHash(context: CommandContext, options: ReshapeOptions) {
  if (options.ids !== undefined || options.from !== undefined || options.to !== undefined) {
    return reshapeBatch(context, options)
  }
  if (!options.id) throw new Error('Choose a migration ID, IDs, or a --from/--to range to reshape')
  const id = options.id
  if (Boolean(options.accept) === Boolean(options.drop)) {
    throw new Error('Choose exactly one accepted hash to add or drop')
  }
  const adapter = database(context)
  const store = createStore(adapter, context.config.store)
  return store.withLock(async (owner) => {
    const record = (await store.read()).find((item) => item.meta.id === id)
    if (record && registryOwned(record.meta)) {
      throw new Error('Registry-owned hashes must be managed through dynamicModels')
    }
    if (options.accept) {
      await store.acceptHash(adapter.root, owner, id, options.accept, audit(options))
      return { id, added: options.accept }
    }
    await store.dropHash(adapter.root, owner, id, options.drop!, audit(options))
    return { id, removed: options.drop! }
  })
}

async function reshapeBatch(context: CommandContext, options: ReshapeOptions) {
  if (options.id !== undefined) throw new Error('Choose either a migration ID or a batch')
  if (options.accept || options.drop) {
    throw new Error('Batch reshape accepts each observed local hash; omit accept and drop')
  }
  const adapter = database(context)
  const store = createStore(adapter, context.config.store)
  const local = new Map(
    (await discoverMigrations(context.config.migrationsDir, context.config.hashing)).map(
      (migration) => [migration.id, migration],
    ),
  )
  return store.withLock(async (owner) => {
    const records = await store.read()
    const recorded = new Map(records.map((record) => [record.meta.id, record]))
    const ids = new Set(options.ids ?? [])
    if (options.from !== undefined || options.to !== undefined) {
      const graph = buildGraph([...local.values()], records)
      for (const bound of [options.from, options.to]) {
        if (bound !== undefined && !recorded.has(bound))
          throw new Error('Reshape range bound is not a recorded migration: ' + bound)
      }
      const range = rangeIds(graph, options.from, options.to).filter((id) => recorded.has(id))
      if (range.length === 0) throw new Error('Reshape range selects no recorded migrations')
      for (const id of range) ids.add(id)
    }
    if (ids.size === 0) throw new Error('Batch reshape requires at least one migration ID')
    const selected = [...ids].sort()
    for (const id of selected) {
      const record = recorded.get(id)
      if (record && registryOwned(record.meta)) {
        throw new Error('Registry-owned hashes must be managed through dynamicModels')
      }
      if (!local.has(id)) throw new Error('Cannot reshape without a local migration: ' + id)
    }
    const info = audit(options)
    return adapter.transaction(async (session) => {
      const added: { id: string; added: string }[] = []
      for (const id of selected) {
        const hash = local.get(id)!.hash
        const record = recorded.get(id)
        if (record && (record.hash === hash || record.acceptedHashes?.includes(hash))) continue
        await store.acceptHash(session, owner, id, hash, info)
        added.push({ id, added: hash })
      }
      return added
    })
  })
}

export async function recover(context: CommandContext, options: RecoveryOptions) {
  const adapter = database(context)
  const store = createStore(adapter, context.config.store)
  if (options.action !== 'release-lock') {
    const record = (await store.read()).find((item) => item.meta.id === options.id)
    if (record && registryOwned(record.meta)) {
      throw new Error('Registry-owned attempts require dynamicModels recovery')
    }
  }
  await store.recover(options)
}

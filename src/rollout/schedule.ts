import { buildGraph, planMigrations, type RecordedMigration } from '../migrate/graph'
import type { MigrationIdentity, PlanBlocker } from '../types'
import type { RolloutEnvironment } from './project'

export interface RolloutStep {
  readonly namespace: string
  readonly migrationIds: readonly string[]
  readonly prerequisites: readonly string[]
  readonly blockers: readonly PlanBlocker[]
}

export interface RolloutSchedule extends RolloutEnvironment {
  readonly steps: readonly RolloutStep[]
}

export function scheduleRollout(
  local: readonly MigrationIdentity[],
  groups: readonly string[],
  environment: RolloutEnvironment,
): RolloutSchedule {
  const definitions = new Map(local.map((migration) => [migration.id, migration]))
  const history = new Map(
    environment.applied.map((id) => [id, appliedRecord(definitions.get(id)!)]),
  )
  let graph = buildGraph(local, [...history.values()])
  const steps: RolloutStep[] = []
  while (graph.order.some((id) => !history.has(id))) {
    const ready = groups
      .map((namespace) => {
        const selection = new Set<string>()
        let pending = 0
        for (const id of graph.order) {
          const node = graph.nodes.get(id)!
          if (history.has(id) || node.meta.namespace !== namespace) continue
          pending++
          if (
            node.dependencies.every(
              (dependency) => history.has(dependency) || selection.has(dependency),
            )
          ) {
            selection.add(id)
          }
        }
        return { namespace, selection, pending }
      })
      .filter(({ selection }) => selection.size)
    // Prefer finishing a whole group over splitting an earlier group unnecessarily.
    const { namespace, selection } =
      ready.find((item) => item.pending === item.selection.size) ?? ready[0]!
    const plan = planMigrations(graph, { namespace: [namespace], only: [...selection] })
    const migrationIds = plan.migrations.map((migration) => migration.id)
    const prerequisites = [
      ...new Set(
        migrationIds.flatMap((id) =>
          graph.nodes.get(id)!.dependencies.filter((dependency) => !selection.has(dependency)),
        ),
      ),
    ]
    steps.push({ namespace, migrationIds, prerequisites, blockers: plan.blockers })
    for (const migration of plan.migrations) history.set(migration.id, appliedRecord(migration))
    graph = buildGraph(local, [...history.values()])
  }
  return { ...environment, steps }
}

function appliedRecord(migration: MigrationIdentity): RecordedMigration {
  return { meta: migration, hash: migration.hash, status: 'applied' }
}

import { buildGraph, type MigrationGraph } from '../migrate/graph'
import type { MigrationIdentity, MigrationMeta } from '../types'
import { scheduleRollout, type RolloutSchedule } from './schedule'

export interface RolloutMigration extends Pick<
  MigrationMeta,
  'id' | 'name' | 'namespace' | 'createdAt' | 'dependsOn' | 'supersedes'
> {
  readonly upBody?: string
  readonly downBody?: string
  /** Explicit operator confirmation for the current handler bodies. */
  readonly reviewed?: boolean
}

export interface RolloutEnvironment {
  readonly name: string
  readonly applied: readonly string[]
}

export interface RolloutProject {
  readonly version: 1
  readonly groups: readonly string[]
  readonly migrations: readonly RolloutMigration[]
  readonly environments: readonly RolloutEnvironment[]
  readonly workflow?: boolean
}

export interface RolloutDiagnostic {
  readonly code: 'INVALID_PROJECT' | 'CONFLICTING_REPLACEMENTS' | 'GROUP_REENTRY'
  readonly message: string
}

export interface RolloutAnalysis {
  readonly graph?: MigrationGraph
  readonly diagnostics: readonly RolloutDiagnostic[]
  readonly environments: readonly RolloutSchedule[]
}

const labelPattern = /^(?=.{1,63}$)[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*(?![\s\S])/
const idPattern = /^[a-z][a-z0-9]{1,31}(?![\s\S])/

function distinctStrings(values: readonly string[], pattern: RegExp, label: string): void {
  if (
    !Array.isArray(values) ||
    values.some((value) => typeof value !== 'string' || !pattern.test(value))
  )
    throw new Error(`Invalid ${label}`)
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label}`)
}

function identities(project: RolloutProject): MigrationIdentity[] {
  if (project.version !== 1) throw new Error('Unsupported rollout project version')
  if (project.workflow !== undefined && typeof project.workflow !== 'boolean')
    throw new Error('Invalid workflow option')
  distinctStrings(project.groups, labelPattern, 'namespace')
  distinctStrings(
    project.environments.map((environment) => environment.name),
    labelPattern,
    'environment',
  )
  distinctStrings(
    project.migrations.map((migration) => migration.id),
    idPattern,
    'migration ID',
  )
  distinctStrings(
    project.migrations.map((migration) => migration.name),
    labelPattern,
    'migration name',
  )
  const migrations = project.migrations.map((migration) => {
    const {
      id,
      name,
      namespace,
      createdAt,
      dependsOn = [],
      supersedes = [],
      upBody,
      downBody,
      reviewed,
    } = migration
    if (!project.groups.includes(namespace))
      throw new Error(`Unknown namespace for migration ${id}`)
    const date = new Date(createdAt)
    if (
      typeof createdAt !== 'string' ||
      !Number.isFinite(date.getTime()) ||
      (date.toISOString() !== createdAt && date.toISOString().replace('.000Z', 'Z') !== createdAt)
    )
      throw new Error(`Invalid UTC timestamp for migration ${id}`)
    distinctStrings(dependsOn, idPattern, 'dependency ID')
    distinctStrings(supersedes, idPattern, 'superseded ID')
    if ([upBody, downBody].some((body) => body !== undefined && typeof body !== 'string'))
      throw new Error(`Invalid handler body for migration ${id}`)
    if (reviewed !== undefined && typeof reviewed !== 'boolean')
      throw new Error(`Invalid review status for migration ${id}`)
    return {
      id,
      name,
      namespace,
      createdAt,
      dependsOn,
      supersedes,
      filePath: `${id}_${name}.ts`,
      hash: '',
    }
  })
  for (const { name, applied } of project.environments) {
    distinctStrings(applied, idPattern, 'applied migration ID')
    if (applied.some((id) => !migrations.some((migration) => migration.id === id)))
      throw new Error(`Unknown applied migration in ${name}`)
  }
  return migrations
}

export function analyzeRollout(project: RolloutProject): RolloutAnalysis {
  const diagnostics: RolloutDiagnostic[] = []
  try {
    const local = identities(project)
    const graph = buildGraph(local)
    const replacements = new Map<string, string>()
    for (const migration of local) {
      for (const target of migration.supersedes ?? []) {
        const previous = replacements.get(target)
        if (previous)
          diagnostics.push({
            code: 'CONFLICTING_REPLACEMENTS',
            message: `Conflicting replacements for ${target}: ${previous} and ${migration.id}`,
          })
        replacements.set(target, migration.id)
      }
    }
    const environments = project.environments.map((environment) =>
      scheduleRollout(local, project.groups, environment),
    )
    const schedules = [
      ...environments,
      scheduleRollout(local, project.groups, { name: 'fresh ledger', applied: [] }),
    ]
    for (const { name, steps } of schedules) {
      const groups = steps.map((step) => step.namespace)
      if (groups.length !== new Set(groups).size)
        diagnostics.push({
          code: 'GROUP_REENTRY',
          message: `The rollout for ${name} needs multiple passes through a namespace. Split the namespace or run separate selections.`,
        })
    }
    return { graph, diagnostics, environments }
  } catch (error) {
    return { diagnostics: [{ code: 'INVALID_PROJECT', message: String(error) }], environments: [] }
  }
}

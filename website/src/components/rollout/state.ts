import {
  analyzeRollout,
  type RolloutMigration,
  type RolloutProject,
} from '../../../../src/rollout/project'

export const handlerSuggestions = [
  ['expand', 'Add compatible schema before new application code uses it.'],
  ['data', 'Confirm old and new writers remain compatible and the backfill can safely repeat.'],
  ['index', 'Verify the database supports the chosen online index operation and lock budget.'],
  ['verify', 'Require a parity or readiness check before proceeding.'],
  ['contract', 'Wait until old readers, old writers, and the rollback window are gone.'],
  ['custom', 'Record the prerequisites and operator evidence for this handler.'],
] as const

export function createRolloutExample(singleGroup = false): RolloutProject {
  const groups = singleGroup ? ['release'] : ['pre-deploy', 'during-deploy', 'post-deploy']
  const createdAt = '2026-01-01T00:00:00Z'
  const expand = { id: 'expand1', name: 'expand-email', namespace: groups[0]!, createdAt }
  return {
    version: 1,
    groups,
    migrations: singleGroup
      ? [expand]
      : [
          expand,
          {
            id: 'data1',
            name: 'backfill-email',
            namespace: 'during-deploy',
            createdAt,
            dependsOn: ['expand1'],
          },
          {
            id: 'verify1',
            name: 'verify-email-parity',
            namespace: 'post-deploy',
            createdAt,
            dependsOn: ['data1'],
          },
          {
            id: 'contract1',
            name: 'retire-old-email',
            namespace: 'post-deploy',
            createdAt,
            dependsOn: ['verify1'],
          },
        ],
    environments: singleGroup
      ? [{ name: 'production', applied: [] }]
      : [
          { name: 'preview', applied: ['expand1'] },
          { name: 'production', applied: [] },
        ],
  }
}

export function createHandlerId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return 'c' + Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function instantiateRolloutExample(singleGroup: boolean): RolloutProject {
  const example = createRolloutExample(singleGroup)
  const ids = new Map(example.migrations.map(({ id }) => [id, createHandlerId()]))
  const remap = (id: string) => ids.get(id)!
  return {
    ...example,
    migrations: example.migrations.map((migration) => ({
      ...migration,
      id: remap(migration.id),
      ...(migration.dependsOn && { dependsOn: migration.dependsOn.map(remap) }),
      ...(migration.supersedes && { supersedes: migration.supersedes.map(remap) }),
    })),
    environments: example.environments.map((environment) => ({
      ...environment,
      applied: environment.applied.map(remap),
    })),
  }
}

export function renameGroup(project: RolloutProject, from: string, to: string): RolloutProject {
  const groups = project.groups.map((namespace) => (namespace === from ? to : namespace))
  validateNames({ ...project, groups, migrations: [], environments: [] })
  return {
    ...project,
    groups,
    migrations: project.migrations.map((migration) =>
      migration.namespace === from ? { ...migration, namespace: to } : migration,
    ),
  }
}

export function renameEnvironment(
  project: RolloutProject,
  from: string,
  to: string,
): RolloutProject {
  const environments = project.environments.map((item) =>
    item.name === from ? { ...item, name: to } : item,
  )
  validateNames({
    ...project,
    groups: [],
    migrations: [],
    environments: environments.map(({ name }) => ({ name, applied: [] })),
  })
  return { ...project, environments }
}

function validateNames(project: RolloutProject) {
  const [error] = analyzeRollout(project).diagnostics
  if (error) throw new Error(error.message)
}

export function removeMigration(project: RolloutProject, target: string): RolloutProject {
  return {
    ...project,
    migrations: project.migrations
      .filter(({ id }) => id !== target)
      .map((migration) => ({
        ...migration,
        ...(migration.dependsOn && {
          dependsOn: migration.dependsOn.filter((id) => id !== target),
        }),
        ...(migration.supersedes && {
          supersedes: migration.supersedes.filter((id) => id !== target),
        }),
      })),
    environments: project.environments.map((environment) => ({
      ...environment,
      applied: environment.applied.filter((id) => id !== target),
    })),
  }
}

export function updateHandler(
  project: RolloutProject,
  target: string,
  patch: Partial<Omit<RolloutMigration, 'id'>>,
): RolloutProject {
  return {
    ...project,
    migrations: project.migrations.map((migration) => {
      if (migration.id !== target) return migration
      const updated = { ...migration, ...patch }
      if (updated.upBody !== migration.upBody || updated.downBody !== migration.downBody)
        return { ...updated, reviewed: false }
      return updated
    }),
  }
}

export function moveMigration(
  project: RolloutProject,
  target: string,
  namespace: string,
): RolloutProject {
  return updateHandler(project, target, { namespace })
}

export function importRollout(source: string): RolloutProject {
  const project = JSON.parse(source) as RolloutProject
  const errors = analyzeRollout(project).diagnostics.filter(({ code }) => code !== 'GROUP_REENTRY')
  if (errors.length) throw new Error(errors.map(({ message }) => message).join('\n'))
  return project
}

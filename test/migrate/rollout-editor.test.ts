import { expect, test } from 'bun:test'
import {
  createHandlerId,
  createRolloutExample,
  importRollout,
  instantiateRolloutExample,
  moveMigration,
  removeMigration,
  renameEnvironment,
  renameGroup,
  updateHandler,
} from '../../website/src/components/rollout/state'
import { analyzeRollout } from '../../src/rollout/project'
import { exportRollout } from '../../src/rollout/export'

test('moves handlers and renames groups without losing inbound dependencies', () => {
  const example = createRolloutExample()
  const moved = moveMigration(example, 'expand1', 'during-deploy')
  const renamed = renameGroup(moved, 'during-deploy', 'release')
  expect(renamed.migrations.find(({ id }) => id === 'expand1')?.namespace).toBe('release')
  expect(renamed.migrations.find(({ id }) => id === 'data1')?.dependsOn).toEqual(['expand1'])
  expect(renamed.groups).toContain('release')
  expect(analyzeRollout(renamed).diagnostics).toEqual([])
})

test('rejects namespace collisions and invalid labels without reassigning handlers', () => {
  const project = createRolloutExample()
  expect(() => renameGroup(project, 'pre-deploy', 'during-deploy')).toThrow('Duplicate namespace')
  expect(() => renameGroup(project, 'pre-deploy', 'invalid label')).toThrow('Invalid namespace')
  expect(project.migrations[0]?.namespace).toBe('pre-deploy')
  expect(project.migrations[1]?.namespace).toBe('during-deploy')
})

test('renames environments without merging destination histories', () => {
  const project = createRolloutExample()
  expect(() => renameEnvironment(project, 'preview', 'production')).toThrow('Duplicate environment')
  expect(() => renameEnvironment(project, 'preview', '')).toThrow('Invalid environment')
  expect(renameEnvironment(project, 'preview', 'staging').environments).toEqual([
    { name: 'staging', applied: ['expand1'] },
    { name: 'production', applied: [] },
  ])
})

test('exports only reopenable project JSON when diagnostics block export', () => {
  const project = updateHandler(createRolloutExample(), 'expand1', { dependsOn: ['unknown1'] })
  expect(() => exportRollout(project)).toThrow()
  expect(() => importRollout(JSON.stringify(project))).toThrow()
  const repaired = updateHandler(project, 'expand1', { dependsOn: [] })
  expect(importRollout(exportRollout(repaired).files['rollout.json']!)).toEqual(repaired)
})

test('removes handlers from inbound edges and environment history', () => {
  const removed = removeMigration(createRolloutExample(), 'expand1')
  expect(removed.migrations.find(({ id }) => id === 'data1')?.dependsOn).toEqual([])
  expect(removed.environments.every(({ applied }) => !applied.includes('expand1'))).toBe(true)
  expect(analyzeRollout(removed).diagnostics).toEqual([])
})

test('keeps verification prerequisites and requires another selection when a group reenters', () => {
  const project = moveMigration(createRolloutExample(), 'verify1', 'pre-deploy')
  const analysis = analyzeRollout(project)
  expect(analysis.diagnostics.some(({ code }) => code === 'GROUP_REENTRY')).toBe(true)
  expect(
    analysis.environments
      .find(({ name }) => name === 'production')
      ?.steps.map(({ namespace }) => namespace),
  ).toEqual(['pre-deploy', 'during-deploy', 'pre-deploy', 'post-deploy'])
  expect(analysis.graph?.nodes.get('verify1')?.dependencies).toEqual(['data1'])
})

test('round-trips drafts without executable workflows and resets review on body edits', () => {
  const project = { ...createRolloutExample(true), workflow: true }
  const draft = exportRollout(project).files
  expect(importRollout(draft['rollout.json']!)).toEqual(project)
  expect(draft['.github/workflows/zenlev-rollout.yml']).toBeUndefined()
  const reviewed = updateHandler(
    updateHandler(project, 'expand1', { upBody: 'await ctx.applyChange()' }),
    'expand1',
    { reviewed: true },
  )
  expect(exportRollout(reviewed).files['.github/workflows/zenlev-rollout.yml']).toBeDefined()
  const changed = updateHandler(reviewed, 'expand1', { downBody: 'await ctx.undoChange()' })
  expect(changed.migrations[0]?.reviewed).toBe(false)
  expect(exportRollout(changed).files['.github/workflows/zenlev-rollout.yml']).toBeUndefined()
})

test('assigns new stable identities to each exportable project and remaps history', () => {
  const projects = [
    instantiateRolloutExample(false),
    instantiateRolloutExample(false),
    instantiateRolloutExample(true),
  ]
  const ids = [
    ...projects.flatMap(({ migrations }) => migrations.map(({ id }) => id)),
    createHandlerId(),
  ]
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids.every((id) => /^c[0-9a-f]{24}$/.test(id))).toBe(true)
  for (const project of projects) {
    expect(analyzeRollout(project).diagnostics).toEqual([])
    expect(importRollout(exportRollout(project).files['rollout.json']!)).toEqual(project)
  }
  expect(projects[0]!.environments[0]!.applied).toEqual([projects[0]!.migrations[0]!.id])
  expect(projects[0]!.migrations[1]!.dependsOn).toEqual([projects[0]!.migrations[0]!.id])
})

test.each(['return undefined;', 'return void ctx;', 'void 0;'])(
  'keeps reviewed no-op bodies out of executable files: %s',
  (noop) => {
    const project = createRolloutExample(true)
    const draft = updateHandler(project, 'expand1', { upBody: noop })
    const draftProject = updateHandler(draft, 'expand1', { reviewed: true })
    expect(Object.keys(exportRollout(draftProject).files)).toContain(
      'drafts/expand1_expand-email.ts.txt',
    )
    const executable = updateHandler(project, 'expand1', {
      upBody: "ctx.reporter.info('ready')",
      downBody: noop,
    })
    const executableProject = updateHandler(executable, 'expand1', { reviewed: true })
    const source = exportRollout(executableProject).files['migrations/expand1_expand-email.ts']
    expect(source).toContain('export async function up')
    expect(source).not.toContain('export async function down')
  },
)

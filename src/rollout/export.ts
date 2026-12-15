import { renderMigrationSource } from '../migrate/template'
import { analyzeRollout, type RolloutProject } from './project'

export interface RolloutFiles {
  readonly files: Readonly<Record<string, string>>
}

function executableBody(body?: string): boolean {
  const statements = body?.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '') ?? ''
  return statements
    .split(/[;{}\r\n]/)
    .some(
      (statement) =>
        !/^(?:return(?:\s+undefined)?|(?:return\s+)?void\s+(?:ctx|0))?$/.test(statement.trim()),
    )
}

export function exportRollout(project: RolloutProject): RolloutFiles {
  const analysis = analyzeRollout(project)
  const errors = analysis.diagnostics.filter((diagnostic) => diagnostic.code !== 'GROUP_REENTRY')
  if (errors.length) throw new Error(errors.map((error) => error.message).join('\n'))
  const graph = analysis.graph!
  const historical = new Set(project.environments.flatMap(({ applied }) => applied))
  const drafts = new Set(
    project.migrations
      .filter((migration) => migration.reviewed !== true || !executableBody(migration.upBody))
      .map((migration) => migration.id),
  )
  let previousSize: number
  do {
    previousSize = drafts.size
    for (const { id, dependsOn = [], supersedes = [] } of project.migrations) {
      const node = graph.nodes.get(id)!
      const references = [...dependsOn, ...supersedes, ...node.dependencies]
      // Do not reactivate archived migrations by leaving out their replacement.
      if (node.supersededBy && drafts.has(node.supersededBy)) drafts.add(id)
      if (references.some((reference) => drafts.has(reference))) drafts.add(id)
    }
  } while (previousSize !== drafts.size)

  const files: Record<string, string> = { 'rollout.json': JSON.stringify(project, null, 2) + '\n' }
  for (const {
    id,
    name,
    namespace,
    createdAt,
    dependsOn = [],
    supersedes = [],
    upBody,
    downBody,
  } of project.migrations) {
    const draft = drafts.has(id)
    const directory = historical.has(id) ? 'historical' : 'migrations'
    const filePath = draft ? `drafts/${id}_${name}.ts.txt` : `${directory}/${id}_${name}.ts`
    const body =
      !draft && upBody ? upBody : "  throw new Error('Complete this draft migration before use')"
    files[filePath] = renderMigrationSource(
      { id, name, namespace, createdAt, dependsOn, supersedes },
      body,
      !draft && executableBody(downBody) ? downBody : undefined,
    )
  }

  const instructions = [
    '# Rollout',
    '',
    'Stage the new files from migrations/ in the configured migration directory. Draft files are not executable.',
    'Never overwrite a ledger-registered migration file. Keep the exact originals already in your repository.',
    'The historical/ directory contains reference copies, not authenticated originals. For a fresh destination, stage canonical originals from source control. If none exist, review the corresponding reference copies before staging them on that destination for the first time.',
    'Before every apply, compare the live plan with this selection and confirm application compatibility, database safety, and operator approval.',
  ]
  const plans: string[] = []
  for (const { name, steps } of analysis.environments) {
    instructions.push('', `## ${name}`)
    if (!steps.length)
      instructions.push('', 'No pending effective migrations in the supplied history.')
    for (const { namespace, migrationIds, blockers } of steps) {
      instructions.push('', `### ${namespace}: ${migrationIds.join(', ')}`)
      const withheld = migrationIds.filter((id) => drafts.has(id))
      if (withheld.length) instructions.push('', `Drafts excluded: ${withheld.join(', ')}.`)
      const ready = migrationIds.filter((id) => !drafts.has(id))
      if (!ready.length || blockers.length) {
        instructions.push(
          '',
          'Resolve draft migrations or outstanding blockers before running this selection.',
        )
        continue
      }
      const prerequisites = new Set(
        ready.flatMap((id) =>
          graph.nodes.get(id)!.dependencies.filter((dep) => !ready.includes(dep)),
        ),
      )
      if (prerequisites.size)
        instructions.push(
          '',
          `Confirm prerequisites are applied: ${[...prerequisites].join(', ')}.`,
        )
      const command = `bunx --no-install zenlev migrate apply --env ${name} --namespace ${namespace} --only ${ready.join(',')}`
      const plan = `${command} --plan-only`
      instructions.push(
        '',
        `Plan ${plans.length + 1}:`,
        '',
        '```sh',
        plan,
        '```',
        '',
        'Apply only after approval:',
        '',
        '```sh',
        command,
        '```',
      )
      plans.push(plan)
    }
  }
  files['rollout.md'] = instructions.join('\n') + '\n'
  if (project.workflow && plans.length)
    files['.github/workflows/zenlev-rollout.yml'] = workflow(plans)
  return { files }
}

function workflow(plans: readonly string[]): string {
  const options = plans.map((_, index) => `          - '${index + 1}'`).join('\n')
  const commands = plans.map((plan, index) => `            ${index + 1}) ${plan} ;;`).join('\n')
  return `# Example: configure database connectivity for the selected Zenlev environment before use.
name: Zenlev rollout plan
on:
  workflow_dispatch:
    inputs:
      step:
        description: Ordered selection number from rollout.md
        required: true
        type: choice
        options:
${options}
permissions:
  contents: read
jobs:
  plan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - name: Review live migration plan
        env:
          ROLLOUT_STEP: \${{ inputs.step }}
        run: |
          case "$ROLLOUT_STEP" in
${commands}
            *) exit 1 ;;
          esac
`
}

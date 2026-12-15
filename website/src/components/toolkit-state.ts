import { analyzeRollout } from '../../../src/rollout/project'

export const toolkitSteps = [
  { id: 'lint', label: 'Linting', title: 'Check queries', detail: 'ZModel + SQL' },
  { id: 'testing', label: 'Testing', title: 'Verify policies', detail: 'Mock → database' },
  { id: 'migrate', label: 'Migrations', title: 'Plan a rollout', detail: 'Three release stages' },
  { id: 'agents', label: 'Agent Skills', title: 'Guide reviews', detail: 'Packaged guidance' },
] as const

export const lintExamples = [
  {
    label: 'Direct query',
    result: 'no-direct-kysely',
    description:
      'Lint flags a direct query in application code. It does not intercept runtime traffic.',
  },
  {
    label: 'Use client',
    result: 'Project rule satisfied',
    description: 'The ZenStack client path satisfies this rule. Access policies still need tests.',
  },
] as const

export const testingExamples = [
  {
    label: 'Typed mock',
    result: 'Stubbed response',
    description: 'The typed mock returns a fixture without executing the database policy.',
  },
  {
    label: 'Owner',
    result: '1 record returned',
    description: 'The owner reads their own record under this example policy.',
  },
  {
    label: 'Other user',
    result: '0 records returned',
    description:
      'The same query under another identity runs the policy, which filters out the record.',
  },
] as const

export const skillTasks = {
  Lint: {
    skill: 'zenlev-linting',
    description: 'Review application queries against configured lint rules.',
  },
  Test: {
    skill: 'zenlev-testing',
    description: 'Choose a typed mock or an isolated database for the behavior under test.',
  },
  Migrate: {
    skill: 'zenlev-deployment-planning',
    description: 'Check prerequisites and release windows before proposing a plan.',
  },
}

export function activeSkill(task: keyof typeof skillTasks, inventory: readonly string[]) {
  const { skill } = skillTasks[task]
  return inventory.find((name) => name === skill)
}

export const ledgers = {
  Preview: ['expand1', 'backfill1'],
  Production: [],
} as const

const createdAt = '2026-01-01T00:00:00.000Z'
const { graph } = analyzeRollout({
  version: 1,
  groups: ['pre-deploy', 'during-deploy', 'post-deploy'],
  environments: [
    { name: 'preview', applied: ledgers.Preview },
    { name: 'production', applied: ledgers.Production },
  ],
  migrations: [
    { id: 'expand1', name: 'add-column', namespace: 'pre-deploy', createdAt },
    {
      id: 'backfill1',
      name: 'backfill-v1',
      namespace: 'during-deploy',
      createdAt,
      dependsOn: ['expand1'],
    },
    {
      id: 'backfill2',
      name: 'backfill-v2',
      namespace: 'during-deploy',
      createdAt: '2026-01-02T00:00:00.000Z',
      dependsOn: ['expand1'],
      supersedes: ['backfill1'],
    },
    {
      id: 'index1',
      name: 'build-index',
      namespace: 'during-deploy',
      createdAt,
      dependsOn: ['expand1'],
    },
    {
      id: 'retire1',
      name: 'retire-old-column',
      namespace: 'post-deploy',
      createdAt,
      dependsOn: ['backfill1', 'index1'],
    },
  ],
})
if (!graph) throw new Error('The example rollout graph is invalid')
export const rolloutGraph = graph

export function advanceRollout(applied: readonly string[], id: string): readonly string[] {
  const node = rolloutGraph.nodes.get(id)
  if (
    !node ||
    node.supersededBy ||
    applied.includes(id) ||
    node.dependencies.some((dependency) => !applied.includes(dependency))
  )
    return applied
  return [...applied, id]
}

type Ledger = keyof typeof ledgers

interface RolloutDemoState {
  ledger: Ledger
  appliedByLedger: Readonly<Record<Ledger, readonly string[]>>
  selected: string
}

type RolloutDemoAction =
  | { type: 'ledger'; ledger: Ledger }
  | { type: 'select'; id: string }
  | { type: 'advance' }
  | { type: 'reset' }

export const initialRolloutDemo: RolloutDemoState = {
  ledger: 'Production',
  appliedByLedger: ledgers,
  selected: 'expand1',
}

export function updateRolloutDemo(
  state: RolloutDemoState,
  action: RolloutDemoAction,
): RolloutDemoState {
  const { ledger, appliedByLedger, selected } = state
  switch (action.type) {
    case 'ledger':
      return { ...state, ledger: action.ledger }
    case 'select':
      return { ...state, selected: action.id }
    case 'advance': {
      const applied = advanceRollout(appliedByLedger[ledger], selected)
      if (applied === appliedByLedger[ledger]) return state
      return { ...state, appliedByLedger: { ...appliedByLedger, [ledger]: applied } }
    }
    case 'reset':
      return {
        ...state,
        selected: initialRolloutDemo.selected,
        appliedByLedger: { ...appliedByLedger, [ledger]: ledgers[ledger] },
      }
  }
}

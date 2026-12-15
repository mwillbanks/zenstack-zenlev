import { useReducer } from 'react'
import { RolloutGraph } from './rollout/graph'
import { DemoChoices } from './toolkit-demos'
import {
  advanceRollout,
  initialRolloutDemo,
  updateRolloutDemo,
  rolloutGraph,
} from './toolkit-state'

const ledgerNames = ['Preview', 'Production'] as const
const releaseGates: Readonly<Record<string, string>> = {
  expand1: 'Check lock impact before adding the column.',
  backfill2: 'Confirm all writers support both columns before copying data.',
  index1: 'Check online index support for your database.',
  retire1: 'Confirm old writers have drained and the rollback window has closed.',
}

export function DeploymentGraph() {
  const [{ ledger, appliedByLedger, selected }, dispatch] = useReducer(
    updateRolloutDemo,
    initialRolloutDemo,
  )
  const applied = appliedByLedger[ledger]
  const blocked = rolloutGraph.order.filter(
    (id) => !applied.includes(id) && advanceRollout(applied, id) === applied,
  )
  const next = advanceRollout(applied, selected)
  const node = rolloutGraph.nodes.get(selected)!
  return (
    <div className="toolkit-demo toolkit-rollout">
      <DemoChoices
        label="Destination ledger"
        options={ledgerNames}
        selected={ledger}
        onChange={(ledger) => dispatch({ type: 'ledger', ledger })}
      />
      <RolloutGraph
        graph={rolloutGraph}
        selectedId={selected}
        onSelect={(id) => dispatch({ type: 'select', id })}
        applied={applied}
        blocked={blocked}
        horizontal
      />
      <div className="toolkit-choices">
        <button type="button" onClick={() => dispatch({ type: 'reset' })}>
          Reset simulation
        </button>
        <button
          type="button"
          disabled={next === applied}
          onClick={() => dispatch({ type: 'advance' })}
        >
          Simulate {node.meta.name.replaceAll('-', ' ')} →
        </button>
      </div>
      <p aria-live="polite">
        {ledger} ledger:{' '}
        {applied.includes('backfill1') ? 'Backfill v1 was recorded.' : 'Backfill v1 was not run.'}{' '}
        {blocked.includes(selected)
          ? 'Apply the missing prerequisites first.'
          : releaseGates[selected]}
      </p>
    </div>
  )
}

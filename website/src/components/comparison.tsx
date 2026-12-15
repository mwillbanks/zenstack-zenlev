import { Link } from '@tanstack/react-router'

const cases = [
  {
    label: 'Select a release window',
    question: 'The new email column is safe. Removing the old one would break live workers.',
    pending:
      'Use separate release artifacts or pipeline gates to control which migrations reach the destination. A linear up and down sequence is enough when every pending change is safe together.',
    zenlev:
      'Merge all stages in one reviewed change. Select the pre-deploy namespace now and leave backfill and cleanup for later pipeline runs.',
  },
  {
    label: 'Check prerequisites',
    question: 'Someone selects cleanup before the independent index has finished.',
    pending:
      'A pending sequence runs earlier work first. When you use independently gated jobs, coordinate their prerequisites in the pipeline.',
    zenlev:
      'Cleanup declares both the backfill and index as prerequisites. Zenlev reports missing work outside the selection instead of silently including it.',
  },
  {
    label: 'Replace a backfill',
    question: 'Preview ran v1. Production has not. A better backfill is ready.',
    pending:
      'Keep applied migrations intact. Add a corrective migration, or coordinate a baseline for fresh destinations.',
    zenlev:
      'Declare that v2 supersedes v1. Production can use v2 without running v1. Preview retains the recorded v1 execution. Test both paths: replacement does not undo v1.',
  },
] as const

export function ToolkitComparison() {
  return (
    <section className="toolkit-compare" id="compare">
      <div className="toolkit-wrap">
        <p className="toolkit-kicker">Compare deployment workflows</p>
        <h2>
          Merge the whole change.
          <br />
          Run only what’s ready.
        </h2>
        <p>
          <a href="https://zenstack.dev/docs/reference/cli#migrate-deploy">
            <code>zen migrate deploy</code>
          </a>{' '}
          and{' '}
          <a href="https://www.prisma.io/docs/cli/v7/migrate/deploy">
            <code>prisma migrate deploy</code>
          </a>{' '}
          apply pending migrations by default. Compare what happens when only part of the plan is
          ready.
        </p>
        <div className="toolkit-comparison-cases">
          {cases.map(({ label, question, pending, zenlev }, index) => (
            <details key={label} name="deployment-comparison" open={index === 0}>
              <summary>{label}</summary>
              <h3>{question}</h3>
              <div className="toolkit-duo">
                <div>
                  <h4>Default pending workflow</h4>
                  <p>{pending}</p>
                </div>
                <div>
                  <h4>Zenlev dependency graph</h4>
                  <p>{zenlev}</p>
                </div>
              </div>
            </details>
          ))}
        </div>
        <details>
          <summary>Follow the email-column rollout</summary>
          <p>
            <strong>Release artifacts:</strong> Review expand, backfill, index, and cleanup
            together. One reviewed change is not one application deployment.
          </p>
          <p>
            <strong>Application rollouts:</strong> Add a nullable column while old readers and
            writers use the old field. Wait for compatible writers before backfilling. Cut reads
            over after parity verification.
          </p>
          <p>
            <strong>Operator checks:</strong> Make backfill repeatable. Check parity and the index
            operation independently. Close the old-binary rollback window before disabling dual
            writes. Verify that all readers and writers use only the new field before dropping the
            old one.
          </p>
          <p>
            <strong>Safety gates:</strong> Check lock behavior, transaction support, compatibility,
            and readiness. The graph cannot certify these conditions.
          </p>
        </details>
        <div className="hero-actions">
          <Link className="primary-link" to="/tools/namespaces">
            Build your rollout →
          </Link>
          <Link className="secondary-link" to="/tools/conventions">
            Build database conventions →
          </Link>
        </div>
        <p>
          Keep your current migration workflow if it fits. Adopt Zenlev linting, testing, and agent
          guidance independently.
        </p>
      </div>
    </section>
  )
}

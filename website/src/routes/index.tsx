import { createFileRoute, Link } from '@tanstack/react-router'
import { HomeLayout } from 'fumadocs-ui/layouts/home'
import { ToolkitComparison } from '@/components/comparison'
import { DeploymentGraph } from '@/components/deployment-graph'
import { LintDemo, SkillsDemo, TestingDemo, ToolkitHero } from '@/components/toolkit-demos'
import { toolkitSteps } from '@/components/toolkit-state'
import { baseOptions } from '@/lib/layout.shared'
import { pageHead, siteDescription } from '@/lib/site'

const inventory = Object.keys(
  import.meta.glob('../../content/docs/guides/_skills/*/SKILL.md', { query: '?raw' }),
).map((path) => path.split('/').at(-2)!)

export const Route = createFileRoute('/')({
  component: Home,
  head: () =>
    pageHead(
      'Zenlev — Database engineering for ZenStack V3',
      siteDescription,
      '/',
      import.meta.env.BASE_URL,
    ),
})

function Home() {
  return (
    <HomeLayout {...baseOptions()}>
      <main className="toolkit-home">
        <section className="toolkit-hero">
          <div className="toolkit-wrap toolkit-two-column">
            <div>
              <p className="toolkit-kicker">Database engineering for ZenStack</p>
              <h1>
                Set the standard.
                <br />
                <span>Test every change.</span>
              </h1>
              <p>
                Lint queries, test access policies, coordinate migrations, and guide coding agents
                in one TypeScript toolkit.
              </p>
              <div className="hero-actions">
                <a className="primary-link" href="#lint">
                  Explore the toolkit ↓
                </a>
                <a className="secondary-link" href="#compare">
                  Why Zenlev?
                </a>
              </div>
              <p className="toolkit-support">
                Built for ZenStack V3. Standalone Kysely supports migrations and applicable lint
                rules.
              </p>
            </div>
            <ToolkitHero base={import.meta.env.BASE_URL} />
          </div>
        </section>
        <nav className="toolkit-strip toolkit-wrap" aria-label="Toolkit workflows">
          {toolkitSteps.map(({ id, label }) => (
            <a key={id} href={'#' + id}>
              {label}
              <span aria-hidden="true">↘</span>
            </a>
          ))}
        </nav>
        <div className="toolkit-wrap toolkit-bands">
          <section className="toolkit-band toolkit-two-column" id="lint">
            <article>
              <p className="toolkit-kicker">Linting</p>
              <h2>Make your database standards enforceable.</h2>
              <p>
                A handbook can explain why queries should use the ZenStack client. A lint rule can
                catch the next direct query before it merges.
              </p>
              <p>
                Check ZModel, SQL, and application code offline. Connect to a database to inspect
                deployed objects.
              </p>
              <Link to="/tools/conventions">Build a database standard →</Link>
            </article>
            <LintDemo />
          </section>
          <section className="toolkit-band toolkit-two-column" id="testing">
            <article>
              <p className="toolkit-kicker">Testing</p>
              <h2>Test the policy, not just the mock.</h2>
              <p>
                A mocked query can show how your service handles an empty result. It cannot show
                whether another account’s records stayed private.
              </p>
              <p>
                Use typed mocks for application logic. Use isolated SQLite, PGlite, PostgreSQL, or
                MySQL databases for integration tests. Use your production dialect for
                engine-specific behavior.
              </p>
              <Link to="/docs/$" params={{ _splat: 'guides/testing' }}>
                Choose a test backend →
              </Link>
            </article>
            <TestingDemo />
          </section>
          <section className="toolkit-band toolkit-two-column" id="migrate">
            <article>
              <p className="toolkit-kicker">Migrations</p>
              <h2>One graph across release windows.</h2>
              <p>
                Add a column while the old app is still running. Backfill after all writers support
                both fields. Retire the old column only when rollback no longer needs it.
              </p>
              <p>
                Cleanup depends on both branches, even across namespaces. Your pipeline still checks
                application readiness and database lock risks.
              </p>
              <Link to="/tools/namespaces">Plan my namespaces →</Link>
              <details>
                <summary>Why are there two backfills?</summary>
                <p>
                  Backfill v2 supersedes v1 without erasing history. Preview recorded v1, while
                  production can take the replacement path. The index and v2 can run independently
                  before cleanup.
                </p>
              </details>
            </article>
            <DeploymentGraph />
          </section>
          <section className="toolkit-band toolkit-two-column" id="agents">
            <article>
              <p className="toolkit-kicker">Agent Skills</p>
              <h2>Give your agent the same playbook.</h2>
              <p>
                Ask for a migration review without pasting the project manual into every
                conversation. The installed package includes {inventory.length} skills.
              </p>
              <p>
                TanStack Intent helps agents discover guidance for linting, testing, and migrations.
                Skills provide instructions, not permission to change a database.
              </p>
              <Link to="/docs/$" params={{ _splat: 'guides/agent-skills' }}>
                Explore agent skills →
              </Link>
            </article>
            <SkillsDemo inventory={inventory} />
          </section>
        </div>
        <section className="toolkit-wrap toolkit-extensions" aria-labelledby="extensions">
          <div>
            <p className="toolkit-kicker">ZenStack extensions</p>
            <h2 id="extensions">Dynamic models</h2>
            <p>
              Let customers define new record types at runtime. Register a standalone table or add a
              child to a ZenStack delegate without editing your static schema.
            </p>
            <Link to="/docs/$" params={{ _splat: 'dynamic-models' }}>
              Explore dynamic models →
            </Link>
          </div>
          <div className="extension-flow">
            <span>Register a definition</span>
            <span>Sync the table</span>
            <span>Query the active revision</span>
          </div>
        </section>
        <ToolkitComparison />
        <section className="toolkit-end">
          <div className="toolkit-wrap">
            <h2>
              Keep your ORM. <span>Try a lint check.</span>
            </h2>
            <p>You don’t need to move your migration history to start checking your project.</p>
            <div className="hero-actions">
              <code className="secondary-link">bun add -d @mwillbanks/zenstack-zenlev</code>
              <Link className="primary-link" to="/tools/conventions">
                Configure linting →
              </Link>
            </div>
          </div>
        </section>
      </main>
    </HomeLayout>
  )
}

import {
  ArrowRight,
  Braces,
  Check,
  Download,
  FileCode2,
  GitBranch,
  Layers3,
  Plus,
  Settings2,
  Upload,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  analyzeRollout,
  type RolloutMigration,
  type RolloutProject,
} from '../../../../src/rollout/project'
import { exportRollout } from '../../../../src/rollout/export'
import { FilePreview } from '../file-preview'
import { RolloutGraph } from './graph'
import {
  createHandlerId,
  handlerSuggestions,
  importRollout,
  instantiateRolloutExample,
  removeMigration,
  renameEnvironment,
  renameGroup,
  updateHandler,
} from './state'
import './editor.css'

function availableName(prefix: string, names: readonly string[]) {
  let index = 1
  while (names.includes(prefix + index)) index++
  return prefix + index
}

function IdentifierList({
  values,
  selected = [],
  change,
}: {
  readonly values: readonly RolloutMigration[]
  readonly selected?: readonly string[]
  readonly change: (ids: string[]) => void
}) {
  const unknown = selected.filter((id) => !values.some((migration) => migration.id === id))
  return [
    ...values.map(({ id, name }) => ({ id, name })),
    ...unknown.map((id) => ({ id, name: 'Unknown migration' })),
  ].map(({ id, name }) => (
    <label className="rollout-check" key={id}>
      <input
        type="checkbox"
        checked={selected.includes(id)}
        onChange={({ currentTarget }) => {
          change(
            currentTarget.checked ? [...selected, id] : selected.filter((value) => value !== id),
          )
        }}
      />
      <span title={id}>
        {name}
        {name === 'Unknown migration' || values.filter((item) => item.name === name).length > 1
          ? ' · ' + id
          : ''}
      </span>
    </label>
  ))
}

function RenameField({
  label,
  name,
  rename,
}: {
  readonly label: string
  readonly name: string
  readonly rename: (value: string) => void
}) {
  const [value, setValue] = useState(name)
  const [error, setError] = useState('')
  return (
    <form
      className="rp-inline"
      onSubmit={(event) => {
        event.preventDefault()
        try {
          rename(value)
          setError('')
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      }}
    >
      <label>
        {label} name
        <input
          value={value}
          aria-invalid={Boolean(error)}
          onChange={({ currentTarget }) => {
            setValue(currentTarget.value)
            setError('')
          }}
        />
      </label>
      <button type="submit" disabled={value === name}>
        Rename {label.toLowerCase()}
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  )
}

export function RolloutEditor() {
  const [project, setProject] = useState<RolloutProject>({
    version: 1,
    groups: ['pre-deploy', 'during-deploy', 'post-deploy'],
    migrations: [],
    environments: [{ name: 'production', applied: [] }],
  })
  const [selectedId, selectMigration] = useState('')
  const [selectedGroup, selectGroup] = useState('pre-deploy')
  const [environment, selectEnvironment] = useState('production')
  const [suggestion, chooseSuggestion] = useState<(typeof handlerSuggestions)[number][0]>('expand')
  const [importError, setImportError] = useState('')
  const [stage, setStage] = useState('Build')
  const steps = useRef<HTMLDivElement>(null)
  function advanceTo(name: string) {
    setStage(name)
    steps.current
      ?.querySelector<HTMLButtonElement>(`button[data-stage="${name}"]`)
      ?.focus({ preventScroll: true })
    steps.current?.scrollIntoView({ block: 'nearest' })
  }
  const [adding, setAdding] = useState(false)
  const [editingWindow, setEditingWindow] = useState(false)
  const inspector = useRef<HTMLElement>(null)
  const initialized = useRef(false)
  useEffect(() => {
    if (initialized.current) return
    initialized.current = true
    const example = instantiateRolloutExample(false)
    setProject(example)
    selectMigration(example.migrations[0]!.id)
  }, [])
  const analysis = analyzeRollout(project)
  const valid = analysis.diagnostics.every(({ code }) => code === 'GROUP_REENTRY')
  const files = valid ? Object.entries(exportRollout(project).files) : []
  const schedule = analysis.environments.find(({ name }) => name === environment)
  const applied = project.environments.find(({ name }) => name === environment)?.applied ?? []
  const next = schedule?.steps[0]
  const blocked = analysis.graph?.order.filter((id) =>
    analysis.graph?.nodes.get(id)?.dependencies.some((dependency) => !applied.includes(dependency)),
  )
  const selected = project.migrations.find(({ id }) => id === selectedId)
  const group = project.groups.includes(selectedGroup) ? selectedGroup : (project.groups[0] ?? '')
  const update = (patch: Partial<Omit<RolloutMigration, 'id'>>) =>
    setProject(updateHandler(project, selectedId, patch))
  const setExample = (singleGroup: boolean) => {
    const example = instantiateRolloutExample(singleGroup)
    setProject(example)
    selectGroup(example.groups[0]!)
    selectMigration(example.migrations[0]!.id)
    selectEnvironment('production')
    resetView()
  }
  const setGroups = (nextProject: RolloutProject, group: string) => {
    setProject(nextProject)
    selectGroup(group)
  }
  function addHandler() {
    const id = createHandlerId()
    const name = availableName(
      suggestion + '-',
      project.migrations.map(({ name }) => name),
    )
    setProject({
      ...project,
      migrations: [
        ...project.migrations,
        {
          id,
          name,
          namespace: group,
          createdAt: new Date().toISOString(),
        },
      ],
    })
    selectMigration(id)
  }
  function resetView() {
    setStage('Build')
    setAdding(false)
    setEditingWindow(false)
    setImportError('')
  }
  function focusPanel() {
    if (window.matchMedia('(max-width: 820px)').matches) {
      inspector.current?.focus({ preventScroll: true })
      inspector.current?.scrollIntoView({ block: 'start' })
    }
  }
  function inspect(id: string) {
    selectMigration(id)
    selectGroup(project.migrations.find((item) => item.id === id)?.namespace ?? group)
    setAdding(false)
    setEditingWindow(false)
    focusPanel()
  }
  function startHandler(name: string) {
    selectGroup(name)
    chooseSuggestion(
      name === 'post-deploy' ? 'verify' : name === 'during-deploy' ? 'data' : 'expand',
    )
    setEditingWindow(false)
    setAdding(true)
    focusPanel()
  }
  function display(id: string) {
    const name = project.migrations.find((item) => item.id === id)?.name
    if (!name) return id
    return project.migrations.filter((item) => item.name === name).length > 1
      ? name + ' · ' + id.slice(-6)
      : name
  }
  const others = project.migrations.filter(({ id }) => id !== selectedId)
  return (
    <main className="rollout-editor">
      <header className="rp-header">
        <div>
          <span className="rp-kicker">
            <Layers3 size={16} /> Migration tools
          </span>
          <h1>Namespace planner</h1>
          <p>Group changes by release window. Connect handlers in the order they must run.</p>
        </div>
        <div className="rollout-controls">
          <select
            aria-label="Load example"
            value=""
            onChange={(event) => {
              if (
                window.confirm(
                  'Replace this plan with the selected example? Export your project first to keep a copy.',
                )
              )
                setExample(event.currentTarget.value === 'single')
            }}
          >
            <option value="" disabled>
              Load example
            </option>
            <option value="three">Three-window example</option>
            <option value="single">Single-group example</option>
          </select>
          <label className="rp-import">
            <Upload size={16} />
            Import project
            <input
              type="file"
              accept=".json,application/json"
              onChange={async ({ currentTarget }) => {
                const file = currentTarget.files?.[0]
                currentTarget.value = ''
                if (!file) return
                try {
                  const imported = importRollout(await file.text())
                  setProject(imported)
                  selectGroup(imported.groups[0] ?? '')
                  selectMigration(imported.migrations[0]?.id ?? '')
                  selectEnvironment(imported.environments[0]?.name ?? '')
                  resetView()
                } catch (error) {
                  setImportError(error instanceof Error ? error.message : String(error))
                }
              }}
            />
          </label>
        </div>
      </header>
      {importError && <p role="alert">{importError}</p>}
      <div ref={steps} className="rp-stages" role="group" aria-label="Planning steps">
        {['Build', 'Preview', 'Export'].map((name, i) => (
          <button
            key={name}
            data-stage={name}
            aria-pressed={stage === name}
            onClick={() => setStage(name)}
          >
            <span>{i + 1}</span>
            {name}
          </button>
        ))}
      </div>
      {analysis.diagnostics.length > 0 && (
        <ul className="rollout-diagnostics" aria-live="polite">
          {analysis.diagnostics.map(({ message }, i) => (
            <li key={i}>{message}</li>
          ))}
        </ul>
      )}
      {stage === 'Build' && (
        <div className="rollout-layout">
          <section className="rollout-panel rp-tree">
            <div className="rp-heading">
              <h2>Release windows</h2>
              <button
                className="rp-link"
                onClick={() => {
                  const name = availableName('window-', project.groups)
                  setGroups({ ...project, groups: [...project.groups, name] }, name)
                  setAdding(false)
                  setEditingWindow(true)
                  focusPanel()
                }}
              >
                <Plus size={16} /> Add window
              </button>
            </div>
            {project.groups.map((name, index) => {
              const handlers = project.migrations.filter((m) => m.namespace === name)
              return (
                <div className="rp-window" key={name}>
                  <div className="rp-heading">
                    <button
                      className="rp-window-name"
                      aria-label={'Manage ' + name}
                      onClick={() => {
                        selectGroup(name)
                        setEditingWindow(true)
                        setAdding(false)
                        focusPanel()
                      }}
                    >
                      <span>{String(index + 1).padStart(2, '0')}</span>
                      {name}
                      <Settings2 size={14} />
                    </button>
                    <button
                      className="rp-plus"
                      aria-label={'Add handler to ' + name}
                      title={'Add handler to ' + name}
                      onClick={() => startHandler(name)}
                    >
                      <Plus size={16} />
                    </button>
                  </div>
                  {handlers.map((item) => (
                    <button
                      key={item.id}
                      className="rp-handler"
                      aria-pressed={!adding && !editingWindow && item.id === selectedId}
                      onClick={() => inspect(item.id)}
                    >
                      <FileCode2 size={16} />
                      <span>{display(item.id)}</span>
                      {valid &&
                      files.some(
                        ([path]) =>
                          path.startsWith('migrations/' + item.id + '_') ||
                          path.startsWith('historical/' + item.id + '_'),
                      ) ? (
                        <Check size={15} />
                      ) : (
                        <small>Draft</small>
                      )}
                    </button>
                  ))}
                  {!handlers.length && (
                    <button className="rp-link" onClick={() => startHandler(name)}>
                      Add first handler
                    </button>
                  )}
                </div>
              )
            })}
            {group && (
              <button className="rp-add" onClick={() => startHandler(group)}>
                <Plus size={16} /> Add handler
              </button>
            )}
          </section>
          <section ref={inspector} tabIndex={-1} className="rollout-panel rp-inspector">
            {editingWindow ? (
              <>
                <span className="rp-kicker">Window settings</span>
                <h2>{group}</h2>
                <p>Names group work for selection. They don’t schedule it.</p>
                <RenameField
                  key={group}
                  label="Window"
                  name={group}
                  rename={(name) => setGroups(renameGroup(project, group, name), name)}
                />
                <div className="rollout-controls">
                  <button className="rp-primary" onClick={() => startHandler(group)}>
                    Add handler
                  </button>
                  {!project.migrations.some((m) => m.namespace === group) && (
                    <button
                      onClick={() => {
                        const groups = project.groups.filter((g) => g !== group)
                        setGroups({ ...project, groups }, selected?.namespace ?? groups[0] ?? '')
                        setEditingWindow(false)
                      }}
                    >
                      Remove empty window
                    </button>
                  )}
                </div>
              </>
            ) : adding ? (
              <>
                <span className="rp-kicker">New handler</span>
                <h2>What needs to happen?</h2>
                <label>
                  Release window
                  <select value={group} onChange={(e) => startHandler(e.currentTarget.value)}>
                    {project.groups.map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                </label>
                <div className="rp-fields">
                  {handlerSuggestions.map(([name, tip]) => (
                    <button
                      key={name}
                      className="rp-choice"
                      aria-pressed={suggestion === name}
                      onClick={() => chooseSuggestion(name)}
                    >
                      <strong>{name}</strong>
                      <span>{tip}</span>
                    </button>
                  ))}
                </div>
                <div className="rollout-controls">
                  <button
                    className="rp-primary"
                    onClick={() => {
                      addHandler()
                      setAdding(false)
                    }}
                  >
                    Create handler
                  </button>
                  <button
                    onClick={() => {
                      setAdding(false)
                      if (selected) selectGroup(selected.namespace)
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </>
            ) : selected ? (
              <div key={selected.id}>
                <div className="rp-heading">
                  <span className="rp-kicker">
                    <FileCode2 size={16} />
                    Migration handler
                  </span>
                  <code title={selected.id}>{selected.id.slice(0, 8)}…</code>
                </div>
                <h2>{selected.name || 'Unnamed handler'}</h2>
                <div className="rp-fields">
                  <label>
                    Migration name
                    <input
                      value={selected.name}
                      onChange={({ currentTarget }) => update({ name: currentTarget.value })}
                    />
                  </label>
                  <label>
                    Window
                    <select
                      value={selected.namespace}
                      onChange={({ currentTarget }) => {
                        update({ namespace: currentTarget.value })
                        selectGroup(currentTarget.value)
                      }}
                    >
                      {project.groups.map((name, index) => (
                        <option key={index} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <h3>
                  <GitBranch size={17} /> Relationships
                </h3>
                {others.length ? (
                  <div className="rp-fields">
                    <fieldset>
                      <legend>Prerequisites</legend>
                      <p>Must run first</p>
                      <IdentifierList
                        values={others}
                        selected={selected.dependsOn}
                        change={(dependsOn) => update({ dependsOn })}
                      />
                    </fieldset>
                    <fieldset>
                      <legend>Supersedes</legend>
                      <p>Replaced by this handler</p>
                      <IdentifierList
                        values={others}
                        selected={selected.supersedes}
                        change={(supersedes) => update({ supersedes })}
                      />
                    </fieldset>
                  </div>
                ) : (
                  <p>Add another handler to define prerequisites or replacements.</p>
                )}
                <details className="rp-code">
                  <summary>
                    <Braces size={17} /> TypeScript implementation
                  </summary>
                  <p>
                    ID: <code>{selected.id}</code>
                  </p>
                  <label>
                    Up body
                    <textarea
                      spellCheck={false}
                      value={selected.upBody ?? ''}
                      onChange={({ currentTarget }) => update({ upBody: currentTarget.value })}
                    />
                  </label>
                  <label>
                    Down body (optional)
                    <textarea
                      spellCheck={false}
                      value={selected.downBody ?? ''}
                      onChange={({ currentTarget }) => update({ downBody: currentTarget.value })}
                    />
                  </label>
                  <p>
                    The browser treats bodies as text. Review the implementation and database safety
                    before staging any file.
                  </p>
                  <label className="rollout-check">
                    <input
                      type="checkbox"
                      checked={selected.reviewed ?? false}
                      onChange={({ currentTarget }) => update({ reviewed: currentTarget.checked })}
                    />
                    I reviewed these handler bodies
                  </label>
                </details>
                <div className="rp-actions">
                  <button
                    className="rp-link"
                    onClick={() => {
                      if (!window.confirm('Remove this handler and all references to it?')) return
                      const remaining = removeMigration(project, selectedId)
                      setProject(remaining)
                      selectMigration(remaining.migrations[0]?.id ?? '')
                      selectGroup(remaining.migrations[0]?.namespace ?? group)
                    }}
                  >
                    Remove handler
                  </button>
                  <button className="rp-primary" onClick={() => advanceTo('Preview')}>
                    Preview plan <ArrowRight size={16} />
                  </button>
                </div>
              </div>
            ) : (
              <>
                <h2>Start your plan</h2>
                <p>Add a window, then choose a handler for that stage.</p>
              </>
            )}
          </section>
        </div>
      )}
      {stage === 'Preview' && (
        <div className="rollout-layout rp-preview">
          <section className="rollout-panel">
            <span className="rp-kicker">Destination preview</span>
            <h2>Applied history</h2>
            <div className="rp-inline">
              <label>
                Environment
                <select
                  value={environment}
                  onChange={({ currentTarget }) => selectEnvironment(currentTarget.value)}
                >
                  {!project.environments.length && <option value="">No environments</option>}
                  {project.environments.map(({ name }, index) => (
                    <option key={index} value={name}>
                      {name || 'Unnamed'}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                onClick={() => {
                  const name = availableName(
                    'environment-',
                    project.environments.map((item) => item.name),
                  )
                  setProject({
                    ...project,
                    environments: [...project.environments, { name, applied: [] }],
                  })
                  selectEnvironment(name)
                }}
              >
                Add environment
              </button>
            </div>
            {!!project.environments.length && (
              <>
                <details>
                  <summary>Rename environment</summary>
                  <RenameField
                    key={environment}
                    label="Environment"
                    name={environment}
                    rename={(name) => {
                      setProject(renameEnvironment(project, environment, name))
                      selectEnvironment(name)
                    }}
                  />
                </details>
                <fieldset>
                  <legend>Recorded as applied</legend>
                  <IdentifierList
                    values={project.migrations}
                    selected={applied}
                    change={(applied) =>
                      setProject({
                        ...project,
                        environments: project.environments.map((item) =>
                          item.name === environment ? { ...item, applied } : item,
                        ),
                      })
                    }
                  />
                </fieldset>
              </>
            )}

            <h3>Ordered selections</h3>
            {next ? (
              <ol>
                {schedule.steps.map(
                  ({ namespace, migrationIds, prerequisites, blockers }, index) => (
                    <li key={index}>
                      <strong>{namespace}</strong>: {migrationIds.map(display).join(', ')}
                      {prerequisites.length > 0 && (
                        <div>Confirm applied first: {prerequisites.map(display).join(', ')}</div>
                      )}
                      {blockers.map((blocker, index) => (
                        <div key={index}>Blocked: {blocker.message}</div>
                      ))}
                    </li>
                  ),
                )}
              </ol>
            ) : (
              <p>
                {schedule
                  ? 'No pending migrations in the supplied history.'
                  : 'Resolve diagnostics or choose an environment.'}
              </p>
            )}
            <p>
              Confirm live plan, application compatibility and operator approval before each apply.
            </p>
          </section>
          <section className="rollout-panel">
            <div className="rp-heading">
              <h2>Dependency graph</h2>
              <button className="rp-primary" onClick={() => advanceTo('Export')}>
                Export <ArrowRight size={16} />
              </button>
            </div>
            <p>Select a handler to inspect its window and pending prerequisites.</p>
            {analysis.graph && (
              <RolloutGraph
                graph={analysis.graph}
                selectedId={selectedId}
                onSelect={(id) => {
                  selectMigration(id)
                  selectGroup(project.migrations.find((m) => m.id === id)?.namespace ?? group)
                  setAdding(false)
                  setEditingWindow(false)
                }}
                applied={applied}
                blocked={blocked ?? []}
              />
            )}

            <label>
              Selected window
              <select value={group} onChange={(e) => selectGroup(e.target.value)}>
                {project.groups.map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <ol>
              {analysis.graph?.order
                .map((id) => analysis.graph?.nodes.get(id))
                .filter((node) => node?.meta.namespace === group && !applied.includes(node.id))
                .map((node) => {
                  if (!node) return null
                  const pending = node.dependencies.filter((id) => !applied.includes(id))
                  return (
                    <li key={display(node.id)}>
                      {node.id}:{' '}
                      {pending.length
                        ? 'Pending prerequisites: ' + pending.map(display).join(', ')
                        : 'No pending prerequisites'}
                    </li>
                  )
                })}
            </ol>
          </section>
        </div>
      )}
      {stage === 'Preview' &&
        files
          .filter(([path]) => path === 'rollout.md')
          .map(([path, body]) => (
            <FilePreview key={path} name={path} source={body} label="Deployment instructions" />
          ))}
      {stage === 'Export' && (
        <section className="rollout-panel rp-export">
          <span className="rp-kicker">
            <Download size={16} />
            Portable outputs
          </span>
          <h2>Save your rollout</h2>
          <p>
            Import the project JSON to continue editing later. Save each file at its displayed path.
            Drafts cannot run.
          </p>
          {!valid && (
            <p>Resolve validation errors to export the project, migration files and commands.</p>
          )}
          {files
            .filter(([path]) => !path.startsWith('.github/'))
            .sort(
              ([left], [right]) => Number(right === 'rollout.md') - Number(left === 'rollout.md'),
            )
            .map(([path, body]) => (
              <FilePreview key={path} name={path} source={body} />
            ))}
          <label className="rollout-check">
            <input
              type="checkbox"
              checked={project.workflow ?? false}
              onChange={({ currentTarget }) =>
                setProject({ ...project, workflow: currentTarget.checked })
              }
            />
            Include an optional GitHub Actions plan example
          </label>
          {project.workflow && !files.some(([path]) => path.startsWith('.github/')) && (
            <p>No reviewed selection is available for the workflow.</p>
          )}
          {files
            .filter(([path]) => path.startsWith('.github/'))
            .map(([path, body]) => (
              <FilePreview key={path} name={path} source={body} />
            ))}
        </section>
      )}
    </main>
  )
}

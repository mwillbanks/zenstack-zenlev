import {
  ArrowRight,
  BookOpen,
  CheckCheck,
  Settings2,
  SlidersHorizontal,
  Upload,
} from 'lucide-react'
import { families } from '../../lib/rule-directory'
import { useRef, useState } from 'react'
import { conventionCatalog } from '../../../../src/conventions'
import { selectorKeys, lintOrigins } from '../../../../src/conventions/catalog'
import { clientModes, conventionDialects } from '../../../../src/conventions/schema'
import type {
  ConventionAnnotation,
  ManualConvention,
  ManifestPolicy,
} from '../../../../src/conventions/manifest'
import type { LintOverride, LintRuleSetting } from '../../../../src/lint/types'
import { Option, RuleOptions, stringList } from './options'
import { Preview } from './preview'
import {
  acceptUpgrade,
  applicable,
  canEnableMigrationSafety,
  createEditor,
  editPolicy,
  importPolicy,
  inheritedSetting,
  isMigrationSafetyRule,
  matchesRule,
  move,
  severityOf,
  type RuleFilter,
} from './state'

const ids = Object.keys(conventionCatalog.rules).sort()

const filters: Record<Exclude<RuleFilter, 'manual'>, string> = {
  all: 'All rules',
  enabled: 'Enabled',
  inherited: 'Inherited',
  changed: 'Changed only',
  disabled: 'Disabled',

  applicable: 'Applicable',
  'not-applicable': 'Not applicable',
}

function assign<T>(record: Readonly<Record<string, T>>, key: string, value: T | undefined) {
  const result = { ...record, [key]: value } as Record<string, T>
  if (value === undefined) delete result[key]
  return result
}

function OrderButtons({
  index,
  size,
  change,
}: {
  index: number
  size: number
  change: (index: number) => void
}) {
  return (
    <>
      <button type="button" disabled={index === 0} onClick={() => change(index - 1)}>
        Move earlier
      </button>
      <button type="button" disabled={index === size - 1} onClick={() => change(index + 1)}>
        Move later
      </button>
    </>
  )
}

function Annotation({
  entry,
  change,
}: {
  entry: ConventionAnnotation
  change: (entry: ConventionAnnotation) => void
}) {
  function updateText(key: 'rationale' | 'review', value: string) {
    const next = { ...entry }
    if (value === '') delete next[key]
    else next[key] = value
    change(next)
  }

  return (
    <>
      <label>
        Rationale{' '}
        <textarea
          value={entry.rationale ?? ''}
          onChange={(event) => updateText('rationale', event.target.value)}
        />
      </label>
      <label>
        Review steps{' '}
        <textarea
          value={entry.review ?? ''}
          onChange={(event) => updateText('review', event.target.value)}
        />
      </label>
      {(['examples', 'exceptions'] as const).map((key) => (
        <Option
          key={key}
          label={key}
          schema={stringList}
          value={entry[key]}
          change={(values) => {
            const next = { ...entry }
            if (values === undefined) delete next[key]
            else next[key] = values as string[]
            change(next)
          }}
        />
      ))}
    </>
  )
}

function ManualEditor({
  entries,
  change,
}: {
  entries: ManifestPolicy['manual']
  change: (entries: ManifestPolicy['manual']) => void
}) {
  const [id, setId] = useState('')
  return (
    <section>
      <h2>Manual review</h2>
      <p>Document standards that lint cannot enforce. Exceptions do not suppress diagnostics.</p>
      <div className="convention-row">
        <label>
          Custom ID{' '}
          <input
            value={id}
            placeholder="review-indexes"
            onChange={(event) => setId(event.target.value)}
          />
        </label>
        <button
          type="button"
          disabled={!id.trim() || Object.hasOwn(entries, id)}
          onClick={() => {
            change(
              assign(entries, id, { title: '', rationale: '', review: '', status: 'required' }),
            )
            setId('')
          }}
        >
          Add standard
        </button>
      </div>
      {Object.entries(entries).map(([key, entry]) => {
        const update = (changes: Partial<ManualConvention>) =>
          change(assign(entries, key, { ...entry, ...changes }))
        return (
          <fieldset key={key} className="convention-box">
            <legend>{key}</legend>
            <label>
              Title{' '}
              <input
                value={entry.title}
                onChange={(event) => update({ title: event.target.value })}
              />
            </label>
            <label>
              Status{' '}
              <select
                value={entry.status}
                onChange={(event) =>
                  update({ status: event.target.value as ManualConvention['status'] })
                }
              >
                <option>required</option>
                <option>advisory</option>
              </select>
            </label>
            <Annotation
              entry={entry}
              change={(next) =>
                change(
                  assign(entries, key, {
                    title: entry.title,
                    status: entry.status,
                    rationale: next.rationale ?? '',
                    review: next.review ?? '',
                    ...next,
                  }),
                )
              }
            />
            <button type="button" onClick={() => change(assign(entries, key, undefined))}>
              Remove {key}
            </button>
          </fieldset>
        )
      })}
    </section>
  )
}

function OverrideEditor({
  entry,
  policy,
  change,
}: {
  entry: LintOverride
  policy: ManifestPolicy
  change: (entry: LintOverride) => void
}) {
  return (
    <>
      <div className="convention-grid">
        {selectorKeys.map((key) => (
          <Option
            key={key}
            label={key}
            schema={
              key === 'dialects' || key === 'origins'
                ? {
                    type: 'array',
                    items: { enum: key === 'dialects' ? policy.dialects : lintOrigins },
                  }
                : stringList
            }
            value={entry[key]}
            change={(values) => {
              const next = { ...entry, [key]: values } as LintOverride
              if (values === undefined) delete (next as Partial<Record<typeof key, unknown>>)[key]
              change(next)
            }}
          />
        ))}
      </div>
      <label>
        Add override rule
        <select
          value=""
          onChange={(event) => {
            const id = event.target.value
            if (id)
              change({
                ...entry,
                rules: assign(entry.rules, id, policy.rules[id] ?? inheritedSetting(policy, id)),
              })
          }}
        >
          <option value="">Select a rule</option>
          {ids
            .filter((id) => !Object.hasOwn(entry.rules, id))
            .map((id) => (
              <option key={id}>{id}</option>
            ))}
        </select>
      </label>
      {Object.entries(entry.rules).map(([id, value]) => (
        <fieldset key={id} className="convention-box">
          <legend>{id}</legend>
          <RuleOptions
            id={id}
            setting={value}
            inherited={policy.rules[id] ?? inheritedSetting(policy, id)}
            change={(setting) => change({ ...entry, rules: assign(entry.rules, id, setting) })}
          />
        </fieldset>
      ))}
    </>
  )
}

export function ConventionsEditor() {
  const [state, setState] = useState(createEditor)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<RuleFilter>('all')
  const { policy } = state
  const safetyEnabled = policy.presets.includes('migration-safety')
  const safetyAvailable = canEnableMigrationSafety(policy)
  const update = (changes: Partial<ManifestPolicy>) =>
    setState((current) => editPolicy(current, changes))
  const inherited = (id: string) => inheritedSetting(policy, id)

  const [category, setCategory] = useState('naming')
  const [stage, setStage] = useState('Build')
  const steps = useRef<HTMLDivElement>(null)
  const visible = ids.filter((id) => matchesRule(policy, id, { query, filter }))
  const groups = Object.entries(families).map(([key, label]) => ({
    key,
    label,
    count: visible.filter((id) => id.startsWith('zenlev/' + key + '/')).length,
  }))
  const sections = [
    { key: 'project', label: 'Project settings', icon: Settings2 },
    { key: 'all', label: 'All rules', count: visible.length },
    {
      key: 'migration-safety',
      label: 'Migration safety',
      count: visible.filter(isMigrationSafetyRule).length,
    },
    ...groups,
    {
      key: 'manual',
      label: 'Manual review',
      count: Object.keys(policy.manual).length,
      icon: BookOpen,
    },
    {
      key: 'overrides',
      label: 'Scoped overrides',
      count: policy.overrides.length,
      icon: SlidersHorizontal,
    },
  ]
  const selected = sections.find((item) => item.key === category)!
  const safety = category === 'migration-safety'
  const inCategory = (id: string) =>
    safety
      ? isMigrationSafetyRule(id)
      : category === 'all' || id.startsWith('zenlev/' + category + '/')
  const matches = visible.filter(inCategory)
  function advance(next: string) {
    setStage(next)
    steps.current?.querySelector<HTMLButtonElement>('[data-step="' + next + '"]')?.focus()
    steps.current?.scrollIntoView({ block: 'start' })
  }
  return (
    <main className="rollout-editor convention-editor">
      <header className="rp-header">
        <div>
          <span className="rp-kicker">
            <CheckCheck size={16} />
            Linting tools
          </span>
          <h1>Database conventions builder</h1>
          <p>
            Set lint rules and manual checks. Generate a handbook and matching lint configuration.
          </p>
        </div>
        <label className="rp-import">
          <Upload size={16} />
          Import manifest
          <input
            type="file"
            accept=".json,application/json"
            onChange={async (event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (!file) return
              try {
                const json = await file.text()
                setState((current) => importPolicy(json, current))
              } catch {
                setState((current) => ({
                  policy: current.policy,
                  error: 'Could not read the selected file.',
                }))
              }
            }}
          />
        </label>
      </header>
      <div className="rp-stages" ref={steps} role="group" aria-label="Convention steps">
        {['Build', 'Preview', 'Export'].map((name, index) => (
          <button
            key={name}
            data-step={name}
            type="button"
            aria-pressed={stage === name}
            onClick={() => setStage(name)}
          >
            <span>{index + 1}</span>
            {name}
          </button>
        ))}
      </div>
      {state.upgrade && (
        <div className="convention-box">
          <h3>Catalog upgrade</h3>
          <p>
            Review catalog {state.upgrade.fromCatalogVersion} → {state.upgrade.toCatalogVersion}{' '}
            before accepting.
          </p>
          {state.upgrade.blockers.map(({ path, message }) => (
            <p key={path}>
              {path}: {message}
            </p>
          ))}
          {state.upgrade.blockers.length > 0 && (
            <p>Resolve these choices explicitly in the source manifest, then import it again.</p>
          )}
          {state.upgrade.changes.map(({ id, kind, before, after }) => (
            <details key={id}>
              <summary>
                {id} · {kind}
              </summary>
              <pre>{JSON.stringify({ before, after }, null, 2)}</pre>
            </details>
          ))}
          <div className="convention-row">
            <button
              type="button"
              disabled={!state.upgrade.manifest}
              onClick={() => setState(acceptUpgrade)}
            >
              Accept upgrade
            </button>
            <button type="button" onClick={() => setState(editPolicy(state, {}))}>
              Cancel import
            </button>
          </div>
        </div>
      )}

      {state.error && <p role="alert">{state.error}</p>}
      {stage === 'Build' ? (
        <fieldset disabled={Boolean(state.upgrade)} className="rollout-layout convention-workspace">
          <legend className="sr-only">Edit conventions</legend>
          <aside className="rollout-panel rp-tree">
            <h2>Rule categories</h2>
            <p>
              {policy.clientMode === 'zenstack' ? 'ZenStack V3' : 'Standalone Kysely'} ·{' '}
              {policy.dialects.join(', ') || 'No dialect selected'}
            </p>
            <div className="cv-nav">
              {sections.map((item) => {
                const Icon = 'icon' in item ? item.icon : undefined
                return (
                  <button
                    type="button"
                    key={item.key}
                    aria-pressed={category === item.key}
                    onClick={() => setCategory(item.key)}
                  >
                    {Icon && <Icon size={16} />}
                    {item.label}
                    {'count' in item && <span>{item.count}</span>}
                  </button>
                )
              })}
            </div>
            <label className="cv-picker">
              Category
              <select value={category} onChange={(event) => setCategory(event.target.value)}>
                {sections.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.label}
                    {'count' in item ? ' (' + item.count + ')' : ''}
                  </option>
                ))}
              </select>
            </label>
          </aside>
          <div className="rollout-panel rp-inspector">
            {category === 'project' ? (
              <>
                <h2>Project settings</h2>
                <p>Choose the client, dialects and presets that determine which rules apply.</p>
                <div>
                  <label>
                    Client
                    <select
                      value={policy.clientMode}
                      onChange={(event) =>
                        update({ clientMode: event.target.value as ManifestPolicy['clientMode'] })
                      }
                    >
                      {clientModes.map((mode) => (
                        <option key={mode} value={mode}>
                          {mode === 'zenstack' ? 'ZenStack V3' : 'Standalone Kysely'}
                        </option>
                      ))}
                    </select>
                  </label>
                  <fieldset className="convention-box">
                    <legend>Dialects</legend>
                    {safetyEnabled && (
                      <p>Remove the migration-safety preset before removing PostgreSQL.</p>
                    )}
                    {conventionDialects.map((dialect) => (
                      <label key={dialect}>
                        <input
                          type="checkbox"
                          checked={policy.dialects.includes(dialect)}
                          disabled={dialect === 'postgresql' && safetyEnabled && safetyAvailable}
                          onChange={(event) =>
                            update({
                              dialects: event.target.checked
                                ? [...policy.dialects, dialect]
                                : policy.dialects.filter((value) => value !== dialect),
                            })
                          }
                        />{' '}
                        {dialect}
                      </label>
                    ))}
                  </fieldset>
                  <Option
                    label="Source glob"
                    schema={stringList}
                    value={policy.sourceGlobs}
                    required
                    change={(value) => update({ sourceGlobs: value as string[] })}
                  />
                  <fieldset className="convention-box">
                    <legend>Presets in precedence order</legend>
                    {policy.presets.map((preset, index) => (
                      <div className="convention-row" key={preset}>
                        <span>{preset}</span>
                        <OrderButtons
                          index={index}
                          size={policy.presets.length}
                          change={(to) => update({ presets: move(policy.presets, index, to) })}
                        />
                        <button
                          type="button"
                          onClick={() =>
                            update({ presets: policy.presets.filter((value) => value !== preset) })
                          }
                        >
                          Remove {preset}
                        </button>
                      </div>
                    ))}
                    <label>
                      Add preset{' '}
                      <select
                        value=""
                        onChange={(event) =>
                          update({ presets: [...policy.presets, event.target.value] })
                        }
                      >
                        <option value="" disabled>
                          Select a preset
                        </option>
                        {Object.keys(conventionCatalog.presets)
                          .filter((preset) => !policy.presets.includes(preset))
                          .map((preset) => (
                            <option
                              key={preset}
                              value={preset}
                              disabled={preset === 'migration-safety' && !safetyAvailable}
                            >
                              {preset}
                              {preset === 'migration-safety' && !safetyAvailable
                                ? ' (requires PostgreSQL)'
                                : ''}
                            </option>
                          ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      onClick={() => update({ presets: createEditor().policy.presets })}
                    >
                      Reset preset selection
                    </button>
                  </fieldset>
                </div>
              </>
            ) : category === 'manual' ? (
              <ManualEditor entries={policy.manual} change={(manual) => update({ manual })} />
            ) : category === 'overrides' ? (
              <section>
                <h2>Scoped overrides</h2>
                <p>The last matching override wins.</p>
                {policy.overrides.map((entry, index) => (
                  <details key={index} className="convention-box">
                    <summary>Override {index + 1}</summary>
                    <div className="convention-row">
                      <OrderButtons
                        index={index}
                        size={policy.overrides.length}
                        change={(to) => update({ overrides: move(policy.overrides, index, to) })}
                      />
                      <button
                        type="button"
                        onClick={() =>
                          update({
                            overrides: policy.overrides.filter((_, offset) => index !== offset),
                          })
                        }
                      >
                        Remove override {index + 1}
                      </button>
                    </div>
                    <OverrideEditor
                      entry={entry}
                      policy={policy}
                      change={(next) =>
                        update({
                          overrides: policy.overrides.map((current, offset) =>
                            offset === index ? next : current,
                          ),
                        })
                      }
                    />
                  </details>
                ))}
                <button
                  type="button"
                  onClick={() => update({ overrides: [...policy.overrides, { rules: {} }] })}
                >
                  Add override
                </button>
              </section>
            ) : (
              <>
                <div className="rp-heading">
                  <h2>{selected.label}</h2>
                  <span className="rp-kicker">
                    {matches.length} of {ids.filter(inCategory).length} rules
                  </span>
                </div>
                {safety && (
                  <div className="convention-box">
                    <label>
                      <input
                        type="checkbox"
                        checked={safetyEnabled}
                        disabled={!safetyEnabled && !safetyAvailable}
                        onChange={(event) =>
                          update({
                            presets: event.target.checked
                              ? [...policy.presets, 'migration-safety']
                              : policy.presets.filter((name) => name !== 'migration-safety'),
                          })
                        }
                      />
                      Enable the migration-safety preset
                    </label>
                    {!safetyAvailable && (
                      <p>
                        Select PostgreSQL in Project settings to enable the full preset. You can
                        still configure individual rules for your dialect.
                      </p>
                    )}
                    <p>
                      Review migration risks before deployment. Explicit rule settings take
                      precedence and remain in place when you disable the preset.
                    </p>
                  </div>
                )}
                <div className="convention-row cv-search">
                  <label>
                    {safety ? 'Search migration safety' : 'Search all categories'}{' '}
                    <input
                      type="search"
                      placeholder="ID, option, object, or description"
                      value={query}
                      onChange={(event) => {
                        setQuery(event.target.value)
                        if (!safety) setCategory('all')
                      }}
                    />
                  </label>
                  <label>
                    Show{' '}
                    <select
                      value={filter}
                      onChange={(event) => setFilter(event.target.value as RuleFilter)}
                    >
                      {Object.entries(filters).map(([key, label]) => (
                        <option key={key} value={key}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                {!matches.length && <p>No matching rules. Try a different category or filter.</p>}
                {(query || filter !== 'all') && (
                  <button
                    className="rp-link"
                    type="button"
                    onClick={() => {
                      setQuery('')
                      setFilter('all')
                    }}
                  >
                    Clear filters
                  </button>
                )}
                {matches.map((id) => (
                  <details key={id} className="convention-rule">
                    <summary>
                      <span>{id.slice(7)}</span>
                      <small>{policy.rules[id] === undefined ? 'Inherited' : 'Explicit'}</small>
                      <strong data-level={severityOf(policy.rules[id] ?? inherited(id))}>
                        {severityOf(policy.rules[id] ?? inherited(id))}
                      </strong>
                    </summary>
                    <div className="cv-body">
                      <code>{id}</code>
                      <p>{conventionCatalog.rules[id]!.description}</p>
                      <p>
                        Applies to: {conventionCatalog.rules[id]!.targets.join(', ')}.{' '}
                        {applicable(policy, id)
                          ? 'Applicable to this project.'
                          : 'Not applicable to the current project settings.'}
                      </p>
                      <p>
                        Required evidence: {conventionCatalog.rules[id]!.evidence.join(', ')}.
                        Offline lint does not verify deployed state.
                      </p>
                      <RuleOptions
                        id={id}
                        setting={policy.rules[id]}
                        inherited={inherited(id)}
                        change={(value: LintRuleSetting | undefined) =>
                          update({ rules: assign(policy.rules, id, value) })
                        }
                      />
                      <details>
                        <summary>Documentation and exceptions</summary>
                        <Annotation
                          entry={policy.annotations[id] ?? {}}
                          change={(entry) =>
                            update({ annotations: assign(policy.annotations, id, entry) })
                          }
                        />
                        {policy.annotations[id] && (
                          <button
                            type="button"
                            onClick={() =>
                              update({ annotations: assign(policy.annotations, id, undefined) })
                            }
                          >
                            Clear documentation
                          </button>
                        )}
                      </details>
                    </div>
                  </details>
                ))}
              </>
            )}
            <div className="rp-actions">
              <small>
                {Object.keys(policy.rules).length} explicit rules ·{' '}
                {Object.keys(policy.manual).length} manual standards
              </small>
              <button type="button" className="rp-primary" onClick={() => advance('Preview')}>
                Preview standards <ArrowRight size={16} />
              </button>
            </div>
          </div>
        </fieldset>
      ) : (
        <Preview state={state} exporting={stage === 'Export'} advance={advance} />
      )}
    </main>
  )
}

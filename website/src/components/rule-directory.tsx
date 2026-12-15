import { useState } from 'react'
import { families, ruleDirectory } from '../lib/rule-directory'

export function RuleDirectory() {
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [level, setLevel] = useState('')
  const term = query.trim().toLowerCase()
  const visible = ruleDirectory.filter(
    (rule) =>
      (!category || category === rule.category) &&
      (!level || level === rule.level) &&
      [rule.id, rule.description, rule.category].some((value) =>
        value.toLowerCase().includes(term),
      ),
  )
  return (
    <section className="not-prose rule-directory" aria-label="Built-in lint rules">
      <div className="rule-filters">
        <label>
          Search rules
          <input
            type="search"
            placeholder="Rule ID or description"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <label>
          Category
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">All categories</option>
            {Object.values(families).map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </label>
        <label>
          Default
          <select value={level} onChange={(e) => setLevel(e.target.value)}>
            <option value="">All defaults</option>
            {[...new Set(ruleDirectory.map((rule) => rule.level))].map((value) => (
              <option key={value} value={value}>
                {value === 'off' ? 'Off (opt-in)' : value}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="rule-count">
        <span role="status">
          {visible.length} of {ruleDirectory.length} rules
        </span>
        <button
          type="button"
          onClick={() => {
            setQuery('')
            setCategory('')
            setLevel('')
          }}
        >
          Clear filters
        </button>
      </div>
      {visible.length ? (
        <table>
          <thead>
            <tr>
              <th>Rule</th>
              <th>Default</th>
              <th>What it checks</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((rule) => (
              <tr key={rule.id}>
                <th scope="row">
                  <small>{rule.category}</small>
                  <a href={import.meta.env.BASE_URL + 'docs/reference/rules/' + rule.slug}>
                    {rule.id}
                  </a>
                </th>
                <td>
                  <span data-level={rule.level}>{rule.level}</span>
                </td>
                <td>{rule.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>No matching rules. Clear a filter or search for another term.</p>
      )}
    </section>
  )
}

import { useState } from 'react'
import type { LintRuleSetting, LintSeverity } from '../../../../src/lint/types'
import { conventionCatalog } from '../../../../src/conventions'
import {
  initialOption,
  inputOption,
  optionsOf,
  replaceOptionItem,
  setOptionField,
  severityOf,
  updateRuleOption,
  updateRuleSeverity,
  type OptionSchema,
} from './state'

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

type Change = (value: unknown) => void

function MapFields({
  values,
  schema,
  change,
}: {
  values: Record<string, unknown>
  schema: OptionSchema
  change: Change
}) {
  const [key, setKey] = useState('')
  return (
    <>
      {Object.entries(values).map(([name, entry]) => (
        <div key={name} className="convention-box">
          <Option
            label={name}
            schema={schema}
            value={entry}
            change={(value) => change(setOptionField(values, name, value))}
          />
          <button
            type="button"
            onClick={() =>
              change(
                Object.fromEntries(
                  Object.entries(values).filter(([existing]) => existing !== name),
                ),
              )
            }
          >
            Remove {name}
          </button>
        </div>
      ))}
      <label>
        New key <input value={key} onChange={(event) => setKey(event.target.value)} />
      </label>
      <button
        type="button"
        disabled={!key.trim() || Object.hasOwn(values, key)}
        onClick={() => {
          change(setOptionField(values, key, initialOption(schema)))
          setKey('')
        }}
      >
        Add entry
      </button>
    </>
  )
}

export function Option({
  label,
  schema,
  value,
  fallback = schema.default,
  change,
  required = false,
}: {
  label: string
  schema: OptionSchema
  value: unknown
  fallback?: unknown
  change: Change
  required?: boolean
}) {
  const effective = value ?? fallback
  if (schema.enum || schema.type === 'boolean') {
    const choices = schema.enum ?? ['true', 'false']
    return (
      <label>
        {label}
        <select
          value={value === undefined ? '' : String(value)}
          onChange={(event) => {
            const next = event.target.value
            change(inputOption(schema, next))
          }}
        >
          {!required && (
            <option value="">
              Inherit
              {effective !== undefined && value === undefined ? ' — ' + String(effective) : ''}
            </option>
          )}
          {choices.map((choice) => (
            <option key={choice}>{choice}</option>
          ))}
        </select>
      </label>
    )
  }
  if (schema.type === 'object') {
    const values = object(effective)
    return (
      <fieldset className="convention-box">
        <legend>{label}</legend>
        {Object.entries(schema.properties ?? {}).map(([key, property]) => (
          <Option
            key={key}
            label={key}
            schema={property}
            value={values[key]}
            required={schema.required?.includes(key)}
            change={(next) => {
              change(setOptionField(values, key, next))
            }}
          />
        ))}
        {typeof schema.additionalProperties === 'object' && (
          <MapFields values={values} schema={schema.additionalProperties} change={change} />
        )}
        {value !== undefined && !required && (
          <button type="button" onClick={() => change(undefined)}>
            Reset {label}
          </button>
        )}
      </fieldset>
    )
  }
  if (schema.type === 'array' && schema.items) {
    const items = schema.items
    const entries: unknown[] = Array.isArray(effective) ? effective : []
    return (
      <fieldset className="convention-box">
        <legend>{label}</legend>
        {entries.map((entry, index) => (
          <div key={index} className="convention-row">
            <Option
              label={label + ' ' + (index + 1)}
              schema={items}
              value={entry}
              required
              change={(next) => change(replaceOptionItem(entries, index, next))}
            />
            <button
              type="button"
              onClick={() => change(entries.filter((_, offset) => index !== offset))}
            >
              Remove {label} {index + 1}
            </button>
          </div>
        ))}
        <button type="button" onClick={() => change([...entries, initialOption(items)])}>
          Add {label}
        </button>
        {value !== undefined && !required && (
          <button type="button" onClick={() => change(undefined)}>
            Reset {label}
          </button>
        )}
      </fieldset>
    )
  }
  return (
    <label>
      {label}
      <input
        type={schema.type === 'integer' ? 'number' : 'text'}
        min={schema.minimum}
        placeholder={fallback === undefined ? undefined : String(fallback)}
        value={String(value ?? '')}
        onChange={(event) => {
          const next = event.target.value
          change(inputOption(schema, next))
        }}
      />
      {value !== undefined && !required && (
        <button type="button" onClick={() => change(undefined)}>
          Reset {label}
        </button>
      )}
    </label>
  )
}

const selectors = new Set(['include', 'exclude', 'kinds'])

export function RuleOptions({
  id,
  setting,
  inherited,
  change,
}: {
  id: string
  setting?: LintRuleSetting
  inherited: LintRuleSetting
  change: (setting: LintRuleSetting | undefined) => void
}) {
  const schema = conventionCatalog.rules[id]?.schema[0] as OptionSchema | undefined
  const effective = setting ?? inherited
  const inheritedOptions = optionsOf(inherited)
  const properties = Object.entries(schema?.properties ?? {})
  const field = ([key, property]: [string, OptionSchema]) => (
    <Option
      key={key}
      label={key}
      schema={property}
      fallback={
        setting === undefined ? (inheritedOptions[key] ?? property.default) : property.default
      }
      value={setting === undefined ? undefined : optionsOf(setting)[key]}
      change={(value) => change(updateRuleOption(effective, key, value))}
    />
  )
  return (
    <>
      <label>
        Severity
        <select
          value={setting === undefined ? '' : severityOf(setting)}
          onChange={(event) => {
            const value = event.target.value as LintSeverity | ''
            change(updateRuleSeverity(effective, value))
          }}
        >
          <option value="">Inherit — {severityOf(inherited)}</option>
          {conventionCatalog.severities.map((severity) => (
            <option key={severity}>{severity}</option>
          ))}
        </select>
      </label>
      <details className="convention-options">
        <summary>Options and selectors</summary>
        {properties.filter(([key]) => !selectors.has(key)).map(field)}
        <fieldset className="convention-box">
          <legend>Evidence selectors</legend>
          {properties.filter(([key]) => selectors.has(key)).map(field)}
        </fieldset>
      </details>
    </>
  )
}

export const stringList = { type: 'array', items: { type: 'string' } } satisfies OptionSchema

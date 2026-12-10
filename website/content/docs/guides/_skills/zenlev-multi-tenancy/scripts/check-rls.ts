#!/usr/bin/env bun
/**
 * Validates the `zenlev/postgres/rls` lint rule configuration for RLS-backed tenant isolation.
 *
 * Input (JSON file path or stdin):
 *   - the full zenlev lint config (`{ "lint": { "rules": { "zenlev/postgres/rls": ["error", options] } } }`)
 *   - or just the rule options object (`{ "enabled": true, ... }`)
 *
 * A full config keyed by the bare `postgres/rls` id is rejected — the registered
 * identity is `zenlev/postgres/rls` and the bare key fails with "Unknown lint rule".
 *
 * Output (stdout, JSON):
 *   { "status": "ok" | "gaps", "missing": ["..."], "unchecked": ["..."], "verdict": "..." }
 *
 * Exit codes:
 *   0  configuration enables the required RLS options at error severity
 *   1  configuration is present but misses required options
 *   2  input could not be parsed or the rule is missing
 */
export {}

type Options = Record<string, unknown>

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function uniqueStrings(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' && item.length > 0) &&
    new Set(value).size === value.length
  )
}

function optionalStringArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === 'string') &&
    new Set(value).size === value.length
  )
}

const commandValues = ['select', 'insert', 'update', 'delete']

function commandsValue(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === 'string' && commandValues.includes(item)) &&
    new Set(value).size === value.length &&
    commandValues.every((command) => value.includes(command))
  )
}

// Required for the documented setup: explicit predicates, forced RLS, and coverage.
const required: Record<string, (v: unknown) => boolean> = {
  enabled: (v) => v === true,
  force: (v) => v === true,
  explicitWriteCheck: (v) => v === true,
  explicitUsing: (v) => v === true,
  noBroad: (v) => v === true,
  allowedRoles: (v) => uniqueStrings(v),
  roles: (v) => uniqueStrings(v),
  commands: (v) => commandsValue(v),
}

// Optional keys the rule schema accepts. `tables` is optional in the docs.
const optional: Record<string, (v: unknown) => boolean> = {
  tables: optionalStringArray,
  include: optionalStringArray,
  exclude: optionalStringArray,
  kinds: optionalStringArray,
  defaultDeny: (v) => v === false,
}

function report(status: 'ok' | 'gaps', missing: string[], unchecked: string[], verdict: string) {
  console.log(JSON.stringify({ status, missing, unchecked, verdict }, null, 2))
}

async function main(): Promise<void> {
  const [argument, extra] = Bun.argv.slice(2)
  if (argument === '--help') {
    console.log('Usage: bun check-rls.ts [CONFIG_JSON|-]')
    console.log(
      'Validates the zenlev/postgres/rls lint rule configuration. Exit 0 = ok, 1 = gaps, 2 = invalid input.',
    )
    console.log(
      'Input is a JSON file or stdin with the full lint config or just the rule options object.',
    )
    console.log('Exit 2 means the input could not be parsed or the rule is missing.')
    process.exit(0)
  }
  if (extra !== undefined || (argument?.startsWith('--') ?? false)) {
    throw new Error('Expected a JSON file or stdin. Use --help for usage.')
  }
  const input =
    argument && argument !== '-' ? await Bun.file(argument).text() : await Bun.stdin.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch (error) {
    throw new Error(
      'Expected JSON input: ' + (error instanceof Error ? error.message : String(error)),
    )
  }

  let options: Options | undefined
  let severity: string | undefined
  let fullConfig = false
  if (isObject(parsed) && isObject(parsed.lint) && isObject(parsed.lint.rules)) {
    const rules = parsed.lint.rules as Record<string, unknown>
    const rule = rules['zenlev/postgres/rls']
    const bareKey = rules['postgres/rls']
    if (bareKey !== undefined && rule === undefined) {
      report(
        'gaps',
        ['use "zenlev/postgres/rls" instead of the bare "postgres/rls" key'],
        [],
        'The registered rule identity is zenlev/postgres/rls — the bare key fails with "Unknown lint rule".',
      )
      process.exitCode = 1
      return
    }
    if (rule !== undefined) {
      fullConfig = true
      if (Array.isArray(rule)) {
        if (rule.length !== 2) {
          throw new Error(
            'zenlev/postgres/rls rule must be ["severity", options] with exactly two entries.',
          )
        }
        const [first, second] = rule
        if (typeof first !== 'string') {
          throw new Error(
            'zenlev/postgres/rls rule must be ["severity", options] with exactly two entries.',
          )
        }
        severity = first
        if (!isObject(second)) {
          throw new Error('Rule options must be an object.')
        }
        options = second as Options
      } else if (typeof rule === 'string') {
        severity = rule
        options = {}
      } else {
        throw new Error(
          'zenlev/postgres/rls rule must be ["severity", options] with exactly two entries.',
        )
      }
    }
  } else if (isObject(parsed)) {
    options = parsed as Options
  }
  if (!options) throw new Error('No zenlev/postgres/rls rule configuration found.')

  if (fullConfig && severity !== undefined) {
    if (severity === 'off') {
      report('gaps', ['severity is "off"'], [], 'The rule is disabled.')
      process.exitCode = 1
      return
    }
    if (severity !== 'error' && severity !== 'warn') {
      throw new Error('Invalid severity: ' + JSON.stringify(severity))
    }
    if (severity === 'warn') {
      report(
        'gaps',
        ['severity must be "error", not "warn"'],
        [],
        'The rule must be enabled at error severity.',
      )
      process.exitCode = 1
      return
    }
  }

  const missing: string[] = []
  const invalid: string[] = []
  const unchecked: string[] = []
  for (const [key, check] of Object.entries(required)) {
    if (!Object.hasOwn(options, key)) {
      missing.push(key)
      continue
    }
    if (!check(options[key])) invalid.push(key + ' (invalid)')
  }
  for (const key of Object.keys(options)) {
    if (Object.hasOwn(optional, key)) {
      if (!optional[key]!(options[key])) invalid.push(key + ' (invalid)')
      continue
    }
    if (!Object.hasOwn(required, key)) unchecked.push(key)
  }

  const status =
    missing.length === 0 && invalid.length === 0 && unchecked.length === 0 ? 'ok' : 'gaps'
  const reasons: string[] = []
  if (missing.length > 0) reasons.push('Missing required options: ' + missing.join(', '))
  if (invalid.length > 0) reasons.push('Invalid options: ' + invalid.join(', '))
  if (unchecked.length > 0)
    reasons.push('Unrecognized options (check for typos): ' + unchecked.join(', '))
  report(
    status,
    [...missing, ...invalid],
    unchecked,
    status === 'ok'
      ? 'zenlev/postgres/rls is configured with the required options.'
      : reasons.join(' '),
  )
  process.exitCode = status === 'ok' ? 0 : 1
}

try {
  await main()
} catch (error) {
  console.error(
    'Cannot check RLS config: ' + (error instanceof Error ? error.message : String(error)),
  )
  process.exitCode = 2
}

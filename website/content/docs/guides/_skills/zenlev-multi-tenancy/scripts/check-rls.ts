#!/usr/bin/env bun
/**
 * Validates a `postgres/rls` lint rule configuration for RLS-backed tenant isolation.
 *
 * Input (JSON file path or stdin):
 *   - the full zenlev lint config (`{ "lint": { "rules": { "postgres/rls": ["error", options] } } }`)
 *   - or just the rule options object (`{ "enabled": true, ... }`)
 *
 * Output (stdout, JSON):
 *   { "status": "ok" | "gaps", "missing": ["..."], "unchecked": ["..."], "verdict": "..." }
 *
 * Exit codes:
 *   0  configuration enables the required RLS options
 *   1  configuration is present but misses required options
 *   2  input could not be parsed or the rule is missing
 */
export {}

type Options = Record<string, unknown>

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const required = {
  tables: (v: unknown) => Array.isArray(v) && v.every((t) => typeof t === 'string'),
  enabled: (v: unknown) => v === true,
  force: (v: unknown) => v === true,
  explicitWriteCheck: (v: unknown) => v === true,
  explicitUsing: (v: unknown) => v === true,
  noBroad: (v: unknown) => v === true,
  defaultDeny: (v: unknown) => v === true,
  allowedRoles: (v: unknown) => Array.isArray(v) && v.length > 0,
  roles: (v: unknown) => Array.isArray(v) && v.length > 0,
  commands: (v: unknown) =>
    Array.isArray(v) && ['select', 'insert', 'update', 'delete'].every((c) => v.includes(c)),
} as const

const [argument, extra] = Bun.argv.slice(2)
if (argument === '--help') {
  console.log('Usage: bun check-rls.ts [CONFIG_JSON|-]')
  console.log(
    'Validates the postgres/rls lint rule configuration. Exit 0 = ok, 1 = gaps, 2 = invalid input.',
  )
  console.log(
    'Input is a JSON file or stdin with the full lint config or just the rule options object.',
  )
  console.log('Exit 2 means the input could not be parsed or the rule is missing.')
  process.exit(0)
} else {
  try {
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
    if (isObject(parsed) && isObject(parsed.lint) && isObject(parsed.lint.rules)) {
      const rule = (parsed.lint.rules as Record<string, unknown>)['postgres/rls']
      if (Array.isArray(rule) && isObject(rule[1])) options = rule[1] as Options
      else if (Array.isArray(rule) && isObject(rule[0])) options = rule[0] as Options
    } else if (isObject(parsed)) {
      options = parsed as Options
    }
    if (!options) throw new Error('No postgres/rls rule configuration found.')

    const missing: string[] = []
    const unchecked: string[] = []
    for (const [key, check] of Object.entries(required)) {
      const requiredOption = key !== 'tables'
      if (!(key in options)) {
        if (requiredOption) missing.push(key)
        continue
      }
      if (!check(options[key])) missing.push(key + ' (invalid)')
    }
    for (const key of Object.keys(options)) {
      if (!(key in required)) unchecked.push(key)
    }

    const status = missing.length === 0 && unchecked.length === 0 ? 'ok' : 'gaps'
    const reasons: string[] = []
    if (missing.length > 0)
      reasons.push('Missing or invalid required options: ' + missing.join(', '))
    if (unchecked.length > 0)
      reasons.push('Unrecognized options (check for typos): ' + unchecked.join(', '))
    console.log(
      JSON.stringify(
        {
          status,
          missing,
          unchecked,
          verdict:
            status === 'ok'
              ? 'postgres/rls is configured with the required options.'
              : reasons.join(' '),
        },
        null,
        2,
      ),
    )
    process.exitCode = status === 'ok' ? 0 : 1
  } catch (error) {
    console.error(
      'Cannot check RLS config: ' + (error instanceof Error ? error.message : String(error)),
    )
    process.exitCode = 2
  }
}

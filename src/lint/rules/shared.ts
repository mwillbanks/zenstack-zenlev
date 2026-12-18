import { identity } from '../../identity'
import { physicalType } from '../../schema/diff/comparison'
import { columnNameKey, tableNameKey } from '../../schema/catalog/shared'
import type { Dialect } from '../../types'
import type { RuleDefinition } from './definitions'
import type { LintNode, LintRule, LintRuleContext } from '../types'

export type Options = Record<string, unknown>

function options(context: LintRuleContext): Options {
  const value = context.options[0]
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Lint rule options must be an object')
  }
  return value as Options
}

export function strings(value: unknown): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new TypeError('Lint rule lists must contain strings')
  }
  return value as readonly string[]
}

export function text(value: unknown, fallback = ''): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new TypeError('Lint rule values must be strings')
  return value
}

export function matches(value: string, pattern: string): boolean {
  const expression = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp('^' + expression + '$').test(value)
}

const postgresqlAliases: readonly (readonly [RegExp, string])[] = [
  [/^timestamptz\b/, 'timestamp with time zone'],
  [/^timetz\b/, 'time with time zone'],
  [/^(?:int4|int)$/, 'integer'],
  [/^int8$/, 'bigint'],
  [/^int2$/, 'smallint'],
  [/^bool$/, 'boolean'],
  [/^float8$/, 'double precision'],
  [/^float4$/, 'real'],
  [/^bpchar\b/, 'character'],
  [/^char\b/, 'character'],
  [/^varbit\b/, 'bit varying'],
  [/^serial4$/, 'serial'],
  [/^serial8$/, 'bigserial'],
  [/^serial2$/, 'smallserial'],
]

function canonicalType(type: string, dialect: string | undefined): string {
  if (dialect !== 'mysql' && dialect !== 'postgresql' && dialect !== 'sqlite')
    return type.toLowerCase().replace(/\s+/g, ' ').trim()
  const physical = physicalType(type, dialect)
  if (dialect !== 'postgresql') return physical
  const compact = physical
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*\)/g, ')')
  return postgresqlAliases.reduce((value, [alias, name]) => value.replace(alias, name), compact)
}

export function sameType(node: LintNode, actual: string, configured: string): boolean {
  return canonicalType(actual, node.dialect) === canonicalType(configured, node.dialect)
}

export function sqlExpression(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),])\s*/g, '$1')
    .trim()
}

export function qualified(node: LintNode): string {
  return identity(
    node.schema,
    ...[node.table, node.name].filter((part): part is string => Boolean(part)),
  )
}

export function tableIdentity(node: LintNode): string {
  const table = node.kind === 'table' || node.kind === 'view' ? node.name : node.table
  return table === undefined ? '' : identity(node.schema, table)
}

export function selected(node: LintNode, config: Options): boolean {
  const kinds = strings(config.kinds)
  const include = strings(config.include)
  const exclude = strings(config.exclude)
  const name = node.identity ?? qualified(node)
  return (
    (kinds.length === 0 || kinds.includes(node.kind)) &&
    (include.length === 0 || include.some((pattern) => matches(name, pattern))) &&
    !exclude.some((pattern) => matches(name, pattern))
  )
}

function dialectOf(node: LintNode): Dialect | undefined {
  return node.dialect === 'sqlite' || node.dialect === 'postgresql' || node.dialect === 'mysql'
    ? node.dialect
    : undefined
}

export function tableMatchKey(node: LintNode, dialect?: Dialect): string {
  const table = node.kind === 'table' || node.kind === 'view' ? node.name : node.table
  if (table === undefined) return ''
  const resolved = dialect ?? dialectOf(node)
  return identity(node.schema, resolved === undefined ? table : tableNameKey(resolved, table))
}

export function sameTable(left: LintNode, right: LintNode): boolean {
  const dialect = dialectOf(left) ?? dialectOf(right)
  return tableMatchKey(left, dialect) === tableMatchKey(right, dialect)
}

export function sameColumn(node: LintNode, a: string, b: string): boolean {
  const dialect = dialectOf(node)
  return dialect === undefined ? a === b : columnNameKey(dialect, a) === columnNameKey(dialect, b)
}

function activeNodes(context: LintRuleContext): readonly LintNode[] {
  const active = new Map<string, LintNode>()
  for (const node of context.nodes) {
    if (node.kind === 'table' && node.action === 'drop') {
      for (const [key, previous] of active) {
        if (sameTable(previous, node)) active.delete(key)
      }
      continue
    }
    if (node.kind === 'constraint' && node.action === 'drop') {
      const matches = [...active].filter(([, previous]) => previous.identity === node.identity)
      const backingIndex = matches.some(([, previous]) =>
        ['primary-key', 'unique', 'exclusion'].includes(previous.kind),
      )
      for (const [key, previous] of matches) {
        if (
          ['primary-key', 'unique', 'foreign-key', 'check', 'exclusion'].includes(previous.kind) ||
          (backingIndex && previous.kind === 'index')
        )
          active.delete(key)
      }
      continue
    }
    const key = JSON.stringify([
      node.kind,
      node.identity ?? [node.schema, node.table, node.name, node.signature],
      !node.identity && !node.name
        ? [node.columns, node.targetTable, node.targetColumns, node.source]
        : undefined,
    ])
    if (node.action === 'rename' && node.previousName) {
      const previousName = node.previousName
      const match = [...active].find(
        ([, previous]) =>
          (previous.kind === node.kind ||
            (node.kind === 'constraint' && !['column', 'table'].includes(previous.kind))) &&
          sameTable(previous, node) &&
          sameColumn(previous, previous.name, previousName),
      )
      if (match) {
        active.delete(match[0])
        const moved = {
          ...match[1],
          name: node.name,
          spelling: node.spelling,
          identity: node.identity,
        }
        active.set(
          JSON.stringify([
            moved.kind,
            moved.identity ?? [moved.schema, moved.table, moved.name, moved.signature],
            undefined,
          ]),
          moved,
        )
        continue
      }
    }
    if (node.action === 'drop') active.delete(key)
    else {
      const previous = active.get(key)
      if (node.constraintOnly && previous && !previous.constraintOnly) continue
      active.set(
        key,
        previous && (node.action === 'alter' || node.action === 'rename' || node.kind === 'rls')
          ? {
              ...previous,
              ...Object.fromEntries(
                Object.entries(node).filter(
                  ([property, value]) =>
                    value !== undefined || (node.kind === 'column' && property === 'default'),
                ),
              ),
              ...(node.kind === 'table' && !node.constraintOnly ? { constraintOnly: false } : {}),
            }
          : node,
      )
    }
  }
  return [...active.values()]
}

export function defineRule(
  create: (context: LintRuleContext, config: Options) => ReturnType<LintRule['create']>,
): LintRule {
  return {
    meta: {
      messages: { violation: '{{message}}' },
    },
    create(context) {
      let anchor: LintNode | undefined
      const visitors = create(
        {
          ...context,
          nodes: activeNodes(context),
          history: context.history ?? context.nodes,
          report: (finding) => context.report({ ...finding, anchor: finding.anchor ?? anchor }),
          gap: (message, node) => context.gap(message, node, anchor),
        },
        options(context),
      )
      return Object.fromEntries(
        Object.entries(visitors).map(([kind, visit]) => [
          kind,
          (node: LintNode) => {
            anchor = node
            try {
              visit(node)
            } finally {
              anchor = undefined
            }
          },
        ]),
      )
    },
  }
}

export function defineTableRule(
  create: (context: LintRuleContext, config: Options) => ReturnType<LintRule['create']>,
  inspectConstraintOnly = false,
): LintRule {
  return defineRule((context, config) => {
    const visit = create(context, config).table!
    const checked = new Set<string>()
    return {
      '*': (node) => {
        if (node.kind === 'table' && node.action === 'drop') return
        const key = tableMatchKey(node)
        if (!key || checked.has(key)) return
        const table = context.nodes.find(
          (candidate) => candidate.kind === 'table' && sameTable(candidate, node),
        )
        if (!table || (table.constraintOnly && !inspectConstraintOnly)) return
        checked.add(key)
        visit({ ...table, ...(node.source ? { source: node.source } : {}) })
      },
    }
  })
}

export function report(context: LintRuleContext, node: LintNode, message: string): void {
  context.report({ node, messageId: 'violation', data: { message } })
}

export function record(value: unknown): Options {
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Lint rule mappings must be objects')
  }
  return value as Options
}

export function configuredRule(rule: LintRule, definition: RuleDefinition): LintRule {
  return {
    ...rule,
    meta: {
      ...rule.meta,
      description: definition.description,
      schema: definition.schema,
    },
  }
}

export function isTrue(expression: string | null | undefined): boolean {
  if (typeof expression !== 'string') return false
  const bool = String.raw`(?:pg_catalog\s*\.\s*)?(?:bool|boolean)`
  const suffix = new RegExp(String.raw`\s*::\s*${bool}$`, 'i')
  const cast = new RegExp(String.raw`^cast\s*\((.+)\s+as\s+${bool}\s*\)$`, 'is')
  let value = expression.trim()
  for (;;) {
    if (/^true$/i.test(value)) return true
    const stripped =
      value.startsWith('(') && value.endsWith(')')
        ? value.slice(1, -1)
        : (cast.exec(value)?.[1] ?? value.replace(suffix, ''))
    if (stripped === value) return false
    value = stripped.trim()
  }
}

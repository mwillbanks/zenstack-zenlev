import {
  identifierPattern,
  optionDefaults,
  relationshipJoins,
  ruleDefinitions,
} from './definitions'
import type { LintNode, LintRule } from '../types'
import {
  configuredRule,
  strings,
  text,
  matches,
  tableIdentity,
  selected,
  sameTable,
  defineRule,
  defineTableRule,
  report,
  record,
} from './shared'
import { singular, plural, template } from './inflection'

const allocatedNaming = new Set([
  'zenlev/naming/table-case',
  'zenlev/naming/column-case',
  'zenlev/naming/identifier',
  'zenlev/naming/table-number',
  'zenlev/naming/foreign-key',
  'zenlev/naming/constraint',
  'zenlev/keys/primary-name',
])

export function isAllocatedNamingRule(id: string): boolean {
  return allocatedNaming.has(id)
}

type Format = 'PascalCase' | 'camelCase' | 'snake_case' | 'kebab-case' | 'UPPER_SNAKE_CASE'

export function hasFormat(value: string, format: string): boolean {
  const patterns: Record<Format, RegExp> = {
    PascalCase: /^[A-Z][A-Za-z0-9]*$/,
    camelCase: /^[a-z][A-Za-z0-9]*$/,
    snake_case: /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/,
    'kebab-case': /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/,
    UPPER_SNAKE_CASE: /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/,
  }
  const pattern = patterns[format as Format]
  if (!pattern) throw new TypeError('Unknown identifier format: ' + format)
  return pattern.test(value)
}

export function tableNumberName(name: string, config: Record<string, unknown>): string {
  const form = text(config.form, optionDefaults.tableNumber)
  if (form === 'unchanged') return name
  if (!['singular', 'plural'].includes(form))
    throw new TypeError('form must be singular, plural, or unchanged')
  const stem = singular(name, config)
  return form === 'plural' ? plural(stem, config) : stem
}

export function foreignColumnNames(node: LintNode, config: Record<string, unknown>) {
  if (node.columns?.length === 1)
    return [template(text(config.template, optionDefaults.foreignTemplate), node, config)]
  if (config.composite === 'check' && node.columns?.length === node.targetColumns?.length)
    return node.targetColumns?.map((column) => singular(node.targetTable!, config) + '_' + column)
}

export function constraintTemplate(node: LintNode, config: Record<string, unknown>) {
  const configured = record(config.templates)[node.kind] ?? config.template
  return configured === undefined ? undefined : template(text(configured), node, config)
}

function caseRule(kind: string, fallback: Format): LintRule {
  return defineRule((context, config) => ({
    [kind](node) {
      if (
        node.constraintOnly ||
        !selected(node, config) ||
        node.action === 'drop' ||
        node.action === 'call'
      )
        return
      const format = text(config.format, fallback)
      const name = node.quoted ? node.name : (node.spelling ?? node.name)
      if (!hasFormat(name, format)) {
        report(context, node, 'Use ' + format + ' for ' + kind + ' ' + node.name + '.')
      }
    },
  }))
}

const identifier = defineRule((context, config) => {
  const denied = strings(config.deny)
  const reserved = strings(config.reserved)
  const pattern = identifierPattern(config.pattern === undefined ? undefined : text(config.pattern))
  return {
    '*': (node) => {
      if (
        node.constraintOnly ||
        ['model', 'field', 'rls', 'zenstack-policy', 'anonymous-block'].includes(node.kind) ||
        !node.name ||
        node.nameKnown === false ||
        !selected(node, config)
      )
        return
      if (node.action === 'drop' || node.action === 'call') return
      const name = node.quoted ? node.name : (node.spelling ?? node.name)
      const failures: string[] = []
      if (config.format !== undefined && !hasFormat(name, text(config.format)))
        failures.push('use ' + text(config.format))
      if (config.prefix !== undefined && !name.startsWith(text(config.prefix)))
        failures.push('use prefix ' + text(config.prefix))
      if (config.suffix !== undefined && !name.endsWith(text(config.suffix)))
        failures.push('use suffix ' + text(config.suffix))
      if (pattern && !pattern.test(name)) failures.push('match ' + text(config.pattern))
      if (denied.some((entry) => matches(name, entry))) failures.push('choose an allowed name')
      if (reserved.some((entry) => entry.toLowerCase() === name.toLowerCase()))
        failures.push('avoid a reserved identifier')
      const limit =
        config.maxLength === undefined
          ? node.dialect === 'postgresql'
            ? 63
            : node.dialect === 'mysql'
              ? 64
              : undefined
          : config.maxLength
      if (
        limit !== undefined &&
        (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)
      )
        throw new TypeError('maxLength must be a positive integer')
      const length =
        node.dialect === 'postgresql'
          ? new TextEncoder().encode(name).length
          : Array.from(name).length
      if (typeof limit === 'number' && length > limit)
        failures.push('stay within ' + limit + ' identifier units')
      if (config.quoted === false) {
        if (node.quoted === true) failures.push('use an unquoted identifier')
        else if (node.quoted === undefined && node.origin === 'catalog')
          context.gap('Catalogs cannot establish authored identifier quoting.', node)
      }
      if (config.qualified === true && node.kind !== 'schema') {
        if (node.origin === 'catalog')
          context.gap('Catalog identity cannot establish authored qualification.', node)
        else if (!node.schema) failures.push('qualify the object with its schema')
      }
      if (failures.length)
        report(context, node, 'Identifier ' + name + ' must ' + failures.join(', ') + '.')
    },
  }
})

const tableNumber = defineRule((context, config) => ({
  table(node) {
    if (node.constraintOnly || !selected(node, config) || node.action === 'drop') return
    const form = text(config.form, optionDefaults.tableNumber)
    const expected = tableNumberName(node.name, config)
    if (node.name !== expected)
      report(context, node, 'Use ' + form + ' table name ' + expected + '.')
  },
}))

const foreignName = defineRule((context, config) => ({
  'foreign-key'(node) {
    if (!selected(node, config) || node.action === 'drop') return
    if (!node.targetTable || !node.columns)
      return context.gap('Foreign key naming requires resolved target and columns.', node)
    const composite = node.columns.length !== 1
    if (composite && config.composite !== 'check') return
    const expected = foreignColumnNames(node, config)
    if (!expected) return context.gap('Composite foreign key targets are unavailable.', node)
    for (const [index, name] of expected.entries()) {
      if (node.columns[index] !== name)
        report(
          context,
          node,
          (composite ? 'Name foreign key column ' : 'Name the foreign key column ') + name + '.',
        )
    }
  },
}))

function postgresPrimaryKeyName(node: LintNode): string | undefined {
  if (node.kind !== 'primary-key' || node.dialect !== 'postgresql' || node.generated !== true)
    return
  // PostgreSQL truncates the table part once table + '_pkey' exceeds 63 bytes.
  if (!node.table || new TextEncoder().encode(node.table).length > 58) return
  return node.table + '_pkey'
}

const relationKinds = new Set([
  'table',
  'view',
  'materialized-view',
  'index',
  'sequence',
  'primary-key',
  'unique',
  'exclusion',
])

function effectiveSchema(node: LintNode): string {
  return node.schema ?? 'public'
}

// PostgreSQL appends a number when the schema already holds a relation with the derived name at
// creation time, so only evidence ordered before the key counts. Relations outside the linted
// nodes and catalog stay unchecked.
function primaryKeyNameTaken(history: readonly LintNode[], key: LintNode, derived: string) {
  const position = history.indexOf(key)
  let taken = false
  for (const other of position < 0 ? history : history.slice(0, position)) {
    if (
      other === key ||
      !relationKinds.has(other.kind) ||
      other.name !== derived ||
      effectiveSchema(other) !== effectiveSchema(key)
    )
      continue
    taken = other.action !== 'drop'
  }
  return taken
}

const constraintName = defineRule((context, config) => ({
  '*': (node) => {
    if (
      !['primary-key', 'foreign-key', 'index', 'unique', 'check', 'exclusion'].includes(
        node.kind,
      ) ||
      !selected(node, config) ||
      node.action === 'drop'
    )
      return
    if (config.explicit !== undefined && typeof config.explicit !== 'boolean')
      throw new TypeError('explicit must be boolean')
    if (typeof config.explicit === 'boolean') {
      const explicit =
        node.explicit ??
        ((node.origin === 'sql' || node.origin === 'migration') && node.generated !== undefined
          ? !node.generated
          : undefined)
      if (explicit === undefined)
        context.gap('Explicit constraint naming cannot be established from this evidence.', node)
      else if (explicit !== config.explicit)
        report(
          context,
          node,
          config.explicit
            ? 'Name the constraint or index explicitly.'
            : 'Use the database-generated constraint name.',
        )
    }
    const configured = record(config.templates)[node.kind] ?? config.template
    if (configured === undefined) return
    const derived = node.name ? undefined : postgresPrimaryKeyName(node)
    if (derived && primaryKeyNameTaken(context.history ?? context.nodes, node, derived))
      return context.gap('The generated primary key name collides with another relation.', node)
    const name = node.name || derived
    if (!name || node.nameKnown === false)
      return context.gap('The final generated name is unavailable.', node)
    if (
      node.columnsKnown === false &&
      typeof configured === 'string' &&
      configured.includes('{columns}')
    )
      return context.gap(
        'Index columns are incomplete, so the expected name cannot be established.',
        node,
      )
    const expected = constraintTemplate({ ...node, name }, config)
    if (name !== expected) report(context, node, 'Name this ' + node.kind + ' ' + expected + '.')
  },
}))

const joinTable = defineTableRule((context, config) => ({
  table(node) {
    if (!selected(node, config) || node.action === 'drop') return
    for (const raw of relationshipJoins(config.joins)) {
      const join = record(raw)
      if (!matches(tableIdentity(node), text(join.table))) continue
      const sides = [text(join.left), text(join.right)]
      if ((join.order ?? optionDefaults.joinOrder) === 'lexical') sides.sort()
      const expected = text(join.template, optionDefaults.joinTemplate)
        .replaceAll('{left}', sides[0]!)
        .replaceAll('{right}', sides[1]!)
      if (node.name !== expected)
        report(context, node, 'Name this relationship table ' + expected + '.')
      const keys = context.nodes.filter(
        (candidate) =>
          candidate.kind === 'primary-key' &&
          sameTable(candidate, node) &&
          candidate.action !== 'drop',
      )
      if (join.key === 'surrogate' && !keys.some((key) => key.columns?.length === 1))
        report(context, node, 'Give the relationship table a single-column surrogate primary key.')
      if (join.key === 'composite' && !keys.some((key) => (key.columns?.length ?? 0) > 1))
        report(context, node, 'Give the relationship table a composite primary key.')
    }
  },
}))

export const namingRules = {
  'naming/model-case': configuredRule(
    caseRule('model', optionDefaults.modelCase),
    ruleDefinitions['naming/model-case'],
  ),
  'naming/field-case': configuredRule(
    caseRule('field', optionDefaults.fieldCase),
    ruleDefinitions['naming/field-case'],
  ),
  'naming/table-case': configuredRule(
    caseRule('table', optionDefaults.physicalCase),
    ruleDefinitions['naming/table-case'],
  ),
  'naming/column-case': configuredRule(
    caseRule('column', optionDefaults.physicalCase),
    ruleDefinitions['naming/column-case'],
  ),
  'naming/identifier': configuredRule(identifier, ruleDefinitions['naming/identifier']),
  'naming/table-number': configuredRule(tableNumber, ruleDefinitions['naming/table-number']),
  'naming/join-table': configuredRule(joinTable, ruleDefinitions['naming/join-table']),
  'naming/foreign-key': configuredRule(foreignName, ruleDefinitions['naming/foreign-key']),
  'naming/constraint': configuredRule(constraintName, ruleDefinitions['naming/constraint']),
}

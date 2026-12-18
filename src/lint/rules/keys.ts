import { optionDefaults, ruleDefinitions } from './definitions'
import {
  configuredRule,
  strings,
  text,
  matches,
  selected,
  sameTable,
  sameColumn,
  sameType,
  sqlExpression,
  defineRule,
  defineTableRule,
  report,
} from './shared'
import { template } from './inflection'

const primaryName = defineRule((context, config) => ({
  'primary-key'(node) {
    if (!selected(node, config) || node.action === 'drop' || node.columns?.length !== 1) return
    const expected = template(text(config.template, optionDefaults.primaryTemplate), node, config)
    if (node.columns[0] !== expected)
      report(context, node, 'Name the primary key column ' + expected + '.')
  },
}))

const noSequential = defineTableRule((context, config) => ({
  table(table) {
    const primaryKeys = context.nodes.filter(
      (node) => node.kind === 'primary-key' && sameTable(node, table),
    )
    for (const column of context.nodes) {
      if (column.kind !== 'column' || !sameTable(column, table) || !selected(column, config))
        continue
      if (
        column.sequential === true &&
        primaryKeys.some((key) => key.columns?.some((col) => sameColumn(key, col, column.name)))
      ) {
        report(
          context,
          { ...column, source: column.source ?? table.source },
          'Use a distributed or application-assigned primary key.',
        )
      }
    }
  },
}))

const primaryType = defineRule((context, config) => ({
  column(node) {
    if (!selected(node, config) || node.action === 'drop') return
    if (
      !context.nodes.some(
        (candidate) =>
          candidate.kind === 'primary-key' &&
          sameTable(candidate, node) &&
          candidate.columns?.some((col) => sameColumn(candidate, col, node.name)),
      )
    )
      return
    const state =
      (node.action === 'alter' &&
        context.nodes.find(
          (candidate) =>
            candidate.kind === 'column' &&
            sameTable(candidate, node) &&
            sameColumn(candidate, candidate.name, node.name),
        )) ||
      node
    const allowed = node.action === 'alter' && node.type === undefined ? [] : strings(config.types)
    if (allowed.length && state.type === undefined)
      context.gap('Primary key type is unavailable.', node)
    else if (allowed.length && !allowed.some((type) => sameType(node, state.type!, type)))
      report(context, node, 'Use a permitted primary key type: ' + allowed.join(', ') + '.')
    const defaults = strings(config.defaults)
    if (
      defaults.length &&
      (state.default === undefined ||
        !defaults.some((pattern) => matches(sqlExpression(state.default!), sqlExpression(pattern))))
    )
      report(context, node, 'Use a permitted primary key default generator.')
  },
}))

const foreignIndex = defineTableRule(
  (context, config) => ({
    table(table) {
      const related = context.nodes.filter((node) => sameTable(node, table))
      for (const node of related) {
        if (node.kind !== 'foreign-key' || !selected(node, config)) continue
        if (!node.columns?.length) {
          context.gap('Foreign key column order is unavailable.', node)
          continue
        }
        const covered = related.some(
          (candidate) =>
            ['index', 'unique', 'primary-key'].includes(candidate.kind) &&
            candidate.partial !== true &&
            node.columns!.every(
              (column, index) =>
                candidate.columns?.[index] !== undefined &&
                sameColumn(candidate, candidate.columns[index], column),
            ),
        )
        if (!covered && table.constraintOnly) {
          context.gap('Foreign key index coverage requires the existing table indexes.', node)
        } else if (!covered) {
          report(
            context,
            { ...node, source: node.source ?? table.source },
            'Add an index beginning with ' + node.columns.join(', ') + '.',
          )
        }
      }
    },
  }),
  true,
)

export const keysRules = {
  'keys/primary-name': configuredRule(primaryName, ruleDefinitions['keys/primary-name']),
  'keys/no-sequential': configuredRule(noSequential, ruleDefinitions['keys/no-sequential']),
  'keys/primary-type': configuredRule(primaryType, ruleDefinitions['keys/primary-type']),
  'keys/foreign-key-index': configuredRule(foreignIndex, ruleDefinitions['keys/foreign-key-index']),
}

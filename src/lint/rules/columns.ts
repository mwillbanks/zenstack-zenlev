import { ruleDefinitions } from './definitions'
import {
  configuredRule,
  strings,
  text,
  selected,
  sameTable,
  sameColumn,
  defineRule,
  defineTableRule,
  report,
  record,
} from './shared'

const requiredColumns = defineTableRule((context, config) => ({
  table(node) {
    if (!selected(node, config) || node.action === 'drop') return
    const columns = record(config.columns)
    for (const [name, raw] of Object.entries(columns)) {
      const required = record(raw)
      const column = context.nodes.find(
        (candidate) =>
          candidate.kind === 'column' &&
          candidate.name === name &&
          sameTable(candidate, node) &&
          candidate.action !== 'drop',
      )
      if (!column) {
        report(context, node, 'Add required column ' + name + '.')
        continue
      }
      if (required.type !== undefined) {
        if (column.type === undefined) context.gap('Column type is unavailable.', column)
        else if (column.type !== required.type)
          report(context, column, 'Use type ' + text(required.type) + ' for ' + name + '.')
      }
      if (required.nullable !== undefined) {
        if (column.nullable === undefined) context.gap('Column nullability is unavailable.', column)
        else if (column.nullable !== required.nullable)
          report(
            context,
            column,
            'Set ' + name + ' nullability to ' + String(required.nullable) + '.',
          )
      }
      if (required.default !== undefined && column.default !== required.default) {
        if (column.partial && !Object.hasOwn(column, 'default'))
          context.gap('Column default is unavailable.', column)
        else report(context, column, 'Use the configured default for ' + name + '.')
      }
    }
  },
}))

const columnConventions = defineRule((context, config) => ({
  column(node) {
    if (!selected(node, config) || node.action === 'drop') return
    const type =
      node.type ??
      (node.action === 'alter'
        ? context.nodes.findLast(
            (candidate) =>
              candidate.kind === 'column' &&
              candidate.action !== 'drop' &&
              candidate.type !== undefined &&
              sameTable(candidate, node) &&
              sameColumn(candidate, candidate.name, node.name),
          )?.type
        : undefined)
    const types = strings(config.types)
    if (types.length && type === undefined) return context.gap('Column type is unavailable.', node)
    if (types.length && !types.includes(type!)) return
    const prefixes = strings(config.prefixes)
    if (prefixes.length && !prefixes.some((prefix) => node.name.startsWith(prefix)))
      report(context, node, 'Use a column prefix from ' + prefixes.join(', ') + '.')
    if (config.suffix !== undefined && !node.name.endsWith(text(config.suffix)))
      report(context, node, 'Use column suffix ' + text(config.suffix) + '.')
    if (strings(config.forbiddenSuffixes).some((suffix) => node.name.endsWith(suffix)))
      report(context, node, 'Remove the prohibited column suffix.')
    const allowed = strings(config.allowedTypes)
    if (allowed.length) {
      if (type === undefined) context.gap('Column type is unavailable.', node)
      else if (!allowed.includes(type))
        report(context, node, 'Use a permitted column type: ' + allowed.join(', ') + '.')
    }
  },
}))

export const columnsRules = {
  'columns/required': configuredRule(requiredColumns, ruleDefinitions['columns/required']),
  'columns/conventions': configuredRule(columnConventions, ruleDefinitions['columns/conventions']),
}

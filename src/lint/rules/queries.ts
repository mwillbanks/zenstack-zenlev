import { optionDefaults, ruleDefinitions, queryTypes } from './definitions'
import { configuredRule, record, report, selected, type Options } from './shared'

function queryRule(
  definition: (typeof ruleDefinitions)[keyof typeof ruleDefinitions],
  violation: (type: string | undefined, command: string | undefined, config: Options) => boolean,
) {
  return configuredRule(
    {
      meta: { messages: { violation: '{{message}}' } },
      create(context) {
        const config = record(context.options[0])
        return {
          'application-query': (node) => {
            if (
              node.origin === 'application' &&
              selected(node, config) &&
              violation(node.type, node.command, config)
            ) {
              report(context, node, definition.description + ': ' + node.name)
            }
          },
        }
      },
    },
    definition,
  )
}

export const queryRules = {
  'queries/allowed-types': queryRule(
    ruleDefinitions['queries/allowed-types'],
    (type, _command, config) => {
      const allowed = (config.allow as readonly string[] | undefined) ?? queryTypes
      return type !== undefined && queryTypes.includes(type) && !allowed.includes(type)
    },
  ),
  'queries/no-direct-kysely': queryRule(
    ruleDefinitions['queries/no-direct-kysely'],
    (type, command, config) =>
      type === 'direct-kysely' &&
      (command === 'low-level' ||
        ((config.mode ?? optionDefaults.queryMode) === 'auto' ? command : config.mode) ===
          'zenstack'),
  ),
  'queries/no-raw': queryRule(ruleDefinitions['queries/no-raw'], (type) => type === 'raw'),
  'queries/no-schema-changes': queryRule(
    ruleDefinitions['queries/no-schema-changes'],
    (type) => type === 'schema-change',
  ),
}

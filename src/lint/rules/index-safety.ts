import { relationKey } from '../operations/replay'
import { operationRule } from '../operations/rules'
import { ruleDefinitions } from './definitions'

function budget(setting: 'lock_timeout' | 'statement_timeout') {
  const id = setting === 'lock_timeout' ? 'postgres/lock-budget' : 'postgres/statement-budget'
  return operationRule(ruleDefinitions[id], ({ context, before, operation }, emit) => {
    if (context.dialect !== 'postgresql' || before.settings[setting] === 'positive') return
    const { fact } = operation
    if (
      fact.kind === 'index' ||
      fact.kind === 'constraint' ||
      fact.kind === 'table' ||
      fact.kind === 'column'
    )
      emit({ hazard: setting, messageId: 'missing', specificity: 1 })
  })
}

export const indexSafetyRules = {
  'postgres/transaction-scope': operationRule(
    ruleDefinitions['postgres/transaction-scope'],
    ({ context, operation, before }, emit) => {
      const { fact } = operation
      if (
        context.dialect !== 'postgresql' ||
        fact.kind !== 'index' ||
        fact.concurrent !== true ||
        before.transaction === 'none'
      )
        return
      const gap = before.transaction === 'unknown'
      emit({
        hazard: 'transaction-scope',
        messageId: gap ? 'unknown' : 'illegal',
        specificity: 1,
        gap,
      })
    },
  ),
  'postgres/index-concurrency': operationRule(
    ruleDefinitions['postgres/index-concurrency'],
    ({ context, operation, before }, emit) => {
      const { fact } = operation
      if (context.dialect !== 'postgresql' || fact.kind !== 'index' || fact.concurrent !== false)
        return
      const key = relationKey(fact.relation)
      if (fact.action === 'create' && before.fresh.has(key)) return
      const restricted =
        fact.action === 'create'
          ? before.restricted.has(key)
          : fact.targets !== 1 ||
            fact.cascade !== false ||
            context.catalog?.some(
              (node) =>
                ['primary-key', 'unique', 'exclusion'].includes(node.kind) &&
                node.name === fact.relation.at(-1)?.name &&
                (!operation.anchor.schema || node.schema === operation.anchor.schema),
            )
      emit({
        hazard: 'index-concurrency',
        variant: fact.action,
        messageId: restricted ? 'restricted' : fact.action,
        specificity: 1,
      })
    },
  ),
  'postgres/lock-budget': budget('lock_timeout'),
  'postgres/statement-budget': budget('statement_timeout'),
}

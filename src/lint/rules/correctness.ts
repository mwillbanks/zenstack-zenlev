import { tableKey } from '../operations/replay'
import { operationRule } from '../operations/rules'
import { ruleDefinitions } from './definitions'

export const correctnessRules = {
  'sql/invalid-syntax': operationRule(
    ruleDefinitions['sql/invalid-syntax'],
    ({ operation: { fact } }, emit) => {
      if (fact.kind !== 'unknown' || fact.reason === 'semantics') return
      const gap = fact.reason !== 'syntax'
      emit({ hazard: 'syntax', specificity: 1, messageId: gap ? 'gap' : 'syntax', gap })
    },
  ),
  'sql/invalid-reference': operationRule(
    ruleDefinitions['sql/invalid-reference'],
    ({ operation: { fact } }, emit) => {
      if (fact.kind === 'reference')
        emit({
          hazard: 'reference',
          specificity: 1,
          messageId: fact.invalid ? 'invalid' : 'gap',
          gap: !fact.invalid,
        })
    },
  ),
  'sql/repeated-assignment': operationRule(
    ruleDefinitions['sql/repeated-assignment'],
    ({ context, before, operation: { fact, anchor } }, emit) => {
      if (context.dialect !== 'postgresql') return
      const variant =
        fact.kind === 'duplicate'
          ? fact.variant
          : fact.kind === 'column' &&
              fact.action === 'create' &&
              before.tables.get(tableKey(fact.relation, before))?.columns.has(anchor.name)
            ? 'tableColumn'
            : undefined
      if (variant) emit({ hazard: 'duplicate', specificity: 1, messageId: variant, variant })
    },
  ),
}

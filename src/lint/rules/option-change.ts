import { operationRule } from '../operations/rules'
import { ruleDefinitions } from './definitions'

export const optionChangeRules = {
  'postgres/option-change': operationRule(
    ruleDefinitions['postgres/option-change'],
    ({ operation, context }, emit) => {
      const { fact } = operation
      if (context.dialect !== 'postgresql' || fact.kind !== 'option') return
      emit({ hazard: fact.variant, messageId: fact.variant, variant: fact.variant, specificity: 1 })
    },
  ),
}

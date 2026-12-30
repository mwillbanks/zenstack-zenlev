import { operationRule } from '../operations/rules'
import { ruleDefinitions } from './definitions'

export const accessChangeRules = {
  'postgres/access-change': operationRule(
    ruleDefinitions['postgres/access-change'],
    ({ operation, context }, emit) => {
      const { fact } = operation
      if (context.dialect !== 'postgresql' || fact.kind !== 'access') return
      emit({ hazard: fact.variant, messageId: fact.variant, variant: fact.variant, specificity: 1 })
    },
  ),
}

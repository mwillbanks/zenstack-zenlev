import { tableKey } from '../operations/replay'
import { operationRule } from '../operations/rules'
import { ruleDefinitions } from './definitions'
import { finding } from './table-changes'

export const validationRules = {
  'postgres/unique-build': operationRule(
    ruleDefinitions['postgres/unique-build'],
    ({ context, before, operation: { fact } }, emit) => {
      if (
        context.dialect !== 'postgresql' ||
        fact.kind !== 'constraint' ||
        fact.action !== 'add' ||
        (fact.category !== 'unique' && fact.category !== 'primary')
      )
        return
      const table = before.tables.get(tableKey(fact.relation, before))
      if (fact.usingIndex) {
        const index = table?.indexes.get(fact.usingIndex)
        if (index?.eligible && table?.partitioned === false) return
        emit(
          finding(
            'unique-build',
            fact.category,
            index?.eligible !== false && table?.partitioned !== true,
          ),
        )
      } else if (table?.populated !== false) emit(finding('unique-build', fact.category))
    },
  ),
  'postgres/domain-validation': operationRule(
    ruleDefinitions['postgres/domain-validation'],
    ({ context, operation: { fact } }, emit) => {
      if (context.dialect !== 'postgresql' || fact.kind !== 'domain') return
      if (fact.action === 'create' && fact.constrained)
        emit(finding('domain-validation', 'createConstrained'))
      else if (fact.action === 'add' && fact.validated)
        emit(finding('domain-validation', 'addConstraint'))
    },
  ),
  'constraints/write-tightening': operationRule(
    ruleDefinitions['constraints/write-tightening'],
    ({ context, before, operation: { fact, anchor } }, emit) => {
      if (context.dialect !== 'postgresql') return
      if (fact.kind === 'column') {
        if (
          fact.action === 'alter' &&
          fact.nullable === false &&
          before.tables.get(tableKey(fact.relation, before))?.columns.get(anchor.name)?.nullable !==
            false
        )
          emit(finding('write-tightening', 'nullability'))
        return
      }
      if (fact.kind !== 'constraint') return
      const prior =
        fact.action === 'alter'
          ? before.tables.get(tableKey(fact.relation, before))?.constraints.get(fact.name!)
          : undefined
      if (fact.enforced && prior?.enforced && fact.category !== 'timing') return
      const category = fact.category ?? prior?.category
      if (fact.action === 'alter' && fact.enforced && !category) {
        emit(finding('write-tightening', 'check', true))
        return
      }
      if (
        !fact.enforced ||
        !category ||
        category === 'other' ||
        (fact.action !== 'add' && fact.action !== 'alter')
      )
        return
      if (
        fact.action === 'add' &&
        anchor.action === 'create' &&
        before.tables.get(tableKey(fact.relation, before))?.populated === false
      )
        return
      emit(
        finding(
          'write-tightening',
          category === 'primary' ? 'unique' : category === 'notNull' ? 'nullability' : category,
        ),
      )
    },
  ),
  'constraints/foreign-key-removal': operationRule(
    ruleDefinitions['constraints/foreign-key-removal'],
    ({ context, before, operation: { fact } }, emit) => {
      if (context.dialect !== 'postgresql' || fact.kind !== 'constraint' || fact.action !== 'drop')
        return
      const category =
        fact.category ??
        before.tables.get(tableKey(fact.relation, before))?.constraints.get(fact.name!)?.category
      if (!category || category === 'foreignKey')
        emit({
          hazard: 'foreign-key-removal',
          specificity: 1,
          gap: !category,
          messageId: category ? 'removal' : 'unknown',
        })
    },
  ),
}

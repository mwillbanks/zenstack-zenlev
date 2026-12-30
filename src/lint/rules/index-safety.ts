import { tableKey } from '../operations/replay'
import { operationRule } from '../operations/rules'
import { ruleDefinitions } from './definitions'
import type { OperationFact } from '../operations/types'
import { outsideOnly, supportsConcurrency } from './maintenance'

function needsBudget(fact: OperationFact) {
  if (fact.kind === 'access')
    return [
      'enableRls',
      'disableRls',
      'forceRls',
      'removeForce',
      'createPolicy',
      'dropPolicy',
      'policyRoles',
      'policyUsing',
      'policyCheck',
    ].includes(fact.variant)
  if (fact.kind === 'object')
    return [
      'column',
      'table',
      'index',
      'trigger',
      'constraint',
      'tabconstraint',
      'view',
      'materialized view',
      'sequence',
    ].includes(fact.objectKind)
  return ['index', 'reindex', 'maintenance', 'detach', 'constraint', 'table', 'column'].includes(
    fact.kind,
  )
}

function budget(setting: 'lock_timeout' | 'statement_timeout') {
  const id = setting === 'lock_timeout' ? 'postgres/lock-budget' : 'postgres/statement-budget'
  return operationRule(ruleDefinitions[id], ({ context, before, operation }, emit) => {
    if (context.dialect !== 'postgresql' || before.settings[setting] === 'positive') return
    const { fact } = operation
    if (needsBudget(fact)) emit({ hazard: setting, messageId: 'missing', specificity: 1 })
  })
}

export const indexSafetyRules = {
  'postgres/transaction-scope': operationRule(
    ruleDefinitions['postgres/transaction-scope'],
    (frame, emit) => {
      const { context, operation, before } = frame
      const { fact } = operation
      if (context.dialect === 'postgresql' && before.transaction !== 'none') {
        const addition = operation.enumChange
        if (addition && (!context.targetVersion || before.transaction === 'unknown'))
          emit({ hazard: 'enum-transaction', messageId: 'enumUnknown', specificity: 1, gap: true })
        else if (
          addition &&
          Number(context.targetVersion?.split('.')[0]) < 12 &&
          !before.createdEnums.has(addition.key)
        )
          emit({ hazard: 'enum-transaction', messageId: 'enumTransaction', specificity: 1 })
        if (operation.enumUses?.some((key) => before.pendingLabels.has(key)))
          emit({ hazard: 'enum-visibility', messageId: 'enumVisibility', specificity: 1 })
      }
      const database = fact.kind === 'object' && fact.variant === 'dropDatabase'
      if (
        context.dialect !== 'postgresql' ||
        (!database &&
          !(fact.kind === 'option' && fact.variant === 'system') &&
          !outsideOnly(frame)) ||
        before.transaction === 'none'
      )
        return
      const gap = before.transaction === 'unknown'
      emit({
        hazard: 'transaction-scope',
        messageId:
          database && !gap
            ? 'database'
            : fact.kind === 'index'
              ? gap
                ? 'unknown'
                : 'illegal'
              : gap
                ? 'unresolved'
                : 'maintenance',
        specificity: 1,
        gap,
      })
    },
  ),
  'postgres/index-concurrency': operationRule(
    ruleDefinitions['postgres/index-concurrency'],
    ({ context, operation, before }, emit) => {
      const { fact } = operation
      if (context.dialect !== 'postgresql') return
      if (fact.kind === 'reindex') {
        const supported = supportsConcurrency(
          'reindex',
          context.targetVersion,
          fact.concurrent,
          emit,
        )
        const key = tableKey(fact.relation, before)
        if (fact.concurrent || (fact.scope === 'TABLE' && before.fresh.has(key))) return
        const restricted =
          fact.scope === 'SYSTEM' ||
          before.restricted.has(key) ||
          context.catalog?.some(
            (node) =>
              ((node.kind === 'invalid-index' && fact.scope !== 'INDEX') ||
                ['exclusion', 'temporary', 'partitioned'].includes(node.kind)) &&
              node.schema === (operation.anchor.schema ?? before.defaultSchema) &&
              (fact.scope === 'INDEX' ? node.name : (node.table ?? node.name)) ===
                operation.anchor.table,
          )
        const eligible = supported && !restricted
        emit({
          hazard: 'index-concurrency',
          variant: 'reindex',
          messageId: eligible ? 'reindex' : 'restricted',
          specificity: 1,
        })
        return
      }
      if (fact.kind !== 'index' || fact.concurrent !== false) return
      const key = tableKey(fact.relation, before)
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
                (!(operation.anchor.schema ?? before.defaultSchema) ||
                  node.schema === (operation.anchor.schema ?? before.defaultSchema)),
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

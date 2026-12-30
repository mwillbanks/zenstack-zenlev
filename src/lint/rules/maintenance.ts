import { tableKey, type OperationFrame } from '../operations/replay'
import { operationRule, type OperationFinding } from '../operations/rules'
import { ruleDefinitions } from './definitions'

export function supportsConcurrency(
  variant: 'reindex' | 'detach',
  version: string | undefined,
  concurrent: boolean,
  emit: (finding: OperationFinding) => void,
) {
  const major = Number(version?.split('.')[0])
  const supported = major >= (variant === 'reindex' ? 12 : 14)
  if (concurrent && !supported)
    emit({
      hazard: 'concurrency-version',
      variant,
      messageId: major ? 'unsupported' : 'versionUnknown',
      gap: !major,
      specificity: 1,
    })
  return supported
}

function evidence({ context, operation, before }: OperationFrame, ...kinds: string[]) {
  const { schema, table } = operation.anchor
  return context.catalog?.some(
    (node) =>
      node.origin === 'catalog' &&
      kinds.includes(node.kind) &&
      node.enabled !== false &&
      node.schema === (schema ?? before.defaultSchema) &&
      (node.table ?? node.name) === table,
  )
}

function partitioned(frame: OperationFrame) {
  const { fact } = frame.operation
  return (
    ('relation' in fact &&
      frame.before.tables.get(tableKey(fact.relation, frame.before))?.partitioned) ||
    evidence(frame, 'partitioned')
  )
}

export function outsideOnly(frame: OperationFrame) {
  const { fact } = frame.operation
  switch (fact.kind) {
    case 'index':
    case 'detach':
      return fact.concurrent === true
    case 'maintenance':
      return fact.action !== 'cluster' || !fact.relation.length || partitioned(frame)
    case 'reindex':
      return fact.concurrent || !['INDEX', 'TABLE'].includes(fact.scope) || partitioned(frame)
    default:
      return false
  }
}

function repack(frame: OperationFrame) {
  return (
    Number(frame.context.targetVersion?.split('.')[0]) >= 19 &&
    frame.before.transaction === 'none' &&
    evidence(frame, 'logged-heap') &&
    evidence(frame, 'primary-key', 'replica-identity-index') &&
    !partitioned(frame) &&
    !evidence(frame, 'materialized-view', 'temporary', 'unlogged') &&
    frame.context.catalog?.some(
      (node) =>
        node.origin === 'catalog' &&
        node.kind === 'replication-slot-capacity' &&
        node.enabled === true,
    )
  )
}

export const maintenanceRules = {
  'postgres/transaction-balance': operationRule(
    ruleDefinitions['postgres/transaction-balance'],
    ({ operation, context, before, unfinished }, emit) => {
      const { fact } = operation
      if (context.dialect !== 'postgresql' || fact.kind !== 'transaction') return
      if (
        fact.action === 'begin' &&
        (before.transaction === 'managed' || before.transaction === 'explicit')
      )
        emit({ hazard: 'nested', variant: 'nested', messageId: 'nested', specificity: 1 })
      if (unfinished)
        emit({
          hazard: 'unfinished',
          variant: 'unfinished',
          messageId: 'unfinished',
          specificity: 1,
        })
    },
  ),
  'postgres/partition-concurrency': operationRule(
    ruleDefinitions['postgres/partition-concurrency'],
    (frame, emit) => {
      const { operation, context, before } = frame
      const { fact } = operation
      if (context.dialect !== 'postgresql' || fact.kind !== 'detach' || fact.finalize) return
      const supported = supportsConcurrency('detach', context.targetVersion, fact.concurrent, emit)
      if (fact.concurrent || before.fresh.has(tableKey(fact.relation, before))) return
      const eligible =
        supported && !evidence(frame, 'default-partition', 'pending-detach', 'temporary')
      emit({
        hazard: 'detach',
        variant: 'detach',
        messageId: eligible ? 'detach' : 'restricted',
        specificity: 1,
      })
    },
  ),
  'postgres/maintenance-lock': operationRule(
    ruleDefinitions['postgres/maintenance-lock'],
    (frame, emit) => {
      const { operation, context, before } = frame
      const { fact } = operation
      if (
        context.dialect !== 'postgresql' ||
        fact.kind !== 'maintenance' ||
        fact.action === 'vacuum' ||
        before.fresh.has(tableKey(fact.relation, before))
      )
        return
      emit({
        hazard: 'maintenance-lock',
        variant: fact.action,
        messageId: fact.relation.length && repack(frame) ? 'repack' : 'blocking',
        specificity: 1,
      })
    },
  ),
}

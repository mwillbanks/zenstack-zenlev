import type { MigrationOperation, PolicyVariant } from '../operations/types'
import { operationRule } from '../operations/rules'
import { ruleDefinitions } from './definitions'

export function policyVariant({
  fact,
  anchor,
  provenance,
}: MigrationOperation): PolicyVariant | undefined {
  if (fact.kind === 'object') return fact.variant
  if (fact.kind === 'column') {
    if (fact.action === 'add') return 'addColumn'
    if (fact.action === 'rename') return 'renameColumn'
    if (fact.action === 'drop') return 'dropColumn'
    if (fact.action !== 'alter') return
    if (fact.subtype === 'dropNotNull' || fact.subtype === 'AT_DropNotNull') return 'dropNotNull'
    if (fact.subtype === 'dropDefault' || fact.subtype === 'setDefault') return fact.subtype
    if (provenance === 'generated') {
      if (fact.defaultKnown) return anchor.default === undefined ? 'dropDefault' : 'setDefault'
      if (anchor.nullable === true) return 'dropNotNull'
    }
  }
  if (fact.kind === 'table' && fact.subtype === 'renameTo') return 'renameTable'
  if (fact.kind === 'constraint' && fact.action === 'rename') return 'renameObject'
  if ('action' in fact && fact.action === 'drop') {
    if (fact.kind === 'index') return 'dropIndex'
    if (fact.kind === 'table') return 'dropTable'
    if (fact.kind === 'constraint') return 'dropConstraint'
    if (fact.kind === 'enum') return 'dropType'
    if (fact.kind === 'schema') return 'dropSchema'
  }
}

export function policyHazard(variant: PolicyVariant) {
  return variant === 'dropConstraint' ? 'foreign-key-removal' : variant
}

export const operationPolicyRules = {
  'objects/operation-policy': operationRule(
    ruleDefinitions['objects/operation-policy'],
    ({ operation, context }, emit) => {
      const variant = policyVariant(operation)
      if (!variant) return
      const { fact } = operation
      const minimum =
        variant === 'alterIdentity'
          ? 10
          : variant === 'dropExpression'
            ? 13
            : variant === 'setExpression'
              ? 17
              : fact.kind === 'column' && fact.generation
                ? { identity: 10, stored: 12, virtual: 18 }[fact.generation]
                : undefined
      const version = Number(context.targetVersion?.split('.')[0])
      const gap = context.dialect === 'postgresql' && minimum !== undefined && !(version >= minimum)
      emit({
        variant,
        hazard: policyHazard(variant),
        messageId: gap ? 'unsupported' : variant,
        specificity: variant === 'dropConstraint' ? 0 : 1,
        gap,
      })
    },
  ),
}

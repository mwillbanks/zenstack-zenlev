import { operationRule } from '../operations/rules'
import type { MigrationOperation } from '../operations/types'
import { exceedsIdentifierLimit, serialType } from '../source/tokens'
import { sameType } from './shared'
import { ruleDefinitions } from './definitions'

function fields({ fact }: MigrationOperation) {
  if (fact.kind === 'table') return fact.fields ?? []
  return fact.kind === 'column' && fact.action !== 'drop' ? [fact] : []
}

function preference(operation: MigrationOperation, type: string) {
  const { anchor } = operation
  const normalized = type.toLowerCase().replace(/\s+/g, ' ').trim()
  if (/^(?:char|character|bpchar)(?:\(\d*\))?$/.test(normalized)) return 'fixedChar'
  if (/^(?:varchar|character varying)\(\d*\)$/.test(normalized)) return 'boundedText'
  if (
    anchor.dialect === 'postgresql' &&
    /^timestamp(?:\(\d*\))?(?: without time zone)?$/.test(normalized)
  )
    return 'timestamp'
  if (sameType(anchor, type, 'integer') || normalized === 'int') return 'integer'
  if (sameType(anchor, type, 'smallint')) return 'smallint'
  return
}

export const conventionRules = {
  'columns/type-preference': operationRule(
    ruleDefinitions['columns/type-preference'],
    ({ operation }, emit) => {
      for (const [i, field] of fields(operation).entries()) {
        const variant = field.type && preference(operation, field.type)
        if (variant)
          emit({
            hazard: 'type-preference:' + i,
            source: field.source,
            variant,
            messageId: variant,
            specificity: 1,
          })
      }
    },
  ),
  'postgres/identity-generation': operationRule(
    ruleDefinitions['postgres/identity-generation'],
    ({ operation, context }, emit) => {
      if (context.dialect !== 'postgresql' || !(Number(context.targetVersion?.split('.')[0]) >= 10))
        return
      for (const [i, field] of fields(operation).entries())
        if (field.type && serialType(field.type, context.dialect))
          emit({
            hazard: 'serial:' + i,
            source: field.source,
            variant: 'serial',
            messageId: 'serial',
            specificity: 1,
          })
    },
  ),
  'sql/retry-safety': operationRule(
    ruleDefinitions['sql/retry-safety'],
    ({ operation: { fact }, context, before }, emit) => {
      if (context.dialect !== 'mysql' && before.transaction !== 'none') return
      if (!('guarded' in fact) || fact.guarded !== false) return
      if (fact.kind === 'column' && fact.action === 'create') return
      const variant =
        fact.kind === 'object'
          ? fact.variant.startsWith('drop')
            ? 'drop'
            : undefined
          : fact.action
      if (variant === 'create' || variant === 'drop')
        emit({ hazard: 'retry-safety', variant, messageId: variant, specificity: 1 })
    },
  ),
  'postgres/enum-position': operationRule(
    ruleDefinitions['postgres/enum-position'],
    ({ operation: { fact }, context }, emit) => {
      if (
        context.dialect === 'postgresql' &&
        fact.kind === 'object' &&
        fact.variant === 'addEnumValue' &&
        fact.modifier === 'append'
      )
        emit({ hazard: 'enum-position', messageId: 'append', specificity: 1 })
    },
  ),
  'sql/authored-qualification': operationRule(
    ruleDefinitions['sql/authored-qualification'],
    ({ operation }, emit) => {
      const { fact } = operation
      if (operation.provenance === 'generated' || operation.order[4] !== 0) return
      if (
        operation.authored?.unqualified ??
        ('relation' in fact &&
          fact.relation.length === 1 &&
          (fact.kind === 'table' ||
            fact.kind === 'column' ||
            (fact.kind === 'index' && fact.action === 'create')))
      )
        emit({
          hazard: 'qualification',
          variant: 'tableReference',
          messageId: 'tableReference',
          specificity: 1,
        })
    },
  ),
  'sql/identifier-limit': operationRule(
    ruleDefinitions['sql/identifier-limit'],
    ({ operation, context }, emit) => {
      const { dialect } = context
      if (dialect !== 'postgresql' && dialect !== 'mysql') return
      const { fact, anchor } = operation
      if (operation.provenance === 'sql' && !operation.authored) return
      const names = operation.authored?.identifiers ?? [
        { name: anchor.name, source: anchor.source },
        ...('relation' in fact ? fact.relation.filter((part) => part.name !== anchor.name) : []),
      ]
      for (const [i, { name, source }] of names.entries())
        if (exceedsIdentifierLimit(name, dialect))
          emit({ hazard: 'identifier-limit:' + i, source, messageId: 'limit', specificity: 1 })
    },
  ),
}

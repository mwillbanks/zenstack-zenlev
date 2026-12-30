import { tableKey, type OperationFrame } from '../operations/replay'
import { operationRule, type OperationFinding } from '../operations/rules'
import type { OperationFact } from '../operations/types'
import { ruleDefinitions } from './definitions'

type Column = Extract<OperationFact, { kind: 'column' }>
type Emit = (finding: OperationFinding) => void
export function finding(hazard: string, variant: string, gap = false, messageId = variant) {
  return { hazard, variant, gap, messageId: gap ? 'unknown' : messageId, specificity: 1 }
}
export function version(frame: OperationFrame) {
  return Number(frame.context.targetVersion?.split('.')[0])
}
const serial = /^(?:smallserial|serial|bigserial|serial[248])$/i
function canonical(type: string) {
  return type
    .replace(/^character varying(?=\(|$)/, 'varchar')
    .replace(/^timestamp(\(\d+\))? without time zone$/, 'timestamp$1')
    .replace(/^timestamp(\(\d+\))? with time zone$/, 'timestamptz$1')
    .replace(/^integer$/, 'int4')
    .replace(/^bigint$/, 'int8')
}

function conversion(frame: OperationFrame, fact: Column, emit: Emit) {
  const { before, operation } = frame
  const prior = before.tables
    .get(tableKey(fact.relation, before))
    ?.columns.get(operation.anchor.name)?.type
  const target = canonical(fact.type!)
  const warn = (gap = false) => emit(finding('column-rewrite', 'typeChange', gap))
  if (fact.transforms) return warn()
  if (!prior) return warn(true)
  const source = canonical(prior)
  if (source === target && !target.includes('?')) return
  const domain = before.domains.get(JSON.stringify(target.split('.')))
  if (domain) {
    if (domain.constrained) return warn()
    if (domain.base === source) return
    return warn(true)
  }
  if (/^(text|varchar)(\(.*\))?$/.test(source) && ['text', 'varchar'].includes(target)) return
  if (
    ['timestamp', 'timestamptz'].includes(source) &&
    ['timestamp', 'timestamptz'].includes(target)
  ) {
    if (version(frame) >= 12 && before.utc === true) return
    return warn(!(version(frame) < 12 || before.utc === false))
  }
  warn(
    ![
      'int2',
      'int4',
      'int8',
      'numeric',
      'text',
      'varchar',
      'float8',
      'float4',
      'date',
      'timestamp',
      'timestamptz',
      'uuid',
    ].includes(target.replace(/\(-?\d+(?:,-?\d+)*\)$/, '')),
  )
}

function rewrite(frame: OperationFrame, emit: Emit) {
  const {
    operation: { fact },
    before,
    context,
  } = frame
  if (context.dialect !== 'postgresql' || fact.kind !== 'column') return
  if (fact.action === 'alter' && fact.type) return conversion(frame, fact, emit)
  if (
    fact.action !== 'add' ||
    before.tables.get(tableKey(fact.relation, before))?.populated === false
  )
    return
  const type = fact.type ?? ''
  const warn = (variant: string, gap = false) => emit(finding('column-rewrite', variant, gap))
  if (serial.test(type)) return warn(fact.primary ? 'serialPrimary' : 'default')
  if (fact.generation === 'identity') return warn('identity')
  if (fact.generation === 'stored') return warn('generated')
  if (before.domains.get(JSON.stringify(type.split('.')))?.constrained)
    return warn('constrainedDomain')
  if (fact.value === 'absent' || fact.value === 'null') return
  if (fact.value === 'constant' && version(frame) >= 11) return
  warn('default', fact.value === 'unknown' || (fact.value === 'constant' && !version(frame)))
}
function required({ context, before, operation: { fact } }: OperationFrame, emit: Emit) {
  if (
    context.dialect !== 'postgresql' ||
    fact.kind !== 'column' ||
    fact.action !== 'add' ||
    fact.nullable !== false ||
    fact.generation ||
    serial.test(fact.type ?? '')
  )
    return
  const populated = before.tables.get(tableKey(fact.relation, before))?.populated
  if (populated === false || fact.value === 'constant' || fact.value === 'volatile') return
  emit(
    finding('required-addition', 'requiredField', populated !== true || fact.value === 'unknown'),
  )
}
export const tableChangeRules = {
  'postgres/column-rewrite': operationRule(ruleDefinitions['postgres/column-rewrite'], rewrite),
  'postgres/constraint-scan': operationRule(ruleDefinitions['postgres/constraint-scan'], scan),
  'columns/required-addition': operationRule(
    ruleDefinitions['columns/required-addition'],
    required,
  ),
}

function scan(frame: OperationFrame, emit: Emit) {
  const {
    context,
    before,
    operation: { fact, anchor },
  } = frame
  if (context.dialect !== 'postgresql' || (fact.kind !== 'constraint' && fact.kind !== 'column'))
    return
  const table = before.tables.get(tableKey(fact.relation, before))
  let columns: readonly string[] | undefined
  if (fact.kind === 'column') {
    if (fact.action !== 'alter' || fact.nullable !== false) return
    columns = [anchor.name]
  } else {
    if (fact.action !== 'add' || !fact.enforced) return
    const category = fact.category
    if (category === 'check' || category === 'foreignKey' || category === 'notNull') {
      if (fact.validated === false) {
        if (
          (category === 'notNull' || (category === 'foreignKey' && table?.partitioned)) &&
          !(version(frame) >= 18)
        )
          emit(finding('constraint-scan', category, !version(frame), 'staged'))
        return
      }
      if (category !== 'notNull') {
        if (table?.populated !== false) emit(finding('constraint-scan', category))
        return
      }
      columns = fact.columns
    } else if (category === 'primary')
      columns = fact.usingIndex ? table?.indexes.get(fact.usingIndex)?.columns : fact.columns
    else return
  }
  if (table?.populated === false) return
  if (!columns?.length) return emit(finding('constraint-scan', 'notNull', true))
  for (const name of columns) {
    if (table?.columns.get(name)?.nullable === false) continue
    const proven =
      table &&
      [...table.constraints].some(
        ([key, c]) =>
          c.category === 'check' &&
          c.validated === true &&
          c.enforced &&
          c.proof === name &&
          !fact.omitted?.includes(key),
      )
    if (proven && version(frame) >= 12) continue
    emit(finding('constraint-scan', 'notNull', !!proven && !version(frame)))
    return
  }
}

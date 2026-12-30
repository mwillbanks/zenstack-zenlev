import type { LintRule, LintSource } from '../types'
import type { OperationFrame } from './replay'

export interface OperationFinding {
  readonly source?: LintSource | undefined
  readonly hazard: string
  readonly variant?: string
  readonly messageId: string
  readonly specificity: number
  readonly gap?: boolean
}
type Evaluate = (frame: OperationFrame, emit: (finding: OperationFinding) => void) => void
export const operationVisitors = new WeakMap<LintRule, Evaluate>()
export function operationRule(meta: LintRule['meta'], evaluate: Evaluate): LintRule {
  const rule: LintRule = { meta, create: () => ({}) }
  operationVisitors.set(rule, evaluate)
  return rule
}

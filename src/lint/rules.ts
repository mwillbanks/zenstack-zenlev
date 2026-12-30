import { correctnessRules } from './rules/correctness'
import { conventionRules } from './rules/conventions'
import { tableChangeRules } from './rules/table-changes'
import { validationRules } from './rules/validation'
import { accessChangeRules } from './rules/access-change'
import { optionChangeRules } from './rules/option-change'
import { operationPolicyRules } from './rules/operation-policy'
import { indexSafetyRules } from './rules/index-safety'
import { maintenanceRules } from './rules/maintenance'
import { namingRules } from './rules/naming'
import { keysRules } from './rules/keys'
import { constraintsRules } from './rules/constraints'
import { columnsRules } from './rules/columns'
import { objectsRules } from './rules/objects'
import { rlsRules } from './rules/rls'
import { policiesRules } from './rules/policies'
import { queryRules } from './rules/queries'
import type { LintRule } from './types'

export { builtinPresets, recommendedLintConfig } from '../conventions/catalog'

export const builtinRules: Readonly<Record<string, LintRule>> = {
  ...namingRules,
  ...keysRules,
  ...constraintsRules,
  ...columnsRules,
  ...objectsRules,
  ...rlsRules,
  ...policiesRules,
  ...queryRules,
  ...indexSafetyRules,
  ...maintenanceRules,
  ...tableChangeRules,
  ...validationRules,
  ...operationPolicyRules,
  ...accessChangeRules,
  ...optionChangeRules,
  ...conventionRules,
  ...correctnessRules,
}

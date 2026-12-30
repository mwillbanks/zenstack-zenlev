import { indexSafetyRules } from './rules/index-safety'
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
}

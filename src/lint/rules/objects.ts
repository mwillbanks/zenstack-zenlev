import { optionDefaults, ruleDefinitions } from './definitions'
import {
  configuredRule,
  strings,
  text,
  matches,
  qualified,
  selected,
  defineRule,
  report,
} from './shared'

import type { LintNode } from '../types'
import { type Options } from './shared'

export function restriction(node: LintNode, config: Options) {
  const kinds = strings(config.kinds)
  const actions = strings(config.actions)
  if (!selected(node, config)) return
  if (!kinds.length && !optionDefaults.restrictedKinds.some((kind) => kind === node.kind)) return
  const action = node.action ?? 'existing'
  if (actions.length ? !actions.includes(action) : action === 'drop' || action === 'call') return
  const identity = node.identity ?? qualified(node) + (node.signature ?? '')
  if (strings(config.allow).some((pattern) => matches(identity, pattern))) return
  const languages = strings(config.languages)
  if (languages.length) {
    if (!node.language) return { gap: true, message: 'Stored-object language is unavailable.' }
    if (!languages.includes(node.language)) return
  }
  return {
    gap: false,
    message: 'Policy prohibits ' + action + ' ' + node.kind + ' ' + identity + '.',
  }
}

const restrictedObjects = defineRule((context, config) => ({
  '*': (node) => {
    const finding = restriction(node, config)
    if (finding?.gap) context.gap(finding.message, node)
    else if (finding) report(context, node, finding.message)
  },
}))

const objectSecurity = defineRule((context, config) => ({
  '*': (node) => {
    if (
      !['function', 'procedure', 'view', 'trigger', 'event'].includes(node.kind) ||
      !selected(node, config) ||
      node.action === 'drop' ||
      node.action === 'call'
    )
      return
    const routine = node.kind === 'function' || node.kind === 'procedure'
    const trustedPath =
      routine && node.dialect === 'postgresql' && config.trustedSearchPath !== undefined
    const security = node.security?.toLowerCase()
    if ((config.security !== undefined || trustedPath) && security === undefined)
      context.gap('Stored-object execution security is unavailable.', node)
    if (
      config.security !== undefined &&
      security !== undefined &&
      security !== text(config.security)
    )
      report(context, node, 'Use ' + text(config.security) + ' execution security.')
    if (trustedPath && security === 'definer') {
      const trusted = strings(config.trustedSearchPath)
      if (!node.searchPath) context.gap('Definer search_path is unavailable.', node)
      else if (
        !node.searchPath.length ||
        node.searchPath.some((schema) => !trusted.includes(schema))
      )
        report(context, node, 'Set an explicit trusted search_path for the definer routine.')
    }
    if (config.publicExecute === false && routine)
      context.gap('PUBLIC EXECUTE auditing requires grant and role metadata.', node)
  },
}))

export const objectsRules = {
  'objects/restricted': configuredRule(restrictedObjects, ruleDefinitions['objects/restricted']),
  'objects/security': configuredRule(objectSecurity, ruleDefinitions['objects/security']),
}

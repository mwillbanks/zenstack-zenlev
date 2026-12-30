import {
  createRuleDecoder,
  inheritedRules,
  lintRecord as record,
  lintStrings as strings,
  selectRuleSetting,
  validateSelector,
  type RuleSetting as Setting,
} from '../conventions/catalog'
import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { identity as qualifiedIdentity } from '../identity'
import { resolveIndexDrops } from './indexes'
import { replayOperations } from './operations/replay'
import { operationVisitors } from './operations/rules'
import { builtinRules } from './rules'
import { restriction } from './rules/objects'
import { policyHazard, policyVariant } from './rules/operation-policy'
import type {
  LintConfig,
  LintCoverageGap,
  LintDiagnostic,
  LintException,
  LintGap,
  LintInput,
  LintNode,
  LintOptions,
  LintResult,
  LintRule,
  LintRulePlugin,
  LintSelector,
  LintSource,
  LintTrustedSinkUse,
} from './types'

interface RuleGroup {
  readonly id: string
  readonly rule: LintRule
  readonly setting: Setting
  readonly selectors: readonly {
    readonly match: (node: LintNode) => boolean
    readonly setting: Setting
  }[]
}

export interface LintBatch extends LintInput {
  readonly transactional?: boolean | undefined
  readonly targetVersion?: string | undefined
  readonly context?: readonly LintNode[]
  readonly includeRule?: (id: string) => boolean
  readonly includeObjectKind?: true
}

const byText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

export function lintOptions(options: LintOptions): void {
  if (options.live !== undefined && typeof options.live !== 'boolean')
    throw new TypeError('lint live must be a boolean')
  if (
    options.maxWarnings !== undefined &&
    (!Number.isSafeInteger(options.maxWarnings) || options.maxWarnings < 0)
  )
    throw new TypeError('--max-warnings requires a nonnegative integer')
}

function selector(entry: LintSelector, cwd: string): (node: LintNode) => boolean {
  validateSelector(entry)
  const files = entry.files?.map((glob) => new Bun.Glob(glob))
  const identities = entry.identities?.map((glob) => new Bun.Glob(glob))
  return (node) =>
    (!files ||
      (!!node.source &&
        files.some((glob) => glob.match(relativeSource(cwd, node.source!).path)))) &&
    (!identities || identities.some((glob) => glob.match(lintIdentity(node)))) &&
    (!entry.kinds || entry.kinds.includes(node.kind)) &&
    (!entry.origins || entry.origins.includes(node.origin)) &&
    (!entry.dialects || (!!node.dialect && entry.dialects.includes(node.dialect)))
}

function relativeSource(cwd: string, source: LintSource): LintSource {
  return isAbsolute(source.path) ? { ...source, path: relative(cwd, source.path) } : source
}

export function lintIdentity(node: LintNode): string {
  if (node.identity) return node.identity
  const tableName = node.table === node.name ? undefined : node.table
  return (
    qualifiedIdentity(
      node.schema,
      ...[tableName, node.name].filter((part): part is string => Boolean(part)),
    ) + (node.signature === undefined ? '' : '(' + node.signature + ')')
  )
}

function fingerprint(
  source: LintSource,
  ruleId: string,
  objectId: string,
  fileHash?: string,
  gapMessage?: string,
  objectKind?: LintNode['kind'],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        source.path,
        source.line,
        source.column,
        source.endLine,
        source.endColumn,
        source.fingerprint ?? fileHash,
        ruleId,
        objectId,
        ...(gapMessage === undefined ? [] : ['coverage', gapMessage]),
        ...(objectKind === undefined ? [] : ['kind', objectKind]),
      ]),
    )
    .digest('hex')
}

function localFingerprint(
  source: LintSource | undefined,
  ruleId: string,
  objectId: string,
  message: string,
  kind: string | undefined,
  evidence?: Omit<LintNode, 'source'>,
): string | undefined {
  if (!source?.localFingerprint) return undefined
  return createHash('sha256')
    .update(
      JSON.stringify([
        'local-v1',
        source.path,
        source.localFingerprint,
        ruleId,
        objectId,
        message,
        kind,
        evidence,
      ]),
    )
    .digest('hex')
}

async function register(
  specifiers: LintConfig['plugins'],
  base: string,
): Promise<Map<string, LintRule>> {
  const rules = new Map(Object.entries(builtinRules).map(([id, rule]) => ['zenlev/' + id, rule]))
  const aliases = new Set(['zenlev'])
  if (specifiers === undefined) return rules
  if (!Array.isArray(specifiers)) throw new TypeError('lint plugins must be an array')
  for (const entry of specifiers) {
    if (typeof entry !== 'string') record(entry, 'lint plugin')
    const descriptor = typeof entry === 'string' ? { specifier: entry } : entry
    let plugin: LintRulePlugin
    let alias: string | undefined
    if ('specifier' in descriptor) {
      if (typeof descriptor.specifier !== 'string' || !descriptor.specifier.trim())
        throw new TypeError('Lint plugin specifier must be a nonempty string')
      const file = Bun.resolveSync(descriptor.specifier, base)
      const imported: { default?: LintRulePlugin } = await import(pathToFileURL(file).href)
      plugin = imported.default!
      alias = descriptor.name
    } else plugin = descriptor
    alias ??= plugin?.meta?.name
    if (typeof alias !== 'string' || !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(alias) || aliases.has(alias))
      throw new TypeError('Invalid or duplicate lint plugin name: ' + String(alias))
    aliases.add(alias)
    record(plugin?.rules, 'lint plugin rules')
    for (const [id, rule] of Object.entries(plugin.rules)) {
      if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(id) || typeof rule?.create !== 'function')
        throw new TypeError('Invalid lint rule: ' + alias + '/' + id)
      record(rule.meta?.messages, 'lint rule messages')
      if (Object.values(rule.meta.messages).some((message) => typeof message !== 'string'))
        throw new TypeError('Lint rule messages must be strings: ' + alias + '/' + id)
      rules.set(alias + '/' + id, rule)
    }
  }
  return rules
}

function validateConfig(config: LintConfig): void {
  record(config, 'lint')
  for (const key of ['zmodel', 'migrations'] as const)
    if (config[key] !== undefined && typeof config[key] !== 'boolean')
      throw new TypeError('lint.' + key + ' must be a boolean')
  if (
    config.dialect !== undefined &&
    (typeof config.dialect !== 'string' || !config.dialect.trim())
  )
    throw new TypeError('lint.dialect must be a nonempty string')
  if (
    config.targetVersion !== undefined &&
    (!config.dialect ||
      typeof config.targetVersion !== 'string' ||
      !/^[1-9]\d*(?:\.(?:0|[1-9]\d*)){0,2}$/.test(config.targetVersion) ||
      config.targetVersion.split('.').some((part) => !Number.isSafeInteger(Number(part))))
  )
    throw new TypeError('lint.targetVersion requires a dialect and a numeric engine version')
  for (const key of ['sql', 'source', 'namespaces', 'presets'] as const)
    if (config[key] !== undefined) strings(config[key], 'lint.' + key)
  if (config.rules !== undefined) record(config.rules, 'lint.rules')
  if (config.catalog !== undefined) {
    record(config.catalog, 'lint catalog')
    if (
      typeof config.catalog.dialect !== 'string' ||
      !config.catalog.dialect.trim() ||
      typeof config.catalog.read !== 'function'
    )
      throw new TypeError('Lint catalog must declare a dialect and read method')
  }
  if (config.overrides !== undefined && !Array.isArray(config.overrides))
    throw new TypeError('lint overrides must be an array')
  if (config.exceptions !== undefined && !Array.isArray(config.exceptions))
    throw new TypeError('lint exceptions must be an array')
  if (config.trustedSinks !== undefined && !Array.isArray(config.trustedSinks))
    throw new TypeError('lint trustedSinks must be an array')
  const sinkKeys = new Set<string>()
  for (const sink of config.trustedSinks ?? []) {
    record(sink, 'lint trusted sink')
    if (
      [sink.module, sink.export, sink.reason].some(
        (value) => typeof value !== 'string' || !value.trim(),
      )
    )
      throw new TypeError('Invalid lint trusted sink: ' + String(sink.module))
    const key = JSON.stringify([sink.module, sink.export])
    if (sinkKeys.has(key))
      throw new TypeError('Duplicate lint trusted sink: ' + sink.module + '#' + sink.export)
    sinkKeys.add(key)
  }
}

export async function createLintRunner(config: LintConfig, cwd: string, base = cwd) {
  validateConfig(config)
  const rules = await register(config.plugins, base)
  const defaults = inheritedRules(config)
  const disabled: Setting = { severity: 'off', options: [] }
  const decode = createRuleDecoder((id) => {
    const rule = rules.get(id)
    if (!rule) throw new TypeError('Unknown lint rule: ' + id)
    return rule.meta.schema ?? []
  })
  const settings = new Map(Object.entries(defaults).map(([id, value]) => [id, decode(id, value)]))
  const overrides = (config.overrides ?? []).map((entry) => {
    record(entry, 'lint override')
    record(entry.rules, 'lint override rules')
    return {
      match: selector(entry, cwd),
      rules: new Map(Object.entries(entry.rules).map(([id, value]) => [id, decode(id, value)])),
    }
  })
  const groups: RuleGroup[] = []
  for (const [id, rule] of rules) {
    const setting = settings.get(id) ?? disabled
    const selectors = overrides.flatMap((entry) => {
      const override = entry.rules.get(id)
      return override ? [{ match: entry.match, setting: override }] : []
    })
    if (setting.severity !== 'off' || selectors.length)
      groups.push({ id, rule, setting, selectors })
  }
  const exceptions = config.exceptions ?? []
  const exceptionKeys = new Set<string>()
  for (const exception of exceptions) {
    record(exception, 'lint exception')
    if (
      (exception.ruleId !== 'zenlev/coverage' && !rules.has(exception.ruleId)) ||
      typeof exception.reason !== 'string' ||
      !exception.reason.trim() ||
      (exception.identity === undefined && exception.fingerprint === undefined) ||
      (exception.identity !== undefined &&
        (typeof exception.identity !== 'string' || !exception.identity.trim())) ||
      (exception.fingerprint !== undefined &&
        (typeof exception.fingerprint !== 'string' ||
          !/^[0-9a-f]{64}$/.test(exception.fingerprint)))
    )
      throw new TypeError('Invalid lint exception: ' + String(exception.ruleId))
    const key = JSON.stringify([exception.ruleId, exception.identity, exception.fingerprint])
    if (exceptionKeys.has(key)) throw new TypeError('Duplicate lint exception: ' + exception.ruleId)
    exceptionKeys.add(key)
  }

  const run = async (
    batches: readonly LintBatch[],
    options: LintOptions = {},
    files = 0,
  ): Promise<LintResult> => evaluate(groups, batches, cwd, exceptions, config, options, files)
  return Object.assign(run, {
    requiredOptionsFor(id: string, node: LintNode): unknown {
      const group = groups.find((group) => group.id === id)
      if (!group) return
      const setting = effectiveSetting(group, node)
      if (setting.severity === 'error') return setting.options[0] ?? {}
    },
  })
}

function effectiveSetting(group: RuleGroup, node: LintNode): Setting {
  return selectRuleSetting(group.setting, group.selectors, (entry) => entry.match(node))
}

async function evaluate(
  groups: readonly RuleGroup[],
  batches: readonly LintBatch[],
  cwd: string,
  exceptions: readonly LintException[],
  config: LintConfig,
  options: LintOptions,
  files: number,
): Promise<LintResult> {
  const trustedSinks = config.trustedSinks ?? []
  const ordinal = new WeakMap<LintGap, string>()
  const trustedSinkUses: LintTrustedSinkUse[] = []
  lintOptions(options)
  const diagnostics: LintDiagnostic[] = []
  const gaps: Omit<LintCoverageGap, 'fingerprint'>[] = []
  const capabilities = new Set<string>()
  const fileHashes = new Map<string, Promise<string | undefined>>()
  let suppressed = 0
  const appliedExceptions = new Set<LintException>()
  const remember = (gap: LintGap, ruleId: string) => {
    gaps.push({ ...gap, ruleId })
  }
  const fileHash = async (source: LintSource): Promise<string | undefined> => {
    if (source.fingerprint || source.path.startsWith('<')) return
    const path = resolve(cwd, source.path)
    let cached = fileHashes.get(path)
    if (!cached) {
      cached = Bun.file(path)
        .arrayBuffer()
        .then(
          (content) => createHash('sha256').update(new Uint8Array(content)).digest('hex'),
          () => undefined,
        )
      fileHashes.set(path, cached)
    }
    return cached
  }
  const operationGroups = groups.filter(
    (group) =>
      operationVisitors.has(group.rule) || group.rule === builtinRules['objects/restricted'],
  )
  if (operationGroups.length) {
    const owners = batches.flatMap((batch) => (batch.operations ?? []).map(() => batch))
    const frames = replayOperations(batches, {
      dialect: config.dialect,
      targetVersion: config.targetVersion,
    })
    for (const [index, frame] of frames.entries()) {
      const batch = owners[index]!
      const { anchor, fact } = frame.operation
      const child =
        [
          'column',
          'constraint',
          'tabconstraint',
          'domconstraint',
          'attribute',
          'trigger',
          'policy',
          'rule',
        ].includes(anchor.kind) ||
        (fact.kind === 'index' && fact.action === 'create') ||
        (fact.kind === 'access' && /policy/i.test(fact.variant))
      const node =
        child && !anchor.identity && anchor.table && anchor.table === anchor.name
          ? { ...anchor, identity: qualifiedIdentity(anchor.schema, anchor.table, anchor.name) }
          : anchor
      const anchorSource = relativeSource(cwd, node.source)
      const identity = lintIdentity(node)
      const selected = new Map<string, { specificity: number; diagnostic: LintDiagnostic }>()
      const position = [...frame.operation.order, index]
        .map((n) => String(n).padStart(12, '0'))
        .join('.')
      for (const group of operationGroups) {
        const { id, rule } = group
        if (batch.includeRule && !batch.includeRule(id)) continue
        const setting = effectiveSetting(group, node)
        if (setting.severity === 'off') continue
        const options = setting.options[0] as
          { variants?: Record<string, Setting['severity']> } | undefined
        const broad = rule === builtinRules['objects/restricted']
        if (broad && node.action !== 'drop') continue
        if (frame.conflict && !broad) {
          const gap = {
            source: anchorSource,
            identity,
            ruleId: id,
            ...(batch.includeObjectKind ? { objectKind: node.kind } : {}),
            message: 'Conflicting dialect or target version evidence for this operation',
          }
          ordinal.set(gap, position + '\0' + id)
          gaps.push(gap)
          continue
        }
        const pending: import('./operations/rules').OperationFinding[] = []
        const restrictionResult = broad
          ? restriction({ ...node, identity }, options ?? {})
          : undefined
        if (restrictionResult) {
          const variant = policyVariant(frame.operation)
          if (variant && !['dropDefault', 'dropExpression', 'dropNotNull'].includes(variant))
            pending.push({
              hazard: policyHazard(variant),
              specificity: -1,
              messageId: 'violation',
              gap: restrictionResult.gap,
            })
        } else operationVisitors.get(rule)?.(frame, (finding) => pending.push(finding))
        for (const finding of pending) {
          const severity =
            (finding.variant &&
            options?.variants &&
            Object.hasOwn(options.variants, finding.variant)
              ? options.variants[finding.variant]
              : undefined) ?? setting.severity
          if (severity === 'off') continue
          const message = restrictionResult?.message ?? rule.meta.messages[finding.messageId]
          if (typeof message !== 'string')
            throw new TypeError('Unknown message ' + finding.messageId + ' for ' + id)
          const source = finding.source ? relativeSource(cwd, finding.source) : anchorSource
          const location = finding.source
            ? [source.line, source.column, source.endLine, source.endColumn]
            : []
          const sortKey = [position, id, finding.hazard, ...location].join('\0')
          const objectKind = batch.includeObjectKind ? node.kind : undefined
          if (finding.gap) {
            const gap = {
              ruleId: id,
              message,
              source,
              identity,
              ...(objectKind ? { objectKind } : {}),
            }
            ordinal.set(gap, sortKey)
            gaps.push(gap)
            continue
          }
          const base =
            localFingerprint(source, id, identity, message, node.kind) ??
            fingerprint(source, id, identity, await fileHash(source), undefined, objectKind)
          const key = createHash('sha256')
            .update(JSON.stringify([base, frame.operation.order, finding.hazard, ...location]))
            .digest('hex')
          const matching = exceptions.filter(
            (entry) =>
              entry.ruleId === id &&
              (entry.identity === undefined || entry.identity === identity) &&
              (entry.fingerprint === undefined || entry.fingerprint === key),
          )
          if (matching.length) {
            suppressed++
            for (const exception of matching) appliedExceptions.add(exception)
            continue
          }
          const prior = selected.get(finding.hazard)
          const strongest = prior?.diagnostic.severity === 'error' ? 'error' : severity
          const candidate = {
            ruleId: id,
            message,
            identity,
            source,
            fingerprint: key,
            ...(objectKind ? { objectKind } : {}),
          }
          const retain =
            prior &&
            (prior.specificity > finding.specificity ||
              (prior.specificity === finding.specificity && prior.diagnostic.ruleId < id))
          const diagnostic = { ...(retain ? prior.diagnostic : candidate), severity: strongest }
          ordinal.set(diagnostic, position + '\0' + diagnostic.ruleId + '\0' + finding.hazard)
          selected.set(finding.hazard, {
            specificity: retain ? prior.specificity : finding.specificity,
            diagnostic,
          })
        }
      }
      for (const { diagnostic } of selected.values()) diagnostics.push(diagnostic)
    }
  }
  for (const batch of batches) {
    const catalog = structuredClone(batch.context ?? [])
    const nodes = resolveIndexDrops(structuredClone(batch.nodes), catalog)
    const relevant = [...catalog, ...nodes]
    const available = batch.capabilities ?? []
    for (const capability of available) capabilities.add(capability)
    for (const use of batch.trustedSinkUses ?? [])
      trustedSinkUses.push({ ...use, source: relativeSource(cwd, use.source) })
    for (const gap of batch.gaps)
      remember(
        gap.source ? { ...gap, source: relativeSource(cwd, gap.source) } : gap,
        'zenlev/coverage',
      )

    for (const group of groups) {
      const { id, rule } = group
      if (batch.includeRule && !batch.includeRule(id)) continue
      if (operationVisitors.has(rule)) continue
      const partitions = new Map<Setting, LintNode[]>()
      for (const node of nodes) {
        if (
          rule === builtinRules['objects/restricted'] &&
          node.action === 'drop' &&
          batch.operations?.some(
            (operation) =>
              operation.anchor.action === 'drop' &&
              operation.anchor.kind === node.kind &&
              operation.anchor.name === node.name &&
              policyVariant(operation),
          )
        )
          continue
        const effective = effectiveSetting(group, node)
        if (effective.severity === 'off') continue
        const partition = partitions.get(effective) ?? []
        partition.push(node)
        partitions.set(effective, partition)
      }
      for (const [effective, partition] of partitions) {
        const candidates = new Set(partition)
        const pending: { node: LintNode; message: string }[] = []
        const visitors = rule.create({
          options: effective.options,
          nodes: relevant,
          capabilities: available,
          report({ node, anchor, messageId, data }) {
            if (!candidates.has(anchor ?? node)) return
            const template = Object.hasOwn(rule.meta.messages, messageId)
              ? rule.meta.messages[messageId]
              : undefined
            if (typeof template !== 'string')
              throw new TypeError('Unknown message ' + messageId + ' for ' + id)
            const message = template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key: string) =>
              String(data?.[key] ?? key),
            )
            pending.push({
              node: anchor?.source && !node.source ? { ...node, source: anchor.source } : node,
              message,
            })
          },
          gap(message, node, anchor) {
            const target = anchor ?? node
            if (target && !candidates.has(target)) return
            remember(
              {
                message: id + ': ' + message,
                ...(target?.source ? { source: relativeSource(cwd, target.source) } : {}),
                ...(node
                  ? {
                      identity: lintIdentity(node),
                      ...(batch.includeObjectKind ? { objectKind: node.kind } : {}),
                    }
                  : {}),
              },
              id,
            )
          },
        })
        for (const node of partition) {
          if (Object.hasOwn(visitors, node.kind)) visitors[node.kind]?.(node)
          if (Object.hasOwn(visitors, '*')) visitors['*']?.(node)
        }
        for (const { node, message } of pending) {
          const objectId = lintIdentity(node)
          const source = node.source && relativeSource(cwd, node.source)
          const sourceHash = source ? await fileHash(source) : undefined
          const objectKind = batch.includeObjectKind ? node.kind : undefined
          const legacyKey =
            source && fingerprint(source, id, objectId, sourceHash, undefined, objectKind)
          const { source: _source, ...evidence } = node
          const key =
            localFingerprint(source, id, objectId, message, node.kind, evidence) ?? legacyKey
          const matching = exceptions.filter(
            (entry) =>
              entry.ruleId === id &&
              (entry.identity === undefined || entry.identity === objectId) &&
              (entry.fingerprint === undefined ||
                entry.fingerprint === key ||
                entry.fingerprint === legacyKey),
          )
          if (matching.length) {
            suppressed += 1
            for (const exception of matching) appliedExceptions.add(exception)
            continue
          }
          diagnostics.push({
            ruleId: id,
            message,
            identity: objectId,
            severity: effective.severity as 'warn' | 'error',
            ...(objectKind === undefined ? {} : { objectKind }),
            ...(source ? { source } : {}),
            ...(key ? { fingerprint: key } : {}),
          })
        }
      }
    }
  }
  const order = (item: LintGap) =>
    [
      item.source?.path ?? '',
      item.source?.line.toString().padStart(12, '0') ?? '',
      item.source?.column.toString().padStart(12, '0') ?? '',
      ordinal.get(item) ?? '',
      item.identity ?? '',
      item.objectKind ?? '',
      item.message,
    ].join('\u0000')
  const findings = unique(
    diagnostics,
    (item) => order(item) + '\u0000' + item.ruleId + '\u0000' + item.severity,
  )
  const coverage: LintCoverageGap[] = []
  for (const gap of unique(gaps, (item) => order(item) + '\u0000' + item.ruleId)) {
    const { source, ruleId, message, objectKind } = gap
    const objectId = gap.identity ?? ''
    const sourceHash = source ? await fileHash(source) : undefined
    const legacyKey = source
      ? fingerprint(source, ruleId, objectId, sourceHash, message, objectKind)
      : createHash('sha256')
          .update(
            JSON.stringify([
              'coverage-without-source',
              ruleId,
              objectId,
              message,
              ...(objectKind === undefined ? [] : ['kind', objectKind]),
            ]),
          )
          .digest('hex')
    const baseKey = localFingerprint(source, ruleId, objectId, message, objectKind) ?? legacyKey
    const key = ordinal.has(gap)
      ? createHash('sha256')
          .update(baseKey + ordinal.get(gap))
          .digest('hex')
      : baseKey
    const matching = exceptions.filter(
      (entry) =>
        entry.ruleId === ruleId &&
        (entry.identity === undefined || entry.identity === objectId) &&
        (entry.fingerprint === undefined ||
          entry.fingerprint === key ||
          entry.fingerprint === legacyKey),
    )
    if (matching.length) {
      suppressed += 1
      for (const exception of matching) appliedExceptions.add(exception)
      continue
    }
    coverage.push({ ...gap, fingerprint: key })
  }
  const staleExceptions = exceptions.filter((item) => !appliedExceptions.has(item))
  const staleTrustedSinks = capabilities.has('application-source')
    ? trustedSinks.filter(
        (sink) =>
          !trustedSinkUses.some((use) => use.module === sink.module && use.export === sink.export),
      )
    : []
  const warnings =
    coverage.length +
    staleExceptions.length +
    staleTrustedSinks.length +
    findings.filter((item) => item.severity === 'warn').length
  return {
    status:
      findings.some((item) => item.severity === 'error') ||
      warnings > (options.maxWarnings ?? Infinity)
        ? 'failed'
        : 'ok',
    diagnostics: findings,
    coverage: { capabilities: [...capabilities].sort(byText), gaps: coverage },
    suppressed,
    staleExceptions,
    trustedSinkUses: unique(trustedSinkUses, (use) =>
      [
        use.source.path,
        use.source.line.toString().padStart(12, '0'),
        use.source.column.toString().padStart(12, '0'),
        use.module,
        use.export,
      ].join('\u0000'),
    ),
    staleTrustedSinks,
    files,
  }
}

function unique<Item>(items: readonly Item[], key: (item: Item) => string): Item[] {
  const distinct = new Map(items.map((item) => [key(item), item]))
  return [...distinct.keys()].sort(byText).map((id) => distinct.get(id)!)
}

export async function testLintRule(
  rule: LintRule,
  input: LintInput,
  options: readonly unknown[] = [],
): Promise<LintResult> {
  const runner = await createLintRunner(
    {
      presets: [],
      plugins: [{ meta: { name: 'test' }, rules: { rule } }],
      rules: { 'test/rule': ['error', ...options] },
    },
    process.cwd(),
  )
  return runner([input])
}

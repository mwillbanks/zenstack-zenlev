import { isDataModel } from '@zenstackhq/language/ast'
import { getAllFields } from '@zenstackhq/language/utils'
import { createLintRunner, lintIdentity } from '../lint/runner'
import { template } from '../lint/rules/inflection'
import {
  constraintTemplate,
  foreignColumnNames,
  hasFormat,
  isAllocatedNamingRule,
  tableNumberName,
} from '../lint/rules/naming'
import { record, selected, text } from '../lint/rules/shared'
import type { LintConfig, LintNode } from '../lint/types'
import type { WriteDiagnostic } from '../plugins'
import { constraint as defaultConstraint } from '../schema/diff/sql'
import type { SchemaTable } from '../schema/model'
import { attr, literal, loadResolvedZModel, mapped } from '../schema/model'
import type { Dialect } from '../types'
import {
  digest,
  dynamicColumnKey,
  keyOf,
  storageName,
  validateDynamicStorageName,
} from './definition'
import { defaultDynamicSchema, dynamicIndexes, ids, relationKeys } from './schema'
import type { DynamicDefinition, DynamicModelsConfig, DynamicRelation } from './types'

type Candidate = {
  readonly definition: DynamicDefinition
  readonly previous: readonly DynamicDefinition[]
  readonly diagnostics?: readonly WriteDiagnostic[]
}

type NamedDefinition = {
  readonly definition: DynamicDefinition
  readonly diagnostics?: readonly WriteDiagnostic[]
}

function sameColumns(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((column, index) => column === right[index])
}

function format(name: string, style: string): string {
  if (!style || hasFormat(name, style)) return name
  const words = name
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase())
  if (style === 'snake_case') return words.join('_')
  if (style === 'kebab-case') return words.join('-')
  if (style === 'UPPER_SNAKE_CASE') return words.join('_').toUpperCase()
  return words
    .map((word, index) =>
      index === 0 && style === 'camelCase' ? word : word[0]!.toUpperCase() + word.slice(1),
    )
    .join('')
}

export async function allocateDynamicNames(input: {
  readonly cwd: string
  readonly config: DynamicModelsConfig
  readonly lint: LintConfig | undefined
  readonly lintPluginBase?: string
  readonly dialect: Dialect
  readonly namespace: string | undefined
  readonly definitions: readonly DynamicDefinition[]
  readonly candidates: readonly Candidate[]
}): Promise<readonly NamedDefinition[]> {
  if (!input.candidates.length) return []
  // With no configured linter and no earlier mappings, preserve the legacy projection exactly.
  if (
    !input.lint &&
    !input.candidates.some(
      ({ previous, diagnostics }) =>
        diagnostics?.length || previous.some((item) => item.storageNames),
    )
  )
    return input.candidates.map(({ definition, previous }) => ({
      definition: previous[0] ? { ...definition, tableName: previous[0].tableName } : definition,
    }))

  const source = await loadResolvedZModel({
    cwd: input.cwd,
    ...(input.config.schema === undefined ? {} : { schema: input.config.schema }),
  })
  const namespace = defaultDynamicSchema(source.model) ?? input.namespace
  const models = new Map(
    source.model.declarations.filter(isDataModel).map((item) => [item.name, item]),
  )
  const run = input.lint && (await createLintRunner(input.lint, input.cwd, input.lintPluginBase))
  const rule = (id: string, node: LintNode) => {
    const options = run ? run.requiredOptionsFor('zenlev/' + id, node) : undefined
    return options === undefined || !selected(node, record(options)) ? undefined : record(options)
  }
  const node = (kind: string, name: string, table?: string): LintNode => ({
    kind,
    name,
    table,
    origin: 'sql',
    action: 'create',
    schema: namespace,
    dialect: input.dialect,
    quoted: true,
    source: { path: '<db push>', line: 1, column: 1 },
  })
  const identifier = (value: LintNode, style = '', settings = rule('naming/identifier', value)) => {
    let name = format(value.name, text(settings?.format, style))
    const prefix = text(settings?.prefix)
    const suffix = text(settings?.suffix)
    if (!name.startsWith(prefix)) name = prefix + name
    if (!name.endsWith(suffix)) name += suffix
    return name
  }
  const physicalTable = (definition: DynamicDefinition): SchemaTable => ({
    name: definition.tableName,
    ...(namespace && input.dialect !== 'sqlite' ? { namespace } : {}),
    model: definition.modelName,
    isView: false,
    columns: [],
    primaryKey: [],
    indexes: [],
    foreignKeys: [],
  })
  const fixedPrimary = (kind: string) => kind === 'primary-key' && input.dialect === 'mysql'
  const describeConstraint = (
    table: DynamicDefinition,
    kind: string,
    suffix: string,
    columns: readonly string[],
    extra?: Partial<LintNode>,
    provisional = false,
  ) => {
    const fixed = fixedPrimary(kind)
    const seed = [table.tableName, ...columns, suffix].join('_')
    const evidence = { ...node(kind, seed, table.tableName), columns, explicit: !fixed, ...extra }
    const settings = rule('naming/constraint', evidence)
    const generic = rule('naming/identifier', evidence)
    const template = settings && constraintTemplate(evidence, settings)
    const assigned = fixed
      ? undefined
      : (template ?? (generic ? identifier(evidence, '', generic) : undefined))
    if (assigned !== undefined && !provisional) validateDynamicStorageName(assigned, input.dialect)
    return {
      assigned,
      evidence: {
        ...evidence,
        nameKnown: !fixed,
        name: fixed
          ? 'PRIMARY'
          : (assigned ?? defaultConstraint(physicalTable(table), suffix, columns)),
      },
    }
  }
  const candidates = input.candidates.map(({ definition, previous, diagnostics }) => {
    const table = node('table', definition.tableName)
    const casing = rule('naming/table-case', table)
    const number = rule('naming/table-number', table)
    const generic = rule('naming/identifier', table)
    let name = definition.tableName
    if (previous[0]) name = previous[0].tableName
    else if (casing || number || generic) {
      const { key } = definition
      const seed =
        key.scope.kind === 'shared'
          ? key.name
          : 'zlv_' + digest(keyOf(key)).slice(0, 12) + '_' + key.name
      const style = text(casing?.format, text(generic?.format, casing ? 'snake_case' : ''))
      const formatted = format(seed, style)
      name = identifier(
        { ...table, name: number ? tableNumberName(formatted, number) : formatted },
        style,
        generic,
      )
    }
    return {
      previous,
      diagnostics,
      definition: { ...definition, tableName: validateDynamicStorageName(name, input.dialect) },
    }
  })
  const definitions = new Map(
    [...input.definitions, ...candidates.map(({ definition }) => definition)].map((item) => [
      keyOf(item.key),
      item,
    ]),
  )
  const target = (relation: DynamicRelation) => {
    const dynamic =
      relation.target.kind === 'dynamic' ? definitions.get(keyOf(relation.target.key)) : undefined
    const model =
      relation.target.kind === 'static'
        ? models.get(relation.target.model)
        : dynamic?.spec.kind === 'delegate'
          ? models.get(dynamic.spec.base)
          : undefined
    return { dynamic, model }
  }
  const members = (definition: DynamicDefinition) =>
    new Set([
      ...(definition.spec.kind === 'standalone' ? ['id'] : []),
      ...Object.keys(definition.spec.fields),
      ...(definition.spec.relations ?? []).flatMap(
        (relation) => relationKeys(relation, target(relation).model).foreign,
      ),
    ])
  const allocations = new Map<string, Map<string, string>>()
  const pinned = new Map<string, Set<string>>()
  for (const { definition, previous } of candidates) {
    const columns = new Map<string, string>()
    const existing = previous.map((item) => ({ item, names: members(item) }))
    const retained = new Set<string>()
    for (const field of members(definition)) {
      const old = existing.find(({ names }) => names.has(field))?.item
      if (old) {
        retained.add(field)
        columns.set(field, storageName(old.storageNames?.columns, field) ?? field)
        continue
      }
      const column = node('column', field, definition.tableName)
      const casing = rule('naming/column-case', column)
      let name = identifier(column, casing ? text(casing.format, 'snake_case') : '')
      if (field === 'id' && definition.spec.kind === 'standalone') {
        const { evidence } = describeConstraint(
          definition,
          'primary-key',
          'pk',
          [name],
          undefined,
          true,
        )
        const primary = rule('keys/primary-name', evidence)
        if (primary) name = template(text(primary.template, 'id'), evidence, primary)
      }
      columns.set(field, name)
    }
    const key = keyOf(definition.key)
    allocations.set(key, columns)
    pinned.set(key, retained)
  }
  const targetColumn = (relation: ReturnType<typeof target>, field: string) => {
    if (relation.dynamic) {
      const columns = allocations.get(keyOf(relation.dynamic.key))
      const name = columns?.get(field) ?? storageName(relation.dynamic.storageNames?.columns, field)
      if (name !== undefined) return name
    }
    const stat =
      relation.model && getAllFields(relation.model, true).find(({ name }) => name === field)
    return stat ? mapped(stat, field) : field
  }
  const edge = (relation: DynamicRelation) => {
    const resolved = target(relation)
    const { foreign, referenced } = relationKeys(relation, resolved.model)
    const targetTable =
      resolved.dynamic?.tableName ??
      (resolved.model ? mapped(resolved.model, resolved.model.name, true) : '')
    return {
      foreign,
      targetTable,
      targetSchema:
        resolved.dynamic || !resolved.model
          ? namespace
          : (literal(attr(resolved.model, '@@schema'), 'map') ?? namespace),
      targetColumns: referenced.map((field) => targetColumn(resolved, field)),
    }
  }
  // Foreign-key names derive from the already allocated identities of their targets.
  for (const { definition } of candidates) {
    const key = keyOf(definition.key)
    const columns = allocations.get(key)!
    for (const relation of definition.spec.relations ?? []) {
      const { foreign, targetTable, targetSchema, targetColumns } = edge(relation)
      const { evidence } = describeConstraint(
        definition,
        'foreign-key',
        'fk',
        foreign.map((field) => columns.get(field) ?? field),
        { targetTable, targetSchema, targetColumns },
        true,
      )
      const settings = rule('naming/foreign-key', evidence)
      if (!settings || !targetTable) continue
      foreignColumnNames(evidence, settings)?.forEach((name, index) => {
        const field = foreign[index]!
        if (!pinned.get(key)!.has(field)) columns.set(field, name)
      })
    }
  }
  return Promise.all(
    candidates.map(async ({ definition, previous, diagnostics }) => {
      const facts: LintNode[] = []
      const inherited: LintNode[] = []
      const { tableName, spec } = definition
      const names = allocations.get(keyOf(definition.key))!
      const column = (field: string) => names.get(field) ?? field
      const retained = pinned.get(keyOf(definition.key))!
      const retainedObjects = new Set<string>()
      const retainObject = (value: LintNode) =>
        retainedObjects.add(`${value.kind}\0${lintIdentity(value)}`)
      const previousColumns = new Set(
        previous.flatMap((item) =>
          [...members(item)].map((field) =>
            dynamicColumnKey(
              input.dialect,
              storageName(item.storageNames?.columns, field) ?? field,
            ),
          ),
        ),
      )
      const table = node('table', tableName)
      if (previous.length) retainObject(table)
      else facts.push(table)
      for (const [logical, name] of names) {
        const field = node('column', name, tableName)
        if (retained.has(logical)) {
          retainObject(field)
          continue
        }
        validateDynamicStorageName(name, input.dialect)
        if (previousColumns.has(dynamicColumnKey(input.dialect, name)))
          throw new Error('New dynamic field reuses an existing physical column: ' + name)
        facts.push(field)
      }
      const retainConstraint = (
        kind: string,
        suffix: string,
        fields: readonly string[],
        name?: string,
      ) => {
        const physical =
          name ??
          (fixedPrimary(kind)
            ? 'PRIMARY'
            : defaultConstraint(physicalTable(definition), suffix, fields))
        retainObject(node(kind, physical, tableName))
        return name
      }
      const constraint = (
        kind: string,
        suffix: string,
        columns: readonly string[],
        extra?: Partial<LintNode>,
        destination = facts,
      ) => {
        const { evidence, assigned } = describeConstraint(definition, kind, suffix, columns, extra)
        destination.push(evidence)
        return assigned
      }
      const indexes = Object.fromEntries(
        dynamicIndexes(spec).flatMap(({ key, fields }) => {
          const columns = fields.map(column)
          const old = previous.flatMap((item) =>
            dynamicIndexes(item.spec)
              .filter((index) => sameColumns(index.fields, fields))
              .map((index) => ({ key: index.key, names: item.storageNames?.indexes })),
          )[0]
          const name = old
            ? retainConstraint('index', 'index', columns, storageName(old.names, old.key))
            : constraint('index', 'index', columns)
          return name === undefined ? [] : [[key, name]]
        }),
      )
      const foreignKeys = Object.fromEntries(
        (spec.relations ?? []).flatMap((relation) => {
          const relationEdge = edge(relation)
          const old = previous.flatMap((item) =>
            (item.spec.relations ?? [])
              .filter((relation) => {
                const prior = edge(relation)
                return (
                  prior.targetTable === relationEdge.targetTable &&
                  prior.targetSchema === relationEdge.targetSchema &&
                  sameColumns(prior.foreign, relationEdge.foreign) &&
                  sameColumns(prior.targetColumns, relationEdge.targetColumns)
                )
              })
              .map((relation) => ({ name: relation.name, names: item.storageNames?.foreignKeys })),
          )[0]
          const columns = relationEdge.foreign.map(column)
          const name = old
            ? retainConstraint('foreign-key', 'fk', columns, storageName(old.names, old.name))
            : constraint('foreign-key', 'fk', columns, {
                targetTable: relationEdge.targetTable,
                targetSchema: relationEdge.targetSchema,
                targetColumns: relationEdge.targetColumns,
              })
          return name === undefined ? [] : [[relation.name, name]]
        }),
      )
      const base = spec.kind === 'delegate' ? models.get(spec.base) : undefined
      const baseFields = base && getAllFields(base, true)
      const keyColumns = base
        ? ids(base).map((field) =>
            mapped(
              baseFields!.find(({ name }) => name === field)!,
              field,
            ),
          )
        : [column('id')]
      const primaryKey = previous[0]
        ? retainConstraint('primary-key', 'pk', keyColumns, previous[0].storageNames?.primaryKey)
        : constraint('primary-key', 'pk', keyColumns, undefined, base ? inherited : facts)
      const delegateForeignKey =
        base &&
        (previous[0]
          ? retainConstraint(
              'foreign-key',
              'fk',
              keyColumns,
              previous[0].storageNames?.delegateForeignKey,
            )
          : constraint(
              'foreign-key',
              'fk',
              keyColumns,
              {
                targetTable: mapped(base, base.name, true),
                targetSchema: literal(attr(base, '@@schema'), 'map') ?? namespace,
                targetColumns: keyColumns,
              },
              inherited,
            ))
      const columns = Object.fromEntries([...names].filter(([logical, name]) => logical !== name))
      const named =
        Object.keys(columns).length ||
        Object.keys(indexes).length ||
        Object.keys(foreignKeys).length ||
        primaryKey ||
        delegateForeignKey
          ? {
              ...definition,
              storageNames: {
                columns,
                indexes,
                foreignKeys,
                ...(primaryKey ? { primaryKey } : {}),
                ...(delegateForeignKey ? { delegateForeignKey } : {}),
              },
            }
          : definition
      const warnings =
        diagnostics?.filter(
          ({ identity, objectKind }) =>
            objectKind && identity && retainedObjects.has(`${objectKind}\0${identity}`),
        ) ?? []
      const result =
        run &&
        (facts.length || inherited.length) &&
        (await run([
          { nodes: facts, gaps: [], includeRule: isAllocatedNamingRule, includeObjectKind: true },
          {
            nodes: inherited,
            gaps: [],
            includeObjectKind: true,
            includeRule: (id) =>
              isAllocatedNamingRule(id) &&
              id !== 'zenlev/keys/primary-name' &&
              id !== 'zenlev/naming/foreign-key',
          },
        ]))
      const current = result ? result.diagnostics : []
      const errors = current.filter(({ severity }) => severity === 'error')
      if (errors.length) {
        throw new Error(
          'Dynamic database names violate configured lint rules: ' +
            errors.map(({ message, ruleId }) => ruleId + ': ' + message).join(' '),
        )
      }
      const coverage = result
        ? result.coverage.gaps.map((gap) => ({ ...gap, severity: 'warn' as const }))
        : []
      const combined = [...warnings, ...current, ...coverage]
      return {
        definition: named,
        ...(combined.length ? { diagnostics: combined } : {}),
      }
    }),
  )
}

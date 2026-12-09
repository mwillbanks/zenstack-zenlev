import { createHash } from 'node:crypto'
import { tableNameKey } from '../schema/catalog/shared'
import { compare } from '../schema/diff/comparison'
import type { Dialect } from '../types'
import type {
  DynamicActor,
  DynamicDefinition,
  DynamicModelKey,
  DynamicModelSpec,
  DynamicModelsConfig,
  DynamicRetention,
  Retention,
} from './types'

export const defaultRegistryName = '_zenlev_dynamic_models'
export const defaultDynamicNamespace = 'zenlev-dynamic'

export function isDynamicNamespace(config: DynamicModelsConfig | undefined, namespace: string) {
  return config !== undefined && namespace === (config.namespace ?? defaultDynamicNamespace)
}

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function storageName(names: Readonly<Record<string, string>> | undefined, member: string) {
  return names && Object.hasOwn(names, member) ? names[member] : undefined
}

export function dynamicColumnKey(dialect: Dialect, name: string): string {
  return dialect === 'mysql' ? name.toLowerCase() : tableNameKey(dialect, name)
}

export function validateDynamicStorageName(name: string, dialect: Dialect) {
  if (
    !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) ||
    (dialect !== 'sqlite' && name.length > (dialect === 'mysql' ? 64 : 63))
  )
    throw new Error('Unsupported dynamic database name: ' + name)
  return name
}

export function identifier(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== 'string' ||
    !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(value) ||
    ['__proto__', 'prototype', 'constructor'].includes(value)
  ) {
    throw new TypeError(label + ' must be a valid identifier of at most 63 characters')
  }
}

export function validateRetention(value: DynamicRetention | undefined): void {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Dynamic retention must be an object')
  }
  for (const [key, mode] of Object.entries(value)) {
    if (!['default', 'table', 'column'].includes(key) || !['retain', 'destroy'].includes(mode)) {
      throw new TypeError('Invalid dynamic model retention setting: ' + key)
    }
  }
}

export function retentionFor(
  kind: 'table' | 'column',
  config: DynamicRetention | undefined,
  request: DynamicRetention | undefined,
): Retention {
  return request?.[kind] ?? request?.default ?? config?.[kind] ?? config?.default ?? 'destroy'
}

export function validateDynamicConfig(value: DynamicModelsConfig | undefined): void {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('dynamicModels must be an object')
  }
  if (value.schema !== undefined && (!value.schema || typeof value.schema !== 'string')) {
    throw new TypeError('dynamicModels.schema must be a nonempty path')
  }
  if (
    value.namespace !== undefined &&
    (typeof value.namespace !== 'string' || !/^[\w-]{1,63}$/.test(value.namespace))
  ) {
    throw new TypeError('dynamicModels.namespace must be a migration namespace')
  }
  if (value.tableName !== undefined) identifier(value.tableName, 'Dynamic registry table name')
  for (const models of [
    value.bases,
    value.relationTargets === '*' ? undefined : value.relationTargets,
  ]) {
    if (models === undefined) continue
    if (!Array.isArray(models)) throw new TypeError('Dynamic model allowlists must be arrays')
    for (const model of models) identifier(model, 'Dynamic model allowlist entry')
  }
  if (
    value.dependsOn !== undefined &&
    (!Array.isArray(value.dependsOn) || value.dependsOn.some((id) => !id || typeof id !== 'string'))
  ) {
    throw new TypeError('dynamicModels.dependsOn must contain migration IDs')
  }
  for (const hook of [value.policies, value.clientOptions, value.postgresRls?.bind]) {
    if (hook !== undefined && typeof hook !== 'function') {
      throw new TypeError('Dynamic model hooks must be functions')
    }
  }
  if (value.postgresRls !== undefined && typeof value.postgresRls?.migrate !== 'function') {
    throw new TypeError('dynamicModels.postgresRls requires a migrate hook')
  }
  validateRetention(value.retention)
}

export function allowsStaticRelation(config: DynamicModelsConfig, model: string): boolean {
  return config.relationTargets === '*' || config.relationTargets?.includes(model) === true
}

export function normalizeKey(key: DynamicModelKey): DynamicModelKey {
  identifier(key?.name, 'Dynamic model name')
  if (key.scope?.kind === 'shared') return { name: key.name, scope: { kind: 'shared' } }
  if (
    key.scope?.kind !== 'tenant' ||
    typeof key.scope.owner !== 'string' ||
    key.scope.owner.trim().length === 0 ||
    key.scope.owner.length > 256
  ) {
    throw new TypeError('A tenant model requires a nonempty owner key')
  }
  return { name: key.name, scope: { kind: 'tenant', owner: key.scope.owner } }
}

export function keyOf(key: DynamicModelKey): string {
  return JSON.stringify([key.scope.kind === 'tenant' ? key.scope.owner : null, key.name])
}

export function canAccess(actor: DynamicActor | undefined, key: DynamicModelKey): boolean {
  return key.scope.kind === 'shared' || actor?.owners?.includes(key.scope.owner) === true
}

export function canManage(actor: DynamicActor, key: DynamicModelKey): boolean {
  return key.scope.kind === 'shared' ? actor.shared === true : canAccess(actor, key)
}

function columns(value: readonly string[], label: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || new Set(value).size !== value.length) {
    throw new TypeError(label + ' requires distinct column names')
  }
  for (const field of value) identifier(field, label)
  return [...value]
}

export function defineDynamicModel(
  key: DynamicModelKey,
  spec: DynamicModelSpec,
  config: DynamicModelsConfig,
): DynamicDefinition {
  if (spec?.kind !== 'standalone' && spec?.kind !== 'delegate') {
    throw new TypeError('A dynamic model must be standalone or delegated')
  }
  if (spec.kind === 'delegate' && !config.bases?.includes(spec.base)) {
    throw new TypeError('Unsupported dynamic delegate base: ' + spec.base)
  }
  if (!spec.fields || typeof spec.fields !== 'object' || Array.isArray(spec.fields)) {
    throw new TypeError('Dynamic model fields must be an object')
  }
  const fields = Object.fromEntries(
    Object.entries(spec.fields)
      .sort(([left], [right]) => compare(left, right))
      .map(([name, field]) => {
        identifier(name, 'Dynamic field name')
        if (name === 'id' && spec.kind === 'standalone')
          throw new TypeError('Standalone id is reserved')
        if (!field || !['String', 'Int', 'Boolean', 'DateTime'].includes(field.type)) {
          throw new TypeError('Invalid dynamic field type: ' + name)
        }
        if (field.nullable !== undefined && typeof field.nullable !== 'boolean') {
          throw new TypeError('Dynamic field nullable must be a boolean: ' + name)
        }
        return [name, { type: field.type, nullable: field.nullable ?? false }]
      }),
  )
  const indexes = spec.indexes?.map((index) => columns(index, 'Dynamic index')) ?? []
  const namedIndexes =
    spec.namedIndexes === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(spec.namedIndexes)
            .sort(([left], [right]) => compare(left, right))
            .map(([name, index]) => {
              identifier(name, 'Dynamic index name')
              return [name, { fields: columns(index?.fields, 'Dynamic index') }]
            }),
        )
  const indexColumns = [
    ...indexes,
    ...Object.values(namedIndexes ?? {}).map(({ fields }) => fields),
  ]
  if (new Set(indexColumns.map((index) => JSON.stringify(index))).size !== indexColumns.length)
    throw new TypeError('Dynamic indexes must use distinct field lists')
  const relations =
    spec.relations?.map((relation) => {
      identifier(relation?.name, 'Dynamic relation name')
      if (relation.target?.kind === 'dynamic') {
        const target = normalizeKey(relation.target.key)
        if (
          target.scope.kind === 'tenant' &&
          (key.scope.kind !== 'tenant' || key.scope.owner !== target.scope.owner)
        ) {
          throw new TypeError('Dynamic relation crosses definition ownership: ' + relation.name)
        }
      } else if (relation.target?.kind === 'static') {
        identifier(relation.target.model, 'Static relation target')
        if (!allowsStaticRelation(config, relation.target.model)) {
          throw new TypeError('Unapproved static relation target: ' + relation.target.model)
        }
      } else {
        throw new TypeError('Invalid dynamic relation target: ' + relation.name)
      }
      return {
        name: relation.name,
        target:
          relation.target.kind === 'static'
            ? { kind: 'static' as const, model: relation.target.model }
            : { kind: 'dynamic' as const, key: normalizeKey(relation.target.key) },
        ...(relation.fields === undefined
          ? {}
          : { fields: columns(relation.fields, 'Relation fields') }),
        ...(relation.references === undefined
          ? {}
          : { references: columns(relation.references, 'Relation references') }),
      }
    }) ?? []
  const suffix = digest(keyOf(key)).slice(0, 32)
  return {
    key,
    spec: {
      ...(spec.kind === 'standalone'
        ? { kind: 'standalone' }
        : { kind: 'delegate', base: spec.base }),
      fields,
      indexes,
      relations,
      ...(namedIndexes && Object.keys(namedIndexes).length ? { namedIndexes } : {}),
    },
    modelName: 'ZenlevDynamic' + suffix,
    tableName: 'zlv_dyn_' + suffix,
  }
}

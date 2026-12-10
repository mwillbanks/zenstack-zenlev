import { digest, identifier, keyOf, normalizeKey } from './definition'
import type { WriteDiagnostic } from '../plugins'
import { compare } from '../schema/diff/comparison'
import type {
  DynamicDefinition,
  DynamicField,
  DynamicIndex,
  DynamicModelBuilder,
  DynamicModelCreate,
  DynamicModelJSON,
  DynamicModelKey,
  DynamicModelPublisher,
  DynamicModelRef,
  DynamicModelSpec,
  DynamicMutationOptions,
  DynamicPublication,
  DynamicRelation,
  DynamicSyncResult,
} from './types'

export interface DesiredDynamicModel extends DynamicPublication {
  readonly baseHash: string
  readonly next?: DynamicDefinition
  readonly retention?: DynamicMutationOptions['retention']
  readonly diagnostics?: readonly WriteDiagnostic[]
}

export interface PublicationEdit {
  readonly key: DynamicModelKey
  readonly replaceSnapshot?: true
  readonly resolve: (current: DynamicModelSpec | undefined) => DynamicModelSpec | undefined
  readonly options?: DynamicMutationOptions
}

function modelKey(model: DynamicModelRef): DynamicModelKey {
  return normalizeKey({
    name: model?.name,
    scope: model?.owner === undefined ? { kind: 'shared' } : { kind: 'tenant', owner: model.owner },
  })
}

function emptySpec(model: DynamicModelCreate): DynamicModelSpec {
  if (model.kind === 'delegate') return { kind: model.kind, base: model.base, fields: {} }
  if (model.kind === 'standalone' && model.base === undefined)
    return { kind: model.kind, fields: {} }
  throw new TypeError(
    'A dynamic model must be standalone or delegated; only delegates specify a base',
  )
}

function requireModel(current: DynamicModelSpec | undefined): DynamicModelSpec {
  if (!current) throw new Error('Dynamic model does not exist')
  return current
}

export function assertEvolution(previous: DynamicModelSpec, next: DynamicModelSpec): void {
  if (
    previous.kind !== next.kind ||
    (previous.kind === 'delegate' && next.kind === 'delegate' && previous.base !== next.base)
  )
    throw new Error('A dynamic model cannot change its storage kind or delegate base')
  for (const [name, field] of Object.entries(previous.fields)) {
    const replacement = Object.hasOwn(next.fields, name) ? next.fields[name] : undefined
    if (
      replacement &&
      (field.type !== replacement.type || (field.nullable && !replacement.nullable))
    ) {
      throw new Error(
        'Changing dynamic field types or tightening nullability requires an explicit migration: ' +
          name,
      )
    }
  }
}

function editRecord<T>(
  record: Readonly<Record<string, T>> | undefined,
  kind: 'add' | 'alter' | 'drop',
  name: string,
  replacement?: T,
): Record<string, T> {
  identifier(name, 'Dynamic member name')
  const entries = new Map(Object.entries(record ?? {}))
  if ((kind === 'add') === entries.has(name))
    throw new Error('Cannot ' + kind + ' dynamic member: ' + name)
  if (kind === 'drop') entries.delete(name)
  else entries.set(name, replacement!)
  return Object.fromEntries(entries)
}

type EditSpec = (spec: DynamicModelSpec) => DynamicModelSpec

interface PublicationCommands {
  save(edits: readonly PublicationEdit[]): Promise<readonly DynamicPublication[]>
  reconcile(repair: boolean, edits?: readonly PublicationEdit[]): Promise<DynamicSyncResult>
}

function builder(
  commands: PublicationCommands,
  key: DynamicModelKey,
  initial: PublicationEdit['resolve'],
  options?: DynamicMutationOptions,
): DynamicModelBuilder {
  const edits: EditSpec[] = []
  const publication = (): PublicationEdit[] => {
    const steps = [...edits]
    return [
      {
        key,
        resolve(current) {
          return steps.reduce((spec, edit) => edit(spec), requireModel(initial(current)))
        },
        ...(options ? { options } : {}),
      },
    ]
  }
  return {
    addField(name, options) {
      const field = structuredClone(options)
      edits.push((spec) => ({ ...spec, fields: editRecord(spec.fields, 'add', name, field) }))
      return this
    },
    alterField(name, options) {
      const patch = structuredClone(options)
      edits.push((spec) => ({
        ...spec,
        fields: editRecord(spec.fields, 'alter', name, {
          ...spec.fields[name],
          ...patch,
        } as DynamicField),
      }))
      return this
    },
    dropField(name) {
      edits.push((spec) => ({ ...spec, fields: editRecord(spec.fields, 'drop', name) }))
      return this
    },
    addIndex(name, options) {
      return index('add', name, options, this)
    },
    alterIndex(name, options) {
      return index('alter', name, options, this)
    },
    dropIndex(name) {
      return index('drop', name, undefined, this)
    },
    addRelation(name, options) {
      return relation('add', name, options, this)
    },
    alterRelation(name, options) {
      return relation('alter', name, options, this)
    },
    dropRelation(name) {
      return relation('drop', name, undefined, this)
    },
    save: () => commands.save(publication()),
    apply: () => commands.reconcile(false, publication()),
  }

  function index<T>(
    kind: 'add' | 'alter' | 'drop',
    name: string,
    options: DynamicIndex | undefined,
    result: T,
  ): T {
    const value = structuredClone(options)
    edits.push((spec) => ({
      ...spec,
      namedIndexes: editRecord(spec.namedIndexes, kind, name, value),
    }))
    return result
  }

  function relation<T>(
    kind: 'add' | 'alter' | 'drop',
    name: string,
    options: Omit<DynamicRelation, 'name'> | undefined,
    result: T,
  ): T {
    const value = options && { ...structuredClone(options), name }
    edits.push((spec) => ({
      ...spec,
      relations: Object.values(
        editRecord(
          Object.fromEntries((spec.relations ?? []).map((item) => [item.name, item])),
          kind,
          name,
          value,
        ),
      ),
    }))
    return result
  }
}

const jsonKeys = new Set(['name', 'owner', 'kind', 'base', 'fields', 'indexes', 'relations'])

function jsonEdits(input: unknown): PublicationEdit[] {
  if (!Array.isArray(input))
    throw new TypeError('Dynamic JSON must be an array of model definitions')
  return Array.from(input, (item: DynamicModelJSON) => {
    if (!item || typeof item !== 'object' || Object.keys(item).some((key) => !jsonKeys.has(key)))
      throw new TypeError('Invalid dynamic JSON model definition')
    if (
      item.indexes !== undefined &&
      (!item.indexes || typeof item.indexes !== 'object' || Array.isArray(item.indexes))
    )
      throw new TypeError('Dynamic JSON indexes must be an object')
    const key = modelKey(item)
    const spec = {
      ...emptySpec(item),
      fields: item.fields,
      ...(item.indexes === undefined ? {} : { namedIndexes: item.indexes }),
      ...(item.relations === undefined ? {} : { relations: item.relations }),
    }
    return { key, replaceSnapshot: true, resolve: () => spec }
  })
}

export function createPublisher(commands: PublicationCommands): DynamicModelPublisher {
  return {
    create(model) {
      const spec = emptySpec(model)
      return builder(commands, modelKey(model), (current) => {
        if (current) throw new Error('Dynamic model already exists')
        return spec
      })
    },
    alter: (model, options) =>
      builder(commands, modelKey(model), requireModel, structuredClone(options)),
    drop(model, options) {
      const edits: PublicationEdit[] = [
        {
          key: modelKey(model),
          resolve(current) {
            requireModel(current)
            return undefined
          },
          ...(options ? { options: structuredClone(options) } : {}),
        },
      ]
      return {
        save: () => commands.save(edits),
        apply: () => commands.reconcile(false, edits),
      }
    },
    fromJSON(input) {
      const edits = jsonEdits(structuredClone(input))
      return { save: () => commands.save(edits), sync: () => commands.reconcile(false, edits) }
    },
    sync: () => commands.reconcile(false),
    push: () => commands.reconcile(true),
  }
}

export function sameDefinition(
  left: DynamicDefinition | undefined,
  right: DynamicDefinition | undefined,
): boolean {
  return digest(left ?? null) === digest(right ?? null)
}

function targets(definition: DynamicDefinition): string[] {
  return (definition.spec.relations ?? []).flatMap(({ target }) =>
    target.kind === 'dynamic' ? [keyOf(target.key)] : [],
  )
}

export function orderPublications<Entry extends Pick<DesiredDynamicModel, 'key' | 'next'>>(
  initial: readonly DynamicDefinition[],
  saved: readonly Entry[],
  missing: ReadonlySet<string>,
): Entry[] {
  const active = new Map(
    initial.filter(({ key }) => !missing.has(keyOf(key))).map((item) => [keyOf(item.key), item]),
  )
  const remaining = [...saved].sort((left, right) => compare(keyOf(left.key), keyOf(right.key)))
  const ordered: Entry[] = []
  while (remaining.length) {
    const index = remaining.findIndex(({ key, next }) => {
      const id = keyOf(key)
      if (next) return targets(next).every((target) => target === id || active.has(target))
      return [...active.values()].every(
        (item) => keyOf(item.key) === id || !targets(item).includes(id),
      )
    })
    if (index === -1)
      throw new Error(
        'Missing prerequisites or cyclic dynamic relations: ' +
          remaining.map(({ key }) => key.name).join(', '),
      )
    const [entry] = remaining.splice(index, 1)
    if (entry!.next) active.set(keyOf(entry!.key), entry!.next)
    else active.delete(keyOf(entry!.key))
    ordered.push(entry!)
  }
  return ordered
}

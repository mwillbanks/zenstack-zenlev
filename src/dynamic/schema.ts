import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadDocument, ZModelCodeGenerator } from '@zenstackhq/language'
import {
  isDataModel,
  isDataSource,
  isEnum,
  isPlugin,
  type DataModel,
} from '@zenstackhq/language/ast'
import {
  getAllFields,
  getDataSourceProvider,
  getPluginDocuments,
  getStringLiteral,
} from '@zenstackhq/language/utils'
import type { SchemaDef } from '@zenstackhq/orm/schema'
import {
  arg,
  attr,
  loadResolvedZModel,
  mapped,
  projectResolvedZModel,
  references,
} from '../schema/model'
import type { SchemaEnum, SchemaTable } from '../schema/model'
import type { Dialect } from '../types'
import { allowsStaticRelation } from './definition'
import type { DynamicDefinition, DynamicModelsConfig, DynamicModelKey } from './types'

const identifier = /^[A-Za-z][A-Za-z0-9_]*$/
const fieldTypes = new Set(['String', 'Int', 'Boolean', 'DateTime'])
const keyTypes = new Set([...fieldTypes, 'BigInt', 'Float', 'Decimal', 'Bytes'])

function name(value: string): string {
  if (!identifier.test(value)) throw new TypeError('Invalid dynamic schema identifier: ' + value)
  return value
}

function key(value: DynamicModelKey): string {
  return JSON.stringify([
    value.scope.kind,
    value.scope.kind === 'tenant' ? value.scope.owner : '',
    value.name,
  ])
}

function sameScope(source: DynamicModelKey, target: DynamicModelKey): boolean {
  return (
    target.scope.kind === 'shared' ||
    (source.scope.kind === 'tenant' && source.scope.owner === target.scope.owner)
  )
}

function ids(model: DataModel): string[] {
  const composite = references(arg(attr(model, '@@id'), 'fields'))
  return composite.length
    ? composite
    : getAllFields(model, true)
        .filter((field) => attr(field, '@id'))
        .map((field) => field.name)
}

type SchemaAttributes = SchemaDef['models'][string]['attributes']

function mappedLiteral(attributes: SchemaAttributes, name: string): string | undefined {
  const value = attributes?.find((item) => item.name === name)?.args?.[0]?.value
  return value && 'value' in value && typeof value.value === 'string' ? value.value : undefined
}

function postgresNamespaces(
  schema: SchemaDef,
  tables: readonly SchemaTable[],
  enums: readonly SchemaEnum[],
) {
  const defaultSchema = schema.provider.defaultSchema
  const tableNamespaces = new Map(
    Object.values(schema.models).map((model) => [
      mappedLiteral(model.attributes, '@@map') ?? model.name,
      mappedLiteral(model.attributes, '@@schema') ?? defaultSchema,
    ]),
  )
  const enumNamespaces = new Map(
    Object.values(schema.enums ?? {}).map((item) => [
      mappedLiteral(item.attributes, '@@map') ?? item.name,
      mappedLiteral(item.attributes, '@@schema') ?? defaultSchema,
    ]),
  )
  const namespaceProperty = (name: string | undefined) =>
    name === undefined ? {} : { namespace: name }
  return {
    tables: tables.map(({ namespace: _namespace, foreignKeys, columns, ...table }) => ({
      ...table,
      ...namespaceProperty(tableNamespaces.get(table.name)),
      foreignKeys: foreignKeys.map(({ targetNamespace: _targetNamespace, ...key }) => {
        const targetNamespace = tableNamespaces.get(key.targetTable)
        return { ...key, ...(targetNamespace === undefined ? {} : { targetNamespace }) }
      }),
      columns: columns.map(({ enumNamespace: _enumNamespace, ...column }) => {
        const enumNamespace = column.enumName && enumNamespaces.get(column.enumName)
        return { ...column, ...(enumNamespace ? { enumNamespace } : {}) }
      }),
    })),
    enums: enums.map(({ namespace: _namespace, ...item }) => ({
      ...item,
      ...namespaceProperty(enumNamespaces.get(item.name)),
    })),
  }
}

export async function configuredDynamicSchema(cwd: string, schema: string | undefined) {
  const source = await loadResolvedZModel({ cwd, ...(schema === undefined ? {} : { schema }) })
  return getStringLiteral(
    source.model.declarations
      .find(isDataSource)
      ?.fields.find(({ name }) => name === 'defaultSchema')?.value,
  )
}

/** Compile the logical ORM schema and the matching physical dynamic tables together. */
export async function compileDynamicSchema(input: {
  readonly cwd: string
  readonly config: DynamicModelsConfig
  readonly definitions: readonly DynamicDefinition[]
  readonly dialect: Dialect
}): Promise<{ schema: SchemaDef; tables: readonly SchemaTable[]; enums: readonly SchemaEnum[] }> {
  const source = await loadResolvedZModel({
    cwd: input.cwd,
    ...(input.config.schema === undefined ? {} : { schema: input.config.schema }),
  })
  if (getDataSourceProvider(source.model) !== input.dialect) {
    throw new Error('Dynamic schema provider does not match the configured database')
  }
  const staticModels = new Map(
    source.model.declarations.filter(isDataModel).map((model) => [model.name, model]),
  )
  const definitions = new Map(
    input.definitions.map((definition) => [key(definition.key), definition]),
  )
  if (definitions.size !== input.definitions.length)
    throw new Error('Duplicate dynamic model identity')
  const modelNames = new Set([...staticModels.keys()].map((modelName) => modelName.toLowerCase()))
  const tableNames = new Set(
    [...staticModels.values()].map((model) => mapped(model, model.name, true).toLowerCase()),
  )
  for (const definition of input.definitions) {
    name(definition.modelName)
    name(definition.tableName)
    if (
      modelNames.has(definition.modelName.toLowerCase()) ||
      tableNames.has(definition.tableName.toLowerCase())
    ) {
      throw new Error('Dynamic model or table collides with an existing definition')
    }
    modelNames.add(definition.modelName.toLowerCase())
    tableNames.add(definition.tableName.toLowerCase())
  }

  const generator = new ZModelCodeGenerator({ quote: 'double' })
  const inverses = new Map<string, string[]>()
  const generated: string[] = []
  for (const definition of input.definitions) {
    const { spec, modelName } = definition
    let base: DataModel | undefined
    if (spec.kind === 'delegate') {
      base = staticModels.get(spec.base)
      if (!base || !input.config.bases?.includes(spec.base) || !attr(base, '@@delegate')) {
        throw new Error('Dynamic delegate base must be an approved static delegate model')
      }
      const discriminator = arg(attr(base, '@@delegate'), 'discriminator')
      const discriminatorName =
        discriminator?.$type === 'ReferenceExpr' ? discriminator.target.$refText : ''
      const field = getAllFields(base, true).find((item) => item.name === discriminatorName)
      if (!field || field.type.type !== 'String')
        throw new Error('Dynamic delegate bases require a String discriminator')
    }
    const inherited = new Set(base ? getAllFields(base, true).map((field) => field.name) : ['id'])
    const fieldLines = new Map<string, string>()
    if (!base) fieldLines.set('id', 'id String @id @default(uuid())')
    for (const [fieldName, field] of Object.entries(spec.fields)) {
      name(fieldName)
      if (inherited.has(fieldName) || !fieldTypes.has(field.type))
        throw new Error('Invalid or inherited dynamic field: ' + fieldName)
      fieldLines.set(fieldName, `${fieldName} ${field.type}${field.nullable ? '?' : ''}`)
    }
    const relations: string[] = []
    for (const relation of spec.relations ?? []) {
      name(relation.name)
      if (
        inherited.has(relation.name) ||
        fieldLines.has(relation.name) ||
        relations.some((line) => line.startsWith(relation.name + ' '))
      ) {
        throw new Error('Dynamic relation conflicts with another field: ' + relation.name)
      }
      let targetName: string
      let targetModel: DataModel | undefined
      let targetDefinition: DynamicDefinition | undefined
      if (relation.target.kind === 'static') {
        targetName = relation.target.model
        targetModel = staticModels.get(targetName)
        if (!targetModel || targetModel.isView || !allowsStaticRelation(input.config, targetName))
          throw new Error(
            'Dynamic relation target is not an approved static table model: ' + targetName,
          )
      } else {
        targetDefinition = definitions.get(key(relation.target.key))
        if (!targetDefinition || !sameScope(definition.key, targetDefinition.key))
          throw new Error('Dynamic relation target is missing or belongs to another owner')
        targetName = targetDefinition.modelName
        targetModel =
          targetDefinition.spec.kind === 'delegate'
            ? staticModels.get(targetDefinition.spec.base)
            : undefined
      }
      const targetFields = new Map(
        targetModel ? getAllFields(targetModel, true).map((field) => [field.name, field]) : [],
      )
      const referenced = relation.references ?? (targetModel ? ids(targetModel) : ['id'])
      const foreign =
        relation.fields ??
        referenced.map((id) => relation.name + id[0]!.toUpperCase() + id.slice(1))
      if (
        !referenced.length ||
        foreign.length !== referenced.length ||
        new Set(foreign).size !== foreign.length
      )
        throw new Error('Dynamic relation fields must match its references')
      for (const [index, reference] of referenced.entries()) {
        name(reference)
        const local = name(foreign[index]!)
        const targetField = targetFields.get(reference)
        const enumField = targetField?.type.reference?.ref
        const type =
          targetField?.type.type ??
          (isEnum(enumField) ? enumField.name : undefined) ??
          (reference === 'id' && !targetModel
            ? 'String'
            : targetDefinition?.spec.fields[reference]?.type)
        if (!type || (!keyTypes.has(type) && !isEnum(enumField)) || targetField?.type.array)
          throw new Error('Unsupported dynamic relation key: ' + reference)
        if (inherited.has(local))
          throw new Error('Dynamic relations cannot overwrite inherited keys')
        const existing = spec.fields[local]
        if (existing && (existing.type !== type || !existing.nullable))
          throw new Error('Dynamic foreign key fields must have the target type and be nullable')
        const native =
          targetField?.attributes.filter((attribute) =>
            attribute.decl.$refText.startsWith('@db.'),
          ) ?? []
        fieldLines.set(
          local,
          `${local} ${type}? ${native.map((attribute) => generator.generate(attribute)).join(' ')}`.trimEnd(),
        )
      }
      const relationId = `${modelName}_${relation.name}`
      relations.push(
        `${relation.name} ${targetName}? @relation(${JSON.stringify(relationId)}, fields: [${foreign.join(', ')}], references: [${referenced.join(', ')}], onDelete: Restrict, onUpdate: Restrict)`,
      )
      const inverse = `zenlev_${modelName}_${relation.name}`
      const existingFields = targetModel
        ? getAllFields(targetModel, true).map((field) => field.name)
        : Object.keys(targetDefinition?.spec.fields ?? {})
      if (existingFields.includes(inverse))
        throw new Error('Generated inverse relation conflicts with an existing field')
      inverses.set(targetName, [
        ...(inverses.get(targetName) ?? []),
        `${inverse} ${modelName}[] @relation(${JSON.stringify(relationId)})`,
      ])
    }
    const indexes = [
      ...(spec.indexes ?? []),
      ...Object.values(spec.namedIndexes ?? {}).map(({ fields }) => fields),
    ].map((fields) => {
      if (!fields.length || fields.some((field) => !fieldLines.has(field) && !inherited.has(field)))
        throw new Error('Dynamic index references an unknown field')
      return `@@index([${fields.map(name).join(', ')}])`
    })
    const policies = input.config.policies?.(definition) ?? []
    if (policies.some((rule) => !/^@@(?:allow|deny)\s*\(/.test(rule)))
      throw new Error('Dynamic policies must contain allow or deny rules')
    generated.push(
      `model ${modelName}${base ? ' extends ' + base.name : ''} {\n${[...fieldLines.values(), ...relations, ...indexes, ...policies, `@@map(${JSON.stringify(definition.tableName)})`].join('\n')}\n}`,
    )
  }

  const declarations = source.model.declarations.map((declaration) => {
    let rendered = generator.generate(declaration)
    // ZenStack 3.10's source generator omits the delegate extends clause.
    if (isDataModel(declaration) && declaration.baseModel) {
      rendered = rendered.replace(
        'model ' + declaration.name,
        'model ' + declaration.name + ' extends ' + declaration.baseModel.$refText,
      )
    }
    if (isPlugin(declaration)) {
      const provider = declaration.fields.find((field) => field.name === 'provider')
      if (provider?.value.$type === 'StringLiteral') {
        const origin = declaration.$cstNode?.root.astNode as
          { $document?: { uri: { fsPath: string } } } | undefined
        const originPath = origin?.$document?.uri.fsPath ?? source.path
        const plugin = getPluginDocuments(
          { ...source.model, declarations: [declaration] },
          originPath,
        )[0]
        if (plugin) {
          rendered = rendered.replace(
            generator.generate(provider),
            'provider = ' + JSON.stringify(dirname(plugin)),
          )
        }
      }
    }
    if (isDataModel(declaration) && inverses.has(declaration.name)) {
      const closing = rendered.lastIndexOf('}')
      rendered = rendered.slice(0, closing) + inverses.get(declaration.name)!.join('\n') + '\n}'
    }
    return rendered
  })
  for (let index = 0; index < input.definitions.length; index++) {
    const inverse = inverses.get(input.definitions[index]!.modelName)
    if (inverse) {
      const rendered = generated[index]!
      generated[index] = rendered.slice(0, rendered.lastIndexOf('}')) + inverse.join('\n') + '\n}'
    }
  }
  const temporary = await mkdtemp(resolve(tmpdir(), 'zenlev-dynamic-'))
  try {
    const path = resolve(temporary, 'schema.zmodel')
    await Bun.write(path, [...declarations, ...generated].join('\n\n'))
    const loaded = await loadDocument(path)
    if (!loaded.success)
      throw new Error('Invalid dynamic ZModel schema:\n' + loaded.errors.join('\n'))
    const { PrismaSchemaGenerator, TsSchemaGenerator } = await import('@zenstackhq/sdk')
    await new TsSchemaGenerator().generate(loaded.model, {
      outDir: temporary,
      generateModelTypes: false,
      generateInputTypes: false,
    })
    const generatedPath = resolve(temporary, 'schema.ts')
    const generatedSchema = await Bun.file(generatedPath).text()
    await Bun.write(
      generatedPath,
      generatedSchema.replace(
        /from ["']@zenstackhq\/schema["']/,
        'from ' + JSON.stringify(import.meta.resolve('@zenstackhq/schema')),
      ),
    )
    const module = await import(pathToFileURL(generatedPath).href)
    const schema = module.schema as SchemaDef
    const physicalPath = resolve(temporary, 'physical.zmodel')
    await Bun.write(physicalPath, await new PrismaSchemaGenerator(loaded.model).generate())
    const physical = await loadResolvedZModel({ cwd: input.cwd, schema: physicalPath })
    const projected = projectResolvedZModel(physical)
    const dynamicNames = new Set(input.definitions.map((definition) => definition.modelName))
    const tables = projected.tables.filter((table) => dynamicNames.has(table.model))
    const ranges = physical.model.declarations
      .filter(isDataModel)
      .filter((model) => dynamicNames.has(model.name))
      .map((model) => model.$cstNode!.range)
    const relevantErrors = projected.unsupported.filter((issue) =>
      ranges.some(
        (range) =>
          issue.source.line >= range.start.line + 1 && issue.source.line <= range.end.line + 1,
      ),
    )
    if (tables.length !== input.definitions.length || relevantErrors.length)
      throw new Error('Dynamic physical schema cannot be projected safely')
    return {
      schema,
      ...(input.dialect === 'postgresql'
        ? postgresNamespaces(schema, tables, projected.enums)
        : { tables, enums: projected.enums }),
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

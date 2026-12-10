import { CompiledQuery, sql, type Kysely } from 'kysely'
import type { SchemaDef } from '@zenstackhq/orm/schema'
import { alignCatalogSchema, readCatalog, tableKey } from '../schema/catalog'
import { groups, tableNameKey } from '../schema/catalog/shared'
import { buildChangeSet, type SchemaOperation, type SqlStatement } from '../schema/diff'
import {
  comparableDefault,
  foreignSignature,
  indexSignature,
  physicalType,
  same,
} from '../schema/diff/comparison'
import { foreignName, indexName, qualified, tableSchema } from '../schema/diff/sql'
import type { SchemaEnum, SchemaModel, SchemaTable } from '../schema/model'
import type { Dialect } from '../types'
import { digest, retentionFor } from './definition'
import type { DynamicChange, DynamicDefinition, DynamicRetention } from './types'

export type TableName = Pick<SchemaTable, 'name' | 'namespace'>

interface CatalogCheck {
  readonly table: TableName
  readonly kind: 'table' | 'column' | 'index' | 'foreign' | 'rows' | 'nullable'
  readonly value?: string
  readonly column?: string
  readonly name?: string
  readonly exists: boolean
}

export interface MysqlDelegateDeletion {
  readonly base: TableName
  readonly child: TableName
  readonly column: string
  readonly value: string
  readonly lockChild: boolean
}

export interface DynamicStep {
  readonly statement: SqlStatement
  readonly check: CatalogCheck
  readonly additionalChecks?: readonly CatalogCheck[]
  readonly mysqlForeignTargets?: readonly TableName[]
  readonly mysqlArchive?: {
    readonly source: TableName
    readonly refresh: readonly SqlStatement[]
  }
}

export interface DynamicDdlPlan {
  readonly table: TableName
  readonly steps: readonly DynamicStep[]
  readonly changes: readonly DynamicChange[]
  readonly archives: readonly string[]
}

interface PlanInput {
  readonly db: Kysely<any>
  readonly dialect: Dialect
  readonly id: string
  readonly actual: { readonly schema: SchemaDef; readonly tables: readonly SchemaTable[] }
  readonly desired: {
    readonly schema: SchemaDef
    readonly tables: readonly SchemaTable[]
    readonly enums: readonly SchemaEnum[]
  }
  readonly previous?: DynamicDefinition
  readonly next?: DynamicDefinition
  readonly defaultRetention: DynamicRetention | undefined
  readonly retention: DynamicRetention | undefined
  readonly applying?: boolean
  readonly repair?: boolean
}

function model(
  dialect: Dialect,
  tables: readonly SchemaTable[],
  namespaces: readonly string[] = [],
): SchemaModel {
  return {
    dialect,
    sourcePath: 'dynamicModels',
    namespaces,
    tables,
    enums: [],
    unsupported: [],
    warnings: [],
  }
}

function compiled(
  db: Kysely<any>,
  builder: { compile(db: Kysely<any>): CompiledQuery },
): SqlStatement {
  const { sql: text, parameters } = builder.compile(db)
  return { sql: text, parameters }
}

function compatibleColumns(before: SchemaTable, after: SchemaTable, dialect: Dialect) {
  return before.columns.every((column) => {
    const next = after.columns.find(({ name }) => name === column.name)
    return (
      !next ||
      (physicalType(next.type, dialect) === physicalType(column.type, dialect) &&
        (next.nullable || !column.nullable))
    )
  })
}

async function catalog(db: Kysely<any>, shape: SchemaModel) {
  const aligned = await alignCatalogSchema(db, shape)
  return { aligned, live: await readCatalog(db, aligned, []) }
}

function hasUnsupportedStorage(catalog: SchemaModel, table: SchemaTable): boolean {
  return catalog.unsupported.some(({ message }) => message.startsWith(tableKey(table) + ' '))
}

function withoutNamespaces(value: SchemaModel, tables: readonly SchemaTable[]): SchemaModel {
  return { ...value, namespaces: [], tables }
}

function targetOf(foreign: SchemaTable['foreignKeys'][number]): TableName {
  return {
    name: foreign.targetTable,
    ...(foreign.targetNamespace ? { namespace: foreign.targetNamespace } : {}),
  }
}

function sameTable(dialect: Dialect, left: TableName, right: TableName) {
  return (
    left.namespace === right.namespace &&
    tableNameKey(dialect, left.name) === tableNameKey(dialect, right.name)
  )
}

function incoming(
  dialect: Dialect,
  tables: readonly SchemaTable[],
  name: TableName,
): SchemaTable[] {
  return tables.filter(
    (item) =>
      !sameTable(dialect, item, name) &&
      item.foreignKeys.some((fk) => sameTable(dialect, targetOf(fk), name)),
  )
}

async function hasSqliteInbound(db: Kysely<any>, table: string, primaryKeySize?: number) {
  const unresolved =
    primaryKeySize === undefined
      ? sql``
      : sql`AND fk."to" IS NULL AND (
          SELECT count(*) FROM pragma_foreign_key_list(source.name) AS member
          WHERE member.id = fk.id
        ) <> ${primaryKeySize}`
  const { rows } = await sql`SELECT 1 FROM sqlite_schema AS source
    JOIN pragma_foreign_key_list(source.name) AS fk
    WHERE source.type = 'table' AND source.name <> ${table} COLLATE NOCASE
    AND fk."table" = ${table} COLLATE NOCASE ${unresolved} LIMIT 1`.execute(db)
  return rows.length > 0
}

function relevantValues(table: SchemaTable, kind: CatalogCheck['kind']): readonly string[] {
  if (kind === 'column') return table.columns.map(({ name }) => name)
  if (kind === 'index') return table.indexes.map(indexSignature)
  return table.foreignKeys.map(foreignSignature)
}

function hasIndex(table: SchemaTable, shape: string, name?: string): boolean {
  return table.indexes.some(
    (index) => (name === undefined || index.name === name) && indexSignature(index) === shape,
  )
}

function changeCheck(
  operation: SchemaOperation,
  old: SchemaTable | undefined,
  next: SchemaTable | undefined,
): CatalogCheck {
  const target = next ?? old!
  const { name, namespace } = target
  const table = { name, ...(namespace === undefined ? {} : { namespace }) }
  if (operation.kind === 'alter-column') {
    const value = operation.id.split(':').at(-1)!
    return { table, kind: 'nullable', value, exists: true }
  }
  const adding = !operation.kind.startsWith('drop-')
  if (operation.kind.endsWith('table')) return { table, kind: 'table', exists: adding }
  const kind = operation.kind.endsWith('column')
    ? 'column'
    : operation.kind.endsWith('index')
      ? 'index'
      : 'foreign'
  const source = adding ? next! : old!
  const opposite = adding ? old : next
  const oppositeValues = opposite ? relevantValues(opposite, kind) : []
  const value =
    kind === 'column'
      ? operation.id.split(':').at(-1)
      : relevantValues(source, kind).find(
          (entry) =>
            !oppositeValues.includes(entry) &&
            (kind === 'index'
              ? source.indexes.some(
                  (index) =>
                    indexSignature(index) === entry &&
                    operation.id.endsWith(':' + indexName(source, index)),
                )
              : source.foreignKeys.some(
                  (fk) =>
                    foreignSignature(fk) === entry &&
                    operation.id.endsWith(':' + foreignName(source, fk)),
                )),
        )
  return { table, kind, ...(value ? { value } : {}), exists: adding }
}

async function inspectCheck(db: Kysely<any>, dialect: Dialect, check: CatalogCheck) {
  if (check.kind === 'table') {
    return (
      (await db.introspection.getTables()).some(
        (item) =>
          tableNameKey(dialect, item.name) === tableNameKey(dialect, check.table.name) &&
          (check.table.namespace === undefined || item.schema === check.table.namespace) &&
          (!check.exists || (!item.isView && !item.isForeign)),
      ) === check.exists
    )
  }
  if (check.kind === 'rows') {
    const result =
      await sql`SELECT 1 FROM ${qualified(check.table)} WHERE ${sql.id(check.column!)} = ${check.value} LIMIT 1`.execute(
        db,
      )
    return result.rows.length > 0 === check.exists
  }
  if (check.value === undefined) return undefined
  const seed: SchemaTable = {
    ...check.table,
    model: '',
    isView: false,
    columns: [],
    primaryKey: [],
    indexes: [],
    foreignKeys: [],
  }
  const { live } = await catalog(db, model(dialect, [seed]))
  const table = live.tables.find((item) => sameTable(dialect, item, check.table))
  if (check.kind === 'nullable')
    return table?.columns.find(({ name }) => name === check.value)?.nullable
  if (check.kind === 'index' && check.name !== undefined)
    return table && hasIndex(table, check.value, check.name) === check.exists
  return table && relevantValues(table, check.kind).includes(check.value) === check.exists
}

export async function checkDynamicStep(db: Kysely<any>, dialect: Dialect, step: DynamicStep) {
  const first = await inspectCheck(db, dialect, step.check)
  for (const check of step.additionalChecks ?? []) {
    if ((await inspectCheck(db, dialect, check)) !== first) return undefined
  }
  return first
}

export async function executeDynamicStep(
  db: Kysely<any>,
  step: Pick<DynamicStep, 'statement'>,
): Promise<void> {
  await db.executeQuery(CompiledQuery.raw(step.statement.sql, [...step.statement.parameters]))
}

export async function inspectDynamicStorage(
  db: Kysely<any>,
  dialect: Dialect,
  tables: readonly SchemaTable[],
) {
  if (!tables.length) return []
  const { aligned, live } = await catalog(db, model(dialect, tables))
  return aligned.tables.flatMap<{
    table: string
    model: string
    reason: 'missing' | 'shape-mismatch'
  }>((expected) => {
    const actual = live.tables.find((entry) => sameTable(dialect, entry, expected))
    if (!actual)
      return [{ table: tableKey(expected), model: expected.model, reason: 'missing' as const }]
    const expectedIndexes = new Set(expected.indexes.map(indexSignature))
    const columns = (entry: SchemaTable) =>
      entry.columns
        .map((column) =>
          JSON.stringify([
            column.name,
            column.enumName ? column.type : physicalType(column.type, dialect),
            column.nullable,
            column.autoIncrement,
            comparableDefault(column, dialect),
          ]),
        )
        .sort()
    if (
      !same(columns(actual), columns(expected)) ||
      !same(actual.primaryKey, expected.primaryKey) ||
      !same(
        actual.foreignKeys.map(foreignSignature).sort(),
        expected.foreignKeys.map(foreignSignature).sort(),
      ) ||
      expected.indexes.some((index) => !hasIndex(actual, indexSignature(index), index.name)) ||
      actual.indexes.some((index) => index.unique && !expectedIndexes.has(indexSignature(index))) ||
      hasUnsupportedStorage(live, expected)
    )
      return [
        { table: tableKey(expected), model: expected.model, reason: 'shape-mismatch' as const },
      ]
    return []
  })
}

/** Confirm final storage before releasing a nontransactional migration fence. */
export async function verifyDynamicOutcome(
  db: Kysely<any>,
  table: SchemaTable | undefined,
  steps: readonly DynamicStep[],
) {
  const dialect = 'mysql'
  const mismatch = () =>
    new Error('Dynamic migration final catalog does not match the reviewed revision')
  if (table && (await inspectDynamicStorage(db, dialect, [table])).length) {
    throw mismatch()
  }
  for (const step of steps) {
    if (
      (step.check.kind === 'table' || step.check.kind === 'rows' || step.additionalChecks) &&
      !(await checkDynamicStep(db, dialect, step))
    )
      throw mismatch()
  }
}

async function archive(
  input: PlanInput,
  steps: DynamicStep[],
  changes: DynamicChange[],
  table: TableName,
  columns?: readonly string[],
  predicate?: ReturnType<typeof sql>,
): Promise<string> {
  if (input.dialect === 'postgresql') {
    if (input.applying) {
      await sql`LOCK TABLE ${qualified(table)} IN SHARE MODE`.execute(input.db)
    }
    const { rows } = await sql<{ active: boolean }>`SELECT pg_catalog.row_security_active(
      pg_catalog.to_regclass(pg_catalog.format('%I.%I', ${table.namespace ?? 'public'}::text, ${table.name}::text))
    ) AS active`.execute(input.db)
    if (rows[0]?.active) {
      throw new Error(
        'Cannot retain dynamic data while row-level security limits visibility of ' +
          tableKey(table),
      )
    }
  }
  const name = 'zlv_archive_' + digest([input.id, table.name, columns]).slice(0, 32)
  const archiveTable = {
    name,
    ...(input.dialect === 'mysql' && table.namespace ? { namespace: table.namespace } : {}),
  }
  const names = columns ? sql.join(columns.map((column) => sql.id(column))) : sql`*`
  const select = sql`SELECT ${names} FROM ${qualified(table)} ${predicate ?? sql``}`
  const mysqlArchive =
    input.dialect === 'mysql'
      ? {
          source: { name: table.name, ...(table.namespace ? { namespace: table.namespace } : {}) },
          refresh: [
            compiled(input.db, sql`DELETE FROM ${qualified(archiveTable)}`),
            compiled(input.db, sql`INSERT INTO ${qualified(archiveTable)} ${select}`),
          ],
        }
      : undefined
  const query = sql`CREATE TABLE ${qualified(archiveTable)} AS ${select}${mysqlArchive ? sql` LIMIT 0` : sql``}`
  const statement = compiled(input.db, query)
  steps.push({
    statement,
    check: { kind: 'table', table: archiveTable, exists: true },
    ...(mysqlArchive ? { mysqlArchive } : {}),
  })
  changes.push({
    kind: 'archive',
    table: table.name,
    archive: name,
    retention: 'retain',
    sql: [statement.sql, ...(mysqlArchive?.refresh.map(({ sql }) => sql) ?? [])],
  })
  return name
}

function retainedMysqlAlter(
  db: Kysely<any>,
  table: SchemaTable,
  changes: readonly DynamicStep[],
): DynamicStep {
  const foreignChanges = changes.filter(({ check }) => check.kind === 'foreign')
  const added = new Set(
    foreignChanges.filter(({ check }) => check.exists).map(({ check }) => check.value),
  )
  if (added.size && foreignChanges.some(({ check }) => !check.exists)) {
    throw new Error(
      'Use separate MySQL revisions to add and remove foreign keys during column retention',
    )
  }
  const targets = table.foreignKeys
    .filter((foreign) => added.has(foreignSignature(foreign)))
    .map(targetOf)
  const prefix = compiled(db, sql`alter table ${qualified(table)} `).sql
  const clauses = changes.map(({ statement, check }) => {
    const alteration = statement.sql.replace(/^ALTER TABLE /, 'alter table ')
    if (!alteration.startsWith(prefix) || check.value === undefined) {
      throw new Error('MySQL retained column changes require one verifiable table alteration')
    }
    return alteration.slice(prefix.length)
  })
  const [first, ...rest] = changes
  return {
    statement: {
      sql: prefix + clauses.join(', '),
      parameters: changes.flatMap(({ statement }) => statement.parameters),
    },
    check: first!.check,
    ...(rest.length ? { additionalChecks: rest.map(({ check }) => check) } : {}),
    ...(targets.length ? { mysqlForeignTargets: targets } : {}),
  }
}

function delegatedRows(input: PlanInput, child: SchemaTable, tables: readonly SchemaTable[]) {
  const definition = input.previous!
  if (definition.spec.kind !== 'delegate') return undefined
  const base = input.actual.schema.models[definition.spec.base]!
  const mappedBase = base.attributes?.find(({ name }) => name === '@@map')?.args?.[0]?.value
  const expectedTable = mappedBase && 'value' in mappedBase ? mappedBase.value : base.name
  const link = child.foreignKeys.find(
    (fk) =>
      tableNameKey(input.dialect, fk.targetTable) ===
        tableNameKey(input.dialect, String(expectedTable)) && same(fk.columns, child.primaryKey),
  )
  const parent = link && tables.find((table) => sameTable(input.dialect, table, targetOf(link)))
  const field = Object.values(base.fields).find((item) => item.isDiscriminator)
  if (!parent || !field)
    throw new Error('Unable to identify the physical delegate base and discriminator')
  const mappedField = field.attributes?.find(({ name }) => name === '@map')?.args?.[0]?.value
  const column = mappedField && 'value' in mappedField ? String(mappedField.value) : field.name
  const value =
    input.actual.schema.models[definition.modelName]?.delegateMap ?? definition.modelName
  return { parent, column, value }
}

async function assertNoBaseReferences(
  input: PlanInput,
  rows: NonNullable<ReturnType<typeof delegatedRows>>,
  child: SchemaTable,
  catalogSchema: SchemaModel,
  observed: SchemaModel,
) {
  const { db, dialect } = input
  let live = observed
  if (dialect === 'postgresql') {
    if (input.applying) {
      // Prevent concurrent foreign key creation and references while checking and deleting.
      await sql`LOCK TABLE ${qualified(rows.parent)} IN EXCLUSIVE MODE`.execute(db)
      live = await readCatalog(db, catalogSchema, [])
    }
    const base = sql`pg_catalog.to_regclass(pg_catalog.format('%I.%I', ${rows.parent.namespace}::text, ${rows.parent.name}::text))`
    const { rows: secured } = await sql`SELECT 1 WHERE pg_catalog.row_security_active(${base})
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
        WHERE contype = 'f' AND confrelid = ${base} AND pg_catalog.row_security_active(conrelid))`.execute(
      db,
    )
    if (secured.length)
      throw new Error('Delegate deletion requires an operator that can see all referenced rows')
  } else if (dialect === 'sqlite') {
    const selfReferences = rows.parent.foreignKeys.filter(
      (foreign) =>
        sameTable(dialect, targetOf(foreign), rows.parent) &&
        ['Cascade', 'SetNull', 'SetDefault'].includes(foreign.onDelete ?? ''),
    )
    if (selfReferences.length) {
      throw new Error(
        'Cannot delete delegated rows from a SQLite base with a mutating self-referential foreign key',
      )
    }
    if (await hasSqliteInbound(db, rows.parent.name, rows.parent.primaryKey.length))
      throw new Error('Cannot verify an implicit SQLite foreign key to the delegate base')
  }
  if (dialect === 'mysql') await mysqlDelegateReferences(db, { base: rows.parent, child })
  if (dialect !== 'sqlite') {
    const { rows: external } = await (
      dialect === 'postgresql'
        ? sql`SELECT 1 FROM pg_catalog.pg_constraint c
          JOIN pg_catalog.pg_class t ON t.oid = c.confrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
          JOIN pg_catalog.pg_class source ON source.oid = c.conrelid
          JOIN pg_catalog.pg_namespace s ON s.oid = source.relnamespace
          WHERE c.contype = 'f' AND c.confdeltype IN ('c', 'n', 'd')
          AND n.nspname = ${rows.parent.namespace} AND t.relname = ${rows.parent.name}
          AND (c.conrelid = c.confrelid OR s.nspname NOT IN (${sql.join(live.namespaces)})) LIMIT 1`
        : sql`SELECT 1 FROM information_schema.referential_constraints
          WHERE unique_constraint_schema = ${rows.parent.namespace}
          AND referenced_table_name = ${rows.parent.name}
          AND ((constraint_schema = unique_constraint_schema AND table_name = referenced_table_name
            AND (${!input.repair} OR delete_rule IN ('CASCADE', 'SET NULL', 'SET DEFAULT')))
            OR (constraint_schema NOT IN (${sql.join(live.namespaces)})
              AND delete_rule IN ('CASCADE', 'SET NULL', 'SET DEFAULT'))) LIMIT 1`
    ).execute(db)
    if (external.length)
      throw new Error(
        'Delegate base may have inbound references through a self-referencing or external cascading foreign key',
      )
  }
  for (const reference of live.tables) {
    if (sameTable(dialect, reference, child)) continue
    for (const fk of reference.foreignKeys.filter((item) =>
      sameTable(dialect, targetOf(item), rows.parent),
    )) {
      const join = fk.columns.map(
        (column, index) =>
          sql`${sql.id('ref', column)} = ${sql.id('base', fk.targetColumns[index]!)}`,
      )
      const action = fk.onDelete ?? 'NoAction'
      const deletedTogether =
        !input.repair &&
        sameTable(dialect, reference, rows.parent) &&
        (action === 'NoAction' || (dialect === 'postgresql' && action === 'Restrict')) &&
        dialect !== 'mysql'
      // PostgreSQL RESTRICT checks after this DELETE statement, even though it cannot be deferred.
      // SQLite RESTRICT checks each row immediately.
      const surviving = deletedTogether
        ? dialect === 'sqlite'
          ? sql`AND ${sql.id('ref', rows.column)} IS NOT ${rows.value}`
          : sql`AND ${sql.id('ref', rows.column)} IS DISTINCT FROM ${rows.value}`
        : sql``
      const result = await sql`SELECT 1 FROM ${qualified(reference)} AS ${sql.id('ref')}
        JOIN ${qualified(rows.parent)} AS ${sql.id('base')} ON ${sql.join(join, sql` AND `)}
        WHERE ${sql.id('base', rows.column)} = ${rows.value} ${surviving} LIMIT 1`.execute(db)
      if (result.rows.length)
        throw new Error('Delegate base rows still have inbound references from ' + reference.name)
    }
  }
}

/** Privilege-filtered key metadata alone cannot rule out cross-database cascades. */
async function mysqlInboundReferences(db: Kysely<any>, base: TableName) {
  const reference = base.namespace + '/' + base.name
  const dictionary = await sql<{ count: number | string }>`SELECT COUNT(*) AS count
    FROM information_schema.INNODB_FOREIGN
    WHERE CAST(IF(@@lower_case_table_names = 0, REF_NAME, LOWER(REF_NAME)) AS BINARY)
      = CAST(IF(@@lower_case_table_names = 0, ${reference}, LOWER(${reference})) AS BINARY)`
    .execute(db)
    .catch((cause: unknown) => {
      throw new Error('Cannot verify MySQL inbound foreign keys; the migrator needs PROCESS', {
        cause,
      })
    })
  const { rows } = await sql<{
    namespace: string
    name: string
    constraint_name: string
    source_column: string
    target_column: string
  }>`SELECT k.table_schema AS namespace, k.table_name AS name, k.constraint_name,
    k.column_name AS source_column, k.referenced_column_name AS target_column
    FROM information_schema.key_column_usage AS k
    WHERE CAST(IF(@@lower_case_table_names = 0, k.referenced_table_schema, LOWER(k.referenced_table_schema)) AS BINARY)
        = CAST(IF(@@lower_case_table_names = 0, ${base.namespace}, LOWER(${base.namespace})) AS BINARY)
      AND CAST(IF(@@lower_case_table_names = 0, k.referenced_table_name, LOWER(k.referenced_table_name)) AS BINARY)
        = CAST(IF(@@lower_case_table_names = 0, ${base.name}, LOWER(${base.name})) AS BINARY)
    ORDER BY k.table_schema, k.table_name, k.constraint_name, k.ordinal_position`.execute(db)
  const references = groups(rows, (row) =>
    JSON.stringify([row.namespace, row.name, row.constraint_name]),
  )
  if (references.size !== Number(dictionary.rows[0]?.count)) {
    throw new Error('MySQL inbound foreign keys are not fully visible to the migrator')
  }
  return [...references.values()].map((members) => {
    const { namespace, name } = members[0]!
    return { table: { namespace, name }, members }
  })
}

export async function mysqlDelegateReferences(
  db: Kysely<any>,
  deletion: Pick<MysqlDelegateDeletion, 'base' | 'child'>,
) {
  const { rows } = await sql<{ engine: string | null }>`SELECT ENGINE AS engine
    FROM information_schema.TABLES
    WHERE CAST(TABLE_SCHEMA AS BINARY) = CAST(${deletion.base.namespace} AS BINARY)
      AND CAST(TABLE_NAME AS BINARY) = CAST(${deletion.base.name} AS BINARY)`.execute(db)
  if (rows[0]?.engine !== 'InnoDB') {
    throw new Error('Verifying MySQL delegate references requires an InnoDB base table')
  }
  return (await mysqlInboundReferences(db, deletion.base)).filter(
    ({ table }) => !sameTable('mysql', table, deletion.child),
  )
}

export async function assertMysqlDelegateDeletion(
  db: Kysely<any>,
  deletion: MysqlDelegateDeletion,
  locked: ReadonlySet<string>,
) {
  const { base, child, column, value } = deletion
  if (
    !deletion.lockChild &&
    !(await inspectCheck(db, 'mysql', { table: child, kind: 'table', exists: false }))
  ) {
    throw new Error('The MySQL delegate child exists after its recorded drop')
  }
  const ref = (table: TableName, name: string) => sql.id(table.namespace!, table.name, name)
  for (const { table, members } of await mysqlDelegateReferences(db, deletion)) {
    if (!locked.has(tableKey(table)))
      throw new Error('MySQL delegate inbound references changed before acquiring table locks')
    if (sameTable('mysql', table, base)) {
      throw new Error('Cannot delete delegated rows from a MySQL base with a self-reference')
    }
    const joins = members.map(
      ({ source_column, target_column }) =>
        sql`${ref(table, source_column)} = ${ref(base, target_column)}`,
    )
    const { rows } = await sql`SELECT 1 FROM ${qualified(table)}
      JOIN ${qualified(base)} ON ${sql.join(joins, sql` AND `)}
      WHERE ${ref(base, column)} = ${value} LIMIT 1`.execute(db)
    if (rows.length)
      throw new Error('Delegate base rows still have inbound references from ' + table.name)
  }
}

export async function planDynamicDdl(input: PlanInput): Promise<DynamicDdlPlan> {
  const { db, dialect, previous, next } = input
  const targetNames = new Set(input.desired.tables.map(({ name }) => name))
  const tables = [
    ...input.desired.tables,
    ...input.actual.tables.filter(({ name }) => !targetNames.has(name)),
  ]
  const namespaces = tables.flatMap((table) => [
    ...(table.namespace ? [table.namespace] : []),
    ...table.foreignKeys.flatMap(({ targetNamespace }) =>
      targetNamespace ? [targetNamespace] : [],
    ),
  ])
  const { aligned, live } = await catalog(db, {
    ...model(dialect, tables, namespaces),
    enums: input.desired.enums,
  })
  const tableName = (next ?? previous)!.tableName
  const identity = aligned.tables.find(({ name }) => name === tableName)
  if (!identity) throw new Error('Missing projected dynamic model: ' + tableName)
  const target = next ? identity : undefined
  const projected = input.actual.tables.find(({ name }) => name === tableName)
  const old = live.tables.find((item) => sameTable(dialect, item, identity))
  if (Boolean(old) !== Boolean(previous && !input.repair))
    throw new Error(
      'Dynamic table is missing or already belongs to another definition: ' + tableName,
    )
  if (
    old &&
    projected &&
    (!same(
      old.columns.map(({ name }) => name).sort(),
      projected.columns.map(({ name }) => name).sort(),
    ) ||
      projected.indexes.some(
        (index) => index.name !== undefined && !hasIndex(old, indexSignature(index), index.name),
      ) ||
      hasUnsupportedStorage(live, old))
  ) {
    throw new Error(
      'Dynamic migration catalog changed after preview or differs from its active definition',
    )
  }
  if (target) {
    for (const fk of identity.foreignKeys) {
      const foreignTarget = targetOf(fk)
      if (
        !sameTable(dialect, foreignTarget, identity) &&
        !live.tables.some((table) => sameTable(dialect, table, foreignTarget))
      ) {
        throw new Error(
          (input.repair
            ? 'Cannot recreate dynamic table with a missing foreign key target: '
            : 'Dynamic table has a missing foreign key target: ') + tableKey(foreignTarget),
        )
      }
    }
  }
  if (input.repair) {
    const mysqlReferences =
      dialect === 'mysql' && (await mysqlInboundReferences(db, identity)).length
    if (
      mysqlReferences ||
      (dialect === 'sqlite' && (await hasSqliteInbound(db, identity.name))) ||
      incoming(dialect, live.tables, identity).length
    )
      throw new Error(
        'Cannot recreate dynamic table while existing tables reference it: ' + tableName,
      )
    const base = delegatedRows(input, identity, live.tables)
    if (base) {
      await assertNoBaseReferences(input, base, identity, aligned, live)
      const { rows } = await sql`SELECT 1 FROM ${qualified(base.parent)}
        WHERE ${sql.id(base.column)} = ${base.value} LIMIT 1`.execute(db)
      if (rows.length)
        throw new Error('Cannot recreate a delegate child while matching base rows remain')
    }
  }
  const steps: DynamicStep[] = []
  const changes: DynamicChange[] = []
  const archives: string[] = []
  if (old && !target) {
    if (
      (dialect === 'sqlite' && (await hasSqliteInbound(db, old.name))) ||
      incoming(dialect, live.tables, old).length
    )
      throw new Error('Dynamic model still has inbound foreign keys: ' + tableName)
    const retention = retentionFor('table', input.defaultRetention, input.retention)
    const base = delegatedRows(input, old, live.tables)
    if (base) await assertNoBaseReferences(input, base, old, aligned, live)
    if (retention === 'retain') {
      archives.push(await archive(input, steps, changes, old))
      if (base)
        archives.push(
          await archive(
            input,
            steps,
            changes,
            base.parent,
            undefined,
            sql`WHERE ${sql.id(base.column)} = ${base.value}`,
          ),
        )
    }
    const drop = compiled(db, tableSchema(db, old).dropTable(old.name))
    steps.push({ statement: drop, check: { table: old, kind: 'table', exists: false } })
    changes.push({ kind: 'drop-table', table: tableName, retention, sql: [drop.sql] })
    if (base) {
      const deletion = compiled(
        db,
        sql`DELETE FROM ${qualified(base.parent)} WHERE ${sql.id(base.column)} = ${base.value}`,
      )
      steps.push({
        statement: deletion,
        check: {
          table: base.parent,
          kind: 'rows',
          column: base.column,
          value: base.value,
          exists: false,
        },
      })
      changes.push({
        kind: 'delete-delegate-rows',
        table: base.parent.name,
        retention,
        sql: [deletion.sql],
      })
    }
    return { table: identity, steps, changes, archives }
  }
  if (!target) throw new Error('Missing projected dynamic model: ' + tableName)
  if (old && !compatibleColumns(old, target, dialect)) {
    throw new Error('Changing dynamic field types or nullability requires an explicit migration')
  }
  const dropped =
    old?.columns
      .filter(({ name }) => !target.columns.some((column) => column.name === name))
      .map(({ name }) => name) ?? []
  const retention = retentionFor('column', input.defaultRetention, input.retention)
  if (old && dropped.length && retention === 'retain') {
    archives.push(await archive(input, steps, changes, old, [...old.primaryKey, ...dropped]))
  }
  if (
    old &&
    target.columns.some(
      (column) => !column.nullable && !old.columns.some(({ name }) => name === column.name),
    )
  ) {
    const { rows } = await sql`SELECT 1 FROM ${qualified(old)} LIMIT 1`.execute(db)
    if (rows.length) throw new Error('New dynamic fields must be nullable on populated tables')
  }

  let ddlTarget = target
  const mysqlSupportIndexes: SchemaTable['indexes'][number][] = []
  const prioritizedMysqlIndexNames = new Set<string>()
  if (dialect === 'mysql' && old) {
    const supports = (index: SchemaTable['indexes'][number], columns: readonly string[]) =>
      columns.length <= index.columns.length &&
      columns.every((column, position) => index.columns[position] === column)
    for (const foreign of target.foreignKeys) {
      if (
        !old.foreignKeys.some(
          (previousForeign) => foreignSignature(previousForeign) === foreignSignature(foreign),
        ) ||
        (foreign.columns.length <= target.primaryKey.length &&
          foreign.columns.every((column, position) => target.primaryKey[position] === column)) ||
        mysqlSupportIndexes.some((index) => supports(index, foreign.columns))
      )
        continue
      const previousSupport = old.indexes.filter((index) => supports(index, foreign.columns))
      const survivingSupport = previousSupport.some(
        (index) =>
          target.indexes.some((desired) => indexSignature(desired) === indexSignature(index)) ||
          (!index.unique && same(index.columns, foreign.columns)),
      )
      if (survivingSupport) continue
      const desiredSupport = target.indexes.filter(
        (index) =>
          supports(index, foreign.columns) &&
          index.columns.every((column) => old.columns.some(({ name }) => name === column)),
      )
      if (desiredSupport.length) {
        for (const index of desiredSupport) {
          if (!old.indexes.some((previous) => indexSignature(previous) === indexSignature(index)))
            prioritizedMysqlIndexNames.add(indexName(target, index))
        }
        continue
      }
      if (!previousSupport.length) continue
      const name = 'zlv_fk_' + digest([identity.name, foreignSignature(foreign)]).slice(0, 20)
      if (target.indexes.some((index) => index.name === name))
        throw new Error('Cannot allocate a MySQL foreign-key support index name: ' + name)
      mysqlSupportIndexes.push({ name, columns: [...foreign.columns], unique: false })
      prioritizedMysqlIndexNames.add(name)
    }
    if (mysqlSupportIndexes.length)
      ddlTarget = { ...target, indexes: [...target.indexes, ...mysqlSupportIndexes] }
  }

  // A registry index can claim its name even when an unmanaged index already covers its columns.
  // Omit that shape from the comparison to create the pinned index without dropping the other one.
  const preservedIndexShapes = new Map<string, string>()
  if (old) {
    for (const index of target.indexes) {
      if (index.name === undefined) continue
      const shape = indexSignature(index)
      if (
        !projected?.indexes.some((item) => indexSignature(item) === shape) &&
        hasIndex(old, shape) &&
        !hasIndex(old, shape, index.name)
      ) {
        preservedIndexShapes.set(shape, index.name)
      }
    }
  }
  const modeledOld = old && {
    ...old,
    indexes: old.indexes.filter((index) => !preservedIndexShapes.has(indexSignature(index))),
  }
  // Static migrations own schemas and enum types. Supply their metadata only to render columns.
  const from = withoutNamespaces(aligned, modeledOld ? [modeledOld] : [])
  const to = withoutNamespaces(aligned, [ddlTarget])
  const plan = buildChangeSet(from, to, { db })
  if (
    plan.blockers.length > 0 &&
    dialect === 'sqlite' &&
    old &&
    plan.blockers.every(({ code }) =>
      [
        'SQLITE_FOREIGN_KEY',
        'FOREIGN_KEY_REWRITE',
        'SQLITE_TABLE_REWRITE',
        'COLUMN_REWRITE',
        'COLUMN_BACKFILL',
      ].includes(code),
    )
  ) {
    if (
      [...old.foreignKeys, ...target.foreignKeys].some((foreign) =>
        sameTable(dialect, targetOf(foreign), old),
      )
    ) {
      throw new Error('SQLite cannot rebuild a dynamic table with self-referential foreign keys')
    }
    const { rows: blockers } = await sql`SELECT type FROM sqlite_schema
      WHERE (type = 'trigger' AND tbl_name = ${old.name}) OR
      (type = 'table' AND name <> ${old.name} AND EXISTS (
        SELECT 1 FROM pragma_foreign_key_list(sqlite_schema.name) AS fk WHERE fk."table" = ${old.name} COLLATE NOCASE
      )) LIMIT 1`.execute(db)
    if (blockers.length)
      throw new Error('SQLite cannot rebuild a dynamic table with triggers or inbound foreign keys')
    const replacement = {
      ...target,
      name: 'zlv_rebuild_' + digest(input.id).slice(0, 24),
      indexes: [],
    }
    const create = buildChangeSet(
      withoutNamespaces(aligned, []),
      withoutNamespaces(aligned, [replacement]),
      { db },
    )
    const retained = target.columns.filter((item) =>
      old.columns.some(({ name }) => name === item.name),
    )
    const retainedSql = sql.join(retained.map(({ name }) => sql.id(name)))
    const dataCopy = compiled(
      db,
      sql`INSERT INTO ${qualified(replacement)} (${retainedSql}) SELECT ${retainedSql} FROM ${qualified(old)}`,
    )
    const drop = compiled(db, tableSchema(db, old).dropTable(old.name))
    const rename = compiled(
      db,
      tableSchema(db, replacement).alterTable(replacement.name).renameTo(old.name),
    )
    const indexes = buildChangeSet(withoutNamespaces(aligned, [{ ...target, indexes: [] }]), to, {
      db,
    })
    if (create.blockers.length || indexes.blockers.length)
      throw new Error('SQLite dynamic rebuild cannot preserve constraints')
    const statements = [
      ...create.operations.flatMap(({ up }) => up),
      dataCopy,
      drop,
      rename,
      ...indexes.operations.flatMap(({ up }) => up),
    ]
    for (const statement of statements)
      steps.push({ statement, check: { table: target, kind: 'table', exists: true } })
    changes.push({
      kind: 'rebuild-table',
      table: tableName,
      columns: dropped,
      retention,
      sql: statements.map((item) => item.sql),
    })
  } else {
    if (plan.blockers.length)
      throw new Error(plan.blockers.map(({ message }) => message).join('\n'))
    const operations = [
      ...plan.operations.filter(
        (operation) =>
          operation.kind === 'create-index' &&
          prioritizedMysqlIndexNames.has(operation.id.split(':').at(-1) ?? ''),
      ),
      ...plan.operations.filter(
        (operation) =>
          operation.kind !== 'create-index' ||
          !prioritizedMysqlIndexNames.has(operation.id.split(':').at(-1) ?? ''),
      ),
    ]
    const batchRetainedAlter = dialect === 'mysql' && archives.length > 0
    const mutations: DynamicStep[] = []
    const batchedKinds: string[] = []
    for (const operation of operations) {
      const supportingIndex =
        dialect === 'mysql' &&
        operation.kind === 'drop-index' &&
        old?.indexes.some(
          (candidate) =>
            indexName(old, candidate) === operation.id.split(':').at(-1) &&
            target.foreignKeys.some(
              (fk) =>
                !candidate.unique &&
                old.foreignKeys.some(
                  (previousForeign) => foreignSignature(previousForeign) === foreignSignature(fk),
                ) &&
                fk.columns.length === candidate.columns.length &&
                fk.columns.every((column, position) => candidate.columns[position] === column),
            ),
        )
      if (supportingIndex) {
        continue
      }
      const check = changeCheck(operation, modeledOld, ddlTarget)
      const pinnedName =
        check.kind === 'index' && check.exists && check.value
          ? preservedIndexShapes.get(check.value)
          : undefined
      const catalogCheck = pinnedName === undefined ? check : { ...check, name: pinnedName }
      let statements = operation.up
      if (batchRetainedAlter && operation.kind === 'create-index') {
        const index = ddlTarget.indexes.find((item) =>
          operation.id.endsWith(':' + indexName(ddlTarget, item)),
        )!
        let builder = tableSchema(db, ddlTarget)
          .alterTable(ddlTarget.name)
          .addIndex(indexName(ddlTarget, index))
          .columns([...index.columns])
        if (index.unique) builder = builder.unique()
        statements = [compiled(db, builder)]
      }
      const destination = batchRetainedAlter ? mutations : steps
      for (const statement of statements) destination.push({ statement, check: catalogCheck })
      if (batchRetainedAlter) {
        batchedKinds.push(operation.kind)
        continue
      }
      changes.push({
        kind: operation.kind,
        table: tableName,
        ...(operation.kind === 'drop-column' ? { columns: dropped, retention } : {}),
        sql: statements.map((item) => item.sql),
      })
    }
    if (batchRetainedAlter) {
      // ALTER TABLE can release its table lock. Copy and remove all retained columns before that.
      const mutation = retainedMysqlAlter(db, ddlTarget, mutations)
      steps.push(mutation)
      changes.push({
        kind: 'alter-table',
        table: tableName,
        operations: batchedKinds,
        columns: dropped,
        retention,
        sql: [mutation.statement.sql],
      })
    }
  }
  return { table: identity, steps, changes, archives }
}

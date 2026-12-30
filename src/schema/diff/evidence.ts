import { createHash } from 'node:crypto'
import { schemaOperations } from '../../lint/source/kysely/context'
import type { LintInput, LintNode } from '../../lint/types'
import { identity } from '../../identity'
import type { SchemaOperation, SqlStatement } from '../diff'
import type { SchemaColumn, SchemaEnum, SchemaForeignKey, SchemaIndex, SchemaTable } from '../model'
import type { Dialect } from '../../types'
import type { Kysely } from 'kysely'
import { tokenize, typeName, words } from '../../lint/source/tokens'
import { columnNameKey } from '../catalog/shared'
import { comparableDefault, physicalType } from './comparison'
import { constraint, defaultValue, foreignName, indexName, renderType } from './sql'

const evidence = new WeakMap<SqlStatement, LintInput>()

/** Keep internal analysis out of the public change-set representation. */
export function readStatementEvidence(
  operation: SchemaOperation,
  offset = 0,
): readonly LintInput[] {
  return operation.up.map((statement, index) => {
    const input = evidence.get(statement)
    if (!input) throw new Error('Missing generated statement evidence: ' + operation.id)
    const fingerprint = createHash('sha256').update(statement.sql).digest('hex')
    if (fingerprint !== input.statementFingerprint)
      throw new Error('Generated write evidence does not match the final SQL plan')
    const source = {
      path: '<db push>',
      line: offset + index + 1,
      column: 1,
      fingerprint,
    }
    // A constraint drop can include a synthetic backing index for legacy
    // catalog rules. It does not execute a second DROP INDEX statement.
    const authored = input.nodes.filter(
      (node) =>
        !(
          node.kind === 'index' &&
          node.action === 'drop' &&
          input.nodes.some(
            (other) =>
              other.kind === 'unique' && other.name === node.name && other.dialect === 'postgresql',
          )
        ),
    )
    const operations = schemaOperations(authored, source, 'generated', {
      guarded: false,
      cascade: false,
      subtype: operation.kind,
      columnMethods: new Map(
        authored
          .filter(
            (node) =>
              operation.kind === 'add-column' &&
              node.kind === 'column' &&
              node.dialect === 'postgresql' &&
              node.sequential,
          )
          .map((node) => [node, 'identity']),
      ),
      ...(operation.kind === 'add-column'
        ? {
            additions: new Set(
              input.nodes.filter((node) => node.kind === 'column').map((node) => node.name),
            ),
          }
        : {}),
    })
    return { ...input, operations }
  })
}

export function recordStatementEvidence(
  statement: SqlStatement,
  nodes: readonly LintNode[],
): SqlStatement {
  evidence.set(statement, {
    statementFingerprint: createHash('sha256').update(statement.sql).digest('hex'),
    nodes,
    gaps: [],
    capabilities: ['sql-objects', 'sql-columns', 'sql-constraints'],
  })
  return statement
}

export function schemaEvidence(dialect: Dialect, enums: readonly SchemaEnum[], db: Kysely<any>) {
  const base = (
    kind: string,
    name: string,
    action: LintNode['action'],
    table?: SchemaTable,
    values: Partial<LintNode> = {},
  ): LintNode => ({
    kind,
    name,
    dialect,
    action,
    origin: 'sql',
    ...(table?.namespace ? { schema: table.namespace } : {}),
    ...(table ? { table: table.name } : {}),
    identity: identity(table?.namespace, ...(table && kind !== 'table' ? [table.name] : []), name),
    spelling: name,
    quoted: true,
    explicit: true,
    ...values,
  })
  const tableNode = (table: SchemaTable, action: LintNode['action']) =>
    base('table', table.name, action, table)
  const column = (
    table: SchemaTable,
    value: SchemaColumn,
    action: 'create' | 'alter',
  ): LintNode => {
    const valueDefault = comparableDefault(value, dialect) ?? value.default
    const defaultSql = valueDefault
      ? words(tokenize(defaultValue(valueDefault, dialect).compile(db).sql, dialect))
      : undefined
    const type = typeName(tokenize(renderType(value, dialect, enums).compile(db).sql, dialect))
    const rowid =
      dialect === 'sqlite' &&
      physicalType(value.type, dialect) === 'integer' &&
      table.primaryKey.length === 1 &&
      columnNameKey(dialect, table.primaryKey[0]!) === columnNameKey(dialect, value.name)
    return base('column', value.name, action, table, {
      type,
      nullable:
        rowid ||
        (dialect !== 'sqlite' &&
          table.primaryKey.some(
            (pk) => columnNameKey(dialect, pk) === columnNameKey(dialect, value.name),
          ))
          ? false
          : value.nullable,
      sequential: value.autoIncrement || rowid,
      default: defaultSql,
    })
  }
  const foreign = (
    table: SchemaTable,
    value: SchemaForeignKey,
    action: LintNode['action'],
  ): LintNode =>
    base('foreign-key', foreignName(table, value), action, table, {
      columns: value.columns,
      targetTable: value.targetTable,
      targetSchema: value.targetNamespace,
      targetColumns: value.targetColumns,
      generated: false,
    })
  const index = (
    table: SchemaTable,
    value: SchemaIndex,
    action: 'create' | 'drop',
  ): readonly LintNode[] => {
    const asConstraint = dialect === 'postgresql' && value.constraint
    return [
      ...(asConstraint ? [tableNode(table, 'alter')] : []),
      base(
        asConstraint ? 'unique' : 'index',
        indexName(table, value),
        asConstraint && action === 'create' ? 'alter' : action,
        table,
        {
          columns: value.columns,
          unique: value.unique,
          generated: false,
          partial: Boolean(value.predicate),
          ...(value.nullsNotDistinct ? { nullsNotDistinct: true } : {}),
        },
      ),
      ...(action === 'drop' && value.unique && (asConstraint || dialect === 'mysql')
        ? [
            base(asConstraint ? 'index' : 'unique', indexName(table, value), 'drop', table, {
              columns: value.columns,
              unique: true,
              generated: false,
            }),
          ]
        : []),
    ]
  }
  return {
    table: tableNode,
    namespace: (name: string) => base('schema', name, 'create'),
    enum: (value: SchemaEnum, action: 'create' | 'drop') =>
      base('enum', value.name, action, undefined, {
        schema: value.namespace,
        identity: identity(value.namespace, value.name),
      }),
    column,
    alterColumn: (table: SchemaTable, name: string, changes: Partial<LintNode>) => [
      tableNode(table, 'alter'),
      base('column', name, 'alter', table, changes),
    ],
    dropColumn: (table: SchemaTable, name: string) => [
      tableNode(table, 'alter'),
      base('column', name, 'drop', table),
    ],
    foreign: (table: SchemaTable, value: SchemaForeignKey, action: 'alter' | 'drop') => [
      tableNode(table, 'alter'),
      foreign(table, value, action),
    ],
    index,
    createTable: (table: SchemaTable): readonly LintNode[] => {
      const inlinePrimary =
        dialect === 'sqlite' &&
        table.primaryKey.length === 1 &&
        table.columns.some(
          (item) =>
            columnNameKey(dialect, item.name) === columnNameKey(dialect, table.primaryKey[0]!) &&
            item.autoIncrement,
        )
      return [
        tableNode(table, 'create'),
        ...table.columns.map((item) => column(table, item, 'create')),
        ...(table.primaryKey.length
          ? [
              base(
                'primary-key',
                inlinePrimary
                  ? ''
                  : (table.primaryKeyName ?? constraint(table, 'pk', [...table.primaryKey])),
                'create',
                table,
                {
                  columns: table.primaryKey,
                  generated: inlinePrimary,
                  explicit: !inlinePrimary,
                },
              ),
            ]
          : []),
        ...(dialect === 'sqlite'
          ? table.foreignKeys.map((item) => foreign(table, item, 'create'))
          : []),
      ]
    },
  }
}

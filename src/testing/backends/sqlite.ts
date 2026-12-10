import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { SqliteDialect } from 'kysely'
import { borrowTestDialect } from './native'
import { TestBackendSetupError } from './errors'

/** Bridge Bun statements to the structural interface accepted by Kysely's SQLite driver. */
export function createBunSqliteDialect(database: Database, closeDatabase = true): SqliteDialect {
  return new SqliteDialect({
    database: {
      close: () => {
        if (closeDatabase) database.close()
      },
      prepare(sql) {
        const statement = database.prepare(sql)
        return {
          reader: statement.columnNames.length > 0,
          all: (parameters) => statement.all(...(parameters as SQLQueryBindings[])),
          run: (parameters) => statement.run(...(parameters as SQLQueryBindings[])),
          iterate: (parameters) => statement.iterate(...(parameters as SQLQueryBindings[])),
        }
      },
    },
  })
}

/** Open a fresh in-memory database whose physical lifetime belongs to the caller. */
export function openSqlite(): {
  readonly dialect: SqliteDialect
  close(): Promise<void>
} {
  const database = new Database(':memory:')
  let closed: Promise<void> | undefined

  try {
    database.exec('PRAGMA foreign_keys = ON')
  } catch (error) {
    try {
      database.close()
    } catch (cleanupError) {
      throw new TestBackendSetupError(
        error,
        cleanupError,
        'SQLite initialization and cleanup failed',
      )
    }
    throw error
  }

  const { dialect, drain } = borrowTestDialect(createBunSqliteDialect(database, false), 'SQLite')
  return {
    dialect,
    close() {
      return (closed ??= drain().finally(() => database.close()))
    },
  }
}

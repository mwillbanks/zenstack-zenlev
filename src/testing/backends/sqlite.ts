import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { SqliteDialect } from 'kysely'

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
  let closed = false

  try {
    database.exec('PRAGMA foreign_keys = ON')
  } catch (error) {
    database.close()
    throw error
  }

  return {
    dialect: createBunSqliteDialect(database, false),
    async close() {
      if (closed) return
      closed = true
      database.close()
    },
  }
}

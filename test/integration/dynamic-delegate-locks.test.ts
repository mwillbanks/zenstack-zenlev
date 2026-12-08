import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Kysely, MysqlDialect, sql } from 'kysely'
import { createPool } from 'mysql2'
import {
  assertMysqlDelegateDeletion,
  mysqlDelegateReferences,
  type MysqlDelegateDeletion,
} from '../../src/dynamic/ddl'

const mysqlUrl = process.env.ZENLEV_TEST_MYSQL_URL

test.skipIf(!mysqlUrl)(
  'checks late delegate references under MySQL table locks and resumes with an absent child',
  async () => {
    const db = new Kysely<any>({
      dialect: new MysqlDialect({ pool: createPool({ uri: mysqlUrl!, connectionLimit: 2 }) }),
    })
    const namespace = 'zlv_delegate_guard_' + randomUUID().replaceAll('-', '')
    const base = { namespace, name: 'Content' }
    const child = { namespace, name: 'Child' }
    const reference = { namespace, name: 'Reference' }
    const deletion: MysqlDelegateDeletion = {
      base,
      child,
      column: 'kind',
      value: 'Article',
      lockChild: true,
    }
    const id = (name: string) => sql.id(namespace, name)
    try {
      await sql`CREATE DATABASE ${sql.id(namespace)}`.execute(db)
      await sql`CREATE TABLE ${id('Content')} (id INTEGER PRIMARY KEY, kind VARCHAR(20))`.execute(
        db,
      )
      await sql`CREATE TABLE ${id('Child')} (id INTEGER PRIMARY KEY, FOREIGN KEY(id) REFERENCES ${id('Content')}(id) ON DELETE CASCADE)`.execute(
        db,
      )
      await sql`CREATE TABLE ${id('Reference')} (content_id INTEGER, FOREIGN KEY(content_id) REFERENCES ${id('Content')}(id) ON DELETE CASCADE)`.execute(
        db,
      )
      await sql`INSERT INTO ${id('Content')} VALUES(1, 'Article')`.execute(db)
      await sql`INSERT INTO ${id('Child')} VALUES(1)`.execute(db)
      const references = await mysqlDelegateReferences(db, deletion)
      expect(references.map(({ table }) => table)).toEqual([reference])
      // This row arrives after preflight but before the destructive write barrier.
      await sql`INSERT INTO ${id('Reference')} VALUES(1)`.execute(db)
      await db.connection().execute(async (connection) => {
        await sql`USE ${sql.id(namespace)}`.execute(connection)
        try {
          await sql`LOCK TABLES ${id('Content')} WRITE, ${id('Child')} WRITE, ${id('Reference')} WRITE`.execute(
            connection,
          )
          await expect(
            assertMysqlDelegateDeletion(
              connection,
              deletion,
              new Set([namespace + '.Content', namespace + '.Child', namespace + '.Reference']),
            ),
          ).rejects.toThrow('inbound references')
        } finally {
          await sql`UNLOCK TABLES`.execute(connection)
        }
      })
      expect((await sql`SELECT * FROM ${id('Reference')}`.execute(db)).rows).toEqual([
        { content_id: 1 },
      ])
      await sql`DELETE FROM ${id('Reference')}`.execute(db)
      // Missing entries in the pre-lock table snapshot must fail before reading or deleting rows.
      await db.connection().execute(async (connection) => {
        await sql`USE ${sql.id(namespace)}`.execute(connection)
        try {
          await sql`LOCK TABLES ${id('Content')} WRITE, ${id('Child')} WRITE`.execute(connection)
          await expect(
            assertMysqlDelegateDeletion(
              connection,
              deletion,
              new Set([namespace + '.Content', namespace + '.Child']),
            ),
          ).rejects.toThrow('changed before acquiring table locks')
        } finally {
          await sql`UNLOCK TABLES`.execute(connection)
        }
      })
      // A recreated child must not be silently skipped when retrying the recorded base deletion.
      await sql`DROP TABLE ${id('Child')}`.execute(db)
      await sql`CREATE TABLE ${id('Child')} (id INTEGER PRIMARY KEY, FOREIGN KEY(id) REFERENCES ${id('Content')}(id) ON DELETE CASCADE)`.execute(
        db,
      )
      await sql`INSERT INTO ${id('Child')} VALUES(1)`.execute(db)
      await db.connection().execute(async (connection) => {
        await sql`USE ${sql.id(namespace)}`.execute(connection)
        try {
          await sql`LOCK TABLES ${id('Content')} WRITE, ${id('Reference')} WRITE`.execute(
            connection,
          )
          await expect(
            assertMysqlDelegateDeletion(
              connection,
              { ...deletion, lockChild: false },
              new Set([namespace + '.Content', namespace + '.Reference']),
            ),
          ).rejects.toThrow('child exists after its recorded drop')
        } finally {
          await sql`UNLOCK TABLES`.execute(connection)
        }
      })
      expect((await sql`SELECT * FROM ${id('Child')}`.execute(db)).rows).toEqual([{ id: 1 }])
      // An interrupted purge may already have dropped its child before retrying the base deletion.
      await sql`DROP TABLE ${id('Child')}`.execute(db)
      await sql`ALTER TABLE ${id('Content')} ADD COLUMN parent_id INTEGER,
        ADD CONSTRAINT content_self FOREIGN KEY(parent_id) REFERENCES ${id('Content')}(id) ON DELETE RESTRICT`.execute(
        db,
      )
      await db.connection().execute(async (connection) => {
        await sql`USE ${sql.id(namespace)}`.execute(connection)
        try {
          await sql`LOCK TABLES ${id('Content')} WRITE, ${id('Reference')} WRITE`.execute(
            connection,
          )
          await expect(
            assertMysqlDelegateDeletion(
              connection,
              { ...deletion, lockChild: false },
              new Set([namespace + '.Content', namespace + '.Reference']),
            ),
          ).rejects.toThrow('base with a self-reference')
        } finally {
          await sql`UNLOCK TABLES`.execute(connection)
        }
      })
      await sql`ALTER TABLE ${id('Content')} DROP FOREIGN KEY content_self`.execute(db)
      await db.connection().execute(async (connection) => {
        await sql`USE ${sql.id(namespace)}`.execute(connection)
        try {
          await sql`LOCK TABLES ${id('Content')} WRITE, ${id('Reference')} WRITE`.execute(
            connection,
          )
          await assertMysqlDelegateDeletion(
            connection,
            { ...deletion, lockChild: false },
            new Set([namespace + '.Content', namespace + '.Reference']),
          )
          await sql`DELETE FROM ${id('Content')} WHERE kind='Article'`.execute(connection)
        } finally {
          await sql`UNLOCK TABLES`.execute(connection)
        }
      })
      expect((await sql`SELECT * FROM ${id('Content')}`.execute(db)).rows).toEqual([])
    } finally {
      try {
        await sql`DROP DATABASE IF EXISTS ${sql.id(namespace)}`.execute(db)
      } finally {
        await db.destroy()
      }
    }
  },
)

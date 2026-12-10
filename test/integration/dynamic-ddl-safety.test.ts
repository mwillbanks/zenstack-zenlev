import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Kysely } from 'kysely'
import { compileDynamicSchema } from '../../src/dynamic/schema'
import { planDynamicDdl } from '../../src/dynamic/ddl'
import type { DynamicDefinition } from '../../src/dynamic/types'
import { createBunSqliteDialect } from '../fixtures/sqlite'

let cwd: string | undefined
let db: Kysely<any> | undefined
let raw: Database | undefined

afterEach(async () => {
  await db?.destroy()
  db = undefined
  raw?.close()
  raw = undefined
  if (cwd) await rm(cwd, { recursive: true, force: true })
  cwd = undefined
})

test('rejects SQLite rebuilds that introduce a self-referential foreign key', async () => {
  cwd = await mkdtemp(resolve(import.meta.dir, '../.zenlev-dynamic-ddl-'))
  await Bun.write(resolve(cwd, 'schema.zmodel'), 'datasource db { provider = "sqlite" }')
  raw = new Database(resolve(cwd, 'dynamic.sqlite'))
  raw.run('PRAGMA foreign_keys = ON')
  db = new Kysely({ dialect: createBunSqliteDialect(raw) })

  const key = { name: 'Node', scope: { kind: 'shared' as const } }
  const previous: DynamicDefinition = {
    key,
    modelName: 'Node',
    tableName: 'Node',
    spec: { kind: 'standalone', fields: {} },
  }
  const next: DynamicDefinition = {
    ...previous,
    spec: {
      kind: 'standalone',
      fields: {},
      relations: [
        {
          name: 'parent',
          target: { kind: 'dynamic', key },
          fields: ['parentId'],
          references: ['id'],
        },
      ],
    },
  }
  const actual = await compileDynamicSchema({
    cwd,
    config: {},
    definitions: [previous],
    dialect: 'sqlite',
  })
  const desired = await compileDynamicSchema({
    cwd,
    config: {},
    definitions: [next],
    dialect: 'sqlite',
  })
  raw.exec('CREATE TABLE "Node" ("id" TEXT PRIMARY KEY)')
  raw.exec('INSERT INTO "Node" ("id") VALUES (\'root\'), (\'child\')')

  await expect(
    planDynamicDdl({
      db,
      dialect: 'sqlite',
      id: 'self-reference-rebuild',
      actual,
      desired,
      previous,
      next,
      defaultRetention: undefined,
      retention: undefined,
    }),
  ).rejects.toThrow('SQLite cannot rebuild a dynamic table with self-referential foreign keys')

  expect(raw.query('SELECT id FROM "Node" ORDER BY id').all()).toEqual([
    { id: 'child' },
    { id: 'root' },
  ])
  expect(
    raw
      .query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'zlv_rebuild_%'")
      .all(),
  ).toEqual([])
})

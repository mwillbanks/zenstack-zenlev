import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ZenStackClient } from '@zenstackhq/orm'
import { compileDynamicSchema } from '../../../src/dynamic/schema'
import { createZenStackTestSuite } from '../../../src/testing/suite'
import type { Warning } from '../../../src/types'

const model = `datasource db { provider = "postgresql" }
model accounts { id String @id @db.Uuid
 balance Int?
 users users[] }
model users { id Int @id
 account_id String? @db.Uuid
 account accounts? @relation(fields: [account_id], references: [id], map: "users_account_fk") }`

const repro =
  'CREATE TABLE accounts (id uuid PRIMARY KEY, balance int CHECK (balance >= 0)); ' +
  'CREATE TABLE users (id integer PRIMARY KEY, account_id uuid); ' +
  'ALTER TABLE users ADD CONSTRAINT users_account_fk FOREIGN KEY (account_id) ' +
  'REFERENCES accounts(id) ON DELETE SET NULL ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED'

let cwd: string
beforeEach(async () => {
  cwd = await mkdtemp(resolve(import.meta.dir, '.zenlev-parity-pglite-'))
  await Bun.write(resolve(cwd, 'schema.zmodel'), model)
})
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

async function bootstrap(sql: string, accepted?: readonly string[]) {
  await Bun.write(
    resolve(cwd, 'migrations', 'aa_repro.ts'),
    `import { sql } from 'kysely'
export const meta = { id: 'aa', name: 'repro', namespace: 'default', createdAt: '2026-12-10T12:00:00.000Z' }
export async function up(ctx) { await sql.raw(${JSON.stringify(sql)}).execute(ctx.db.kysely) }
`,
  )
  const { schema } = await compileDynamicSchema({
    cwd,
    config: {},
    definitions: [],
    dialect: 'postgresql',
  })
  const warnings: Warning[] = []
  const suite = await createZenStackTestSuite({
    schema,
    backend: 'pglite',
    bootstrap: {
      mode: 'migrations',
      config: {
        cwd,
        plugins: [
          { name: 'warnings', setup: (api) => api.onWarning((_, w) => void warnings.push(w)) },
        ],
      },
      parityZmodel: 'schema.zmodel',
      ...(accepted ? { parityAcceptedConstraints: accepted } : {}),
    },
    createClient({ schema, dialect }) {
      const client = new ZenStackClient(schema, { dialect })
      return { client, dispose: () => client.$disconnect() }
    },
  })
  try {
    await (await suite.open()).close()
  } finally {
    await suite.close()
  }
  return warnings
}

test('parity passes CHECK and deferrable constraints and warns about each one', async () => {
  const warnings = await bootstrap(repro)
  expect(warnings.map(({ code, details }) => [code, details?.constraint]).sort()).toEqual([
    ['UNSUPPORTED_SCHEMA', 'accounts_balance_check'],
    ['UNSUPPORTED_SCHEMA', 'users_account_fk'],
  ])
})

test('accepted constraint names are not reported', async () => {
  const warnings = await bootstrap(repro, ['users_account_fk'])
  expect(warnings.map(({ details }) => details?.constraint)).toEqual(['accounts_balance_check'])
})

const accepted = ['users_account_fk', 'accounts_balance_check']

test('parity still fails when a deferrable foreign key action differs from the model', async () => {
  await expect(
    bootstrap(repro.replace('ON DELETE SET NULL', 'ON DELETE CASCADE'), accepted),
  ).rejects.toThrow('Test schema parity drift')
})

test('parity still fails when a deferrable unique constraint is not modelled', async () => {
  await expect(
    bootstrap(
      repro + '; ALTER TABLE users ADD CONSTRAINT users_account_key UNIQUE (account_id) DEFERRABLE',
      [...accepted, 'users_account_key'],
    ),
  ).rejects.toThrow('Test schema parity drift')
})

test('parity passes an EXCLUDE constraint and warns about it', async () => {
  const warnings = await bootstrap(
    repro +
      "; ALTER TABLE accounts ADD CONSTRAINT accounts_balance_excl EXCLUDE USING gist (int4range(balance, balance, '[]') WITH &&)",
    accepted,
  )
  expect(warnings.map(({ details }) => details?.constraint)).toEqual(['accounts_balance_excl'])
})

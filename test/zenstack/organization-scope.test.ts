import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { ZenStackClient } from '@zenstackhq/orm'
import type { SchemaDef } from '@zenstackhq/schema'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createBunSqliteDialect } from '../fixtures/sqlite'

// The scoped HOF is documented as a fenced TypeScript block in the skill reference.
// Extract it verbatim so this test exercises the exact code readers copy.
async function extractHof(): Promise<any> {
  const source = await Bun.file(
    'website/content/docs/guides/_skills/zenlev-multi-tenancy/references/rls-and-fallback.md',
  ).text()
  const blocks = [...source.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!)
  const block = blocks.find((b) => b.includes('export function withOrganizationScope'))
  if (!block) throw new Error('withOrganizationScope block not found in the reference file')
  // Write the fixture inside the repo so module resolution finds @zenstackhq/orm.
  const directory = join(process.cwd(), 'test', '.tmp-hof-fixture')
  await mkdir(directory, { recursive: true })
  const file = join(directory, 'organization-scope.fixture.ts')
  await Bun.write(file, block)
  return import(await import('node:url').then(({ pathToFileURL }) => pathToFileURL(file).href))
}

const schema = {
  provider: { type: 'sqlite' },
  plugins: {},
  models: {
    Todo: {
      name: 'Todo',
      attributes: [
        { name: '@@map', args: [{ name: 'name', value: { kind: 'literal', value: 'todos' } }] },
      ],
      fields: {
        id: { name: 'id', type: 'Int', id: true },
        title: { name: 'title', type: 'String' },
        organizationId: {
          name: 'organizationId',
          type: 'String',
          optional: true,
          attributes: [
            {
              name: '@map',
              args: [{ name: 'name', value: { kind: 'literal', value: 'organization_id' } }],
            },
          ],
        },
      },
      idFields: ['id'],
      uniqueFields: { id: { type: 'Int' } },
    },
    Account: {
      name: 'Account',
      attributes: [
        { name: '@@map', args: [{ name: 'name', value: { kind: 'literal', value: 'accounts' } }] },
      ],
      fields: {
        id: { name: 'id', type: 'Int', id: true },
        label: { name: 'label', type: 'String' },
      },
      idFields: ['id'],
      uniqueFields: { id: { type: 'Int' } },
    },
  },
} as const satisfies SchemaDef

function createFixture() {
  const database = new Database(':memory:')
  database.run(
    'CREATE TABLE todos (id INTEGER PRIMARY KEY, title TEXT NOT NULL, organization_id TEXT NOT NULL)',
  )
  database.run('CREATE TABLE accounts (id INTEGER PRIMARY KEY, label TEXT NOT NULL)')
  const client = new ZenStackClient(schema, { dialect: createBunSqliteDialect(database) })
  return { database, client }
}

async function expectThrow(promise: Promise<unknown> | PromiseLike<unknown>, pattern: string) {
  try {
    await promise
  } catch (error) {
    expect(String(error)).toContain(pattern)
    return
  }
  throw new Error('Expected the call to throw with: ' + pattern)
}

describe('withOrganizationScope scoped HOF', () => {
  let fixture: ReturnType<typeof createFixture>
  let Hof: any

  beforeEach(async () => {
    fixture = createFixture()
    Hof = await extractHof()
  })

  afterEach(async () => {
    await fixture.client.$disconnect()
    await rm(join(process.cwd(), 'test', '.tmp-hof-fixture'), { recursive: true, force: true })
  })

  test('forces organizationId onto create and createMany, and the tenant filter onto bulk mutations', async () => {
    const scoped = fixture.client.$use(Hof.withOrganizationScope('org-a', ['Todo']))

    const created = await scoped.todo.create({ data: { id: 1, title: 'one' } })
    expect(created.organizationId).toBe('org-a')

    await scoped.todo.createMany({
      data: [
        { id: 2, title: 'two' },
        { id: 3, title: 'three' },
      ],
    })
    expect(
      fixture.database
        .query('SELECT COUNT(*) AS count FROM todos WHERE organization_id = ?')
        .get('org-a'),
    ).toEqual({ count: 3 })

    await scoped.todo.updateMany({ where: { title: 'two' }, data: { title: 'two-updated' } })
    expect(fixture.database.query('SELECT title FROM todos WHERE id = 2').get()).toEqual({
      title: 'two-updated',
    })
  })

  test('rejects a tenant change and a nested tenant-bearing write on create', async () => {
    const scoped = fixture.client.$use(Hof.withOrganizationScope('org-a', ['Todo']))

    await expectThrow(
      scoped.todo.create({ data: { id: 1, title: 'one', organizationId: 'org-b' } }),
      'refusing to change organizationId',
    )

    await expectThrow(
      scoped.todo.create({
        data: {
          id: 1,
          title: 'one',
          todo: { connectOrCreate: { where: { id: 1 }, create: { title: 'child' } } },
        },
      }),
      'nested tenant-bearing write',
    )
  })

  test('rejects unique-keyed operations instead of silently passing them through', async () => {
    const scoped = fixture.client.$use(Hof.withOrganizationScope('org-a', ['Todo']))

    await expectThrow(scoped.todo.findUnique({ where: { id: 1 } }), 'findUnique is not supported')
    await expectThrow(
      scoped.todo.update({ where: { id: 1 }, data: { title: 'x' } }),
      'update is not supported',
    )
    await expectThrow(scoped.todo.delete({ where: { id: 1 } }), 'delete is not supported')
  })

  test('rejects a tenant change in bulk update data', async () => {
    const scoped = fixture.client.$use(Hof.withOrganizationScope('org-a', ['Todo']))
    await scoped.todo.create({ data: { id: 1, title: 'one' } })

    await expectThrow(
      scoped.todo.updateMany({ where: { title: 'one' }, data: { organizationId: 'org-b' } }),
      'refusing to change organizationId',
    )
  })

  test('rejects a missing organization scope', () => {
    expect(() => Hof.withOrganizationScope(undefined, ['Todo'])).toThrow('organizationId')
    expect(() => Hof.withOrganizationScope('', ['Todo'])).toThrow('organizationId')
  })

  test('rejects updateManyAndReturn tenant changes', async () => {
    const scoped = fixture.client.$use(Hof.withOrganizationScope('org-a', ['Todo']))
    await scoped.todo.create({ data: { id: 1, title: 'one' } })

    await expectThrow(
      scoped.todo.updateManyAndReturn({
        where: { title: 'one' },
        data: { organizationId: 'org-b' },
      }),
      'refusing to change organizationId',
    )
  })

  test('rejects relation includes and selects on unscoped models', async () => {
    // The test schema has no relation, so the include/select is cast — the HOF must
    // still reject the query before the ORM sees it.
    const scoped = fixture.client.$use(Hof.withOrganizationScope('org-a', ['Todo']))
    await expectThrow(
      scoped.account.findMany({ include: { todos: true } } as never),
      'relation includes',
    )
    await expectThrow(
      scoped.account.findMany({ select: { todos: true } } as never),
      'relation includes',
    )
  })

  test('leaves non-tenant models untouched', async () => {
    const scoped = fixture.client.$use(Hof.withOrganizationScope('org-a', ['Todo']))
    const created = await scoped.account.create({ data: { id: 1, label: 'plain' } })
    expect(created.label).toBe('plain')
  })
})

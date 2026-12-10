import { ZenStackClient } from '@zenstackhq/orm'
import type { Dialect } from 'kysely'
import { schema } from '../generated/schema'

export function createOwnedApplicationClient({
  schema: clientSchema,
  dialect,
}: {
  readonly schema: typeof schema
  readonly dialect: Dialect
  readonly purpose: 'bootstrap' | 'test'
}) {
  const client = new ZenStackClient(clientSchema, { dialect })
  return { client, dispose: () => client.$disconnect() }
}

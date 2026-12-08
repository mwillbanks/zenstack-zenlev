import { sql, type Kysely } from 'kysely'
import type { Dialect } from '../types'
import { defaultRegistryName } from './definition'
import type {
  DynamicDefinition,
  DynamicModelKey,
  DynamicModelPlan,
  DynamicModelsConfig,
  DynamicRetention,
} from './types'
import type { DesiredDynamicModel } from './publication'
import type { DynamicStep } from './ddl'

export interface DynamicState {
  readonly version: 1
  readonly databaseId: string
  readonly revision: number
  readonly definitions: readonly DynamicDefinition[]
  readonly archives: readonly string[]
  readonly saved?: readonly DesiredDynamicModel[]
  readonly lastMigrationId?: string
  readonly fence?: string
}

export interface StoredDynamicPlan {
  readonly plan: DynamicModelPlan
  readonly key: DynamicModelKey
  readonly databaseId: string
  readonly createdAt: string
  readonly dependencies: readonly string[]
  readonly definitions: readonly DynamicDefinition[]
  readonly archives: readonly string[]
  readonly steps: readonly DynamicStep[]
  readonly schemaHash: string
  readonly publicationId?: string
  readonly repair?: true
  readonly retention?: DynamicRetention
  readonly previous?: DynamicDefinition
  readonly next?: DynamicDefinition
}

export interface DynamicJournal {
  readonly next: number
  readonly started?: true
}

const control = 'control'
const planKey = (id: string) => 'plan:' + id
const journalKey = (id: string) => 'journal:' + id

export function createRegistry(config: DynamicModelsConfig, dialect: Dialect) {
  const table = config.tableName ?? defaultRegistryName
  const exists = async (db: Kysely<any>) => {
    if (dialect === 'postgresql') {
      const result = await sql`SELECT 1 FROM pg_catalog.pg_class AS rel
        JOIN pg_catalog.pg_namespace AS ns ON ns.oid = rel.relnamespace
        WHERE ns.nspname = pg_catalog.current_schema() AND rel.relname = ${table}`.execute(db)
      return result.rows.length > 0
    }
    return (await db.introspection.getTables()).some((item) => item.name === table)
  }
  const insert = (db: Kysely<any>, id: string, value: unknown) =>
    db
      .insertInto(table)
      .values({ id, payload: JSON.stringify(value) })
      .executeTakeFirst()
  const read = async <T>(db: Kysely<any>, id: string, lock?: 'share' | 'update') => {
    const query = db.selectFrom(table).select('payload').where('id', '=', id)
    const locked =
      dialect === 'sqlite' || lock === undefined
        ? query
        : lock === 'share'
          ? query.forShare()
          : query.forUpdate()
    const row = await locked.executeTakeFirst()
    return row ? (JSON.parse(row.payload as string) as T) : undefined
  }
  const write = async (db: Kysely<any>, id: string, value: unknown) => {
    const result = await db
      .updateTable(table)
      .set({ payload: JSON.stringify(value) })
      .where('id', '=', id)
      .executeTakeFirst()
    if (result.numUpdatedRows !== 1n) throw new Error('Dynamic registry entry disappeared: ' + id)
  }
  const state = async (db: Kysely<any>, lock?: 'share' | 'update') => {
    if (dialect === 'postgresql' && lock) {
      // Use the resolved relation so different operator and data-role search paths lock the same registry.
      const id = sql`pg_catalog.hashtextextended('zenlev:dynamic:' || pg_catalog.to_regclass(pg_catalog.quote_ident(${table}))::oid::text, 0)`
      if (lock === 'share')
        await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(${id})`.execute(db)
      else await sql`SELECT pg_catalog.pg_advisory_xact_lock(${id})`.execute(db)
    }
    const value = await read<DynamicState>(db, control, dialect === 'postgresql' ? undefined : lock)
    if (value?.version !== 1 || !value.databaseId || !Array.isArray(value.definitions)) {
      throw new Error('Dynamic model registry is not initialized or has an unsupported version')
    }
    return value
  }
  const plans = async (db: Kysely<any>): Promise<StoredDynamicPlan[]> => {
    const rows = await db
      .selectFrom(table)
      .select('payload')
      .where('id', 'like', 'plan:%')
      .orderBy('id')
      .execute()
    return rows.map(({ payload }) => JSON.parse(payload as string) as StoredDynamicPlan)
  }
  return {
    table,
    exists,
    async namespace(db: Kysely<any>) {
      if (dialect !== 'postgresql') return undefined
      const result = await sql<{
        name: string | null
      }>`SELECT pg_catalog.current_schema() AS name`.execute(db)
      return result.rows[0]?.name ?? undefined
    },
    async init(db: Kysely<any>, databaseId: string) {
      if (!(await exists(db))) {
        await db.schema
          .createTable(table)
          .addColumn('id', 'varchar(64)', (column) => column.primaryKey())
          .addColumn('payload', dialect === 'mysql' ? sql`longtext` : 'text', (column) =>
            column.notNull(),
          )
          .execute()
        await insert(db, control, {
          version: 1,
          databaseId,
          revision: 0,
          definitions: [],
          archives: [],
        })
      }
      await state(db)
    },
    state,
    writeState: (db: Kysely<any>, value: DynamicState) => write(db, control, value),
    plans,
    addPlan: (db: Kysely<any>, value: StoredDynamicPlan) =>
      insert(db, planKey(value.plan.id), value),
    plan: (db: Kysely<any>, id: string) => read<StoredDynamicPlan>(db, planKey(id)),
    async journal(db: Kysely<any>, id: string) {
      return await read<DynamicJournal>(db, journalKey(id))
    },
    async writeJournal(db: Kysely<any>, id: string, value: DynamicJournal) {
      if (await read<DynamicJournal>(db, journalKey(id))) await write(db, journalKey(id), value)
      else await insert(db, journalKey(id), value)
    },
  }
}

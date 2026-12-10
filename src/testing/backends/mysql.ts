import { sql } from 'kysely'
import { openNative, type NativeBackend, type ProvisionedDatabase } from './native'

export interface ProvisionedMysql extends ProvisionedDatabase {
  readonly databaseName: string
}

/** Check the selected database without inspecting or resetting sibling databases. */
export function openMysql(provision: () => Promise<ProvisionedMysql>): Promise<NativeBackend> {
  return openNative(provision, async (db, target) => {
    if (!target.databaseName?.trim()) throw new TypeError('MySQL test databaseName is required')
    const { rows: selected } = await sql<{ name: string | null }>`
      SELECT DATABASE() AS name
    `.execute(db)
    if (selected[0]?.name !== target.databaseName)
      throw new Error('MySQL test target does not select the declared database')
    const { rows } = await sql<{ identity: string }>`
      SELECT identity FROM (
        SELECT CONCAT('table ', TABLE_NAME) AS identity FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ${target.databaseName}
        UNION ALL
        SELECT CONCAT('routine ', ROUTINE_NAME) FROM information_schema.ROUTINES
        WHERE ROUTINE_SCHEMA = ${target.databaseName}
        UNION ALL
        SELECT CONCAT('trigger ', TRIGGER_NAME) FROM information_schema.TRIGGERS
        WHERE TRIGGER_SCHEMA = ${target.databaseName}
        UNION ALL
        SELECT CONCAT('event ', EVENT_NAME) FROM information_schema.EVENTS
        WHERE EVENT_SCHEMA = ${target.databaseName}
      ) objects LIMIT 1
    `.execute(db)
    if (rows.length) throw new Error('MySQL test target is not empty: ' + rows[0]!.identity)
  })
}

import { randomUUID } from 'node:crypto'
import { Kysely, MysqlDialect, PostgresDialect, sql } from 'kysely'
import { createPool } from 'mysql2'
import { Pool } from 'pg'
import type { ProvisionedMysql } from '../../src/testing/backends/mysql'

export type NativeKind = 'postgresql' | 'mysql'

export interface NativeTargetRecord {
  readonly name: string
  released: boolean
  dropped: boolean
  releaseCount: number
  disposeCount: number
  release(): Promise<void>
  disposeTarget(): Promise<void>
}

export interface NativeProvisioner {
  readonly admin: Kysely<unknown>
  readonly targets: NativeTargetRecord[]
  provision(): Promise<ProvisionedMysql & { databaseName: string }>
  close(): Promise<void>
}

function endPool(kind: NativeKind, pool: Pool | ReturnType<typeof createPool>): Promise<void> {
  if (kind === 'postgresql') return (pool as Pool).end()
  return new Promise<void>((resolve, reject) => {
    ;(pool as ReturnType<typeof createPool>).end((error) => (error ? reject(error) : resolve()))
  })
}

/**
 * Shared PostgreSQL/MySQL provisioning for integration suites. Each call
 * creates a fresh database; `close()` releases pools, drops undropped
 * databases, and destroys the admin connection even when a step fails.
 */
export function createNativeProvisioner(
  kind: NativeKind,
  input: string,
  options: {
    readonly prefix?: string
    readonly postgresOptions?: string
  } = {},
): NativeProvisioner {
  const prefix = options.prefix ?? 'zenlev_native_'
  const admin = new Kysely<unknown>({
    dialect:
      kind === 'postgresql'
        ? new PostgresDialect({ pool: new Pool({ connectionString: input }) })
        : new MysqlDialect({ pool: createPool({ uri: input }) }),
  })
  const targets: NativeTargetRecord[] = []
  let closing: Promise<void> | undefined

  async function provision(): Promise<ProvisionedMysql & { databaseName: string }> {
    const name = prefix + randomUUID().replaceAll('-', '')
    await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin)
    try {
      const url = new URL(input)
      url.pathname = '/' + name
      const pool =
        kind === 'postgresql'
          ? new Pool({ connectionString: url.href, options: options.postgresOptions })
          : createPool({ uri: url.href })
      const dialect =
        kind === 'postgresql'
          ? new PostgresDialect({ pool: pool as Pool })
          : new MysqlDialect({ pool: pool as ReturnType<typeof createPool> })
      let releasePromise: Promise<void> | undefined
      const record: NativeTargetRecord = {
        name,
        released: false,
        dropped: false,
        releaseCount: 0,
        disposeCount: 0,
        release() {
          // Idempotent: concurrent and repeated calls share one pool end.
          releasePromise ??= (async () => {
            record.released = true
            record.releaseCount += 1
            await endPool(kind, pool)
          })()
          return releasePromise
        },
        async disposeTarget() {
          if (record.dropped) return
          record.disposeCount += 1
          await sql`DROP DATABASE ${sql.id(name)}`.execute(admin)
          record.dropped = true
        },
      }
      targets.push(record)
      return {
        dialect,
        databaseName: name,
        release: record.release,
        disposeTarget: record.disposeTarget,
      }
    } catch (error) {
      // The database exists but no target was handed out; drop it now.
      await Promise.allSettled([sql`DROP DATABASE ${sql.id(name)}`.execute(admin)])
      throw error
    }
  }

  function close(): Promise<void> {
    return (closing ??= (async () => {
      // Sequential: disposeTarget queries through the admin pool, so destroying
      // that pool concurrently can strand the DROP (and vice versa). Each step
      // still runs when an earlier one fails; the first failure is rethrown.
      const failures: unknown[] = []
      for (const target of targets) {
        try {
          await target.release()
        } catch (error) {
          failures.push(error)
        }
        if (!target.dropped) {
          try {
            await target.disposeTarget()
          } catch (error) {
            failures.push(error)
          }
        }
      }
      try {
        await admin.destroy()
      } catch (error) {
        failures.push(error)
      }
      if (failures.length) throw failures[0]
    })())
  }

  return { admin, targets, provision, close }
}

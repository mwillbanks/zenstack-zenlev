import { Kysely, type DatabaseConnection, type Dialect, type Driver } from 'kysely'
import { TestBackendSetupError } from './errors'

export interface ProvisionedDatabase {
  readonly dialect: Dialect
  release(): Promise<void>
  disposeTarget(): Promise<void>
}

export interface NativeBackend {
  readonly dialect: Dialect
  close(): Promise<void>
}

/** Logical clients share a driver but do not own its pool or disposable target. */
export function borrowTestDialect<T extends Dialect>(dialect: T, label: string) {
  const driver = dialect.createDriver()
  let initialized: Promise<void> | undefined
  let closing = false
  let leases = 0
  let idle: (() => void) | undefined
  let draining: Promise<void> | undefined
  const outstanding = new Map<DatabaseConnection, number>()

  function released() {
    leases -= 1
    if (leases === 0) idle?.()
  }

  const borrowed = new Proxy(driver, {
    get(target, key) {
      if (key === 'init')
        return (...args: Parameters<Driver['init']>) => (initialized ??= target.init(...args))
      if (key === 'destroy') return async () => {}
      if (key === 'acquireConnection') {
        return async (...args: Parameters<Driver['acquireConnection']>) => {
          if (closing) throw new Error(label + ' test backend is closing')
          leases += 1
          try {
            const connection = await target.acquireConnection(...args)
            outstanding.set(connection, (outstanding.get(connection) ?? 0) + 1)
            return connection
          } catch (error) {
            released()
            throw error
          }
        }
      }
      if (key === 'releaseConnection') {
        return async (connection: DatabaseConnection) => {
          const count = outstanding.get(connection)
          if (!count) return
          if (count > 1) {
            outstanding.set(connection, count - 1)
            released()
            return
          }
          outstanding.delete(connection)
          try {
            await target.releaseConnection(connection)
          } finally {
            released()
          }
        }
      }
      const member = Reflect.get(target, key, target) as unknown
      return typeof member === 'function' ? member.bind(target) : member
    },
  }) as Driver
  return {
    dialect: new Proxy(dialect, {
      get(target, key) {
        if (key === 'createDriver') return () => borrowed
        const member = Reflect.get(target, key, target) as unknown
        return typeof member === 'function' ? member.bind(target) : member
      },
    }),
    drain() {
      return (draining ??= (async () => {
        closing = true
        if (leases > 0)
          await new Promise<void>((resolve) => {
            idle = resolve
          })
      })())
    },
  }
}

/** Reject unknown targets without granting permission to destroy them. */
export async function openNative<T extends ProvisionedDatabase>(
  provision: () => Promise<T>,
  inspect: (db: Kysely<unknown>, target: T) => Promise<void>,
): Promise<NativeBackend> {
  const target = await provision()
  let borrowed: ReturnType<typeof borrowTestDialect> | undefined
  let db: Kysely<unknown> | undefined
  try {
    borrowed = borrowTestDialect(target.dialect, 'Native')
    db = new Kysely<unknown>({ dialect: borrowed.dialect })
    await inspect(db, target)
  } catch (error) {
    const cleanupErrors: unknown[] = []
    try {
      try {
        await borrowed?.drain()
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
      try {
        await target.release()
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
    } finally {
      try {
        await db?.destroy()
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
    }
    if (cleanupErrors.length)
      throw new TestBackendSetupError(
        error,
        cleanupErrors[0],
        'Native test preflight and cleanup failed',
        cleanupErrors,
      )
    throw error
  }
  const accepted = borrowed
  let closed: Promise<void> | undefined
  return {
    dialect: accepted.dialect,
    close() {
      return (closed ??= (async () => {
        await accepted.drain()
        const errors: unknown[] = []
        try {
          await target.release()
        } catch (error) {
          errors.push(error)
        }
        try {
          await target.disposeTarget()
        } catch (error) {
          errors.push(error)
        }
        if (errors.length === 1) throw errors[0]
        if (errors.length) throw new AggregateError(errors, 'Native test cleanup failed')
      })())
    },
  }
}

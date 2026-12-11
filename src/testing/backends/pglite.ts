import { PostgresDialect } from 'kysely'
import { TestBackendSetupError } from './errors'

export interface PGliteBackendOptions {
  readonly extensions?: Readonly<Record<string, object | URL>>
  readonly snapshot?: Blob
}

/**
 * One physical instance with serialized connection leases and caller-owned lifetime.
 * Inside a transaction, use only its scoped client. A root-client query waits for
 * the transaction's lease and deadlocks if the transaction awaits that query.
 */
export async function openPGlite(options: PGliteBackendOptions = {}): Promise<{
  readonly dialect: PostgresDialect
  close(): Promise<void>
  snapshot(): Promise<Blob>
}> {
  const { PGlite } = await import('@electric-sql/pglite')
  const database = new PGlite({
    ...(options.extensions === undefined ? {} : { extensions: options.extensions as never }),
    ...(options.snapshot === undefined ? {} : { loadDataDir: options.snapshot }),
  })
  try {
    await database.waitReady
  } catch (error) {
    try {
      await database.close()
    } catch (cleanupError) {
      if (cleanupError === error) {
        const incomplete = new Error('PGlite cleanup could not run before readiness', {
          cause: error,
        })
        throw new TestBackendSetupError(
          error,
          incomplete,
          'PGlite initialization failed; cleanup could not run before readiness',
          [incomplete],
        )
      }
      throw new TestBackendSetupError(
        error,
        cleanupError,
        'PGlite initialization and cleanup failed',
      )
    }
    throw new Error('PGlite backend initialization failed', { cause: error })
  }

  let closing = false
  let closed: Promise<void> | undefined
  let pending = Promise.resolve()

  async function acquire(): Promise<() => void> {
    if (closing) throw new Error('PGlite backend is closing')
    const previous = pending
    let release!: () => void
    pending = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    if (closing) {
      release()
      throw new Error('PGlite backend is closing')
    }
    return release
  }

  // PGlite serializes JS arrays without PG array-literal formatting when the inferred
  // parameter type is text (untyped/$1::text yields "a,b"); cast to an array type
  // (e.g. $1::text[]) only when SQL-array semantics are required. A JS array may
  // instead be a single JSON value (bind with ::jsonb); the pass-through below
  // preserves jsonb/jsonb[]/text[] handling.
  function parameter(value: unknown): unknown {
    if (value === null || typeof value !== 'object') return value
    const prototype: unknown = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null ? JSON.stringify(value) : value
  }

  const dialect = new PostgresDialect({
    pool: {
      async connect() {
        const unlock = await acquire()
        let released = false
        return {
          async query(statement: string, parameters: readonly unknown[] = []) {
            if (released) throw new Error('PGlite connection lease was released')
            // Simple execution accepts migration batches; bound execution never interpolates data.
            const result = parameters.length
              ? await database.query(statement, parameters.map(parameter))
              : (await database.exec(statement)).at(-1)
            return {
              rows: result?.rows ?? [],
              command: result?.command ?? '',
              rowCount: result?.rowCount ?? result?.affectedRows ?? result?.rows.length ?? 0,
            }
          },
          release() {
            if (released) return
            released = true
            unlock()
          },
        }
      },
      // Logical clients borrow the backend. Only close below owns the WASM instance.
      async end() {},
    } as never,
  })

  return {
    dialect,
    close() {
      closing = true
      return (closed ??= pending.finally(() => database.close()))
    },
    async snapshot() {
      const release = await acquire()
      try {
        return await database.dumpDataDir('none')
      } finally {
        release()
      }
    },
  }
}

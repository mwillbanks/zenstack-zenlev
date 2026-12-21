import { PostgresDialect } from 'kysely'
import { missingDependency } from '../../optional'
import { isSameRejection, TestBackendSetupError } from './errors'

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
  const { PGlite } = await import('@electric-sql/pglite').catch(
    missingDependency('@electric-sql/pglite', 'The PGlite test backend'),
  )
  const hookErrors: unknown[] = []
  const trackedDisposers: Array<() => Promise<void>> = []
  function wrapExtensions(
    extensions: PGliteBackendOptions['extensions'],
  ): PGliteBackendOptions['extensions'] {
    if (extensions === undefined) return undefined
    const wrapped: Record<string, object | URL> = {}
    for (const [name, extension] of Object.entries(extensions)) {
      const setup = (extension as { setup?: unknown } | null)?.setup
      if (
        typeof extension === 'string' ||
        extension instanceof URL ||
        typeof setup !== 'function'
      ) {
        wrapped[name] = extension
        continue
      }
      const originalSetup = setup as (
        ...args: unknown[]
      ) => Promise<{ close?: unknown; [key: string]: unknown } | undefined>
      wrapped[name] = {
        ...(extension as object),
        setup: async (...args: unknown[]) => {
          const result = await originalSetup(...args)
          if (!result || typeof result.close !== 'function') return result
          const originalClose = result.close as () => Promise<void>
          let inFlight: Promise<void> | undefined
          const disposer = () => {
            inFlight ??= (async () => {
              try {
                await originalClose()
              } catch (hookError) {
                hookErrors.push(hookError)
              }
            })()
            return inFlight
          }
          trackedDisposers.push(disposer)
          result.close = disposer
          return result
        },
      }
    }
    return wrapped
  }
  const database = new PGlite({
    ...(options.extensions === undefined
      ? {}
      : { extensions: wrapExtensions(options.extensions) as never }),
    ...(options.snapshot === undefined ? {} : { loadDataDir: options.snapshot }),
  })
  try {
    await database.waitReady
  } catch (error) {
    // A pre-ready database.close() rejects without running extension hooks,
    // so run tracked disposers (each isolated, at most once) first.
    for (const disposer of trackedDisposers) await disposer()
    const preReadyHookErrors = hookErrors.splice(0)
    try {
      await database.close()
    } catch (cleanupError) {
      if (isSameRejection(cleanupError, error)) {
        const incomplete = new Error('PGlite cleanup could not run before readiness', {
          cause: error,
        })
        throw new TestBackendSetupError(
          error,
          incomplete,
          'PGlite initialization failed; cleanup could not run before readiness',
          [...preReadyHookErrors, incomplete],
        )
      }
      throw new TestBackendSetupError(
        error,
        cleanupError,
        'PGlite initialization and cleanup failed',
        [...preReadyHookErrors, cleanupError],
      )
    }
    if (preReadyHookErrors.length)
      throw new TestBackendSetupError(
        error,
        preReadyHookErrors[0],
        'PGlite initialization and cleanup failed',
        preReadyHookErrors,
      )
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
    return prototype === Object.prototype || prototype === null
      ? JSON.stringify(value, (_key, entry: unknown) =>
          typeof entry === 'bigint' ? entry.toString() : entry,
        )
      : value
  }

  async function runQuery(statement: string, parameters: readonly unknown[] = []) {
    // Simple execution accepts migration batches; bound execution never interpolates data.
    const result = parameters.length
      ? await database.query(statement, parameters.map(parameter))
      : (await database.exec(statement)).at(-1)
    return {
      rows: result?.rows ?? [],
      command: result?.command ?? '',
      rowCount: result?.rowCount ?? result?.affectedRows ?? result?.rows.length ?? 0,
    }
  }

  // Kysely's 'cancel query' abort strategy runs pg_cancel_backend on a control
  // client instead of acquiring a pooled connection; acquiring would wait for
  // the aborted query's lease, which releases only after the abort handler
  // settles (deadlock). The control client only ever receives that cancel
  // statement and Kysely discards its result, so return a canned result rather
  // than executing it: on the single PGlite instance it would cancel the
  // backend's own query.
  class ControlClient {
    async connect() {
      return this
    }
    async query() {
      return { rows: [], command: 'SELECT', rowCount: 1 }
    }
    end() {}
  }

  const dialect = new PostgresDialect({
    controlClient: ControlClient as never,
    pool: {
      // Kysely spreads pool options when constructing a control client;
      // it must be an object ('password' in poolOptions).
      options: {},
      async connect() {
        const unlock = await acquire()
        let released = false
        return {
          async query(statement: string, parameters: readonly unknown[] = []) {
            if (released) throw new Error('PGlite connection lease was released')
            return runQuery(statement, parameters)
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
      return (closed ??= (async () => {
        await pending
        let physicalError: unknown
        let hasPhysicalError = false
        try {
          await database.close()
        } catch (error) {
          hasPhysicalError = true
          physicalError = error
        }
        const errors: unknown[] = [...hookErrors]
        if (hasPhysicalError) errors.push(physicalError)
        if (errors.length === 1) throw errors[0]
        if (errors.length) throw new AggregateError(errors, 'PGlite cleanup failed')
      })())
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

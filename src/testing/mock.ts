import type {
  AllCrudOperations,
  ClientContract,
  CrudArgsType,
  CrudReturnType,
  ModelOperations,
  SelectSubset,
} from '@zenstackhq/orm'
import { AllCrudOperations as operations } from '@zenstackhq/orm/constants'
import type { GetModels, SchemaDef } from '@zenstackhq/schema'
import type { ZenStackTransactionClient } from '../database'

type Delegate<S extends SchemaDef> = Uncapitalize<GetModels<S>>
type Model<S extends SchemaDef, D extends Delegate<S>> = {
  [M in GetModels<S>]: Uncapitalize<M> extends D ? M : never
}[GetModels<S>]
type Operation<S extends SchemaDef, D extends Delegate<S>> = Extract<
  keyof ModelOperations<S, Model<S, D>>,
  AllCrudOperations
> &
  string
type Args<S extends SchemaDef, D extends Delegate<S>, O extends Operation<S, D>> = CrudArgsType<
  S,
  Model<S, D>,
  O
>
type CallArgs<
  S extends SchemaDef,
  D extends Delegate<S>,
  O extends Operation<S, D>,
> = ModelOperations<S, Model<S, D>>[O] extends (...args: infer P) => unknown ? P[0] : never
type Result<
  S extends SchemaDef,
  D extends Delegate<S>,
  O extends Operation<S, D>,
  A,
> = CrudReturnType<S, Model<S, D>, O, A>

type Exact<Value, Expected> = Value extends Expected
  ? Value extends readonly unknown[]
    ? Expected extends readonly (infer Item)[]
      ? { [K in keyof Value]: Exact<Value[K], Item> }
      : never
    : Value extends object
      ? Expected extends object
        ? Value & {
            [K in keyof Value]: K extends keyof Expected ? Exact<Value[K], Expected[K]> : never
          }
        : never
      : Value
  : never

export interface MockCall<A> {
  readonly args: A | undefined
}

export interface MockResponse<A, R> {
  returns<const V extends R>(value: V & Exact<V, R>): void
  rejects(error: unknown): void
  calls(handler: (args: A) => R | Promise<R>): void
}

export interface MockOperation<
  S extends SchemaDef,
  D extends Delegate<S>,
  O extends Operation<S, D>,
> extends MockResponse<CallArgs<S, D, O>, Result<S, D, O, {}>> {
  /** Arguments are a type witness, not a runtime matcher or a projection. */
  forArgs<const A extends Args<S, D, O>>(
    args: SelectSubset<A, Args<S, D, O>>,
  ): MockResponse<CallArgs<S, D, O>, Result<S, D, O, A>>
}

export interface ZenStackMock<S extends SchemaDef> {
  readonly client: ClientContract<S>
  when<D extends Delegate<S>, O extends Operation<S, D>>(
    delegate: D,
    operation: O,
  ): MockOperation<S, D, O>
  calls<D extends Delegate<S>, O extends Operation<S, D>>(
    delegate: D,
    operation: O,
  ): readonly MockCall<Args<S, D, O>>[]
  /** Clear responses, calls, and the explicit transaction stub. */
  reset(): void
  /** Enable only callback transactions. This stub provides no atomicity. */
  enableTransaction(): void
}

type Script = (args: unknown) => unknown
interface OperationState {
  readonly calls: MockCall<unknown>[]
  script?: Script
}

/** Script operations without interpreting filters, policies, constraints, or SQL. */
export function createZenStackMock<const S extends SchemaDef>(options: {
  schema: S
}): ZenStackMock<S> {
  const delegates = new Map(
    Object.keys(options.schema.models).map((model) => [
      model.charAt(0).toLowerCase() + model.slice(1),
      model,
    ]),
  )
  const states = new Map<string, OperationState>()
  const delegateProxies = new Map<string, object>()
  const supported = new Set<string>(operations)
  let transactions = false

  function state(delegate: string, operation: string): OperationState {
    if (!delegates.has(delegate)) throw new Error('Unknown mock delegate: ' + delegate)
    if (!supported.has(operation)) {
      throw new Error('Unsupported mock operation: ' + delegate + '.' + operation)
    }
    const key = delegate + '.' + operation
    let result = states.get(key)
    if (!result) {
      result = { calls: [] }
      states.set(key, result)
    }
    return result
  }

  function response(target: () => OperationState): MockResponse<unknown, unknown> {
    return {
      returns(value) {
        target().script = () => value
      },
      rejects(error) {
        target().script = () => {
          throw error
        }
      },
      calls(handler) {
        target().script = handler
      },
    }
  }

  // Members probed by JS/tooling (thenables, JSON, inspection) read as absent
  // instead of throwing; unsupported $-members stay strict (see tests).
  const probeMembers = new Set(['toJSON', 'catch', 'finally', 'inspect'])
  const operationNames = [...operations] as string[]

  function delegateProxy(delegate: string): object {
    let proxy = delegateProxies.get(delegate)
    if (proxy) return proxy
    const operationFns = new Map<string, (args: unknown) => Promise<unknown>>()
    function operationFn(operation: string): (args: unknown) => Promise<unknown> {
      let fn = operationFns.get(operation)
      if (!fn) {
        fn = async (args: unknown) => {
          const target = state(delegate, operation)
          target.calls.push({ args })
          if (!target.script) {
            throw new Error('Unconfigured mock operation: ' + delegate + '.' + operation)
          }
          return target.script(args)
        }
        operationFns.set(operation, fn)
      }
      return fn
    }
    proxy = new Proxy(Object.create(null) as object, {
      get(_target, operation) {
        if (typeof operation !== 'string' || operation === 'then' || probeMembers.has(operation))
          return undefined
        return operationFn(operation)
      },
      has(_target, operation) {
        return typeof operation === 'string' && supported.has(operation)
      },
      ownKeys() {
        return [...operationNames]
      },
      getOwnPropertyDescriptor(_target, operation) {
        if (typeof operation !== 'string' || !supported.has(operation)) return undefined
        return {
          value: operationFn(operation),
          writable: true,
          enumerable: true,
          configurable: true,
        }
      },
    })
    delegateProxies.set(delegate, proxy)
    return proxy
  }

  function clientProxy(transaction: boolean): ClientContract<S> {
    const transactionFn = async (run: unknown) => {
      if (!transactions || transaction) {
        throw new Error('Mock callback transaction is not enabled')
      }
      if (typeof run !== 'function') {
        throw new TypeError('Mock transactions require a callback')
      }
      return run(clientProxy(true) as ZenStackTransactionClient<ClientContract<S>>)
    }
    function clientMember(member: string): unknown {
      if (member === '$schema') return options.schema
      if (delegates.has(member)) return delegateProxy(member)
      if (member === 'then' || probeMembers.has(member)) return undefined
      if (member === '$transaction') return transactionFn
      throw new Error('Unsupported mock client member: ' + member)
    }
    return new Proxy(Object.create(null) as object, {
      get(_target, member) {
        if (typeof member !== 'string') return undefined
        return clientMember(member)
      },
      has(_target, member) {
        return (
          typeof member === 'string' &&
          (member === '$schema' || member === '$transaction' || delegates.has(member))
        )
      },
      ownKeys() {
        return ['$schema', '$transaction', ...delegates.keys()]
      },
      getOwnPropertyDescriptor(_target, member) {
        if (typeof member !== 'string') return undefined
        if (member !== '$schema' && member !== '$transaction' && !delegates.has(member))
          return undefined
        return {
          value: clientMember(member),
          writable: true,
          enumerable: true,
          configurable: true,
        }
      },
    }) as ClientContract<S>
  }

  return {
    client: clientProxy(false),
    when(delegate, operation) {
      state(delegate, operation)
      const target = () => state(delegate, operation)
      const result = {
        ...response(target),
        forArgs() {
          return response(target)
        },
      }
      return result as MockOperation<S, typeof delegate, typeof operation>
    },
    calls(delegate, operation) {
      return state(delegate, operation).calls.slice() as MockCall<
        Args<S, typeof delegate, typeof operation>
      >[]
    },
    reset() {
      states.clear()
      transactions = false
    },
    enableTransaction() {
      transactions = true
    },
  }
}

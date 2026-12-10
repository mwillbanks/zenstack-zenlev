/** Keep backend setup errors distinct from resource cleanup failures during suite shutdown. */
export class TestBackendSetupError extends AggregateError {
  readonly cleanupErrors: readonly unknown[]

  constructor(setupError: unknown, cleanupError: unknown, message: string) {
    super([setupError, cleanupError], message)
    this.cleanupErrors = [cleanupError]
  }
}

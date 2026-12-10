/** Keep backend setup errors distinct from resource cleanup failures during suite shutdown. */
export class TestBackendSetupError extends AggregateError {
  readonly cleanupErrors: readonly unknown[]

  constructor(
    setupError: unknown,
    cleanupError: unknown,
    message: string,
    cleanupErrors?: readonly unknown[],
  ) {
    super([setupError, ...(cleanupErrors ?? [cleanupError])], message)
    this.cleanupErrors = cleanupErrors ?? [cleanupError]
  }
}

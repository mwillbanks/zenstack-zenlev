/** Keep backend setup errors distinct from resource cleanup failures during suite shutdown. */
export class TestBackendSetupError extends AggregateError {
  readonly cleanupErrors: readonly unknown[]

  constructor(
    setupError: unknown,
    cleanupError: unknown,
    message: string,
    cleanupErrors?: readonly unknown[],
  ) {
    const normalized = (cleanupErrors ?? [cleanupError]).map((entry) =>
      entry === setupError
        ? new Error('Backend cleanup could not run after setup failure', { cause: setupError })
        : entry,
    )
    super([setupError, ...normalized], message)
    this.cleanupErrors = normalized
  }
}

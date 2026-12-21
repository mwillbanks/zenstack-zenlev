// Bun bundles a consumer that lacks an optional package only when `.catch()` is called directly on
// its `import()`. Pass these handlers there instead of wrapping the import.

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND'
}

export function missingDependency(name: string, purpose: string): (error: unknown) => never {
  return (error) => {
    if (!isMissing(error)) throw error
    throw new Error(purpose + ' requires the optional dependency ' + name + '. Install it first.', {
      cause: error,
    })
  }
}

export function undefinedIfMissing(error: unknown): undefined {
  if (!isMissing(error)) throw error
}

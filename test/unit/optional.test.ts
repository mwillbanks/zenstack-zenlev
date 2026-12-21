import { describe, expect, test } from 'bun:test'
import { missingDependency, undefinedIfMissing } from '../../src/optional'

const missing = Object.assign(new Error("Cannot find package 'example'"), {
  code: 'ERR_MODULE_NOT_FOUND',
})
const broken = new Error('Cannot load native binding')

describe('optional dependencies', () => {
  test('names the missing package and keeps the import failure as the cause', () => {
    let failure: unknown
    try {
      missingDependency('example', 'Migration lint')(missing)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      message: 'Migration lint requires the optional dependency example. Install it first.',
      cause: missing,
    })
  })

  test('skips a missing package when the caller has a fallback', () => {
    expect(undefinedIfMissing(missing)).toBeUndefined()
  })

  test('reports an installed package that fails to load as it is', () => {
    expect(() => missingDependency('example', 'Migration lint')(broken)).toThrow(broken)
    expect(() => undefinedIfMissing(broken)).toThrow(broken)
  })
})

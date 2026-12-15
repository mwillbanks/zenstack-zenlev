import { spyOn } from 'bun:test'
import * as manifest from '../../src/conventions/manifest'

// Catalog 1 is the first release. Simulate its predecessor only at the historical
// reader boundary, retaining real schema and baseline checks for every fixture.
export function simulatePriorCatalog() {
  const read = manifest.readHistoricalManifest
  const reader = spyOn(manifest, 'readHistoricalManifest').mockImplementation((input) => {
    if (
      typeof input === 'object' &&
      input &&
      'catalogVersion' in input &&
      input.catalogVersion === 0
    )
      return { ...read({ ...input, catalogVersion: 1 }), catalogVersion: 0 }
    return read(input)
  })
  return { [Symbol.dispose]: () => reader.mockRestore() }
}

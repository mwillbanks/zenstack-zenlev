import { describe, expect, test } from 'bun:test'
import { simulatePriorCatalog } from './historical'
import {
  baselineDigest,
  createManifest,
  getManifestPolicy,
  parseManifest,
} from '../../src/conventions/manifest'
import { previewUpgrade } from '../../src/conventions/upgrade'

describe('conventions manifest', () => {
  test('round-trips recommended and custom-only policies', () => {
    const recommended = createManifest()
    expect(recommended.presets).toEqual(['recommended'])
    const custom = createManifest({
      presets: [],
      manual: {
        review: {
          title: 'Review changes',
          rationale: 'Check authorship',
          review: 'Inspect diff',
          status: 'required',
        },
      },
    })
    for (const fixture of [recommended, custom]) {
      expect(parseManifest(JSON.parse(JSON.stringify(fixture)))).toEqual(fixture)
    }
    expect(getManifestPolicy(custom).rules).toEqual({})
    const standalone = createManifest({ clientMode: 'standalone' })
    expect(getManifestPolicy(standalone).rules['zenlev/queries/no-direct-kysely']).toBeUndefined()
  })

  test('rejects malformed policy at the affected path', () => {
    const manifest = createManifest()
    const cases: [unknown, string][] = [
      [{ ...manifest, schemaVersion: 2 }, '/schemaVersion'],
      [{ ...manifest, baseline: { ...manifest.baseline, digest: 'bad' } }, '/baseline/digest'],
      [{ ...manifest, presets: ['recommended', 'recommended'] }, '/presets'],
      [
        { ...manifest, rules: { 'zenlev/queries/no-raw': ['error', { unexpected: true }] } },
        '/rules/zenlev~1queries~1no-raw',
      ],
      [{ ...manifest, overrides: [{ origins: ['unknown'], rules: {} }] }, '/overrides/0/origins/0'],
    ]
    for (const [input, path] of cases) expect(() => parseManifest(input)).toThrow(path)
  })

  test('rejects stale baselines and incompatible choices without discarding them', () => {
    const manifest = createManifest()
    expect(() => parseManifest({ ...manifest, baseline: undefined })).toThrow('/baseline')
    const snapshot = { ...manifest.baseline, rules: {} }
    expect(() => parseManifest({ ...manifest, baseline: snapshot })).toThrow('/baseline/digest')
    expect(() =>
      parseManifest({ ...manifest, baseline: { ...snapshot, digest: baselineDigest(snapshot) } }),
    ).toThrow('/baseline: Baseline does not match')
    expect(() => createManifest({ presets: ['missing'] })).toThrow('/presets/0')
    expect(() =>
      createManifest({ clientMode: 'standalone', rules: { 'zenlev/zenstack/policies': 'warn' } }),
    ).toThrow('/rules/zenlev~1zenstack~1policies')
    expect(() =>
      createManifest({
        clientMode: 'standalone',
        rules: { 'zenlev/queries/no-direct-kysely': ['error', { mode: 'zenstack' }] },
      }),
    ).toThrow('/rules/zenlev~1queries~1no-direct-kysely/1/mode')
    expect(() =>
      createManifest({ dialects: ['sqlite'], rules: { 'zenlev/postgres/rls': 'warn' } }),
    ).toThrow('/rules/zenlev~1postgres~1rls')
    expect(() => createManifest({ rules: { 'zenlev/naming/join-table': 'warn' } })).toThrow(
      '/rules/zenlev~1naming~1join-table/1/joins',
    )
    expect(() =>
      createManifest({
        overrides: [
          {
            files: ['db/**/*.sql'],
            rules: { 'zenlev/naming/identifier': ['warn', { pattern: '[' }] },
          },
        ],
      }),
    ).toThrow('/overrides/0/rules/zenlev~1naming~1identifier/1/pattern')
    expect(() => createManifest({ overrides: [{ dialects: ['sqlite'], rules: {} }] })).toThrow(
      '/overrides/0/dialects',
    )
  })

  test('reports upgrade blockers for unmapped and incompatible explicit settings', () => {
    const current = createManifest({
      rules: { 'zenlev/keys/primary-name': ['warn', { separator: '-' }] },
      overrides: [{ files: ['db/**/*.sql'], rules: { 'zenlev/queries/no-raw': 'off' } }],
    })
    using _catalog = simulatePriorCatalog()
    const previous = { ...current, catalogVersion: current.catalogVersion - 1 }
    const priorBaseline = {
      ...previous.baseline,
      optionDefaults: {
        ...previous.baseline.optionDefaults,
        'zenlev/keys/primary-name': [{ separator: '_', template: 'old_id' }],
      },
    }
    const changed = previewUpgrade({
      ...previous,
      baseline: { ...priorBaseline, digest: baselineDigest(priorBaseline) },
    })
    expect(changed.changes[0]?.after?.effective).toEqual([
      'warn',
      { separator: '-', template: 'id' },
    ])
    expect(changed.manifest?.overrides).toEqual(current.overrides)
    const incompatible = previewUpgrade({
      ...previous,
      rules: { 'zenlev/keys/primary-name': ['warn', { separator: false }] },
    })
    expect(incompatible.manifest).toBeUndefined()
    expect(incompatible.blockers[0]?.path).toBe('/rules/zenlev~1keys~1primary-name/1/separator')
    const retired = 'zenlev/retired/example'
    const unmapped = previewUpgrade({
      ...previous,
      presets: ['legacy'],
      annotations: { [retired]: { rationale: 'Keep this decision.' } },
      overrides: [{ files: ['db/**/*.sql'], rules: { [retired]: 'off' } }],
    })
    expect(unmapped.blockers.map(({ path }) => path)).toEqual([
      '/presets/0',
      '/annotations/zenlev~1retired~1example',
      '/overrides/0/rules/zenlev~1retired~1example',
    ])
  })

  test('compares nested option defaults even when a different rule blocks the upgrade', () => {
    const join = 'zenlev/naming/join-table'
    const unchanged = 'zenlev/keys/primary-name'
    const removed = 'zenlev/retired/example'
    const relationship = { table: 'user_role', left: 'user', right: 'role', order: 'lexical' }
    const current = createManifest({
      rules: {
        [join]: ['warn', { joins: [relationship] }],
        [unchanged]: ['warn', { template: 'project_id' }],
      },
    })
    const nested = current.baseline.nestedOptionDefaults?.[join]
    expect(nested).toEqual([
      { index: 0, path: ['joins', '[]', 'template'], value: '{left}_{right}' },
      { index: 0, path: ['joins', '[]', 'order'], value: 'declared' },
    ])
    const snapshot = {
      ...current.baseline,
      nestedOptionDefaults: {
        [join]: [
          { index: 0, path: ['joins', '[]', 'template'], value: '{right}_{left}' },
          { index: 0, path: ['joins', '[]', 'order'], value: 'declared' },
        ],
      },
    }
    using _catalog = simulatePriorCatalog()
    const preview = previewUpgrade({
      ...current,
      catalogVersion: current.catalogVersion - 1,
      baseline: { ...snapshot, digest: baselineDigest(snapshot) },
      rules: { ...current.rules, [removed]: 'off' },
    })
    expect(preview.manifest).toBeUndefined()
    expect(preview.changes.map(({ id }) => id)).toEqual([join])
    expect(preview.changes[0]?.before?.effective).toEqual([
      'warn',
      { joins: [{ ...relationship, template: '{right}_{left}' }] },
    ])
    expect(preview.changes[0]?.after?.effective).toEqual([
      'warn',
      { joins: [{ ...relationship, template: '{left}_{right}' }] },
    ])
  })

  test('previews changes without rewriting explicit policy', () => {
    const manifest = createManifest({ rules: { 'zenlev/naming/model-case': 'off' } })
    expect(previewUpgrade(manifest).manifest?.rules).toEqual(manifest.rules)
    expect(previewUpgrade(manifest).changes).toEqual([])

    const id = 'zenlev/naming/model-case'
    const retired = 'zenlev/retired/example'
    const added = 'zenlev/queries/no-schema-changes'
    const optionDefaults: Record<string, readonly unknown[]> = {
      ...manifest.baseline.optionDefaults,
      [id]: [{ format: 'snake_case' }],
      [retired]: [],
    }
    delete optionDefaults[added]
    const snapshot = {
      ...manifest.baseline,
      rules: { ...manifest.baseline.rules, [id]: 'warn' as const },
      optionDefaults,
    }
    using _catalog = simulatePriorCatalog()
    const incompatible = {
      ...manifest,
      catalogVersion: manifest.catalogVersion - 1,
      baseline: { ...snapshot, digest: baselineDigest(snapshot) },
    }
    expect(() => parseManifest(incompatible)).toThrow('/catalogVersion')
    const preview = previewUpgrade(incompatible)
    expect(preview.manifest).toEqual(manifest)
    expect(preview.changes.map(({ id, kind }) => [id, kind])).toEqual([
      [id, 'changed'],
      [added, 'added'],
      [retired, 'removed'],
    ])
    expect(preview.changes[0]?.after).toEqual({
      inherited: 'error',
      optionDefaults: [{ format: 'PascalCase' }],
      effective: 'off',
    })
    const blocked = previewUpgrade({ ...incompatible, rules: { [retired]: 'off' } })
    expect(blocked.manifest).toBeUndefined()
    expect(blocked.blockers.map(({ path }) => path)).toEqual(['/rules/zenlev~1retired~1example'])
  })
})

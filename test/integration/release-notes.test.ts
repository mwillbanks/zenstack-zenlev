import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const validator = resolve(import.meta.dir, '../../scripts/check-release-notes.ts')

test('validates historical release files without requiring a local copy of the validator', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'zenlev-release-notes-'))
  try {
    const manifest = join(cwd, '.release-please-manifest.json')
    const changelog = join(cwd, 'CHANGELOG.md')
    const notes = join(cwd, 'website/content/docs/releases')
    const stdin = new Uint8Array(await Bun.file(validator).arrayBuffer())
    const qualify = () => Bun.spawnSync([process.execPath, '-'], { cwd, stdin })

    await Bun.write(join(cwd, 'package.json'), '{"version":"1.2.3"}')
    await Bun.write(manifest, '{".":"1.2.2"}')
    await Bun.write(changelog, '## [Unreleased]\n\n- An unpublished change.\n')

    const incomplete = qualify()
    expect(incomplete.success).toBe(false)
    expect(incomplete.stderr.toString()).toContain('Match the Release Please manifest')
    expect(incomplete.stderr.toString()).toContain('Add the ## [1.2.3] heading')
    expect(incomplete.stderr.toString()).toContain('website/content/docs/releases/1.2.3.mdx')

    await Bun.write(manifest, '{".":"1.2.3"}')
    await Bun.write(changelog, '## [1.2.3] - 2026-12-07\n\n- A published change.\n')

    const missingNotes = qualify()
    expect(missingNotes.exitCode).toBe(1)
    expect(missingNotes.stderr.toString().trim()).toBe(
      'Add versioned release notes at website/content/docs/releases/1.2.3.mdx.',
    )

    await mkdir(notes, { recursive: true })
    await Bun.write(join(notes, '1.2.3.mdx'), '# Version 1.2.3\n')
    expect(qualify().exitCode).toBe(0)
    expect(Bun.spawnSync([process.execPath, validator], { cwd }).exitCode).toBe(0)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

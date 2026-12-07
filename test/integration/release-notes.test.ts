import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Errors, GitHub, Manifest, registerPlugin } from 'release-please'
import { PullRequestBody } from 'release-please/build/src/util/pull-request-body.js'
import { zenlevReleaseNotes } from '../../scripts/create-release-pr'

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
    expect(incomplete.stderr.toString()).toContain(
      'The Release Please manifest does not match package.json.',
    )
    expect(incomplete.stderr.toString()).toContain(
      'CHANGELOG.md is missing the ## [1.2.3] heading.',
    )
    expect(incomplete.stderr.toString()).toContain('website/content/docs/releases/1.2.3.mdx')

    await Bun.write(manifest, '{".":"1.2.3"}')
    await Bun.write(changelog, '## [1.2.3] - 2026-12-07\n\n- A published change.\n')

    const missingNotes = qualify()
    expect(missingNotes.exitCode).toBe(1)
    expect(missingNotes.stderr.toString().trim()).toBe(
      'Versioned release notes are missing at website/content/docs/releases/1.2.3.mdx.',
    )

    await mkdir(notes, { recursive: true })
    await Bun.write(join(notes, '1.2.3.mdx'), '# Version 1.2.3\n')
    expect(qualify().exitCode).toBe(0)
    expect(Bun.spawnSync([process.execPath, validator], { cwd }).exitCode).toBe(0)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test.each([
  ['fix: preserve constraint names', '0.4.3', '- Preserve constraint names.'],
  ['feat!: change the schema API', '1.0.0', '- Use the new schema API.'],
  ['fix: update dependencies', '0.4.3', ''],
])('generates release artifacts in the same commit for %s', async (message, version, draft) => {
  const docs = 'website/content/docs/releases'
  const history = '## [0.4.2] - 2026-11-30\n\n- Previous release.\n'
  const files: Record<string, string> = {
    'package.json': '{"name":"zenlev","version":"0.4.2"}\n',
    '.release-please-manifest.json': '{".":"0.4.2"}\n',
    'release-please-config.json': await Bun.file(
      resolve(import.meta.dir, '../../release-please-config.json'),
    ).text(),
    'CHANGELOG.md': '# Changelog\n\n## [Unreleased]\n\n' + (draft ? draft + '\n\n' : '') + history,
    [docs + '/index.mdx']: '---\ntitle: Release notes\n---\n\n- [0.4.2](./releases/0.4.2)\n',
    [docs + '/meta.json']: '{"title":"Release notes","pages":["index","0.4.2"]}',
  }
  let commitUpdates: Awaited<ReturnType<GitHub['buildChangeSet']>> = new Map()
  const github = {
    repository: { owner: 'mwillbanks', repo: 'zenstack-zenlev', defaultBranch: 'main' },
    logger: { debug() {}, info() {}, warn() {} },
    async getFileContentsOnBranch(path: string) {
      const parsedContent = files[path]
      if (parsedContent === undefined) throw new Errors.FileNotFoundError(path)
      return { parsedContent, content: Buffer.from(parsedContent).toString('base64') }
    },
    async getFileJson(path: string) {
      return JSON.parse(files[path]!)
    },
    async *releaseIterator() {
      yield { tagName: 'v0.4.2', sha: 'previous' }
    },
    async *mergeCommitIterator() {
      yield { sha: 'new', message, files: ['CHANGELOG.md'] }
      yield { sha: 'previous', message: 'chore: release', files: ['package.json'] }
    },
    async *pullRequestIterator() {},
    async createPullRequest(...[pr, branch, , updates]: Parameters<GitHub['createPullRequest']>) {
      commitUpdates = await GitHub.prototype.buildChangeSet.call(
        this as unknown as GitHub,
        updates,
        branch,
      )
      return { ...pr, number: 1 }
    },
  } as unknown as GitHub

  const plugin = 'zenlev-release-notes'
  registerPlugin(plugin, zenlevReleaseNotes('2026-12-07'))
  const manifest = await Manifest.fromManifest(github, 'main', undefined, undefined, {
    plugins: [plugin],
  })
  const [pr] = await manifest.createPullRequests()
  expect(pr?.title).toBe(`chore: release Zenlev ${version}`)
  const [release] = PullRequestBody.parse(pr!.body)!.releaseData
  expect(release?.version?.toString()).toBe(version)
  expect(release?.notes).toContain(draft || message.slice('fix: '.length))

  const body =
    draft ||
    `See the [GitHub release](https://github.com/mwillbanks/zenstack-zenlev/releases/tag/v${version}) for the changes in this version.`
  const content = (path: string) => commitUpdates.get(path)!.content as string
  expect(JSON.parse(content('package.json')).version).toBe(version)
  expect(JSON.parse(content('.release-please-manifest.json'))['.']).toBe(version)
  expect(content('CHANGELOG.md')).toBe(
    `# Changelog\n\n## [Unreleased]\n\n## [${version}] - 2026-12-07\n\n${body}\n\n${history}`,
  )
  expect(content(`${docs}/${version}.mdx`)).toBe(
    `---\ntitle: Zenlev ${version}\ndescription: Changes in Zenlev ${version}.\n---\n\n${body}\n`,
  )
  expect(content(docs + '/index.mdx')).toContain(`- [${version}](./releases/${version})\n- [0.4.2]`)
  expect(JSON.parse(content(docs + '/meta.json')).pages).toEqual(['index', version, '0.4.2'])
})

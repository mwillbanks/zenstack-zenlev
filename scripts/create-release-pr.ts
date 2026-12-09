import { GitHub, Manifest, registerPlugin, type PluginBuilder } from 'release-please'
import { ManifestPlugin } from 'release-please/build/src/plugin.js'

const changelog = 'CHANGELOG.md'
const releaseDirectory = 'website/content/docs/releases'
const draftHeading = '## [Unreleased]'

export function zenlevReleaseNotes(date: string): PluginBuilder {
  return ({ github, targetBranch, repositoryConfig, logger }) =>
    new (class extends ManifestPlugin {
      override async run(candidates: Parameters<ManifestPlugin['run']>[0]) {
        for (const { path, pullRequest } of candidates) {
          if (path !== '.' || !pullRequest.version) continue

          const version = pullRequest.version.toString()
          const dateHeading = `## [${version}] - ${date}`
          const { parsedContent } = await github.getFileContentsOnBranch(changelog, targetBranch)
          const draft = /^## \[Unreleased\][ \t]*\r?\n/m.exec(parsedContent)
          if (!draft || parsedContent.includes(`\n## [${version}]`)) {
            throw new Error(`Expected an Unreleased section and no existing ${version} heading`)
          }

          const tail = parsedContent.slice(draft.index + draft[0].length)
          const historyStart = tail.search(/^## \[/m)
          const notes = (historyStart < 0 ? tail : tail.slice(0, historyStart)).trim()
          const history = historyStart < 0 ? '' : '\n' + tail.slice(historyStart)
          const githubRelease = `https://github.com/${github.repository.owner}/${github.repository.repo}/releases/tag/v${version}`
          const body =
            notes || `See the [GitHub release](${githubRelease}) for the changes in this version.`
          const published = `${draftHeading}\n\n${dateHeading}\n\n${body}\n`
          const updatedChangelog = parsedContent.slice(0, draft.index) + published + history

          // Include authored changes in the PR body so edits to the draft refresh an open candidate.
          if (notes) {
            const release = pullRequest.body.releaseData[0]!
            release.notes = release.notes.split('\n', 1)[0] + '\n\n' + notes
          }

          pullRequest.updates.push(
            {
              path: changelog,
              createIfMissing: false,
              updater: {
                updateContent(previous) {
                  if (previous !== parsedContent)
                    throw new Error('The release draft changed during generation')
                  return updatedChangelog
                },
              },
            },
            {
              path: `${releaseDirectory}/${version}.mdx`,
              createIfMissing: true,
              updater: {
                updateContent(previous) {
                  if (previous !== undefined)
                    throw new Error(`Release notes already exist for ${version}`)
                  return `---\ntitle: Zenlev ${version}\ndescription: Changes in Zenlev ${version}.\n---\n\n${body}\n`
                },
              },
            },
            {
              path: `${releaseDirectory}/index.mdx`,
              createIfMissing: false,
              updater: {
                updateContent(previous) {
                  const firstEntry = previous?.indexOf('\n- [')
                  if (previous === undefined || firstEntry === undefined || firstEntry < 0) {
                    throw new Error('The release index has no version list')
                  }
                  return (
                    previous.slice(0, firstEntry) +
                    `\n- [${version}](./releases/${version})` +
                    previous.slice(firstEntry)
                  )
                },
              },
            },
            {
              path: `${releaseDirectory}/meta.json`,
              createIfMissing: false,
              updater: {
                updateContent(previous) {
                  if (previous === undefined) throw new Error('The release navigation is missing')
                  const navigation = JSON.parse(previous) as { pages: string[] }
                  navigation.pages.splice(1, 0, version)
                  const formatted = Bun.spawnSync(
                    [
                      process.execPath,
                      'fmt',
                      '--stdin-filepath=' + releaseDirectory + '/meta.json',
                    ],
                    { stdin: Buffer.from(JSON.stringify(navigation)) },
                  )
                  if (!formatted.success) throw new Error(formatted.stderr.toString())
                  return formatted.stdout.toString()
                },
              },
            },
          )
        }
        return candidates
      }
    })(github, targetBranch, repositoryConfig, logger)
}

if (import.meta.main) {
  const [owner, repo] = process.env.GITHUB_REPOSITORY?.split('/') ?? []
  const token = process.env.GH_TOKEN
  if (!owner || !repo || !token) throw new Error('Set GITHUB_REPOSITORY and GH_TOKEN')

  const github = await GitHub.create({ owner, repo, token })
  const plugin = 'zenlev-release-notes'
  registerPlugin(plugin, zenlevReleaseNotes(new Date().toISOString().slice(0, 10)))
  const manifest = await Manifest.fromManifest(
    github,
    github.repository.defaultBranch,
    undefined,
    undefined,
    {
      plugins: [plugin],
    },
  )
  await manifest.createPullRequests()
}

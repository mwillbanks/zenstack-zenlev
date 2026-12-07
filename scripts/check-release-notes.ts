import { existsSync, readFileSync } from 'node:fs'

const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }
const versions = JSON.parse(readFileSync('.release-please-manifest.json', 'utf8')) as Record<
  string,
  string
>
const entries = readFileSync('CHANGELOG.md', 'utf8').split(/\r?\n/)
const heading = `## [${version}]`
const notes = `website/content/docs/releases/${version}.mdx`

const errors: string[] = []
if (versions['.'] !== version) errors.push('Match the Release Please manifest to package.json.')
if (!entries.some((line) => line === heading || line.startsWith(heading + ' - '))) {
  errors.push(`Add the ${heading} heading and reviewed entries to CHANGELOG.md.`)
}
if (!existsSync(notes)) errors.push(`Add versioned release notes at ${notes}.`)

if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
}

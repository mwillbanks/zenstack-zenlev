import { realpath } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import type { ConventionsArtifact, ConventionsOptions, ConventionsResult } from '../types'
import { readRegularFile, replaceFiles } from './files'
import { parseManifest } from './manifest'
import { markdownOwnership, renderConventions, typescriptOwnership } from './render'
import { previewUpgrade } from './upgrade'

function resolvePath(base: string, path: string): string {
  if (!path.trim()) throw new TypeError('Conventions paths must not be empty')
  return resolve(base, path)
}

function overlaps(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith('..' + sep) && path !== '..')
}

// Keep validation, commit, and recovery together for overlapping in-process invocations.
let pending = Promise.resolve()

export async function runConventions(options: ConventionsOptions): Promise<ConventionsResult> {
  const request = { ...options }
  if (!['generate', 'check', 'upgrade'].includes(request.command))
    throw new TypeError('Invalid conventions command')
  if (
    request.command === 'upgrade' &&
    request.write !== undefined &&
    typeof request.write !== 'boolean'
  )
    throw new TypeError('Conventions write must be a boolean')
  const result = pending.then(() => invokeConventions(request))
  pending = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

async function invokeConventions(options: ConventionsOptions): Promise<ConventionsResult> {
  const { command } = options
  const cwd = await realpath(options.cwd ?? process.cwd())
  const manifestPath = resolvePath(cwd, options.manifest ?? 'zenlev.conventions.json')
  const manifestFile = await readRegularFile(manifestPath)
  if (!manifestFile) throw new Error('Missing conventions manifest: ' + manifestPath)
  const input: unknown = JSON.parse(manifestFile.bytes.toString('utf8'))

  if (command === 'upgrade') {
    const preview = previewUpgrade(input)
    const next = preview.manifest && Buffer.from(JSON.stringify(preview.manifest, null, 2) + '\n')
    const written = Boolean(
      options.write && next && preview.fromCatalogVersion !== preview.toCatalogVersion,
    )
    const warnings =
      written && next
        ? await replaceFiles([{ path: manifestPath, before: manifestFile, after: next }])
        : []
    return {
      command,
      status: preview.blockers.length ? 'failed' : 'ok',
      manifestPath,
      preview,
      written,
      warnings,
    }
  }

  const manifest = parseManifest(input)
  const base = dirname(manifestPath)
  const markdown = resolvePath(base, options.markdown ?? 'docs/DATABASE.md')
  const lint = resolvePath(base, options.lint ?? 'zenlev.lint.ts')
  const paths = [manifestPath, markdown, lint]
  for (const [index, left] of paths.entries()) {
    for (const right of paths.slice(index + 1)) {
      if (overlaps(left, right) || overlaps(right, left))
        throw new Error('Conventions paths overlap: ' + left + ' and ' + right)
    }
  }

  const rendered = renderConventions(manifest)
  const changes = []
  const artifacts: ConventionsArtifact[] = []
  const fileIds = new Set([manifestFile.stat.dev + ':' + manifestFile.stat.ino])
  for (const [path, content, header] of [
    [markdown, rendered.markdown, markdownOwnership],
    [lint, rendered.typescript, typescriptOwnership],
  ] as const) {
    const before = await readRegularFile(path)
    if (before) {
      const id = before.stat.dev + ':' + before.stat.ino
      if (fileIds.has(id)) throw new Error('Conventions paths overlap at ' + path)
      fileIds.add(id)
    }
    const after = Buffer.from(content)
    if (before?.bytes.equals(after)) {
      artifacts.push({ path, state: 'unchanged' })
    } else if (command === 'check') {
      artifacts.push({ path, state: before ? 'stale' : 'missing' })
    } else {
      if (
        before &&
        !before.bytes.subarray(0, Buffer.byteLength(header)).equals(Buffer.from(header))
      )
        throw new Error('Refusing to overwrite unowned file: ' + path)
      changes.push({ path, before, after })
      artifacts.push({ path, state: 'written' })
    }
  }
  const warnings = changes.length ? await replaceFiles(changes) : []
  return {
    command,
    status: artifacts.some(({ state }) => state === 'missing' || state === 'stale')
      ? 'failed'
      : 'ok',
    manifestPath,
    artifacts,
    warnings,
  }
}

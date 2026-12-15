import { afterEach, beforeEach, expect, test } from 'bun:test'
import { simulatePriorCatalog } from './historical'
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '../../src/cli'
import { runConventions } from '../../src'
import { createManifest, renderConventions } from '../../src/conventions'
import { readRegularFile, replaceFiles } from '../../src/conventions/files'
import { baselineDigest } from '../../src/conventions/manifest'

let cwd: string
let manifest: string
let markdown: string
let lint: string
beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), 'zenlev-conventions-')))
  manifest = join(cwd, 'zenlev.conventions.json')
  markdown = join(cwd, 'docs/DATABASE.md')
  lint = join(cwd, 'zenlev.lint.ts')
  await writeFile(manifest, JSON.stringify(createManifest()))
})
afterEach(async () => rm(cwd, { recursive: true, force: true }))

test('rejects invalid API options without generating artifacts', async () => {
  await expect(runConventions({ command: 'chek' as never, cwd })).rejects.toThrow(TypeError)
  await expect(
    runConventions({ command: 'upgrade', write: 'false' as never, cwd }),
  ).rejects.toThrow(TypeError)
  expect(await readRegularFile(markdown)).toBeUndefined()
  expect(await readRegularFile(lint)).toBeUndefined()
})

test('never downgrades a newer catalog even with explicit write', async () => {
  const current = createManifest()
  const future = JSON.stringify({ ...current, catalogVersion: current.catalogVersion + 1 })
  await writeFile(manifest, future)
  expect(await runConventions({ command: 'upgrade', cwd, write: true })).toMatchObject({
    status: 'failed',
    written: false,
    preview: { blockers: [{ path: '/catalogVersion' }] },
  })
  expect(await readFile(manifest, 'utf8')).toBe(future)
})

test('generates shared bytes and preserves identical files on repeat', async () => {
  const expected = renderConventions(createManifest())
  expect(await runConventions({ command: 'generate', cwd })).toMatchObject({ status: 'ok' })
  expect(await readFile(markdown, 'utf8')).toBe(expected.markdown)
  expect(await readFile(lint, 'utf8')).toBe(expected.typescript)
  const before = await lstat(markdown)
  expect(await runConventions({ command: 'generate', cwd })).toMatchObject({ status: 'ok' })
  expect((await lstat(markdown)).ino).toBe(before.ino)
  expect(await runConventions({ command: 'check', cwd })).toMatchObject({ status: 'ok' })
})

test('check distinguishes missing and stale artifacts without writing', async () => {
  await runConventions({ command: 'generate', cwd })
  await rm(markdown)
  await writeFile(lint, 'stale')
  expect(await runConventions({ command: 'check', cwd })).toMatchObject({
    status: 'failed',
    artifacts: [{ state: 'missing' }, { state: 'stale' }],
  })
  await expect(lstat(markdown)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(lint, 'utf8')).toBe('stale')
})

test('rejects invalid input and unsafe destinations before writing', async () => {
  await writeFile(lint, 'unowned')
  await expect(runConventions({ command: 'generate', cwd })).rejects.toThrow('unowned')
  await expect(lstat(markdown)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(
    runConventions({ command: 'generate', cwd, lint: './zenlev.conventions.json' }),
  ).rejects.toThrow('overlap')
  await rm(lint)
  await symlink(manifest, lint)
  await expect(runConventions({ command: 'generate', cwd })).rejects.toThrow('symbolic link')
  await rm(lint)
  await mkdir(join(cwd, 'actual'))
  await symlink(join(cwd, 'actual'), join(cwd, 'docs'))
  await expect(runConventions({ command: 'check', cwd })).rejects.toThrow('symbolic link')
  await writeFile(manifest, 'invalid')
  await expect(runConventions({ command: 'generate', cwd })).rejects.toThrow('JSON')
})

test('CLI works offline and distinguishes help, drift and execution errors', async () => {
  await writeFile(join(cwd, 'zenlev.config.ts'), 'throw new Error("must not load")')
  let out = ''
  let err = ''
  const deps = {
    tty: false,
    stdout: (line: string) => {
      out += line
    },
    stderr: (line: string) => {
      err += line
    },
  }
  const cli = (...args: string[]) => runCli([...args, '--cwd', cwd], deps)
  expect(await cli('conventions', 'generate', '--help')).toBe(0)
  expect(out).toContain('--manifest')
  out = ''
  expect(await cli('conventions', 'check', '--json')).toBe(1)
  expect(JSON.parse(out)).toMatchObject({ status: 'error', result: { status: 'failed' } })
  out = ''
  expect(await cli('conventions', 'generate')).toBe(0)
  expect(out).toContain('written')
  expect(err).toBe('')
  expect(await cli('conventions', 'check', '--manifest', 'missing.json')).toBe(2)
  expect(err).toContain('missing.json')
  out = ''
  expect(await cli('conventions', 'upgrade')).toBe(0)
  expect(out).toContain('Manifest unchanged')
  const current = createManifest()
  const id = 'zenlev/keys/primary-name'
  const baseline = {
    ...current.baseline,
    rules: { ...current.baseline.rules, [id]: 'off' as const },
  }
  using _catalog = simulatePriorCatalog()
  const previous = {
    ...current,
    catalogVersion: current.catalogVersion - 1,
    baseline: { ...baseline, digest: baselineDigest(baseline) },
  }
  await writeFile(manifest, JSON.stringify(previous))
  out = ''
  expect(await cli('conventions', 'upgrade', '--write')).toBe(0)
  expect(out).toContain('changed: ' + id + '  "off" → ')
  expect(out).toContain('Manifest updated')
  await writeFile(manifest, JSON.stringify({ ...previous, presets: ['retired'] }))
  out = ''
  expect(await cli('conventions', 'upgrade', '--write')).toBe(1)
  expect(out).toContain('/presets/0')
  expect(out).toContain('Manifest unchanged')
  await writeFile(manifest, 'invalid')
  out = ''
  expect(await cli('conventions', 'generate', '--json')).toBe(2)
  expect(JSON.parse(out)).toMatchObject({ status: 'error', error: { message: expect.any(String) } })
})

test('resolves overrides from the manifest and rejects paths with shared identities', async () => {
  await mkdir(join(cwd, 'policy'))
  const alternative = join(cwd, 'policy', 'settings.json')
  await rename(manifest, alternative)
  const options = { cwd, manifest: 'policy/settings.json', markdown: 'guide.md', lint: 'rules.ts' }
  await runConventions({ ...options, command: 'generate' })
  expect(await readFile(join(cwd, 'policy', 'guide.md'), 'utf8')).toBe(
    renderConventions(createManifest()).markdown,
  )
  await link(alternative, join(cwd, 'policy', 'alias'))
  await expect(runConventions({ ...options, command: 'check', lint: 'alias' })).rejects.toThrow(
    'overlap',
  )
  await expect(runConventions({ ...options, command: 'check', lint: ' ' })).rejects.toThrow('empty')
  await expect(
    runConventions({ ...options, command: 'check', lint: 'settings.json/nested' }),
  ).rejects.toThrow('overlap')
  await expect(runConventions({ ...options, command: 'check', lint: '.' })).rejects.toThrow(
    'overlap',
  )
  await mkdir(join(cwd, 'policy', 'directory'))
  await expect(runConventions({ ...options, command: 'check', lint: 'directory' })).rejects.toThrow(
    'regular file',
  )
  await expect(
    runConventions({
      ...options,
      command: 'check',
      lint: 'guide.md/nested',
      markdown: 'different.md',
    }),
  ).rejects.toThrow('Expected a directory')
})

test('previews upgrade and updates only the manifest with explicit write', async () => {
  const current = createManifest()
  using _catalog = simulatePriorCatalog()
  const historical = { ...current, catalogVersion: current.catalogVersion - 1 }
  await runConventions({ command: 'generate', cwd })
  const artifact = await readFile(lint)
  await writeFile(manifest, JSON.stringify(historical))
  const options = { command: 'upgrade', cwd } as const
  expect(await runConventions(options)).toMatchObject({ written: false, status: 'ok' })
  expect(await readFile(manifest, 'utf8')).toBe(JSON.stringify(historical))
  expect(await runConventions({ ...options, write: true })).toMatchObject({ written: true })
  expect(JSON.parse(await readFile(manifest, 'utf8'))).toEqual(current)
  expect(await readFile(lint)).toEqual(artifact)
  expect(await runConventions({ ...options, write: true })).toMatchObject({ written: false })
  const unmapped = { ...historical, presets: ['retired'] }
  await writeFile(manifest, JSON.stringify(unmapped))
  expect(await runConventions({ ...options, write: true })).toMatchObject({
    written: false,
    status: 'failed',
  })
  expect(await readFile(manifest, 'utf8')).toBe(JSON.stringify(unmapped))
})

test('recovers both a previous artifact and a previously absent artifact', async () => {
  const first = join(cwd, 'first')
  const second = join(cwd, 'second')
  await writeFile(second, 'original second')
  for (const previous of [undefined, 'original first']) {
    if (previous) await writeFile(first, previous)
    await expect(
      replaceFiles(
        [
          { path: first, before: await readRegularFile(first), after: Buffer.from('new first') },
          { path: second, before: await readRegularFile(second), after: Buffer.from('new second') },
        ],
        async (destination) => {
          if (destination === second) throw new Error('second install failed')
        },
      ),
    ).rejects.toThrow('second install failed')
    if (previous) expect(await readFile(first, 'utf8')).toBe(previous)
    else await expect(lstat(first)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(second, 'utf8')).toBe('original second')
    expect((await readdir(cwd)).some((name) => name.startsWith('.zenlev-conventions-'))).toBe(false)
  }
  const snapshot = await readRegularFile(first)
  await writeFile(first, 'concurrent revision')
  await expect(
    replaceFiles([{ path: first, before: snapshot, after: Buffer.from('replacement') }]),
  ).rejects.toThrow('changed during generation')
  expect(await readFile(first, 'utf8')).toBe('concurrent revision')
})

test('reports recovery failure and retains staging for operator inspection', async () => {
  const first = join(cwd, 'first')
  const second = join(cwd, 'second')
  await writeFile(first, 'original')
  await expect(
    replaceFiles(
      [
        { path: first, before: await readRegularFile(first), after: Buffer.from('new first') },
        { path: second, before: undefined, after: Buffer.from('new second') },
      ],
      async (destination) => {
        if (destination === first) return
        await rm(first)
        await mkdir(first)
        throw new Error('second install failed')
      },
    ),
  ).rejects.toThrow('second install failed; Could not restore ' + first)
  const staging = (await readdir(cwd)).find((name) => name.startsWith('.zenlev-conventions-'))
  expect(await readFile(join(cwd, staging!, 'backup'), 'utf8')).toBe('original')
})

test.each(['edited in place', 'replaced with identical bytes'] as const)(
  'preserves a first artifact %s before rollback',
  async (mutation) => {
    const first = join(cwd, 'first')
    const second = join(cwd, 'second')
    await writeFile(first, 'original')
    await expect(
      replaceFiles(
        [
          { path: first, before: await readRegularFile(first), after: Buffer.from('generated') },
          { path: second, before: undefined, after: Buffer.from('second') },
        ],
        async (destination) => {
          if (destination !== second) return
          if (mutation === 'edited in place') await writeFile(first, 'concurrent edit')
          else {
            const replacement = join(cwd, 'replacement')
            await writeFile(replacement, 'generated')
            await rename(replacement, first)
          }
          throw new Error('second install failed')
        },
      ),
    ).rejects.toThrow('File changed after installation')
    expect(await readFile(first, 'utf8')).toBe(
      mutation === 'edited in place' ? 'concurrent edit' : 'generated',
    )
    const staging = (await readdir(cwd)).find((name) => name.startsWith('.zenlev-conventions-'))
    expect(await readFile(join(cwd, staging!, 'backup'), 'utf8')).toBe('original')
  },
)

test('does not clobber a file created after absence validation', async () => {
  const path = join(cwd, 'contested')
  await expect(
    replaceFiles([{ path, before: undefined, after: Buffer.from('generated') }], async () => {
      await writeFile(path, 'concurrent creation')
    }),
  ).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await readFile(path, 'utf8')).toBe('concurrent creation')
})

test('preserves an existing destination edited before final validation', async () => {
  const path = join(cwd, 'contested')
  await writeFile(path, 'original')
  await expect(
    replaceFiles(
      [{ path, before: await readRegularFile(path), after: Buffer.from('generated') }],
      async () => writeFile(path, 'concurrent edit'),
    ),
  ).rejects.toThrow('File changed during generation')
  expect(await readFile(path, 'utf8')).toBe('concurrent edit')
})

test('serializes overlapping service calls through validation and installation', async () => {
  const [first, second, checked] = await Promise.all([
    runConventions({ command: 'generate', cwd }),
    runConventions({ command: 'generate', cwd, markdown: './docs/DATABASE.md' }),
    runConventions({ command: 'check', cwd }),
  ])
  expect(first).toMatchObject({ artifacts: [{ state: 'written' }, { state: 'written' }] })
  expect(second).toMatchObject({ artifacts: [{ state: 'unchanged' }, { state: 'unchanged' }] })
  expect(checked.status).toBe('ok')
})

test('reports cleanup errors without masking commits or primary failures', async () => {
  const path = join(cwd, 'artifact')
  const change = { path, before: undefined, after: Buffer.from('generated') }
  const cleanup = async () => {
    throw new Error('cleanup unavailable')
  }
  const warnings = await replaceFiles([change], undefined, cleanup)
  expect(warnings).toEqual([expect.stringContaining('cleanup unavailable')])
  expect(await readFile(path, 'utf8')).toBe('generated')
  await expect(
    replaceFiles(
      [{ ...change, before: await readRegularFile(path) }],
      async () => {
        throw new Error('install failed')
      },
      cleanup,
    ),
  ).rejects.toThrow(/install failed; Could not remove staging .*cleanup unavailable/)
  expect(await readFile(path, 'utf8')).toBe('generated')
})

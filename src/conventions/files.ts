import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { dirname, join, parse, relative, sep } from 'node:path'

export interface ExistingFile {
  readonly stat: Stats
  readonly bytes: Buffer
}

async function inspect(path: string): Promise<Stats | undefined> {
  try {
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) throw new Error('Refusing symbolic link: ' + path)
    return stat
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function readRegularFile(path: string): Promise<ExistingFile | undefined> {
  const root = parse(path).root
  let parent = root
  for (const segment of relative(root, dirname(path)).split(sep).filter(Boolean)) {
    parent = join(parent, segment)
    const stat = await inspect(parent)
    if (!stat) return undefined
    if (!stat.isDirectory()) throw new Error('Expected a directory: ' + parent)
  }
  const stat = await inspect(path)
  if (!stat) return undefined
  if (!stat.isFile()) throw new Error('Expected a regular file: ' + path)
  return { stat, bytes: await readFile(path) }
}

interface FileChange {
  readonly path: string
  readonly before: ExistingFile | undefined
  readonly after: Buffer
}

interface StagedChange extends FileChange {
  readonly directory: string
  readonly next: string
  readonly backup: string
}

function matches(current: ExistingFile | undefined, expected: ExistingFile | undefined): boolean {
  if (!current || !expected) return current === expected
  return (
    current.stat.ino === expected.stat.ino &&
    current.stat.dev === expected.stat.dev &&
    current.stat.mode === expected.stat.mode &&
    current.bytes.equals(expected.bytes)
  )
}

async function installFile(source: string, destination: string, exists: boolean): Promise<void> {
  await (exists ? rename : link)(source, destination)
}

export async function replaceFiles(
  changes: readonly FileChange[],
  beforeInstall?: (destination: string) => Promise<void>,
  cleanup: typeof rm = rm,
): Promise<readonly string[]> {
  const staged: StagedChange[] = []
  const installed: { change: StagedChange; file: ExistingFile }[] = []
  const failures: Error[] = []
  const warnings: string[] = []
  const preserve = new Set<string>()
  try {
    for (const change of changes) {
      const parent = dirname(change.path)
      await mkdir(parent, { recursive: true })
      const directory = await mkdtemp(join(parent, '.zenlev-conventions-'))
      const next = join(directory, 'next')
      const backup = join(directory, 'backup')
      staged.push({ ...change, directory, next, backup })
      const mode = change.before ? change.before.stat.mode & 0o777 : 0o666
      await writeFile(next, change.after, { mode })
      if (change.before) await writeFile(backup, change.before.bytes, { mode })
    }
    for (const change of staged) {
      const stat = await lstat(change.next)
      if (change.before) await beforeInstall?.(change.path)
      if (!matches(await readRegularFile(change.path), change.before))
        throw new Error('File changed during generation: ' + change.path)
      if (!change.before) await beforeInstall?.(change.path)
      await installFile(change.next, change.path, change.before !== undefined)
      installed.push({ change, file: { stat, bytes: change.after } })
    }
  } catch (cause) {
    failures.push(cause instanceof Error ? cause : new Error(String(cause)))
    for (const { change, file } of installed.reverse()) {
      try {
        if (!matches(await readRegularFile(change.path), file))
          throw new Error('File changed after installation')
        if (change.before) await rename(change.backup, change.path)
        else await rm(change.path)
      } catch (error) {
        preserve.add(change.directory)
        failures.push(
          new Error(
            'Could not restore ' +
              change.path +
              ': ' +
              (error as Error).message +
              '; staging retained at ' +
              change.directory,
            { cause: error },
          ),
        )
      }
    }
  }
  for (const { directory } of staged) {
    if (preserve.has(directory)) continue
    try {
      await cleanup(directory, { recursive: true, force: true })
    } catch (error) {
      warnings.push('Could not remove staging at ' + directory + ': ' + (error as Error).message)
    }
  }
  if (failures.length) {
    if (failures.length === 1 && !warnings.length) throw failures[0]
    throw new AggregateError(
      failures,
      [...failures.map(({ message }) => message), ...warnings].join('; '),
    )
  }
  return warnings
}

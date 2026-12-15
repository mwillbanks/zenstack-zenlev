import { expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const examplesDir = join(import.meta.dir, 'docs-examples')

async function readExample(path: string): Promise<string> {
  return readFile(join(examplesDir, path), 'utf8')
}

function fenceContaining(source: string, marker: string): string {
  const fences = [...source.matchAll(/```ts\n([\s\S]*?)\n```/gu)].map((match) => match[1]!)
  const fence = fences.find((candidate) => candidate.includes(marker))
  if (!fence) throw new Error(`Missing docs fence containing ${marker}`)
  return fence
}

function markedRegion(source: string, name: string): string {
  const start = `// docs:${name}\n`
  const end = `\n// /docs:${name}\n`
  const startIndex = source.indexOf(start)
  const endIndex = source.indexOf(end)
  if (startIndex < 0 || endIndex < 0 || endIndex <= startIndex) {
    throw new Error(`Missing docs:${name} markers`)
  }
  return source.slice(startIndex + start.length, endIndex)
}

test('PostgreSQL docs example matches the testing guide fence', async () => {
  const guide = await readFile(
    join(import.meta.dir, '../website/content/docs/testing/postgresql.mdx'),
    'utf8',
  )
  const fence = fenceContaining(guide, 'PostgreSqlContainer')
  const example = await readExample('postgresql/src/rls.example.ts')
  expect(example).toBe(fence + '\n')
})

test('MySQL memory docs example matches the testing guide fence', async () => {
  const guide = await readFile(
    join(import.meta.dir, '../website/content/docs/testing/mysql.mdx'),
    'utf8',
  )
  const fence = fenceContaining(guide, "from 'mysql-memory-server'")
  const example = await readExample('mysql-memory/src/mysql-memory.example.ts')
  expect(markedRegion(example, 'mysql-memory')).toBe(fence)
})

test('MySQL existing-server docs example matches the testing guide fence', async () => {
  const guide = await readFile(
    join(import.meta.dir, '../website/content/docs/testing/mysql.mdx'),
    'utf8',
  )
  const fence = fenceContaining(guide, 'provisionExistingMysql')
  const example = await readExample('mysql-existing/src/mysql-existing.example.ts')
  expect(markedRegion(example, 'mysql-existing')).toBe(fence)
})

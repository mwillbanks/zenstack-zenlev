import { chmod, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { manifestSchema } from '../src/conventions/schema'

const root = resolve(import.meta.dir, '..')
const outdir = resolve(root, 'dist')
await rm(outdir, { recursive: true, force: true })

const result = await Bun.build({
  entrypoints: [
    resolve(root, 'src/index.ts'),
    resolve(root, 'src/cli.ts'),
    resolve(root, 'src/testing.ts'),
  ],
  outdir,
  root: resolve(root, 'src'),
  target: 'bun',
  format: 'esm',
  packages: 'external',
  splitting: true,
  sourcemap: 'external',
  naming: {
    entry: '[name].js',
    chunk: 'chunks/[name]-[hash].js',
    asset: '[name]-[hash].[ext]',
  },
})
if (!result.success) throw new AggregateError(result.logs, 'Zenlev bundle failed')

const conventions = await Bun.build({
  entrypoints: [resolve(root, 'src/conventions/index.ts')],
  outdir,
  target: 'browser',
  format: 'esm',
  sourcemap: 'external',
  naming: { entry: 'conventions.js' },
})
if (!conventions.success) {
  throw new AggregateError(conventions.logs, 'Zenlev conventions bundle failed')
}

const declaration = Bun.spawn(
  [
    process.execPath,
    '--bun',
    resolve(root, 'node_modules/typescript/bin/tsc'),
    '-p',
    resolve(root, 'tsconfig.build.json'),
  ],
  { cwd: root, stdout: 'inherit', stderr: 'inherit' },
)
if ((await declaration.exited) !== 0) throw new Error('Zenlev declaration generation failed')

const cli = resolve(outdir, 'cli.js')
const source = await Bun.file(cli).text()
if (!source.startsWith('#!/usr/bin/env bun\n')) {
  await Bun.write(cli, '#!/usr/bin/env bun\n' + source.replace(/^#![^\n]*\n/, ''))
}
await chmod(cli, 0o755)
await Bun.write(
  resolve(outdir, 'zenlev.conventions.v1.schema.json'),
  JSON.stringify(manifestSchema, null, 2) + '\n',
)

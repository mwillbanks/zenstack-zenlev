import type { CellFrame } from '@mwillbanks/tuil-cell'
import { undefinedIfMissing } from '../optional'
import type { ConventionsResult } from '../types'

export function renderConventionsResult(result: ConventionsResult): string {
  if (result.command === 'upgrade') {
    const { fromCatalogVersion, toCatalogVersion, changes, blockers } = result.preview
    return [
      'Conventions catalog ' + fromCatalogVersion + ' → ' + toCatalogVersion,
      ...changes.map(
        ({ id, kind, before, after }) =>
          kind +
          ': ' +
          id +
          '  ' +
          (before ? JSON.stringify(before.effective) : 'absent') +
          ' → ' +
          (after ? JSON.stringify(after.effective) : 'absent'),
      ),
      ...blockers.map(({ path, message }) => path + ': ' + message),
      result.written ? 'Manifest updated: ' + result.manifestPath : 'Manifest unchanged.',
      ...result.warnings,
    ].join('\n')
  }
  return [
    ...result.artifacts.map(({ path, state }) => state + ': ' + path),
    ...result.warnings,
  ].join('\n')
}

/** Render a single result into terminal scrollback, as plain text when Tuil is not installed. */
export async function renderTerminal(
  text: string,
  write: (text: string) => void | Promise<void>,
): Promise<void> {
  const tuil = await import('@mwillbanks/tuil').catch(undefinedIfMissing)
  const cell = await import('@mwillbanks/tuil-cell').catch(undefinedIfMissing)
  if (!tuil || !cell) return write(text + '\n')
  const { createApp } = tuil
  const { CellRendererBackend, encodeCellOutput } = cell
  const lines = text.split('\n')
  const width = Math.max(1, ...lines.map((line) => line.length * 2))
  const backend = new CellRendererBackend()
  const app = createApp({
    id: 'zenlev',
    component: () => null,
    renderers: [backend],
    renderer: 'cell',
    terminal: { mode: 'static', ownership: 'inline' },
  })
  try {
    await app.initialize()
    const frame = await backend.render(
      (buffer) => {
        for (const [row, line] of lines.entries()) buffer.write(0, row, line)
      },
      {
        capabilities: { ...app.capabilities, width, height: lines.length },
        layout: app.layout,
        mode: 'static',
        signal: new AbortController().signal,
      },
    )
    const output = encodeCellOutput(frame.payload as CellFrame, 'static')
    await write(new TextDecoder().decode(output.bytes) + '\n')
  } finally {
    await app.stop()
  }
}

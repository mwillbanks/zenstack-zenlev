import { useMemo } from 'react'
import { integrationSnippet } from '../../../../src/conventions/render'
import { FilePreview } from '../file-preview'
import { editorOutput, type EditorState } from './state'

export function Preview({
  state,
  exporting,
  advance,
}: {
  state: EditorState
  exporting: boolean
  advance: (step: string) => void
}) {
  const output = useMemo(() => editorOutput(state), [state])
  return (
    <section className="rollout-panel rp-export">
      <span className="rp-kicker">{exporting ? 'Project files' : 'DATABASE.md'}</span>
      <h2>{exporting ? 'Export conventions' : 'Preview standards'}</h2>
      {!output ? (
        <p>Resolve the issues in Build before previewing or exporting.</p>
      ) : exporting ? (
        <>
          <p>
            Commit the manifest alongside the handbook and lint configuration. Use the snippet to
            integrate with your existing config. Files stay in your browser.
          </p>
          {(
            [
              ['zenlev.conventions.json', 'Manifest', output.json],
              ['DATABASE.md', 'Handbook', output.markdown],
              ['zenlev.lint.ts', 'Lint configuration', output.typescript],
              ['zenlev-config-snippet.txt', 'Config integration snippet', integrationSnippet],
            ] as const
          ).map(([name, label, data]) => (
            <FilePreview key={name} name={name} source={data} label={label} />
          ))}
        </>
      ) : (
        <FilePreview name="DATABASE.md" source={output.markdown} />
      )}
      <div className="rp-actions">
        <button type="button" onClick={() => advance('Build')}>
          Edit conventions
        </button>
        {!exporting && output && (
          <button className="rp-primary" type="button" onClick={() => advance('Export')}>
            Export files →
          </button>
        )}
      </div>
    </section>
  )
}

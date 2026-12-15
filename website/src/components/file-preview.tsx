import {
  ArrowsInIcon,
  ArrowsOutIcon,
  CheckIcon,
  CodeIcon,
  CopyIcon,
  DownloadSimpleIcon,
  EyeIcon,
} from '@phosphor-icons/react'
import { isValidElement, useEffect, useRef, useState, type ReactNode } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import './file-preview.css'

async function createHighlighter() {
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
    import('shiki/core'),
    import('shiki/engine/javascript'),
  ])
  return createHighlighterCore({
    engine: createJavaScriptRegexEngine(),
    themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark.mjs')],
    langs: [
      import('shiki/langs/typescript.mjs'),
      import('shiki/langs/markdown.mjs'),
      import('shiki/langs/json.mjs'),
      import('shiki/langs/shellscript.mjs'),
      import('shiki/langs/yaml.mjs'),
    ],
  })
}
let highlighter: ReturnType<typeof createHighlighter> | undefined
async function highlight(source: string, lang: string) {
  const engine = await (highlighter ??= createHighlighter())
  const { tokens } = engine.codeToTokens(source, {
    lang,
    themes: { light: 'github-light', dark: 'github-dark' },
  })
  return (
    <pre className="shiki">
      <code>
        {tokens.map((line, i) => (
          <span className="line" key={i}>
            {line.map((token, j) => (
              <span key={j} style={token.htmlStyle}>
                {token.content}
              </span>
            ))}
            {i < tokens.length - 1 ? '\n' : null}
          </span>
        ))}
      </code>
    </pre>
  )
}
function Highlight({ source, lang }: { source: string; lang: string }) {
  const [result, setResult] = useState<{ source: string; lang: string; node: ReactNode }>()
  useEffect(() => {
    let active = true
    if (lang !== 'text')
      void highlight(source, lang)
        .then((node) => {
          if (active) setResult({ source, lang, node })
        })
        .catch(() => {
          /* Keep the plain source available if the grammar cannot load. */
        })
    return () => {
      active = false
    }
  }, [source, lang])
  return result?.source === source && result.lang === lang ? (
    result.node
  ) : (
    <pre>
      <code>{source}</code>
    </pre>
  )
}

function Handbook({ source }: { source: string }) {
  return (
    <div className="prose file-prose">
      <Markdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        components={{
          img: () => null,
          pre: ({ children }) => {
            if (!isValidElement<{ className?: string; children?: string }>(children))
              return <pre>{children}</pre>
            const lang = children.props.className?.replace('language-', '') ?? 'text'
            return (
              <Highlight
                source={String(children.props.children ?? '').replace(/\n$/u, '')}
                lang={lang}
              />
            )
          },
          td: ({ children }) => {
            const label = String(children).split(' · ')[0]!
            const kind = label.startsWith('Manual review —')
              ? 'manual'
              : label.startsWith('Lint —')
                ? 'lint'
                : undefined
            return (
              <td>
                {kind ? (
                  <>
                    <strong data-enforcement={kind}>{label}</strong>
                    {String(children).slice(label.length)}
                  </>
                ) : (
                  children
                )}
              </td>
            )
          },
        }}
      >
        {source}
      </Markdown>
    </div>
  )
}

function JsonTree({ value }: { value: unknown }) {
  if (value === null || typeof value !== 'object') return <code>{JSON.stringify(value)}</code>
  return (
    <div className="file-tree">
      {Object.entries(value).map(([key, item]) =>
        item !== null && typeof item === 'object' ? (
          <details key={key}>
            <summary>
              {key} ({Object.keys(item).length})
            </summary>
            <JsonTree value={item} />
          </details>
        ) : (
          <div key={key}>
            <b>{key}</b>: <JsonTree value={item} />
          </div>
        ),
      )}
    </div>
  )
}

export function FilePreview({
  name,
  source,
  label,
}: {
  name: string
  source: string
  label?: string
}) {
  const [code, setCode] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [status, setStatus] = useState('')
  const toolbar = useRef<HTMLDivElement>(null)
  const lang = name.endsWith('.md')
    ? 'markdown'
    : name.endsWith('.json')
      ? 'json'
      : name.endsWith('.yml')
        ? 'yaml'
        : 'ts'
  const hasPreview = lang === 'json' || lang === 'markdown'
  useEffect(() => setStatus(''), [source])
  async function copy() {
    try {
      await navigator.clipboard.writeText(source)
      setStatus('Copied')
    } catch {
      setStatus('Copy unavailable. Select the code to copy it.')
      setCode(true)
    }
  }
  function download() {
    const href = URL.createObjectURL(new Blob([source], { type: 'text/plain;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = href
    link.download = name.replaceAll('/', '__')
    link.click()
    requestAnimationFrame(() => URL.revokeObjectURL(href))
  }
  const expand = (expanded ? 'Condense ' : 'Expand ') + name
  return (
    <section className="file-preview" aria-label={name} data-expanded={expanded}>
      <div className="file-bar" ref={toolbar}>
        <div className="file-title">
          {label && <small>{label}</small>}
          <b>{name}</b>
        </div>
        <div className="file-tools">
          {hasPreview && (
            <div className="file-modes">
              <button type="button" aria-pressed={!code} onClick={() => setCode(false)}>
                <EyeIcon />
                Preview
              </button>
              <button type="button" aria-pressed={code} onClick={() => setCode(true)}>
                <CodeIcon />
                Code
              </button>
            </div>
          )}
          <button type="button" title={'Copy ' + name} aria-label={'Copy ' + name} onClick={copy}>
            {status === 'Copied' ? <CheckIcon /> : <CopyIcon />}
          </button>
          <button
            type="button"
            title={'Download ' + name}
            aria-label={'Download ' + name}
            onClick={download}
          >
            <DownloadSimpleIcon />
          </button>
          <button
            type="button"
            title={expand}
            aria-label={expand}
            aria-expanded={expanded}
            onClick={() => {
              if (expanded) toolbar.current?.scrollIntoView({ block: 'nearest' })
              setExpanded(!expanded)
            }}
          >
            {expanded ? <ArrowsInIcon /> : <ArrowsOutIcon />}
          </button>
        </div>
      </div>
      <div role="status">{status}</div>
      <div className="file-content" key={String(code)} data-code={!hasPreview || code} tabIndex={0}>
        {!code && lang === 'markdown' ? (
          <Handbook source={source} />
        ) : !code && lang === 'json' ? (
          <JsonTree value={JSON.parse(source)} />
        ) : (
          <Highlight source={source} lang={lang} />
        )}
      </div>
    </section>
  )
}

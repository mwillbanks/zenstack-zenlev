import { useId, useState } from 'react'
import type { MigrationGraph } from '../../../../src/migrate/graph'
import './graph.css'

interface RolloutGraphProps {
  readonly graph: MigrationGraph
  readonly selectedId?: string
  readonly onSelect?: (id: string) => void
  readonly applied?: readonly string[]
  readonly blocked?: readonly string[]
  readonly horizontal?: boolean
}

export function RolloutGraph({
  graph,
  selectedId,
  onSelect,
  applied = [],
  blocked = [],
  horizontal = false,
}: RolloutGraphProps) {
  const svgId = useId()
  const [localSelection, setLocalSelection] = useState<string>()
  const ids = [...graph.order, ...graph.replacements.keys()]
  const selected = graph.nodes.get(selectedId ?? localSelection ?? '')
  const position = new Map(ids.map((id, index) => [id, 58 + index * 65]))
  const depths = new Map<string, number>()
  const layers = new Map<number, string[]>()
  for (const id of horizontal ? graph.order : []) {
    const dependencies = graph.nodes.get(id)!.dependencies
    const depth = Math.max(-1, ...dependencies.map((dependency) => depths.get(dependency) ?? 0)) + 1
    depths.set(id, depth)
    const layer = layers.get(depth)
    if (layer) layer.push(id)
    else layers.set(depth, [id])
  }
  const horizontalPositions = new Map<string, { x: number; y: number }>()
  for (const [depth, layer] of layers) {
    const x = 76 + (408 * depth) / Math.max(1, layers.size - 1)
    layer.forEach((id, index) => {
      horizontalPositions.set(id, { x, y: layer.length === 1 ? 147 : 93 + index * 126 })
    })
  }
  for (const [id, replacement] of horizontal ? graph.replacements : []) {
    horizontalPositions.set(id, { x: horizontalPositions.get(replacement)!.x, y: 314 })
  }
  const state = (id: string) => {
    if (graph.replacements.has(id)) return 'Archived'
    if (applied.includes(id)) return 'Applied'
    if (blocked.includes(id)) return 'Blocked'
    return horizontal ? 'Eligible' : 'Pending'
  }
  const edges = ids.flatMap((id) => {
    const node = graph.nodes.get(id)!
    const replacement = graph.replacements.get(id)
    return replacement
      ? [
          { from: id, to: replacement, archived: true },
          ...(node.meta.dependsOn ?? []).map((from) => ({ from, to: id, archived: true })),
        ]
      : node.dependencies.map((from) => ({ from, to: id, archived: false }))
  })
  if (!ids.length) return <p>No migrations to display.</p>
  return (
    <figure className={horizontal ? 'rollout-graph rollout-graph-horizontal' : 'rollout-graph'}>
      <svg
        viewBox={horizontal ? '0 0 560 355' : `0 0 420 ${ids.length * 65 + 34}`}
        aria-labelledby={`${svgId}-title`}
      >
        <title id={`${svgId}-title`}>Migration prerequisites and archived history</title>
        <defs>
          <pattern id={`${svgId}-grid`} width="13" height="13" patternUnits="userSpaceOnUse">
            <circle cx="2" cy="2" r="1" className="rollout-grid-dot" />
          </pattern>
          <marker
            id={`${svgId}-arrow`}
            viewBox="0 0 8 8"
            refX="6"
            refY="4"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path d="M0 0L8 4L0 8Z" className="rollout-arrow" />
          </marker>
        </defs>
        <rect width="100%" height="100%" fill={`url(#${svgId}-grid)`} />
        {horizontal &&
          [...layers].map(([depth, layer]) => (
            <text
              key={depth}
              className="rollout-lane-label"
              x={horizontalPositions.get(layer[0]!)!.x}
              y="29"
              textAnchor="middle"
            >
              {graph.nodes.get(layer[0]!)!.meta.namespace.toUpperCase()}
            </text>
          ))}
        {edges.map(({ from, to, archived }, index) => {
          const start = position.get(from)
          const end = position.get(to)
          if (start === undefined || end === undefined) return null
          const x = 90 - (index % 7) * 10
          const source = horizontalPositions.get(from)
          const destination = horizontalPositions.get(to)
          const isReplacement = graph.replacements.get(from) === to
          const isSupersedes = isReplacement && horizontal
          const edgeLabel = isSupersedes
            ? 'Supersedes'
            : archived
              ? 'Archived link'
              : 'Prerequisite'
          const edgeTitle = `${edgeLabel}: ${isSupersedes ? to : from} → ${isSupersedes ? from : to}`
          if (horizontal && archived && !isReplacement) return null
          const curve =
            source &&
            destination &&
            (archived
              ? `M${destination.x + 51} ${destination.y} C${destination.x + 118} ${destination.y + 75} ${source.x + 118} ${source.y - 28} ${source.x + 55} ${source.y}`
              : `M${source.x + 65} ${source.y} C${source.x + 101} ${source.y} ${destination.x - 101} ${destination.y} ${destination.x - 68} ${destination.y}`)
          const active =
            !archived &&
            (horizontal
              ? applied.includes(from)
              : selected
                ? selected.id === to || selected.id === from
                : true)
          return (
            <path
              key={`${from}-${to}-${index}`}
              d={horizontal && curve ? curve : `M115 ${start} H${x} V${end} H111`}
              markerEnd={`url(#${svgId}-arrow)`}
              className={`rollout-edge${active ? ' is-active' : ''}${archived ? ' is-archived' : ''}`}
            >
              <title>{edgeTitle}</title>
            </path>
          )
        })}
        {ids.map((id) => {
          const node = graph.nodes.get(id)!
          const status = state(id)
          const point = horizontalPositions.get(id)
          const name = horizontal
            ? node.meta.name[0]!.toUpperCase() + node.meta.name.slice(1).replaceAll('-', ' ')
            : node.meta.name
          const activate = () => {
            setLocalSelection(id)
            onSelect?.(id)
          }
          return (
            <g
              key={id}
              transform={
                horizontal && point
                  ? `translate(${point.x} ${point.y})`
                  : `translate(115 ${position.get(id)})`
              }
              role="button"
              tabIndex={0}
              aria-label={`${name}, ${node.meta.namespace}, ${status}`}
              aria-pressed={selected?.id === id}
              data-state={status}
              className="rollout-node"
              onClick={activate}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                activate()
              }}
            >
              <rect
                width={horizontal ? 130 : 288}
                height="51"
                x={horizontal ? -65 : 0}
                y="-25"
                rx="11"
              />
              <text x={horizontal ? 0 : 15} y="-3" textAnchor={horizontal ? 'middle' : 'start'}>
                {name.length > 31 ? name.slice(0, 29) + '…' : name}
              </text>
              <text
                className="rollout-node-context"
                x={horizontal ? 0 : 15}
                y="15"
                textAnchor={horizontal ? 'middle' : 'start'}
              >
                {!horizontal && node.meta.namespace + ' · '}
                {status}
              </text>
            </g>
          )
        })}
      </svg>
      <figcaption aria-live="polite">
        {horizontal && (
          <span className="rollout-legend">
            Solid arrows: prerequisites. Dashed arrow: supersedes.
          </span>
        )}
        {selected
          ? `${selected.id} · ${state(selected.id)} · ${selected.supersededBy ? 'Replaced by ' + selected.supersededBy : selected.dependencies.length ? 'Requires ' + selected.dependencies.join(', ') : 'No migration prerequisites'}`
          : 'Select a migration to inspect its prerequisites. Dashed edges preserve history.'}
      </figcaption>
    </figure>
  )
}

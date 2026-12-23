// A diagram's page as SVG in the theme's colors: the one drawing the app, the published page, the
// thumbnails and a presentation share. Words are text and colors are names, never markup.

import { memo, type KeyboardEvent, type PointerEvent } from 'react'
import { nodeName, roundRect, type DrawnNode, type PageDrawing } from '@shared/diagram/drawing'
import { LABEL_SIZE } from '@shared/diagram/measure'
import './page-drawing.css'

/** Nodes and edges by their id and key. */
export interface Stream {
  nodes: ReadonlySet<string>
  edges: ReadonlySet<string>
}

export interface NodeHandlers {
  onPress: (id: string, event: PointerEvent | KeyboardEvent) => void
  onFocus?: (id: string) => void
  /** Goes to the nearest node that way. */
  onMove?: (id: string, key: string) => void
}

const NONE: ReadonlySet<string> = new Set()

function Lines({ drawn }: { drawn: DrawnNode }) {
  return drawn.lines.map((line, i) =>
    line.text === '' ? null : (
      <text key={i} x={line.x} y={line.y} textAnchor={drawn.anchor}>
        {line.text}
      </text>
    ),
  )
}

/**
 * The page's shapes in its own coordinates, for the `svg` around it to place. With `handlers` its
 * nodes can be pressed and reached by the keyboard; `stream` keeps what it names clear and lets
 * the rest step back.
 */
export const PageShapes = memo(function PageShapes({
  drawing,
  stream = null,
  selected = NONE,
  tabbable = null,
  handlers,
}: {
  drawing: PageDrawing
  stream?: Stream | null
  selected?: ReadonlySet<string>
  /** The node Tab goes to; the arrow keys go on from it. */
  tabbable?: string | null
  handlers?: NodeHandlers
}) {
  const act = (id: string, name: string) =>
    handlers
      ? {
          role: 'button',
          tabIndex: id === tabbable ? 0 : -1,
          'aria-label': name,
          'aria-pressed': selected.has(id),
          onClick: (event: React.MouseEvent) =>
            handlers.onPress(id, event as unknown as PointerEvent),
          onFocus: () => handlers.onFocus?.(id),
          onKeyDown: (event: KeyboardEvent) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              handlers.onPress(id, event)
            } else if (event.key.startsWith('Arrow') && !event.metaKey && !event.ctrlKey) {
              event.preventDefault()
              event.stopPropagation()
              handlers.onMove?.(id, event.key)
            }
          },
        }
      : {}
  const back = (on: boolean): true | undefined => (stream && !on ? true : undefined)
  return (
    <g className="kdg" data-live={handlers ? '' : undefined}>
      {drawing.lanes.map(({ node, title, strip, upright }) => {
        const cx = strip.x + strip.w / 2
        const cy = strip.y + strip.h / 2
        return (
          <g
            key={node.id}
            className="kdg-lane"
            data-node={node.id}
            data-color={node.color}
            data-selected={selected.has(node.id) || undefined}
          >
            <path className="kdg-lane__band" d={roundRect(node, 10)} />
            <g className="kdg-lane__head" {...act(node.id, nodeName(node))}>
              <path className="kdg-lane__strip" d={roundRect(strip, 10)} />
              <text
                x={cx}
                y={cy}
                dy="0.35em"
                textAnchor="middle"
                transform={upright ? `rotate(-90 ${cx} ${cy})` : undefined}
              >
                {title}
              </text>
            </g>
          </g>
        )
      })}
      {drawing.edges.map((edge) => (
        <g
          key={edge.key}
          className="kdg-edge"
          data-color={edge.edge.color}
          data-dashed={edge.edge.dashed || undefined}
          data-lit={stream?.edges.has(edge.key) || undefined}
          data-back={back(!!stream?.edges.has(edge.key))}
        >
          <path className="kdg-edge__line" d={edge.line} />
          {edge.heads && <path className="kdg-edge__head" d={edge.heads} />}
        </g>
      ))}
      {drawing.nodes.map((drawn) => {
        const { node } = drawn
        return (
          <g
            key={node.id}
            className="kdg-node"
            data-node={node.id}
            data-shape={node.shape}
            data-color={node.color}
            data-selected={selected.has(node.id) || undefined}
            data-back={back(!!stream?.nodes.has(node.id))}
            {...act(node.id, nodeName(node))}
          >
            {drawn.cut && <title>{node.text}</title>}
            {/* Loose words have no outline, so they are pressed on their box. */}
            {!drawn.outline && (
              <rect
                className="kdg-node__hit"
                x={node.x}
                y={node.y}
                width={node.w}
                height={node.h}
              />
            )}
            {drawn.outline && <path className="kdg-node__box" d={drawn.outline} />}
            {drawn.detail && <path className="kdg-node__detail" d={drawn.detail} />}
            <Lines drawn={drawn} />
          </g>
        )
      })}
      {drawing.edges.map(({ key, label }) =>
        label ? (
          <g key={key} className="kdg-label" data-back={back(!!stream?.edges.has(key))}>
            <path d={roundRect(label, 5)} />
            <text
              x={label.x + label.w / 2}
              y={label.y + label.h / 2 + LABEL_SIZE * 0.35}
              textAnchor="middle"
            >
              {label.text}
            </text>
          </g>
        ) : null,
      )}
    </g>
  )
})

/** The page whole, as large as its box allows but at most `most` times its size. */
export function PagePicture({
  drawing,
  title,
  margin = 32,
  most = 1.6,
}: {
  drawing: PageDrawing
  title: string
  margin?: number
  most?: number
}) {
  const { bounds } = drawing
  const width = bounds.w + 2 * margin
  const height = bounds.h + 2 * margin
  return (
    <svg
      role="img"
      aria-label={title}
      className="kdg-picture"
      viewBox={`${bounds.x - margin} ${bounds.y - margin} ${width} ${height}`}
      style={{ maxWidth: width * most, maxHeight: height * most }}
    >
      <PageShapes drawing={drawing} />
    </svg>
  )
}

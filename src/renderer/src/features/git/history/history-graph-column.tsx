import { memo, useMemo } from 'react'
import {
  HISTORY_GRAPH_DOT_RADIUS,
  HISTORY_GRAPH_LANE_SPACING,
  HISTORY_GRAPH_ROW_HEIGHT,
  HISTORY_GRAPH_STROKE_WIDTH,
  buildHistoryGraphGeometry,
  historyGraphColumnMetrics,
  historyLaneColorVar,
  type HistoryGraphRow,
} from '@shared/git-history-graph'
import { useUiScale } from '@renderer/lib/ui-scale'

export interface HistoryGraphColumnProps {
  rows: readonly HistoryGraphRow[]
  /** Returns whether a commit OID exists on a remote (`false` renders a hollow dot). */
  isOnRemote: (oid: string) => boolean
  /** Number of visible lanes determining the column width (at most 4 in the side panel). */
  laneCount: number
  /** First mounted virtual row index (inclusive). */
  startIndex: number
  /** Last mounted virtual row index (exclusive). */
  endIndex: number
  headOid: string | null
  hasMore: boolean
  /** Index of the inline-expanded commit row, or -1 when none is open. */
  expandedRowIndex?: number
  /** Measured height in CSS pixels of the inline-expanded details block. */
  expandedHeight?: number
  /** Horizontal offset in CSS pixels from the list's left edge. */
  leftOffset?: number
  /** Row height in logical CSS pixels at 100% scale. Defaults to 26. */
  baseRowHeight?: number
  /** Background CSS variable used to cut out hollow/merge/wip circles cleanly over lines. */
  surfaceFill?: string
}

/**
 * Reusable viewport-sliced SVG branch graph column shared by the narrow History tab and wider
 * commit table views. Renders lines at 1.6 px, lanes 14 px apart, and all five commit dot states:
 * dashed wip ring, hollow local-only, filled remote, HEAD outer halo, and merge double ring.
 */
export const HistoryGraphColumn = memo(function HistoryGraphColumn({
  rows,
  isOnRemote,
  laneCount,
  startIndex,
  endIndex,
  headOid,
  hasMore,
  expandedRowIndex = -1,
  expandedHeight = 0,
  leftOffset = 0,
  baseRowHeight = HISTORY_GRAPH_ROW_HEIGHT,
  surfaceFill = 'var(--bg-surface)',
}: HistoryGraphColumnProps) {
  const scale = useUiScale()
  const { padLeft, width: logicalWidth } = historyGraphColumnMetrics(laneCount)
  const logicalExpandedHeight = scale > 0 ? expandedHeight / scale : expandedHeight

  const geometry = useMemo(
    () =>
      buildHistoryGraphGeometry({
        rows,
        isOnRemote,
        startIndex,
        endIndex,
        rowHeight: baseRowHeight,
        laneSpacing: HISTORY_GRAPH_LANE_SPACING,
        padLeft,
        headOid,
        hasMore,
        expandedRowIndex,
        expandedHeight: logicalExpandedHeight,
      }),
    [
      rows,
      isOnRemote,
      startIndex,
      endIndex,
      baseRowHeight,
      padLeft,
      headOid,
      hasMore,
      expandedRowIndex,
      logicalExpandedHeight,
    ],
  )

  if (geometry.height <= 0 || geometry.nodes.length === 0) return null

  const logicalTop =
    startIndex * baseRowHeight +
    (expandedRowIndex >= 0 && startIndex > expandedRowIndex ? logicalExpandedHeight : 0)
  const pixelWidth = logicalWidth * scale
  const pixelHeight = geometry.height * scale
  const pixelTop = logicalTop * scale

  return (
    <svg
      aria-hidden="true"
      data-history-graph=""
      width={pixelWidth}
      height={pixelHeight}
      viewBox={`0 0 ${logicalWidth} ${geometry.height}`}
      className="pointer-events-none absolute top-0 z-1 overflow-visible"
      style={{
        left: leftOffset,
        transform: `translate3d(0, ${pixelTop}px, 0)`,
      }}
    >
      <g fill="none" strokeWidth={HISTORY_GRAPH_STROKE_WIDTH}>
        {geometry.paths.map((segment) => (
          <path
            key={`${segment.colorIndex}-${segment.dashed ? 'd' : 's'}`}
            d={segment.d}
            stroke={historyLaneColorVar(segment.colorIndex)}
            strokeDasharray={segment.dashed ? '2.5 3' : undefined}
          />
        ))}
      </g>

      {geometry.nodes.map((node) => {
        const color = historyLaneColorVar(node.colorIndex)
        return (
          <g key={node.oid} data-graph-node={node.kind} data-graph-head={node.isHead || undefined}>
            {node.isHead && (
              <>
                <circle cx={node.cx} cy={node.cy} r={7.5} fill={surfaceFill} />
                <circle cx={node.cx} cy={node.cy} r={7.5} fill={color} fillOpacity={0.18} />
              </>
            )}
            {node.kind === 'wip' ? (
              <circle
                cx={node.cx}
                cy={node.cy}
                r={4.25}
                fill={surfaceFill}
                stroke={color}
                strokeWidth={1.5}
                strokeDasharray="2.2 2.25"
              />
            ) : node.kind === 'merge' ? (
              <>
                <circle
                  cx={node.cx}
                  cy={node.cy}
                  r={HISTORY_GRAPH_DOT_RADIUS}
                  fill={surfaceFill}
                  stroke={color}
                  strokeWidth={1.5}
                />
                <circle cx={node.cx} cy={node.cy} r={1.9} fill={color} />
              </>
            ) : node.kind === 'local' ? (
              <circle
                cx={node.cx}
                cy={node.cy}
                r={3.9}
                fill={surfaceFill}
                stroke={color}
                strokeWidth={1.75}
              />
            ) : (
              <circle cx={node.cx} cy={node.cy} r={HISTORY_GRAPH_DOT_RADIUS} fill={color} />
            )}
          </g>
        )
      })}
    </svg>
  )
})

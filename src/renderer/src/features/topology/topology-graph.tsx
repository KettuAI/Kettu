import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type ReactNode,
} from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import { CloudIcon, CloudServerIcon, ServerStack01Icon } from '@hugeicons/core-free-icons'
import { useReducedMotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { TopoEnd, Topology } from '@shared/remote/topology'
import {
  BAND,
  boxOf,
  cardRoom,
  CHIP_H,
  columnsOf,
  edgePoint,
  hopPoint,
  idleSpecs,
  layoutEdges,
  layoutMore,
  linkSpecs,
  place,
  relaySides,
  standbyRelays,
  type EdgeGeom,
  type GraphLayout,
  type Hop,
  type Point,
  type NodeBox,
  type Unfolded,
} from '@shared/remote/topology-layout'
import {
  MORE_RELAYS,
  poolNodeOf,
  poolNodes,
  poolOfNode,
  relayBand,
  type PoolNode,
} from '@shared/remote/topology-relays'
import { Trans } from '@renderer/components/trans'
import { isWeb } from '@renderer/lib/platform'
import {
  isPageHidden,
  isWindowBlurred,
  subscribePageVisibility,
  subscribeWindowBlurred,
} from '@renderer/lib/page-visibility'
import { DeviceIcon, HostIcon } from '../settings/remote-parts'
import { kindLabel } from '../settings/remote-text'
import {
  directionText,
  LEGEND_ORDER,
  otherCenter,
  pathColor,
  poolRelaysText,
  relayName,
  rttText,
  viaName,
  viaShort,
  type T,
} from './labels'
import './topology.css'
import { nextLoopFrame } from '@renderer/lib/beat'

export type Focus = { node: string } | { edge: string } | null

interface Hot {
  nodes: Set<string>
  edges: Set<string>
}

function hotFor(focus: Focus, edges: EdgeGeom[], center: string | null): Hot | null {
  if (!focus) return null
  const nodes = new Set<string>()
  const hot = new Set<string>()
  const touch = (edge: EdgeGeom): void => {
    hot.add(edge.key)
    for (const [a, b] of edge.hops) {
      nodes.add(a)
      nodes.add(b)
    }
  }
  if ('edge' in focus) {
    const edge = edges.find((entry) => entry.key === focus.edge)
    if (!edge) return null
    for (const entry of edges) {
      if (entry === edge || (edge.link && entry.link?.id === edge.link.id)) touch(entry)
    }
    return { nodes, edges: hot }
  }
  if (focus.node === center) return null
  for (const edge of edges) {
    if (edge.hops.some(([a, b]) => a === focus.node || b === focus.node)) touch(edge)
  }
  // A pool that only standby paths would use, with none of them drawn, dims nothing.
  if (hot.size === 0 && poolOfNode(focus.node)) return null
  nodes.add(focus.node)
  return { nodes, edges: hot }
}

const NO_EDGES: EdgeGeom[] = []
const NO_RELAYS: ReadonlySet<string> = new Set()

/** After how many nodes the rest come in together, so that a long column is there at once. */
const STAGGERED = 8

interface GraphProps {
  topology: Topology
  layout: GraphLayout
  selected?: string | null
  showStandby?: boolean
  zoom?: number
  /** A node or an edge's far end was clicked; null for the canvas, or the card's folded devices. */
  onPick?: (id: string | null) => void
  /** The chip that counts the relays not in use was clicked. */
  onRelays?: () => void
  /** Whether the center computer runs remote access, for its line. */
  remoteOn?: boolean
  /** What the left column says when no device is connected. */
  empty?: ReactNode
}

/**
 * The topology as a node-flow graph: the relay pools in use above, devices left, the center,
 * computers right.
 */
export function TopologyGraph({
  topology,
  layout,
  selected = null,
  showStandby = false,
  zoom = 1,
  onPick,
  onRelays,
  remoteOn = true,
  empty,
}: GraphProps) {
  const { t, i18n } = useTranslation('settings')
  const stage = useRef<HTMLDivElement>(null)
  const nodeRefs = useRef(new Map<string, HTMLElement>())
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [sizes, setSizes] = useState<Record<string, { w: number; h: number }>>({})
  const [hover, setHover] = useState<Focus>(null)
  /** The node the keyboard is on, which shows what hovering it does. */
  const [keyed, setKeyed] = useState<string | null>(null)
  const reduce = useReducedMotionConfig() === true
  const compact = layout === 'compact'
  /** Kept here, so that a new reading of the connections folds nothing back. */
  const [unfolded, setUnfolded] = useState<Unfolded>({ left: false, right: false })
  const toggle = (side: keyof Unfolded): void =>
    setUnfolded((before) => ({ ...before, [side]: !before[side] }))
  const columns = useMemo(
    () => columnsOf(topology, layout, unfolded, selected),
    [topology, layout, unfolded, selected],
  )
  const width = size.w || 720
  const metrics = BAND[compact ? 'compact' : 'full']
  const bandWidth = Math.max(0, width - 2 * (metrics.side + metrics.pad))
  const said = bandText(topology, t)
  const band = useMemo(
    () =>
      relayBand({
        topology,
        wanted: showStandby && !compact ? standbyRelays(topology) : NO_RELAYS,
        sides: relaySides(topology, columns),
        width: bandWidth,
        gap: metrics.gap,
        row: metrics.row,
        chipH: CHIP_H,
        label: compact ? 0 : lineWidth(t('remote.topology.cloud'), 11) + 18,
        empty: lineWidth(said, 12),
        nodeWidth: (node) => poolWidth(node, t, i18n.language, compact),
        chipWidth: (more, whole) => lineWidth(moreRelaysText(more, whole, t), 11) + 19,
      }),
    [topology, columns, showStandby, bandWidth, metrics, compact, said, t, i18n.language],
  )
  const shownIds = useMemo(
    () => [
      ...(columns.center ? [columns.center] : []),
      ...band.pools.map((node) => node.id),
      ...columns.left,
      ...columns.right,
      ...columns.tiles,
    ],
    [columns, band],
  )
  const shown = useMemo(() => new Set(shownIds), [shownIds])
  const pools = useMemo(() => new Map(band.pools.map((node) => [node.id, node])), [band])
  const slots = useMemo(() => new Map(band.slots.map((slot) => [slot.id, slot])), [band])
  const ends = useMemo(() => new Map(topology.ends.map((end) => [end.id, end])), [topology])

  useLayoutEffect(() => {
    const element = stage.current
    if (!element) return
    const read = (): void => {
      const next = { w: element.clientWidth, h: element.clientHeight }
      setSize((before) => (before.w === next.w && before.h === next.h ? before : next))
    }
    read()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // Measured after each render that may change a node's size, before the browser paints.
  useLayoutEffect(() => {
    let changed = false
    const next: Record<string, { w: number; h: number }> = {}
    for (const id of shownIds) {
      const element = nodeRefs.current.get(id)
      const measured = { w: element?.offsetWidth ?? 0, h: element?.offsetHeight ?? 0 }
      next[id] = measured
      const before = sizes[id]
      if (!before || before.w !== measured.w || before.h !== measured.h) changed = true
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- measures the nodes before paint
    if (changed || Object.keys(sizes).length !== shownIds.length) setSizes(next)
  }, [shownIds, sizes, topology, zoom, i18n.language])

  const stageHeight = size.h || (compact ? 300 : 640)
  const placement = useMemo(
    () => place(layout, columns, band, sizes, width, stageHeight),
    [layout, columns, band, sizes, width, stageHeight],
  )
  const height = Math.max(stageHeight, placement.height)
  const room = layout === 'full' ? cardRoom(width) : null
  const columnRoom = room === null ? undefined : `min(260px, ${room}px)`
  const scrolls = !compact && (placement.height > stageHeight || zoom > 1)

  // Zooming keeps what is in the middle of the stage there.
  const zoomed = useRef(zoom)
  useLayoutEffect(() => {
    const element = stage.current
    const by = zoom / zoomed.current
    zoomed.current = zoom
    if (!element || by === 1) return
    const { scrollLeft, scrollTop, clientWidth, clientHeight } = element
    element.scrollLeft = (scrollLeft + clientWidth / 2) * by - clientWidth / 2
    element.scrollTop = (scrollTop + clientHeight / 2) * by - clientHeight / 2
  }, [zoom])
  const boxes = useMemo(() => {
    const map = new Map<string, NodeBox>()
    for (const [id, anchor] of placement.anchors) {
      map.set(id, boxOf(id, anchor, sizes[id] ?? { w: 0, h: 0 }))
    }
    return map
  }, [placement, sizes])
  const measured = shownIds.every((id) => (sizes[id]?.w ?? 0) > 0)

  // What was under the pointer or picked can leave the graph, and nothing then tells it so.
  const picked = selected ? poolNodeOf(topology)(selected) : null
  const focus = useMemo<Focus>(() => {
    for (const at of [hover, keyed ? { node: keyed } : null]) {
      if (at && ('edge' in at || boxes.has(at.node))) return at
    }
    return picked && boxes.has(picked) ? { node: picked } : null
  }, [hover, keyed, picked, boxes])
  const self = useMemo(
    () => topology.center ?? topology.ends.find((end) => end.self)?.id ?? null,
    [topology],
  )
  const links = useMemo(
    () => (measured ? layoutEdges(linkSpecs(topology, shown), boxes, placement.ways, self) : null),
    [measured, topology, shown, boxes, placement, self],
  )
  // Laid out on their own, so that hovering moves none of the lines that are there.
  const near = focus && 'node' in focus && focus.node !== columns.center ? focus.node : null
  const idle = useMemo(() => {
    if (!links) return NO_EDGES
    const nodes = new Set([near, picked].filter((id) => id !== null))
    const specs = idleSpecs(topology, shown, { showStandby, near: nodes, compact })
    return layoutMore(specs, links.plan, boxes, placement.ways, self)
  }, [links, topology, shown, showStandby, near, picked, compact, boxes, placement, self])
  const edges = useMemo(() => [...idle, ...(links?.edges ?? NO_EDGES)], [idle, links])
  // The connections' labels take their places before the idle paths' ones.
  const pilled = useMemo(() => [...(links?.edges ?? NO_EDGES), ...idle], [idle, links])
  const hot = useMemo(() => hotFor(focus, edges, columns.center), [focus, edges, columns.center])

  const pick = (id: string | null): void => onPick?.(id)
  const farEnd = (edge: EdgeGeom): string | null => {
    if (edge.link) return edge.link.from === topology.center ? edge.link.to : edge.link.from
    return edge.hops[0]?.[1] ?? null
  }

  const style = {
    '--topo-zoom': zoom,
    '--topo-least': `${placement.height}px`,
    '--topo-band-extra': `${band.height - metrics.row.y - metrics.row.h - metrics.row.bottom}px`,
  } as CSSProperties
  const centerName = otherCenter(topology)
  const nothingLeft = columns.left.length === 0 && columns.tiles.length === 0
  /** Said in place of the left column, unless its folded devices are all there is to say. */
  const leftText =
    nothingLeft && (empty || columns.more === 0) ? (empty ?? t('remote.topology.empty')) : null
  const emptyLeft = compact ? 14 : 34
  const centerBox = columns.center ? boxes.get(columns.center) : undefined
  const moreSlot = slots.get(MORE_RELAYS)
  const leftMore = (style?: CSSProperties): ReactNode => (
    <MoreChip
      label={t(columns.moreOffline ? 'remote.topology.offlineCount' : 'remote.topology.more', {
        count: columns.more,
      })}
      unfolded={compact ? undefined : unfolded.left}
      style={style}
      onClick={() => (compact ? pick(null) : toggle('left'))}
    />
  )

  return (
    <div
      ref={stage}
      className="topo-stage"
      data-layout={layout}
      data-focus={hot ? '' : undefined}
      data-scroll={scrolls ? '' : undefined}
      data-zoomed={scrolls && zoom > 1 ? '' : undefined}
      onClick={() => pick(null)}
      style={style}
    >
      <div className="topo-world">
        <div
          className="topo-cloud"
          data-stacked={band.stacked ? '' : undefined}
          style={{
            left: placement.cloud.x,
            top: placement.cloud.y,
            width: placement.cloud.w,
            height: placement.cloud.h,
          }}
        >
          {!compact && (
            <span className="topo-cloud__label">
              <HugeiconsIcon icon={CloudIcon} size={13} strokeWidth={1.9} aria-hidden />
              {t('remote.topology.cloud')}
            </span>
          )}
          {band.pools.length === 0 && <span className="topo-cloud__empty">{said}</span>}
        </div>
        {moreSlot && (
          <button
            type="button"
            className="topo-more topo-more--relays"
            style={{
              right: width - (placement.cloud.x + metrics.pad + moreSlot.x + moreSlot.w / 2),
              top: placement.cloud.y + moreSlot.y,
              maxWidth: moreSlot.w,
            }}
            onClick={(event) => {
              event.stopPropagation()
              onRelays?.()
            }}
          >
            {moreRelaysText(band.more, band.pools.length === 0, t)}
          </button>
        )}
        {placement.zones.left && leftText === null && (
          <span
            className="topo-zone"
            style={{
              left: placement.zones.left.x,
              top: placement.zones.left.y,
              // A long name stays in its half, clear of the right column's heading.
              maxWidth: width / 2 - placement.zones.left.x,
            }}
          >
            {layout === 'fleet' ? (
              t('remote.topology.zoneDevices')
            ) : centerName === null ? (
              t('remote.topology.zoneIn')
            ) : (
              <Trans
                t={t}
                i18nKey="remote.topology.zoneInOther"
                values={{ name: centerName }}
                components={{ name: <span className="topo-zone__name" title={centerName} /> }}
              />
            )}
          </span>
        )}
        {placement.zones.right && columns.right.length > 0 && (
          <span
            className="topo-zone"
            data-right=""
            style={{ right: width - placement.zones.right.x, top: placement.zones.right.y }}
          >
            {/* Around another computer, the only one drawn beside it is this one. */}
            {t(centerName === null ? 'remote.topology.zoneOut' : 'remote.topology.thisComputer')}
          </span>
        )}
        <svg className="topo-svg" width={width} height={height} aria-hidden>
          <g>
            {edges.map((edge) => (
              <Edge
                key={edge.key}
                edge={edge}
                compact={compact}
                hot={hot?.edges.has(edge.key) ?? false}
                onHover={(on) => setHover(on ? { edge: edge.key } : null)}
                onPick={() => pick(farEnd(edge))}
              />
            ))}
          </g>
          {!reduce && (
            <>
              <Particles edges={links?.edges ?? NO_EDGES} hot={hot} compact={compact} />
              <Particles edges={idle} hot={hot} compact={compact} />
            </>
          )}
        </svg>
        {shownIds.map((id, index) => {
          const box = boxes.get(id)
          const place = {
            left: box?.x ?? 0,
            top: box?.y ?? 0,
            maxWidth: slots.get(id)?.w ?? (id === columns.center ? undefined : columnRoom),
            visibility: measured ? undefined : ('hidden' as const),
          }
          const measure = (element: HTMLElement | null): void => {
            if (element) nodeRefs.current.set(id, element)
            else nodeRefs.current.delete(id)
          }
          const watch = {
            onMouseEnter: () => setHover({ node: id }),
            onMouseLeave: () => setHover(null),
            onFocus: (event: FocusEvent) => {
              if (event.target.matches(':focus-visible')) setKeyed(id)
            },
            onBlur: () => setKeyed(null),
          }
          const pool = pools.get(id)
          const end = ends.get(id)
          const node = pool ? (
            <PoolCard pool={pool} t={t} language={i18n.language} compact={compact} />
          ) : end ? (
            <EndNode
              end={end}
              t={t}
              center={id === columns.center}
              tile={layout === 'fleet' && end.kind === 'computer'}
              compact={compact}
              remoteOn={remoteOn}
            />
          ) : null
          if (!node) return null
          const kind = pool ? 'relay' : id === columns.center ? 'host' : 'end'
          return (
            <div
              key={id}
              ref={measure}
              role="button"
              tabIndex={0}
              aria-label={end?.name ?? (pool ? t(`remote.topology.path.${pool.pool}`) : id)}
              className="topo-node"
              data-kind={kind}
              data-tile={layout === 'fleet' && end?.kind === 'computer' ? '' : undefined}
              data-account={end?.account}
              data-state={
                pool?.relays[0]?.state === 'down'
                  ? 'down'
                  : end && !end.online
                    ? 'offline'
                    : undefined
              }
              data-idle={pool?.idle ? '' : undefined}
              data-selected={picked === id ? '' : undefined}
              data-hot={hot?.nodes.has(id) ? '' : undefined}
              data-pool={pool?.pool}
              style={{
                ...place,
                ['--d' as string]: `${80 + Math.min(index, STAGGERED) * 45}ms`,
                ...(pool ? { ['--c' as string]: pathColor(pool.pool) } : {}),
              }}
              {...watch}
              onClick={(event) => {
                event.stopPropagation()
                pick(id)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  pick(id)
                }
              }}
            >
              {node}
            </div>
          )
        })}
        {leftText !== null && (
          <div
            className="topo-empty"
            style={{
              left: emptyLeft,
              top: (!compact && placement.zones.left?.y) || placement.top + 8,
              // Wraps before the center node rather than running under it.
              maxWidth: Math.max(140, Math.min(240, (centerBox?.x ?? 280) - emptyLeft - 20)),
            }}
          >
            <p>{leftText}</p>
            {columns.more > 0 && leftMore()}
          </div>
        )}
        {placement.more &&
          leftText === null &&
          leftMore({ left: placement.more.x, top: placement.more.y })}
        {placement.moreRight && (
          <MoreChip
            label={t('remote.topology.more', { count: columns.moreRight })}
            unfolded={unfolded.right}
            style={{ right: width - placement.moreRight.x, top: placement.moreRight.y }}
            onClick={() => toggle('right')}
          />
        )}
        {!compact && measured && (
          <Pills edges={pilled} topology={topology} hot={hot} t={t} layout={layout} boxes={boxes} />
        )}
        {compact && hover && 'node' in hover && boxes.has(hover.node) && (
          <Tip
            id={hover.node}
            box={boxes.get(hover.node)!}
            width={width}
            height={height}
            topology={topology}
            t={t}
            language={i18n.language}
            remoteOn={remoteOn}
          />
        )}
      </div>
    </div>
  )
}

/** The chip under a column that shows the ends it folds, and folds them again. */
function MoreChip({
  label,
  unfolded,
  style,
  onClick,
}: {
  label: string
  /** Absent for the card's, which opens the full view instead. */
  unfolded?: boolean
  style?: CSSProperties
  onClick: () => void
}) {
  const { t } = useTranslation('settings')
  const chip = useRef<HTMLButtonElement>(null)
  const was = useRef(unfolded)
  // Folding a long column takes the chip far up, away from the part that was scrolled to.
  useLayoutEffect(() => {
    if (was.current && !unfolded) chip.current?.scrollIntoView({ block: 'nearest' })
    was.current = unfolded
  }, [unfolded])
  return (
    <button
      ref={chip}
      type="button"
      className="topo-more"
      aria-expanded={unfolded}
      style={style}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      {unfolded ? t('remote.topology.fold') : label}
    </button>
  )
}

function Edge({
  edge,
  compact,
  hot,
  onHover,
  onPick,
}: {
  edge: EdgeGeom
  compact: boolean
  hot: boolean
  onHover: (on: boolean) => void
  onPick: () => void
}) {
  const color = edge.state === 'failed' ? pathColor('fail') : pathColor(edge.path)
  // A new path for a link draws in from its start, as when the link moved to it.
  const route = edge.link ? `${edge.link.via}|${edge.link.relay ?? ''}` : ''
  return (
    <g className="topo-edge" data-hot={hot ? '' : undefined}>
      {edge.geo.map((hop, index) => {
        // One under the pointer is drawn whole, over the trunk another link draws and that dims.
        const d = hot ? hop.d : hop.own
        if (!d) return null
        const draws = edge.state === 'active' && edge.path !== 'p2p'
        return (
          <g key={`${index}|${route}`} style={{ ['--c' as string]: color }}>
            {edge.state === 'active' && !compact && (
              <path d={d} className="topo-line topo-line--glow" />
            )}
            <path
              d={d}
              className="topo-line"
              data-state={edge.state}
              data-path={edge.path}
              data-draw={draws ? '' : undefined}
              pathLength={draws ? 1 : undefined}
            />
            {[hop.p, hop.q].map((point, end) => (
              <circle
                key={end}
                cx={point.x}
                cy={point.y}
                r={compact ? 2.4 : 3.2}
                className="topo-port"
                data-faint={edge.state !== 'active' ? '' : undefined}
              />
            ))}
            {hop.own && (
              <path
                d={hop.own}
                className="topo-hit"
                onMouseEnter={() => onHover(true)}
                onMouseLeave={() => onHover(false)}
                onClick={(event) => {
                  event.stopPropagation()
                  onPick()
                }}
              />
            )}
          </g>
        )
      })}
    </g>
  )
}

interface Particle {
  edge: EdgeGeom
  offset: number
  speed: number
  reverse: boolean
  pulse: boolean
}

/** Data on its way: dots along the active links, faster on a lower round trip. */
function Particles({
  edges,
  hot,
  compact,
}: {
  edges: EdgeGeom[]
  hot: Hot | null
  compact: boolean
}) {
  const group = useRef<SVGGElement>(null)
  const particles = useMemo(() => {
    const list: Particle[] = []
    for (const edge of edges) {
      let count = 0
      let speed = 0
      if (edge.state === 'active' && edge.link) {
        count = 2 + (edge.geo.length > 1 ? 1 : 0)
        speed = Math.max(50, 150 - (edge.link.rtt ?? 40) * 1.2) * (compact ? 0.7 : 1)
      } else if (
        edge.state === 'signal' ||
        (edge.state === 'standby' && edge.link?.via === 'p2p')
      ) {
        count = 1
        speed = 40
      }
      for (let i = 0; i < count; i++) {
        list.push({
          edge,
          offset: i / Math.max(1, count),
          speed,
          // Toward this computer mostly; a link used both ways flows both ways.
          reverse: i % 3 === 2,
          pulse: edge.state !== 'active',
        })
      }
    }
    return list
  }, [edges, compact])
  const hotRef = useRef(hot)
  useEffect(() => {
    hotRef.current = hot
  }, [hot])
  useEffect(() => {
    const root = group.current
    if (!root || particles.length === 0 || typeof requestAnimationFrame === 'undefined') return
    const dots = Array.from(root.querySelectorAll<SVGCircleElement>('circle'))
    let start = performance.now()
    let cancel: (() => void) | null = null
    let restedAt: number | null = null
    const step = (now: number): void => {
      cancel = null
      if (restedAt !== null) {
        start += now - restedAt
        restedAt = null
      }
      const seconds = (now - start) / 1000
      particles.forEach((particle, index) => {
        const dot = dots[index * 2 + 1]
        const halo = dots[index * 2]
        if (!dot || !halo) return
        const { edge } = particle
        let f: number
        let alpha: number
        if (particle.pulse) {
          const period = 2.6
          const phase = ((seconds + particle.offset * period) % period) / period
          f = Math.min(1, phase * 1.6)
          alpha = phase < 0.62 ? Math.sin(Math.min(1, phase / 0.62) * Math.PI) : 0
        } else {
          const duration = edge.length / particle.speed
          f = (((seconds / duration + particle.offset) % 1) + 1) % 1
          alpha = Math.min(1, f * 8, (1 - f) * 8)
        }
        if (particle.reverse) f = 1 - f
        const point = edgePoint(edge, f)
        if (!point) return
        const lit = !hotRef.current || hotRef.current.edges.has(edge.key)
        const a = alpha * (lit ? 1 : 0.12)
        for (const circle of [dot, halo]) {
          circle.setAttribute('cx', point.x.toFixed(1))
          circle.setAttribute('cy', point.y.toFixed(1))
        }
        dot.style.opacity = String(a)
        halo.style.opacity = String(a * 0.16)
      })
      // The dots rest with the window's other decorative motion and go on from where they stopped.
      if (isWindowBlurred() || isPageHidden()) restedAt = now
      else cancel = nextLoopFrame(step)
    }
    const wake = () => {
      if (!isWindowBlurred() && !isPageHidden() && !cancel) cancel = nextLoopFrame(step)
    }
    if (!isWindowBlurred() && !isPageHidden()) cancel = nextLoopFrame(step)
    const unsubscribeBlur = subscribeWindowBlurred(wake)
    const unsubscribeVis = subscribePageVisibility(wake)
    return () => {
      unsubscribeBlur()
      unsubscribeVis()
      cancel?.()
    }
  }, [particles])
  return (
    <g ref={group} className="topo-particles">
      {particles.map((particle, index) => {
        const color = pathColor(particle.edge.path)
        const active = particle.edge.state === 'active'
        return (
          <g key={index} style={{ ['--c' as string]: color }}>
            <circle r={active ? (compact ? 4.5 : 6) : 3.5} className="topo-dot" opacity={0} />
            <circle r={active ? (compact ? 2.1 : 2.7) : 1.8} className="topo-dot" opacity={0} />
          </g>
        )
      })}
    </g>
  )
}

/** The edge labels of the full views: kind and round trip, standby, not responding. */
interface Rect {
  x: number
  y: number
  w: number
  h: number
}

const PILL_H = 18
/** How far from its place, along its hop's own part, a pill looks for room: the nearest first. */
const PILL_TRIES = Array.from({ length: 24 }, (_, i) => i * 0.04).flatMap((by) => [-by, by])

/** A rough width of a pill's text, enough to keep it off the nodes and the other pills. */
function pillWidth(text: string): number {
  let width = 16
  for (const char of text) width += char.charCodeAt(0) > 0x2e80 ? 10.5 : 6.2
  return width
}

const apart = (a: Rect, b: Rect): boolean =>
  a.x >= b.x + b.w || b.x >= a.x + a.w || a.y >= b.y + b.h || b.y >= a.y + a.h

/** Whether a line runs through a rectangle; its pieces are straight or the short steps of a turn. */
const crossed = (rect: Rect, line: readonly Point[]): boolean =>
  line.some((q, i) => {
    const p = line[i - 1]
    if (!p) return false
    const x = Math.min(p.x, q.x)
    const y = Math.min(p.y, q.y)
    return !apart(rect, { x, y, w: Math.abs(p.x - q.x) || 0.1, h: Math.abs(p.y - q.y) || 0.1 })
  })

/** Where along its hop's own part a pill of `text` is `clear`, or null when it is nowhere. */
function pillSpot(hop: Hop, share: number | null, text: string, clear: (rect: Rect) => boolean) {
  const w = pillWidth(text) + 4
  const own = hop.ownTo - hop.ownFrom
  const at = share === null ? hop.label : hop.ownFrom + own * share
  for (const shift of PILL_TRIES) {
    const point = hopPoint(hop, Math.min(hop.ownTo, Math.max(hop.ownFrom, at + own * shift)))
    const rect = { x: point.x - w / 2, y: point.y - PILL_H / 2 - 2, w, h: PILL_H + 4 }
    if (clear(rect)) return { point, rect, text }
  }
  return null
}

interface Pill {
  edge: EdgeGeom
  kind?: 'standby' | 'fail'
  text: string
  point: Point
}

/**
 * The pills beside the lines. None covers a node or another pill, and one that would cover another
 * link's line shows its round trip alone when that fits.
 */
function placePills(
  edges: EdgeGeom[],
  topology: Topology,
  t: T,
  layout: GraphLayout,
  boxes: Map<string, NodeBox>,
): Pill[] {
  const taken: Rect[] = [...boxes.values()]
  // Only the lines that are always drawn, so a pill stays where it is when others show.
  const drawn = edges.filter((edge) => edge.state === 'active' || edge.state === 'failed')
  const pills: Pill[] = []
  for (const edge of edges) {
    const link = edge.link
    if (!link || edge.state === 'signal') continue
    let hop = edge.geo[0]
    let at: number | null = null
    let texts: string[]
    let kind: Pill['kind']
    if (edge.state === 'standby') {
      at = 0.32
      texts = [t('remote.topology.standby')]
      kind = 'standby'
    } else {
      if (layout === 'fleet' && link.relay) continue
      // On the hop only this link takes: the device's, or the far computer's.
      const index = link.relay ? (link.from === topology.center ? 1 : 0) : 0
      hop = edge.geo[Math.min(index, edge.geo.length - 1)]
      if (!hop?.own) continue
      if (edge.state === 'failed') {
        texts = [t('remote.topology.failed')]
        kind = 'fail'
      } else {
        const rtt = rttText(t, link)
        const via = link.relay ? null : viaShort(t, link.via)
        texts = [[via, rtt].filter(Boolean).join(' · '), ...(rtt ? [rtt] : [])]
      }
    }
    if (!hop || !texts[0]) continue
    const place = hop
    const free = (rect: Rect): boolean => taken.every((box) => apart(rect, box))
    const offLines = (rect: Rect): boolean =>
      free(rect) &&
      !drawn.some((other) => other !== edge && other.geo.some((way) => crossed(rect, way.line)))
    const spot =
      texts.map((text) => pillSpot(place, at, text, offLines)).find((found) => found !== null) ??
      pillSpot(place, at, texts[0], free)
    if (!spot) continue
    taken.push(spot.rect)
    pills.push({ edge, text: spot.text, point: spot.point, ...(kind ? { kind } : {}) })
  }
  return pills
}

function Pills({
  edges,
  topology,
  hot,
  t,
  layout,
  boxes,
}: {
  edges: EdgeGeom[]
  topology: Topology
  hot: Hot | null
  t: T
  layout: GraphLayout
  boxes: Map<string, NodeBox>
}) {
  const pills = useMemo(
    () => placePills(edges, topology, t, layout, boxes),
    [edges, topology, t, layout, boxes],
  )
  return (
    <div className="topo-pills">
      {pills.map(({ edge, kind, text, point }) => (
        <span
          key={edge.key}
          className="topo-pill"
          data-kind={kind}
          data-hot={hot?.edges.has(edge.key) ? '' : undefined}
          style={{
            left: point.x,
            top: point.y,
            ['--c' as string]: edge.state === 'failed' ? pathColor('fail') : pathColor(edge.path),
          }}
        >
          {text}
        </span>
      ))}
    </div>
  )
}

/** How many relays no node names: "35 more relays", or all of them on standby. */
const moreRelaysText = (more: number, whole: boolean, t: T): string =>
  t(whole ? 'remote.topology.idleRelays' : 'remote.topology.moreRelays', { count: more })

/** What the band says while no connection runs through a relay. */
function bandText(topology: Topology, t: T): string {
  if (topology.relays.length === 0) return t('remote.topology.noRelays')
  return t(topology.links.length > 0 ? 'remote.topology.allDirect' : 'remote.topology.noneRelayed')
}

/** A pool's line in the card: "Premium pool · Hangzhou 2", or how many relays are in use. */
function poolShort(pool: PoolNode, t: T, language: string): string {
  const { relays } = pool
  const which =
    relays.length === 1
      ? relayName(relays[0], language)
      : t('remote.topology.meta.relays', { count: relays.length })
  return `${t(`remote.topology.legend.${pool.pool}`)} · ${which}`
}

/** The line under a pool's name: the relays in use and, for one, its round trip. */
function poolLine(pool: PoolNode, t: T, language: string): string {
  const text = poolRelaysText(t, pool.relays, language)
  return pool.idle ? `${text} · ${t('remote.topology.standby')}` : text
}

/** About the room a line of `size` pixels takes, a little generous, before it is drawn. */
function lineWidth(text: string, size: number): number {
  let em = 0
  for (const char of text) {
    if (char.charCodeAt(0) > 0x2e80) em += 1.02
    else if (/[MW@%mw]/.test(char)) em += 0.92
    else if (/[A-Z]/.test(char)) em += 0.7
    else em += /[ .,·:;'|Iijlrtf()-]/.test(char) ? 0.33 : 0.6
  }
  return Math.ceil(em * size)
}

/** A pool node's width, for sharing out the band: its text beside its icon, up to a limit. */
function poolWidth(pool: PoolNode, t: T, language: string, compact: boolean): number {
  if (compact) return Math.min(190, lineWidth(poolShort(pool, t, language), 11.5) + 31)
  const name = lineWidth(t(`remote.topology.path.${pool.pool}`), 13)
  return Math.min(280, Math.max(name, lineWidth(poolLine(pool, t, language), 11.5)) + 60)
}

function PoolCard({
  pool,
  t,
  language,
  compact,
}: {
  pool: PoolNode
  t: T
  language: string
  compact: boolean
}) {
  if (compact) {
    return (
      <>
        <span className="topo-rdot" aria-hidden />
        <span className="topo-node__name">{poolShort(pool, t, language)}</span>
      </>
    )
  }
  return (
    <>
      <span className="topo-node__icon" aria-hidden>
        <HugeiconsIcon
          icon={pool.pool === 'own' ? ServerStack01Icon : CloudServerIcon}
          size={15}
          strokeWidth={1.9}
        />
      </span>
      <span className="topo-node__text">
        <span className="topo-node__name">{t(`remote.topology.path.${pool.pool}`)}</span>
        <span className="topo-node__sub">{poolLine(pool, t, language)}</span>
      </span>
    </>
  )
}

function EndNode({
  end,
  t,
  center,
  tile,
  compact,
  remoteOn,
}: {
  end: TopoEnd
  t: T
  center: boolean
  tile: boolean
  compact: boolean
  remoteOn: boolean
}) {
  const icon =
    end.kind === 'device' ? (
      <DeviceIcon
        device={{ kind: end.type, model: '', platform: end.system ?? '' }}
        className="topo-glyph"
      />
    ) : (
      <HostIcon platform={end.type} className="topo-glyph" />
    )
  const sub =
    end.kind === 'device'
      ? [kindLabel(t, end.type), end.system].filter(Boolean).join(' · ')
      : center
        ? t(remoteOn ? 'remote.topology.tip.hostOn' : 'remote.topology.tip.hostOff')
        : end.account
          ? t(`remote.topology.account.${end.account}`)
          : end.report === 'old'
            ? t('remote.topology.oldHost')
            : !end.online
              ? t('remote.topology.offline')
              : ''
  return (
    <>
      <span className="topo-node__icon" aria-hidden>
        {icon}
        <span className="topo-status" />
      </span>
      <span className="topo-node__text">
        <span className="topo-node__name">
          {end.name}
          {end.self && !isWeb && (center || tile) && (
            <span className="topo-badge" data-self="">
              {t('remote.topology.thisComputer')}
            </span>
          )}
        </span>
        {(!compact || center) && sub && <span className="topo-node__sub">{sub}</span>}
      </span>
    </>
  )
}

/** The card's popover for a hovered node: its path and round trip. */
function Tip({
  id,
  box,
  width,
  height,
  topology,
  t,
  language,
  remoteOn,
}: {
  id: string
  box: NodeBox
  width: number
  height: number
  topology: Topology
  t: T
  language: string
  remoteOn: boolean
}) {
  const pool = poolNodes(topology).find((node) => node.id === id)
  const end = topology.ends.find((e) => e.id === id)
  const nodeOf = poolNodeOf(topology)
  const links = topology.links.filter(
    (l) => l.from === id || l.to === id || (l.relay !== undefined && nodeOf(l.relay) === id),
  )
  let rows: ReactNode[] = []
  if (pool) {
    rows = [
      <span key="relays">{poolRelaysText(t, pool.relays, language)}</span>,
      <span key="use">{t('remote.topology.tip.relayLinks', { count: links.length })}</span>,
    ]
  } else if (id === topology.center) {
    rows = [
      <span key="state">
        {t(remoteOn ? 'remote.topology.tip.hostOn' : 'remote.topology.tip.hostOff')}
      </span>,
      <span key="relays">
        {t('remote.topology.meta.relays', { count: topology.relays.length })}
      </span>,
    ]
  } else {
    // Of a computer connected both ways, the way its column is about.
    const link = links.find((l) => l.from === topology.center) ?? links[0]
    if (link) {
      const relayNode = link.relay ? topology.relays.find((r) => r.id === link.relay) : undefined
      const rtt = rttText(t, link)
      rows = [
        <span key="path" className="topo-tip__path">
          <i style={{ background: pathColor(link.path) }} />
          {viaName(t, link.via)}
          {relayNode && ` · ${relayName(relayNode, language)}`}
          {rtt && <em> · {rtt}</em>}
        </span>,
        <span key="dir">
          {directionText(t, topology, link)}
          {' · '}
          {t('remote.topology.tip.e2e')}
        </span>,
      ]
    } else if (end && !end.online) {
      rows = [<span key="off">{t('remote.topology.offline')}</span>]
    }
  }
  const tipWidth = 220
  const x = Math.max(8, Math.min(width - tipWidth - 8, box.x + box.w / 2 - tipWidth / 2))
  const below = box.y + box.h + 8
  // Its text can take one more line, so above the node it hangs from its bottom edge.
  const above = below + 100 > height && box.y > 100
  return (
    <div
      className="topo-tip"
      style={{
        left: x,
        top: above ? box.y - 8 : below,
        width: tipWidth,
        translate: above ? '0 -100%' : undefined,
      }}
      role="tooltip"
    >
      <b>{end?.name ?? (pool ? t(`remote.topology.path.${pool.pool}`) : '')}</b>
      {rows.map((row, index) => (
        <div key={index} className="topo-tip__row">
          {row}
        </div>
      ))}
    </div>
  )
}

/** The legend under the graph: a line for each kind of path it shows, and for the standby ones. */
export function TopologyLegend({
  topology,
  standby = false,
}: {
  topology: Topology
  standby?: boolean
}) {
  const { t } = useTranslation('settings')
  const kinds = LEGEND_ORDER.filter((kind) => topology.links.some((link) => link.path === kind))
  return (
    <div className="topo-legend">
      {kinds.map((kind) => (
        <span key={kind} style={{ ['--c' as string]: pathColor(kind) }}>
          <svg viewBox="0 0 22 8" aria-hidden>
            <line x1="1" y1="4" x2="21" y2="4" data-path={kind} />
          </svg>
          {t(`remote.topology.legend.${kind}`)}
        </span>
      ))}
      {standby && (
        <span style={{ ['--c' as string]: 'var(--text-tertiary)' }}>
          <svg viewBox="0 0 22 8" aria-hidden>
            <line x1="1" y1="4" x2="21" y2="4" data-standby="" />
          </svg>
          {t('remote.topology.legend.standby')}
        </span>
      )}
    </div>
  )
}

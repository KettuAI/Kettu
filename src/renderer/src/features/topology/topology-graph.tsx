import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type HTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import { CloudIcon, CloudServerIcon, ServerStack01Icon } from '@hugeicons/core-free-icons'
import { useReducedMotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { RelayPool, TopoEnd, TopoRelay, Topology } from '@shared/remote/topology'
import {
  BAND,
  boxOf,
  cardRoom,
  CHIP_H,
  columnsOf,
  edgePoint,
  GRID,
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
  type NodeBox,
  type Unfolded,
} from '@shared/remote/topology-layout'
import { relayBand, relayChipPool, type RelayChip } from '@shared/remote/topology-relays'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { useGlideRows } from '@renderer/components/glide-rows'
import { Trans } from '@renderer/components/trans'
import { isWindowBlurred, subscribeWindowBlurred } from '@renderer/lib/page-visibility'
import { DeviceIcon, HostIcon } from '../settings/remote-parts'
import { kindLabel } from '../settings/remote-text'
import {
  directionText,
  otherCenter,
  pathColor,
  relayName,
  rttText,
  viaName,
  viaShort,
  type T,
} from './labels'
import './topology.css'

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
  // The pointer crosses a pool's group on its way elsewhere: one with no line to show dims nothing.
  if (hot.size === 0 && relayChipPool(focus.node)) return null
  nodes.add(focus.node)
  return { nodes, edges: hot }
}

const NO_EDGES: EdgeGeom[] = []

/** After how many nodes the rest come in together, so that a long column is there at once. */
const STAGGERED = 8

interface GraphProps {
  topology: Topology
  layout: GraphLayout
  selected?: string | null
  showStandby?: boolean
  zoom?: number
  /** A node or an edge's far end was clicked; null for the canvas, or the card's chip. */
  onPick?: (id: string | null) => void
  /** Whether the center computer runs remote access, for its line. */
  remoteOn?: boolean
  /** What the left column says when no device is connected. */
  empty?: ReactNode
  /** The chips the relays that are no nodes are summed up in, as they change. */
  onChips?: (chips: RelayChip[]) => void
}

/** The topology as a node-flow graph: relays above, devices left, the center, computers right. */
export function TopologyGraph({
  topology,
  layout,
  selected = null,
  showStandby = false,
  zoom = 1,
  onPick,
  remoteOn = true,
  empty,
  onChips,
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
  const columns = useMemo(() => columnsOf(topology, layout, unfolded), [topology, layout, unfolded])
  const width = size.w || 720
  const metrics = BAND[compact ? 'compact' : 'full']
  const bandWidth = Math.max(0, width - 2 * (metrics.side + metrics.pad))
  const [order, setOrder] = useState<readonly string[]>([])
  const band = useMemo(
    () =>
      relayBand({
        topology,
        wanted: compact ? new Set<string>() : standbyRelays(topology, { showStandby, selected }),
        before: order,
        sides: relaySides(topology, columns),
        width: bandWidth,
        gap: metrics.gap,
        row: metrics.row,
        chip: { y: metrics.chipY, h: CHIP_H },
        nodeWidth: (relay) => relayWidth(relay, t, i18n.language, compact),
        chipWidth: (pool, count) => chipWidth(pool, count, t),
        ...(compact
          ? {}
          : { grid: { ...GRID, cell: (relays) => cellWidth(relays, t, i18n.language) } }),
      }),
    [
      topology,
      columns,
      showStandby,
      selected,
      order,
      bandWidth,
      metrics,
      compact,
      t,
      i18n.language,
    ],
  )
  // Kept for the next reading, where the nodes that stay hold their places.
  if (band.nodes.length !== order.length || band.nodes.some((id, i) => id !== order[i])) {
    setOrder(band.nodes)
  }
  const shownIds = useMemo(
    () => [
      ...(columns.center ? [columns.center] : []),
      ...band.nodes,
      ...band.chips.map((chip) => chip.id),
      ...columns.left,
      ...columns.right,
      ...columns.tiles,
    ],
    [columns, band],
  )
  const shown = useMemo(() => new Set(shownIds), [shownIds])
  const chips = useMemo(() => new Map(band.chips.map((chip) => [chip.id, chip])), [band])
  const slots = useMemo(() => new Map(band.slots.map((slot) => [slot.id, slot])), [band])
  /** The chip each relay that is no node is in. */
  const chipOf = useMemo(
    () => new Map(band.chips.flatMap((chip) => chip.relays.map((r) => [r.id, chip.id]))),
    [band],
  )
  const ends = useMemo(() => new Map(topology.ends.map((end) => [end.id, end])), [topology])
  const relays = useMemo(() => new Map(topology.relays.map((r) => [r.id, r])), [topology])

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
  const picked = selected ? (chipOf.get(selected) ?? selected) : null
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
    () =>
      measured
        ? layoutEdges(linkSpecs(topology, shown, band.chips), boxes, placement.ways, self)
        : null,
    [measured, topology, shown, band, boxes, placement, self],
  )
  // Laid out on their own, so that hovering moves none of the lines that are there.
  const near = focus && 'node' in focus && focus.node !== columns.center ? focus.node : null
  const idle = useMemo(() => {
    if (!links) return NO_EDGES
    const nodes = new Set([near, picked].filter((id) => id !== null))
    const specs = idleSpecs(topology, shown, band.chips, { showStandby, near: nodes, compact })
    return layoutMore(specs, links.plan, boxes, placement.ways, self)
  }, [links, topology, shown, band, showStandby, near, picked, compact, boxes, placement, self])
  const edges = useMemo(() => [...idle, ...(links?.edges ?? NO_EDGES)], [idle, links])
  // The connections' labels take their places before the idle paths' ones.
  const pilled = useMemo(() => [...(links?.edges ?? NO_EDGES), ...idle], [idle, links])
  const hot = useMemo(() => hotFor(focus, edges, columns.center), [focus, edges, columns.center])

  const pick = (id: string | null): void => onPick?.(id)
  const farEnd = (edge: EdgeGeom): string | null => {
    if (edge.link) return edge.link.from === topology.center ? edge.link.to : edge.link.from
    return edge.hops[0]?.[1] ?? null
  }

  useEffect(() => onChips?.(band.chips), [onChips, band])

  const style = {
    '--topo-zoom': zoom,
    '--topo-least': `${placement.height}px`,
    '--topo-band-extra': `${band.height - metrics.row.y - metrics.row.h - metrics.row.bottom}px`,
  } as CSSProperties
  const centerName = otherCenter(topology)
  const nothingLeft = columns.left.length === 0 && columns.tiles.length === 0
  const emptyLeft = compact ? 14 : 34
  const centerBox = columns.center ? boxes.get(columns.center) : undefined
  const meta = useMemo(() => {
    const devices = topology.ends.filter((end) => end.kind === 'device' && end.online).length
    const computers = topology.ends.filter(
      (end) => end.kind === 'computer' && end.id !== topology.center && end.online && !end.account,
    ).length
    return { devices, computers, relays: topology.relays.length }
  }, [topology])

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
          {topology.relays.length === 0 && (
            <span className="topo-cloud__empty">{t('remote.topology.noRelays')}</span>
          )}
        </div>
        {placement.zones.left && !nothingLeft && (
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
          const chip = chips.get(id)
          const slot = slots.get(id)
          const watch = {
            onMouseEnter: () => setHover({ node: id }),
            onMouseLeave: () => setHover(null),
            onFocus: (event: FocusEvent) => {
              if (event.target.matches(':focus-visible')) setKeyed(id)
            },
            onBlur: () => setKeyed(null),
          }
          if (chip && slot?.columns) {
            return (
              <RelayGroup
                key={id}
                ref={measure}
                chip={chip}
                columns={slot.columns}
                t={t}
                language={i18n.language}
                selected={selected}
                hot={hot?.nodes.has(id) ?? false}
                style={{ ...place, width: slot.w, height: slot.h }}
                watch={watch}
                onPick={pick}
              />
            )
          }
          if (chip) {
            const count = chip.relays.length
            return (
              <button
                key={id}
                ref={measure}
                type="button"
                className="topo-more topo-more--relays"
                aria-label={chipLabel(chip, t)}
                data-selected={
                  selected !== null && (chipOf.get(selected) ?? selected) === id ? '' : undefined
                }
                data-hot={hot?.nodes.has(id) ? '' : undefined}
                style={place}
                {...watch}
                onClick={(event) => {
                  event.stopPropagation()
                  pick(id)
                }}
              >
                {chipText(chip.pool, count, t, chip.whole)}
              </button>
            )
          }
          const relay = relays.get(id)
          const end = ends.get(id)
          const node = relay ? (
            <RelayNode relay={relay} t={t} language={i18n.language} compact={compact} />
          ) : end ? (
            <EndNode
              end={end}
              t={t}
              center={id === columns.center}
              tile={layout === 'fleet' && end.kind === 'computer'}
              compact={compact}
              remoteOn={remoteOn}
              meta={id === columns.center && layout === 'full' ? meta : null}
            />
          ) : null
          if (!node) return null
          const kind = relay ? 'relay' : id === columns.center ? 'host' : 'end'
          return (
            <div
              key={id}
              ref={measure}
              role="button"
              tabIndex={0}
              aria-label={end?.name ?? (relay ? relayName(relay, i18n.language) : id)}
              className="topo-node"
              data-kind={kind}
              data-tile={layout === 'fleet' && end?.kind === 'computer' ? '' : undefined}
              data-account={end?.account}
              data-state={
                relay?.state === 'down'
                  ? 'down'
                  : end && !end.online
                    ? 'offline'
                    : relay && relay.signedIn.length === 0 && relay.state !== 'connected'
                      ? 'idle'
                      : undefined
              }
              data-idle={relay && !topology.links.some((l) => l.relay === id) ? '' : undefined}
              data-selected={selected === id ? '' : undefined}
              data-hot={hot?.nodes.has(id) ? '' : undefined}
              data-pool={relay?.pool}
              style={{
                ...place,
                ['--d' as string]: `${80 + Math.min(index, STAGGERED) * 45}ms`,
                ...(relay ? { ['--c' as string]: pathColor(relay.pool) } : {}),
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
        {nothingLeft && (
          <p
            className="topo-empty"
            style={{
              left: emptyLeft,
              top: placement.zones.left?.y ?? placement.top + 8,
              // Wraps before the center node rather than running under it.
              maxWidth: Math.max(140, Math.min(240, (centerBox?.x ?? 280) - emptyLeft - 20)),
            }}
          >
            {empty ?? t('remote.topology.empty')}
          </p>
        )}
        {placement.more && (
          <MoreChip
            count={columns.more}
            unfolded={compact ? undefined : unfolded.left}
            style={{ left: placement.more.x, top: placement.more.y }}
            onClick={() => (compact ? pick(null) : toggle('left'))}
          />
        )}
        {placement.moreRight && (
          <MoreChip
            count={columns.moreRight}
            unfolded={unfolded.right}
            style={{ right: width - placement.moreRight.x, top: placement.moreRight.y }}
            onClick={() => toggle('right')}
          />
        )}
        {!compact && measured && (
          <Pills edges={pilled} topology={topology} hot={hot} t={t} layout={layout} boxes={boxes} />
        )}
        {compact && hover && 'node' in hover && boxes.has(hover.node) && !chips.has(hover.node) && (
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
  count,
  unfolded,
  style,
  onClick,
}: {
  count: number
  /** Absent for the card's, which opens the full view instead. */
  unfolded?: boolean
  style: CSSProperties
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
      {unfolded ? t('remote.topology.fold') : t('remote.topology.more', { count })}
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
            {(edge.state !== 'login' || index === 0) &&
              [hop.p, hop.q].map((point, end) => (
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
      } else if (edge.state === 'signal' || edge.state === 'login') {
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
    let frame = 0
    let restedAt: number | null = null
    const step = (now: number): void => {
      frame = 0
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
          const period = edge.state === 'login' ? 3.4 : 2.6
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
      if (isWindowBlurred()) restedAt = now
      else frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    const unsubscribe = subscribeWindowBlurred(() => {
      if (!isWindowBlurred() && frame === 0) frame = requestAnimationFrame(step)
    })
    return () => {
      unsubscribe()
      cancelAnimationFrame(frame)
    }
  }, [particles])
  return (
    <g ref={group} className="topo-particles">
      {particles.map((particle, index) => {
        const color =
          particle.edge.state === 'login' ? pathColor('main') : pathColor(particle.edge.path)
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
const PILL_TRIES = [0, -0.12, 0.12, -0.24, 0.24, -0.4, 0.4, -0.6, 0.6, -0.8]

/** A rough width of a pill's text, enough to keep it off the nodes and the other pills. */
function pillWidth(text: string): number {
  let width = 16
  for (const char of text) width += char.charCodeAt(0) > 0x2e80 ? 10.5 : 6.2
  return width
}

/**
 * Where along its hop's own part a pill sits clear of every node and pill placed before it, or null
 * when it would cover one.
 */
function pillPoint(hop: Hop, share: number | null, text: string, taken: Rect[]) {
  const w = pillWidth(text)
  const own = hop.ownTo - hop.ownFrom
  const at = share === null ? hop.label : hop.ownFrom + own * share
  for (const shift of PILL_TRIES) {
    const point = hopPoint(hop, Math.min(hop.ownTo, Math.max(hop.ownFrom, at + own * shift)))
    const rect = { x: point.x - w / 2 - 3, y: point.y - PILL_H / 2 - 3, w: w + 6, h: PILL_H + 6 }
    const clear = taken.every(
      (box) =>
        rect.x >= box.x + box.w ||
        box.x >= rect.x + rect.w ||
        rect.y >= box.y + box.h ||
        box.y >= rect.y + rect.h,
    )
    if (clear) {
      taken.push(rect)
      return point
    }
  }
  return null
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
  const taken: Rect[] = [...boxes.values()]
  return (
    <div className="topo-pills">
      {edges.map((edge) => {
        const link = edge.link
        if (!link) return null
        let hop = edge.geo[0]
        let at: number | null = null
        let text: string | null = null
        let kind: string | undefined
        if (edge.state === 'standby') {
          at = 0.32
          text = t('remote.topology.standby')
          kind = 'standby'
        } else if (edge.state === 'active' || edge.state === 'failed') {
          if (layout === 'fleet' && link.relay) return null
          // On the hop only this link takes: the device's, or the far computer's.
          const index = link.relay ? (link.from === topology.center ? 1 : 0) : 0
          hop = edge.geo[Math.min(index, edge.geo.length - 1)]
          if (!hop?.own) return null
          if (edge.state === 'failed') {
            text = t('remote.topology.failed')
            kind = 'fail'
          } else {
            const rtt = rttText(t, link)
            text = link.relay ? rtt : [viaShort(t, link.via), rtt].filter(Boolean).join(' · ')
          }
        }
        if (!hop || !text) return null
        const point = pillPoint(hop, at, text, taken)
        if (!point) return null
        return (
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
        )
      })}
    </div>
  )
}

function relayStateText(relay: TopoRelay, t: T): string {
  if (relay.state === 'down') return t('remote.topology.relayState.down')
  return relay.rtt !== null
    ? t('remote.topology.ms', { ms: relay.rtt })
    : t(`remote.topology.relayState.${relay.state}`)
}

const poolName = (pool: RelayPool, t: T): string => t(`remote.topology.legend.${pool}`)

/** "More" only beside a node of the same pool; else the number is all there are. */
const chipText = (pool: RelayPool, count: number, t: T, whole = false): string =>
  t(whole ? 'remote.topology.relayChipAll' : 'remote.topology.relayChip', {
    pool: poolName(pool, t),
    count,
  })

const chipLabel = (chip: RelayChip, t: T): string =>
  t(chip.whole ? 'remote.topology.relayChipAllLabel' : 'remote.topology.relayChipLabel', {
    pool: poolName(chip.pool, t),
    count: chip.relays.length,
  })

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

/** A relay node's width, for sharing out the band: its text beside its icon, up to a limit. */
function relayWidth(relay: TopoRelay, t: T, language: string, compact: boolean): number {
  const name = relayName(relay, language)
  if (compact) return Math.min(170, lineWidth(name, 12) + 31)
  const pool = lineWidth(t(`remote.topology.pool.${relay.pool}`), 10.5) + 14
  const sub = pool + 5 + lineWidth(relayStateText(relay, t), 11.5)
  return Math.min(260, Math.max(lineWidth(name, 13), sub) + 60)
}

/** A chip's width, the same for one and two digits so that it stays put as relays come and go. */
const chipWidth = (pool: RelayPool, count: number, t: T): number =>
  lineWidth(chipText(pool, Math.max(10, count), t), 11) + 19

/** The width a relay takes in a group, the same for all so that they stand in columns. */
function cellWidth(relays: readonly TopoRelay[], t: T, language: string): number {
  const widest = relays.reduce(
    (most, relay) =>
      Math.max(
        most,
        lineWidth(relayName(relay, language), 11.5) + lineWidth(relayStateText(relay, t), 10.5),
      ),
    0,
  )
  return Math.max(84, Math.min(150, widest + 26))
}

/** A pool's relays that carry no connection, each with its name and round trip. */
function RelayGroup({
  ref,
  chip,
  columns,
  t,
  language,
  selected,
  hot,
  style,
  watch,
  onPick,
}: {
  ref: (element: HTMLElement | null) => void
  chip: RelayChip
  columns: number
  t: T
  language: string
  selected: string | null
  hot: boolean
  style: CSSProperties
  watch: HTMLAttributes<HTMLElement>
  onPick: (id: string) => void
}) {
  const list = useRef<HTMLDivElement>(null)
  useGlideRows(list, '.topo-cell')
  const pick = (id: string) => (event: MouseEvent) => {
    event.stopPropagation()
    onPick(id)
  }
  return (
    <div
      ref={ref}
      role="group"
      aria-label={poolName(chip.pool, t)}
      className="topo-group"
      data-hot={hot ? '' : undefined}
      data-selected={selected === chip.id ? '' : undefined}
      style={{ ...style, ['--c' as string]: pathColor(chip.pool) }}
      {...watch}
    >
      <button
        type="button"
        className="topo-group__head"
        aria-label={chipLabel(chip, t)}
        onClick={pick(chip.id)}
      >
        <span className="topo-rdot" aria-hidden />
        {chipText(chip.pool, chip.relays.length, t, chip.whole)}
      </button>
      <div
        ref={list}
        className="topo-group__list"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        <GlideHighlight className="topo-group__glide" />
        {chip.relays.map((relay) => {
          const name = relayName(relay, language)
          return (
            <button
              key={relay.id}
              type="button"
              className="topo-cell"
              title={name}
              data-down={relay.state === 'down' ? '' : undefined}
              data-selected={selected === relay.id ? '' : undefined}
              onClick={pick(relay.id)}
            >
              <span className="topo-cell__name">{name}</span>
              <span className="topo-cell__state">{relayStateText(relay, t)}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function RelayNode({
  relay,
  t,
  language,
  compact,
}: {
  relay: TopoRelay
  t: T
  language: string
  compact: boolean
}) {
  const name = relayName(relay, language)
  if (compact) {
    return (
      <>
        <span className="topo-rdot" aria-hidden />
        <span className="topo-node__name">{name}</span>
      </>
    )
  }
  const state = relayStateText(relay, t)
  return (
    <>
      <span className="topo-node__icon" aria-hidden>
        <HugeiconsIcon
          icon={relay.pool === 'own' ? ServerStack01Icon : CloudServerIcon}
          size={15}
          strokeWidth={1.9}
        />
      </span>
      <span className="topo-node__text">
        <span className="topo-node__name">{name}</span>
        <span className="topo-node__sub">
          <span className="topo-badge">{t(`remote.topology.pool.${relay.pool}`)}</span>
          {state}
        </span>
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
  meta,
}: {
  end: TopoEnd
  t: T
  center: boolean
  tile: boolean
  compact: boolean
  remoteOn: boolean
  meta: { devices: number; computers: number; relays: number } | null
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
          {end.self && (center || tile) && (
            <span className="topo-badge" data-self="">
              {t('remote.topology.thisComputer')}
            </span>
          )}
        </span>
        {(!compact || center) && sub && <span className="topo-node__sub">{sub}</span>}
        {meta && (
          <span className="topo-node__meta">
            <span>{t('remote.topology.meta.devices', { count: meta.devices })}</span>
            <span>{t('remote.topology.meta.computers', { count: meta.computers })}</span>
            <span>{t('remote.topology.meta.relays', { count: meta.relays })}</span>
          </span>
        )}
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
  const relay = topology.relays.find((r) => r.id === id)
  const end = topology.ends.find((e) => e.id === id)
  const links = topology.links.filter((l) => l.from === id || l.to === id || l.relay === id)
  let rows: ReactNode[] = []
  if (relay) {
    rows = [
      <span key="pool">
        {t(`remote.topology.path.${relay.pool}`)}
        {relay.rtt !== null && <em> · {t('remote.topology.ms', { ms: relay.rtt })}</em>}
      </span>,
      <span key="use">
        {links.length > 0
          ? t('remote.topology.tip.relayLinks', { count: links.length })
          : t('remote.topology.tip.relayIdle')}
      </span>,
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
    const link = links[0]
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
  const y = below + 70 > height ? Math.max(4, box.y - 78) : below
  return (
    <div className="topo-tip" style={{ left: x, top: y, width: tipWidth }} role="tooltip">
      <b>{end?.name ?? (relay ? relayName(relay, language) : '')}</b>
      {rows.map((row, index) => (
        <div key={index} className="topo-tip__row">
          {row}
        </div>
      ))}
    </div>
  )
}

/** The legend under the graph: one line per path kind, and standby in the full view. */
export function TopologyLegend({ compact }: { compact: boolean }) {
  const { t } = useTranslation('settings')
  const kinds = compact
    ? (['direct', 'p2p', 'ssh', 'own', 'official', 'community'] as const)
    : (['direct', 'p2p', 'ssh', 'own', 'official', 'community', 'main'] as const)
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
      {!compact && (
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

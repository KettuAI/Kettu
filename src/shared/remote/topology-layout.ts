// Where the topology's nodes sit and how its links run between them. Links keep to the ways between
// the cards: lanes below the relays' band and gutters beside the columns, so none passes behind a
// card. The links of one relay share a trunk and part where their ends do. Pure, so the card, the
// full view and the all-computers view lay out the same way, and the same input the same way twice.

import type { PathKind, TopoEnd, TopoLink, Topology } from './topology'
import type { RelayBand, RelayGrid } from './topology-relays'

export type GraphLayout = 'compact' | 'full' | 'fleet'

export interface Point {
  x: number
  y: number
}

/** How a node is placed: in the relay row, at the center, in a side column, or as a tile. */
export type Slot = 'relay' | 'center' | 'left' | 'right' | 'tile'

export interface NodeBox {
  id: string
  slot: Slot
  x: number
  y: number
  w: number
  h: number
}

export type EdgeState = 'active' | 'standby' | 'signal' | 'login' | 'failed'

export interface EdgeSpec {
  key: string
  link?: TopoLink
  hops: [string, string][]
  path: PathKind
  state: EdgeState
}

export interface Hop {
  a: string
  b: string
  /** Its ends, at `a` and at `b`. */
  p: Point
  q: Point
  /** The whole line, drawn from the trunk's root so that the dashes of links on it line up. */
  d: string
  /** The part no link before it draws, or null when there is none. */
  own: string | null
  /** Where its own part is, as fractions of the way from `a` to `b`. */
  ownFrom: number
  ownTo: number
  /** The middle of its last straight piece, which leads to one end alone, as such a fraction. */
  label: number
  /** The line from `a` to `b` in short straight pieces, and the length up to each point. */
  line: Point[]
  at: number[]
  length: number
}

export interface EdgeGeom extends EdgeSpec {
  geo: Hop[]
  length: number
}

/** Devices the card shows beside this computer before the rest fold into a chip. */
const CARD_DEVICES = 4
const CARD_COMPUTERS = 5
/** Offline devices the full view lists before the rest fold into a chip. */
const FULL_OFFLINE = 3
/** Computers the full view lists beside this one before the rest fold into a chip. */
const FULL_COMPUTERS = 10

/**
 * What each end's links run through, as a key to sort by: the ends of one relay stand together, on
 * both sides in the same order, and the ones connected straight come after them. It names no round
 * trip or state, so a new reading moves no card unless a link changed its path.
 */
function routeKeys(topology: Topology): Map<string, string> {
  const routes = new Map<string, Set<string>>()
  for (const link of topology.links) {
    for (const end of [link.from, link.to]) {
      const set = routes.get(end) ?? new Set<string>()
      set.add(link.relay ? `0${link.relay}` : `1${link.path}`)
      routes.set(end, set)
    }
  }
  return new Map([...routes].map(([end, set]) => [end, [...set].sort().join(' ')]))
}

/** Which of the full views' columns list every end, rather than fold the last ones into a chip. */
export interface Unfolded {
  left: boolean
  right: boolean
}

const FOLDED: Unfolded = { left: false, right: false }

/**
 * Which ends the view shows, by name where there is no room for all, and where: by what they
 * connect through.
 */
export function columnsOf(
  topology: Topology,
  layout: GraphLayout,
  unfolded: Unfolded = FOLDED,
): Columns {
  const routes = routeKeys(topology)
  const linked = (end: TopoEnd): boolean => routes.has(end.id)
  const byName = (a: TopoEnd, b: TopoEnd): number =>
    a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1)
  const byRoute = (a: TopoEnd, b: TopoEnd): number => {
    const x = routes.get(a.id) ?? '2'
    const y = routes.get(b.id) ?? '2'
    return x === y ? byName(a, b) : x < y ? -1 : 1
  }
  const devices = topology.ends.filter((end) => end.kind === 'device')
  const live = devices.filter((end) => end.online || linked(end)).sort(byName)
  const offline = devices.filter((end) => !end.online && !linked(end)).sort(byName)
  const ids = (ends: TopoEnd[]): string[] => ends.map((end) => end.id)
  const shownOffline = unfolded.left ? offline : offline.slice(0, FULL_OFFLINE)
  const more = Math.max(0, offline.length - FULL_OFFLINE)
  if (layout === 'fleet') {
    const tiles = topology.ends.filter((end) => end.kind === 'computer')
    tiles.sort((a, b) => Number(Boolean(b.self)) - Number(Boolean(a.self)) || byRoute(a, b))
    return {
      center: null,
      left: ids([...live.sort(byRoute), ...shownOffline]),
      right: [],
      tiles: ids(tiles),
      more,
      moreRight: 0,
    }
  }
  const others = topology.ends
    .filter((end) => end.kind === 'computer' && end.id !== topology.center)
    .sort(byName)
  if (layout === 'compact') {
    const left = live.slice(0, CARD_DEVICES).sort(byRoute)
    return {
      center: topology.center,
      left: ids(left),
      right: ids(others.filter(linked).slice(0, CARD_COMPUTERS).sort(byRoute)),
      tiles: [],
      more: live.length - left.length + offline.length,
      moreRight: 0,
    }
  }
  // The connected ones first, then those the account could reach, then the ones that are off.
  const rank = (end: TopoEnd): number => (linked(end) ? 0 : end.online ? 1 : 2)
  const right = others
    .toSorted((a, b) => rank(a) - rank(b))
    .slice(0, unfolded.right ? others.length : FULL_COMPUTERS)
    .sort((a, b) => rank(a) - rank(b) || byRoute(a, b))
  return {
    center: topology.center,
    left: ids([...live.sort(byRoute), ...shownOffline]),
    right: ids(right),
    tiles: [],
    more,
    moreRight: Math.max(0, others.length - FULL_COMPUTERS),
  }
}

/**
 * Which relays serve the left column alone (-1) or the right one alone (1). One that serves both
 * is left out: it is as well anywhere.
 */
export function relaySides(topology: Topology, columns: Columns): Map<string, number> {
  const left = new Set(columns.left)
  const right = new Set(columns.right)
  const sides = new Map<string, number>()
  for (const link of topology.links) {
    if (!link.relay) continue
    for (const end of [link.from, link.to]) {
      const side = left.has(end) ? -1 : right.has(end) ? 1 : 0
      if (side === 0) continue
      const known = sides.get(link.relay)
      sides.set(link.relay, known === undefined || known === side ? side : 0)
    }
  }
  return new Map([...sides].filter(([, side]) => side !== 0))
}

/** The relays the shown standby paths use: every link's, or those of the selected end's links. */
export function standbyRelays(
  topology: Topology,
  options: { showStandby: boolean; selected: string | null },
): Set<string> {
  const out = new Set<string>()
  for (const link of topology.links) {
    if (!options.showStandby && options.selected !== link.from && options.selected !== link.to) {
      continue
    }
    if (link.standby?.relay) out.add(link.standby.relay)
    if (link.signal) out.add(link.signal)
  }
  return out
}

/** The relay's node, or the chip that stands for it. */
const relayNodes = (chips: RelayBand['chips']): ((relay: string) => string) => {
  const chipOf = new Map(chips.flatMap((chip) => chip.relays.map((r) => [r.id, chip.id])))
  return (relay) => chipOf.get(relay) ?? relay
}

/** The paths the connections take now, which are always drawn: active, or failed. */
export function linkSpecs(
  topology: Topology,
  shown: ReadonlySet<string>,
  chips: RelayBand['chips'],
): EdgeSpec[] {
  const down = new Set(topology.relays.filter((r) => r.state === 'down').map((r) => r.id))
  const nodeOf = relayNodes(chips)
  const specs = topology.links
    .filter((link) => shown.has(link.from) && shown.has(link.to))
    .map((link): EdgeSpec => {
      const failed = link.relay !== undefined && down.has(link.relay)
      return {
        key: link.id,
        link,
        hops: link.relay
          ? [
              [link.from, nodeOf(link.relay)],
              [nodeOf(link.relay), link.to],
            ]
          : [[link.from, link.to]],
        path: link.path,
        state: failed ? 'failed' : 'active',
      }
    })
  return specs.sort((a, b) => Number(a.state === 'active') - Number(b.state === 'active'))
}

/**
 * The paths that carry nothing now: standby, signaling and sign-ins. They are drawn for the nodes
 * in `near`, the hovered and the selected one, and the standby ones for all with `showStandby`.
 */
export function idleSpecs(
  topology: Topology,
  shown: ReadonlySet<string>,
  chips: RelayBand['chips'],
  options: { showStandby: boolean; near: ReadonlySet<string>; compact: boolean },
): EdgeSpec[] {
  const { showStandby, near, compact } = options
  if (!showStandby && near.size === 0) return []
  const nodeOf = relayNodes(chips)
  const out: EdgeSpec[] = []
  const through = (link: TopoLink, relay: string): [string, string][] => [
    [link.from, nodeOf(relay)],
    [nodeOf(relay), link.to],
  ]
  for (const link of topology.links) {
    if (compact || !shown.has(link.from) || !shown.has(link.to)) continue
    const wanted = (relay: string): boolean =>
      showStandby || [link.from, link.to, nodeOf(relay)].some((id) => near.has(id))
    const { standby, signal } = link
    if (standby?.relay && wanted(standby.relay)) {
      out.push({
        key: `${link.id}:standby`,
        link,
        hops: through(link, standby.relay),
        path: standby.path,
        state: 'standby',
      })
    }
    if (signal && wanted(signal)) {
      const relay = topology.relays.find((r) => r.id === signal)
      out.push({
        key: `${link.id}:signal`,
        link,
        hops: through(link, signal),
        path: relay?.pool ?? 'community',
        state: 'signal',
      })
    }
  }
  // A computer's sign-in to a relay no link of its runs through: a keep-alive line.
  for (const relay of topology.relays) {
    if (!shown.has(relay.id)) continue
    for (const computer of relay.signedIn) {
      if (!shown.has(computer) || !(near.has(relay.id) || near.has(computer))) continue
      const carries = topology.links.some(
        (link) => link.relay === relay.id && (link.from === computer || link.to === computer),
      )
      if (carries) continue
      out.push({
        key: `login:${computer}:${relay.id}`,
        hops: [[computer, relay.id]],
        path: relay.pool,
        state: relay.state === 'down' ? 'failed' : 'login',
      })
    }
  }
  // A chip's sign-ins are one line, from this computer when it is signed in to any of its relays.
  for (const chip of chips) {
    const signedIn = new Set(chip.relays.flatMap((relay) => relay.signedIn))
    const computers = topology.ends.filter((end) => signedIn.has(end.id) && shown.has(end.id))
    const computer =
      computers.find((end) => end.id === topology.center) ??
      computers.find((end) => end.self) ??
      computers[0]
    if (!computer || !(near.has(chip.id) || near.has(computer.id))) continue
    out.push({
      key: `login:${chip.id}`,
      hops: [[computer.id, chip.id]],
      path: chip.pool,
      state: 'login',
    })
  }
  const order: Record<EdgeState, number> = { login: 0, signal: 1, standby: 2, failed: 3, active: 4 }
  return out.sort((a, b) => order[a.state] - order[b.state])
}

/** The room beside a column of cards that lines run up and down in, and the side its cards are. */
export interface Gutter {
  from: number
  to: number
  cards: 'left' | 'right'
}

/** Where the lines run: across in the lanes below the band, and up and down in the gutters. */
export interface Ways {
  /** The band's lower edge. */
  band: number
  lanes: { from: number; to: number }
  gutters: Gutter[]
  /**
   * How lines come to each end: into its top between two points, or from a gutter to its side. One
   * with `side` takes the straight links of that gutter's cards from there all the same.
   */
  reach: Map<string, { from: number; to: number; side?: number } | { gutter: number }>
  /** The center stands below the columns, and its straight links leave from its top as well. */
  foot: boolean
}

/** How far apart lines run side by side where there is room. */
const LANE_GAP = 12
const BUS_GAP = 12
const TOP_GAP = 16
const SIDE_GAP = 11
/** A turn's radius, and into how many straight pieces it is cut to walk along it. */
const TURN = 12
const TURN_STEPS = 6
/** The least two lines that run the same way keep between them. */
const APART = 5
/** With at most this many bundles every order of them is tried. */
const TRY_ALL = 4
/** What the search for an order may cost: its tries, each by the square of the lines it lays out. */
const SEARCH = 100_000

/**
 * The links through one relay, or the straight ones of one kind at a computer: a tree from its hub.
 * It has one lane, one line in each gutter it enters and one port on each node.
 */
interface Bundle {
  key: string
  hub: string
  relay: boolean
  /** Its nodes besides the hub, with the gutter each is reached through, or null for its top. */
  ends: Map<string, number | null>
  /** The hub's gutter, when it is no relay and is not left from its top. */
  hubGutter: number | null
  /** Whether it runs across below the band, rather than all in one gutter. */
  crosses: boolean
}

/** Every bundle's lane, its line in each gutter and its port on each node. */
interface Tracks {
  lane: Map<string, number>
  bus: Map<string, number>
  port: Map<string, number>
  /** Where each relay's trunk leaves it. */
  hubs: Map<string, Point>
}

export interface EdgePlan {
  bundles: Map<string, Bundle>
  tracks: Tracks
  /** The lines each bundle has, which later ones share. */
  drawn: Map<string, Point[][]>
}

const busKey = (bundle: string, gutter: number): string => `${bundle}|${gutter}`
const portKey = (bundle: string, node: string): string => `${bundle}|${node}`

/** `n` places in the middle of a range, `gap` apart or as far as they have room. */
function spaced(from: number, to: number, n: number, gap: number): number[] {
  const step = Math.min(gap, (to - from) / (n + 1))
  const middle = (from + to) / 2
  return Array.from({ length: n }, (_, i) => middle + (i - (n - 1) / 2) * step)
}

/** A place in a range as far from the taken ones as there is. */
function freePlace(from: number, to: number, taken: readonly number[]): number {
  const inside = taken.filter((at) => at > from && at < to).sort((a, b) => a - b)
  if (inside.length === 0) return (from + to) / 2
  const stops = [from, ...inside, to]
  let best = 0
  for (let i = 1; i < stops.length - 1; i++) {
    if (stops[i + 1]! - stops[i]! > stops[best + 1]! - stops[best]! + 0.01) best = i
  }
  return (stops[best]! + stops[best + 1]!) / 2
}

const clamp = (value: number, from: number, to: number): number =>
  Math.max(from, Math.min(to, value))

/**
 * Where a relay's trunk starts: at its lower edge where no other relay is below it, or at the
 * band's edge when they all are.
 */
function hubPoint(
  box: NodeBox,
  relays: readonly NodeBox[],
  band: number,
  taken: readonly Point[],
): Point {
  const middle = box.x + box.w / 2
  const below = relays.filter((other) => other !== box && other.y >= box.y + box.h - 1)
  const free = (x: number): boolean => taken.every((point) => Math.abs(point.x - x) >= APART)
  const clear = (x: number): boolean =>
    below.every((other) => x < other.x - APART || x > other.x + other.w + APART)
  let edge: number | null = null
  for (let off = 0; off <= Math.max(0, box.w / 2 - 10); off += 6) {
    for (const x of off === 0 ? [middle] : [middle + off, middle - off]) {
      if (!free(x)) continue
      if (clear(x)) return { x, y: box.y + box.h }
      edge ??= x
    }
  }
  return { x: edge ?? middle, y: band }
}

/** The hub of a straight link: the center, or the computer connected to, or this one. */
function straightHub(spec: EdgeSpec, a: NodeBox, b: NodeBox, self: string | null): NodeBox {
  if (a.slot === 'center') return a
  if (b.slot === 'center') return b
  if (a.id === self) return a
  return spec.link?.to === a.id ? a : b
}

function bundleOf(
  spec: EdgeSpec,
  a: NodeBox,
  b: NodeBox,
  ways: Ways,
  self: string | null,
): { key: string; hub: NodeBox; end: NodeBox; hubGutter: number | null; endGutter: number | null } {
  const relay = a.slot === 'relay' ? a : b.slot === 'relay' ? b : null
  const hub = relay ?? straightHub(spec, a, b, self)
  const end = hub === a ? b : a
  const way = ways.reach.get(end.id)
  const endGutter = way && 'gutter' in way ? way.gutter : null
  if (relay) return { key: hub.id, hub, end, hubGutter: null, endGutter }
  const from = ways.reach.get(hub.id)
  const beside = hub.slot === 'center' || (from && 'side' in from && from.side === endGutter)
  const hubGutter = beside ? endGutter : from && 'gutter' in from ? from.gutter : null
  // The straight links that leave from different sides have nothing in common.
  return { key: `${hub.id}|${spec.path}|${hubGutter}`, hub, end, hubGutter, endGutter }
}

/** Puts the specs' hops into bundles, leaving out what is not placed. */
function bundled(
  specs: readonly EdgeSpec[],
  boxes: ReadonlyMap<string, NodeBox>,
  ways: Ways,
  self: string | null,
  before: ReadonlyMap<string, Bundle> = new Map(),
): Map<string, Bundle> {
  const bundles = new Map([...before].map(([key, b]) => [key, { ...b, ends: new Map(b.ends) }]))
  for (const spec of specs) {
    if (!spec.hops.every(([a, b]) => boxes.has(a) && boxes.has(b))) continue
    for (const [from, to] of spec.hops) {
      const { key, hub, end, hubGutter, endGutter } = bundleOf(
        spec,
        boxes.get(from)!,
        boxes.get(to)!,
        ways,
        self,
      )
      let bundle = bundles.get(key)
      if (!bundle) {
        const relay = hub.slot === 'relay'
        bundle = { key, hub: hub.id, relay, ends: new Map(), hubGutter, crosses: false }
        bundles.set(key, bundle)
      }
      bundle.ends.set(end.id, endGutter)
      bundle.crosses ||= bundle.hubGutter === null || endGutter !== bundle.hubGutter
    }
  }
  return bundles
}

const guttersOf = (bundle: Bundle): number[] =>
  [...new Set([bundle.hubGutter, ...bundle.ends.values()])].filter((g) => g !== null)

/** What a bundle's node takes as a port: an x on its top, or a y on its side. */
const portsOf = (bundle: Bundle): [node: string, gutter: number | null][] => [
  ...(bundle.relay ? [] : [[bundle.hub, bundle.hubGutter] as [string, number | null]]),
  ...bundle.ends,
]

/** The part of a node's side or top that takes ports. */
function portRange(box: NodeBox, gutter: number | null, ways: Ways): { from: number; to: number } {
  if (gutter !== null) return { from: box.y + box.h * 0.2, to: box.y + box.h * 0.8 }
  const way = ways.reach.get(box.id)
  if (way && 'from' in way) return way
  return { from: box.x + box.w * 0.14, to: box.x + box.w * 0.86 }
}

/** The points from a node's port to the bundle's line in its gutter, or on to its lane. */
function leg(
  bundle: Bundle,
  node: string,
  gutter: number | null,
  boxes: ReadonlyMap<string, NodeBox>,
  ways: Ways,
  tracks: Tracks,
): Point[] {
  const box = boxes.get(node)!
  const port = tracks.port.get(portKey(bundle.key, node))!
  if (gutter === null) return [{ x: port, y: box.y }]
  const bus = tracks.bus.get(busKey(bundle.key, gutter))!
  if (box.slot === 'center' && ways.foot) return [{ x: bus, y: box.y }]
  const side = box.x + box.w / 2 < bus ? box.x + box.w : box.x
  return [
    { x: side, y: port },
    { x: bus, y: port },
  ]
}

/** The line from a bundle's hub to one of its nodes, with a point at each turn. */
function lineTo(
  bundle: Bundle,
  node: string,
  boxes: ReadonlyMap<string, NodeBox>,
  ways: Ways,
  tracks: Tracks,
): Point[] {
  const gutter = bundle.ends.get(node)!
  const start = bundle.relay
    ? [tracks.hubs.get(bundle.hub)!]
    : leg(bundle, bundle.hub, bundle.hubGutter, boxes, ways, tracks)
  const end = leg(bundle, node, gutter, boxes, ways, tracks).reverse()
  const lane = tracks.lane.get(bundle.key)
  const direct = gutter !== null && gutter === bundle.hubGutter
  const across =
    direct || lane === undefined
      ? []
      : [
          { x: start.at(-1)!.x, y: lane },
          { x: end[0]!.x, y: lane },
        ]
  const points: Point[] = []
  for (const point of [...start, ...across, ...end]) {
    const last = points.at(-1)
    if (last && Math.abs(last.x - point.x) < 0.01 && Math.abs(last.y - point.y) < 0.01) continue
    const before = points.at(-2)
    // Two pieces that run the same way are one.
    const straight =
      before &&
      last &&
      ((Math.abs(before.x - last.x) < 0.01 && Math.abs(last.x - point.x) < 0.01) ||
        (Math.abs(before.y - last.y) < 0.01 && Math.abs(last.y - point.y) < 0.01))
    if (straight) points.pop()
    points.push(point)
  }
  return points
}

/** A straight piece: `at` is its x or its y, and it runs from `from` to `to`. */
interface Piece {
  at: number
  from: number
  to: number
}

/** A bundle's pieces that run across and those that run up and down, each once. */
function piecesOf(lines: readonly Point[][]): { across: Piece[]; along: Piece[] } {
  const across = new Map<number, Piece>()
  const along = new Map<number, Piece>()
  for (const line of lines) {
    for (let i = 1; i < line.length; i++) {
      const p = line[i - 1]!
      const q = line[i]!
      const level = Math.abs(p.y - q.y) < 0.01
      const [at, a, b] = level ? [p.y, p.x, q.x] : [p.x, p.y, q.y]
      const pieces = level ? across : along
      const key = Math.round(at * 10)
      const known = pieces.get(key)
      const from = Math.min(a, b)
      const to = Math.max(a, b)
      if (known) {
        known.from = Math.min(known.from, from)
        known.to = Math.max(known.to, to)
      } else pieces.set(key, { at, from, to })
    }
  }
  return { across: [...across.values()], along: [...along.values()] }
}

/** How often bundles cross, and how often two of them run on top of each other. */
function conflicts(bundles: readonly (readonly Point[][])[]): { crossed: number; merged: number } {
  const pieces = bundles.map(piecesOf)
  let crossed = 0
  let merged = 0
  const cross = (across: Piece[], along: Piece[]): void => {
    for (const h of across) {
      for (const v of along) {
        if (v.at > h.from && v.at < h.to && h.at > v.from && h.at < v.to) crossed++
      }
    }
  }
  const merge = (one: Piece[], two: Piece[]): void => {
    for (const p of one) {
      for (const q of two) {
        if (Math.abs(p.at - q.at) < 2 && p.from < q.to && q.from < p.to) merged++
      }
    }
  }
  pieces.forEach((a, i) => {
    for (const b of pieces.slice(i + 1)) {
      cross(a.across, b.along)
      cross(b.across, a.along)
      merge(a.across, b.across)
      merge(a.along, b.along)
    }
  })
  return { crossed, merged }
}

function* permutations(items: readonly string[]): Generator<string[]> {
  if (items.length < 2) {
    yield [...items]
    return
  }
  for (const [i, item] of items.entries()) {
    for (const rest of permutations(items.toSpliced(i, 1))) yield [item, ...rest]
  }
}

/** The bundles' order in the lanes, in each gutter and on each node with several ports. */
type Orders = Map<string, string[]>

/**
 * Finds each bundle its tracks. All follow from the order the bundles have in the lanes, in each
 * gutter and on each node, and the orders are those with the fewest crossings a short search finds.
 */
function track(
  bundles: ReadonlyMap<string, Bundle>,
  boxes: ReadonlyMap<string, NodeBox>,
  ways: Ways,
): Tracks {
  const all = [...bundles.values()]
  const relays = [...boxes.values()].filter((box) => box.slot === 'relay')
  const hubs = new Map<string, Point>()
  for (const { hub, relay } of all) {
    if (relay) hubs.set(hub, hubPoint(boxes.get(hub)!, relays, ways.band, [...hubs.values()]))
  }
  const trunks = [...hubs.values()]
  /** Off another relay's trunk, which a line up and down there would run into. */
  const aside = (x: number, own: string): number => {
    const near = trunks.find((at) => at !== hubs.get(own) && Math.abs(at.x - x) < APART)
    return near ? near.x + (x < near.x ? -APART : APART) : x
  }

  /** The ports each node has, by the gutter they face. */
  const ports = new Map<string, { node: string; gutter: number | null; keys: string[] }>()
  for (const bundle of all) {
    for (const [node, gutter] of portsOf(bundle)) {
      const id = `${node}|${gutter}`
      const entry = ports.get(id) ?? { node, gutter, keys: [] }
      entry.keys.push(bundle.key)
      ports.set(id, entry)
    }
  }
  const middle = (node: string): Point => {
    const box = boxes.get(node)!
    return { x: box.x + box.w / 2, y: box.y + box.h / 2 }
  }
  /** The end a port's line leads to when it leads to one alone, for a port level with it. */
  const only = (bundle: Bundle, node: string): string | null =>
    node !== bundle.hub ? bundle.hub : bundle.ends.size === 1 ? [...bundle.ends.keys()][0]! : null

  const lay = (orders: Orders): Tracks => {
    const tracks: Tracks = { lane: new Map(), bus: new Map(), port: new Map(), hubs }
    const lanes = orders.get('lanes')!
    spaced(ways.lanes.from, ways.lanes.to, lanes.length, LANE_GAP).forEach((y, i) => {
      tracks.lane.set(lanes[i]!, y)
    })
    ways.gutters.forEach((gutter, g) => {
      const keys = orders.get(`gutter|${g}`)!
      spaced(gutter.from, gutter.to, keys.length, BUS_GAP).forEach((x, i) => {
        tracks.bus.set(busKey(keys[i]!, g), aside(x, bundles.get(keys[i]!)!.hub))
      })
    })
    for (const [id, { node, gutter }] of ports) {
      const keys = orders.get(`port|${id}`)!
      const { from, to } = portRange(boxes.get(node)!, gutter, ways)
      if (keys.length === 1) {
        const bundle = bundles.get(keys[0]!)!
        const other = only(bundle, node)
        const at = middle(node)
        let port = gutter === null ? (from + to) / 2 : at.y
        if (gutter === null && bundle.relay) port = clamp(hubs.get(bundle.hub)!.x, from, to)
        // A straight link's port at the center is level with the card it leads to.
        else if (gutter !== null && node === bundle.hub && other) {
          port = clamp(middle(other).y, from, to)
        }
        tracks.port.set(portKey(keys[0]!, node), gutter === null ? aside(port, bundle.hub) : port)
        continue
      }
      const gap = gutter === null ? TOP_GAP : SIDE_GAP
      spaced(from, to, keys.length, gap).forEach((at, i) => {
        const { hub } = bundles.get(keys[i]!)!
        tracks.port.set(portKey(keys[i]!, node), gutter === null ? aside(at, hub) : at)
      })
    }
    return tracks
  }

  const cost = (orders: Orders): number => {
    const tracks = lay(orders)
    const { crossed, merged } = conflicts(
      all.map((bundle) =>
        [...bundle.ends.keys()].map((node) => lineTo(bundle, node, boxes, ways, tracks)),
      ),
    )
    return crossed + merged * 10
  }

  // From the band down, a bundle in an upper lane also runs nearer to the cards and ends higher.
  const depth = (bundle: Bundle): number =>
    Math.max(0, ...[...bundle.ends].map(([node, g]) => (g === null ? 0 : boxes.get(node)!.y)))
  const place = (key: string): number => hubs.get(bundles.get(key)!.hub)?.x ?? 0
  const from = (across: readonly string[]): Orders => {
    const rank = new Map(across.map((key, i) => [key, i]))
    // One that stays in its gutter comes from the center, so it runs on that side of the others.
    const near = (a: string, b: string): number =>
      (rank.get(a) ?? across.length) - (rank.get(b) ?? across.length)
    const orders: Orders = new Map([['lanes', [...across]]])
    ways.gutters.forEach((gutter, g) => {
      const keys = all.filter((b) => guttersOf(b).includes(g)).map((b) => b.key)
      keys.sort((a, b) => (gutter.cards === 'left' ? near(a, b) : near(b, a)))
      orders.set(`gutter|${g}`, keys)
    })
    for (const [id, { gutter, keys }] of ports) {
      orders.set(
        `port|${id}`,
        keys.toSorted(gutter === null ? (a, b) => place(a) - place(b) : near),
      )
    }
    return orders
  }

  const across = all
    .filter((bundle) => bundle.crosses)
    .sort((a, b) => depth(a) - depth(b) || (a.key < b.key ? -1 : 1))
    .map((bundle) => bundle.key)
  let best = from(across)
  let least = cost(best)
  const lines = all.reduce((sum, bundle) => sum + bundle.ends.size, 0)
  let tries = Math.min(500, Math.ceil(SEARCH / Math.max(1, lines * lines)))
  const starts =
    across.length <= TRY_ALL
      ? permutations(across)
      : [across.toReversed(), across.toSorted((a, b) => place(a) - place(b))]
  for (const start of starts) {
    if (least === 0 || tries-- <= 0) break
    const orders = from(start)
    const next = cost(orders)
    if (next < least) [best, least] = [orders, next]
  }
  // Then one bundle at a time is moved in one order while that helps.
  for (let pass = 0; pass < 4 && least > 0 && tries > 0; pass++) {
    const before = least
    for (const [id, order] of best) {
      for (let i = 0; i < order.length; i++) {
        for (let j = 0; j < order.length; j++) {
          const now = best.get(id)!
          if (i === j || least === 0 || tries-- <= 0) continue
          const moved = now.toSpliced(i, 1).toSpliced(j, 0, now[i]!)
          const orders: Orders = new Map(best).set(id, moved)
          const next = cost(orders)
          if (next < least) [best, least] = [orders, next]
        }
      }
    }
    if (least === before) break
  }
  return lay(best)
}

/** Tracks for the bundles and ends that are new, between those there are, which stay. */
function extend(
  plan: EdgePlan,
  bundles: ReadonlyMap<string, Bundle>,
  boxes: ReadonlyMap<string, NodeBox>,
  ways: Ways,
): Tracks {
  const relays = [...boxes.values()].filter((box) => box.slot === 'relay')
  const { tracks: known } = plan
  const tracks: Tracks = {
    lane: new Map(known.lane),
    bus: new Map(known.bus),
    port: new Map(known.port),
    hubs: new Map(known.hubs),
  }
  const taken = new Map<string, number[]>()
  const note = (id: string, at: number): void => {
    taken.set(id, [...(taken.get(id) ?? []), at])
  }
  for (const bundle of plan.bundles.values()) {
    for (const g of guttersOf(bundle)) note(`gutter|${g}`, known.bus.get(busKey(bundle.key, g))!)
    for (const [node, g] of portsOf(bundle)) {
      note(`${node}|${g}`, known.port.get(portKey(bundle.key, node))!)
    }
  }
  for (const [key, bundle] of bundles) {
    if (bundle.relay && !tracks.hubs.has(bundle.hub)) {
      const box = boxes.get(bundle.hub)!
      tracks.hubs.set(bundle.hub, hubPoint(box, relays, ways.band, [...tracks.hubs.values()]))
    }
    if (bundle.crosses && !tracks.lane.has(key)) {
      const { from, to } = ways.lanes
      tracks.lane.set(key, freePlace(from, to, [...tracks.lane.values()]))
    }
    for (const g of guttersOf(bundle)) {
      if (tracks.bus.has(busKey(key, g))) continue
      const { from, to } = ways.gutters[g]!
      const x = freePlace(from, to, taken.get(`gutter|${g}`) ?? [])
      tracks.bus.set(busKey(key, g), x)
      note(`gutter|${g}`, x)
    }
    for (const [node, g] of portsOf(bundle)) {
      if (tracks.port.has(portKey(key, node))) continue
      const { from, to } = portRange(boxes.get(node)!, g, ways)
      const at = freePlace(from, to, taken.get(`${node}|${g}`) ?? [])
      tracks.port.set(portKey(key, node), at)
      note(`${node}|${g}`, at)
    }
  }
  return tracks
}

const between = (p: Point, q: Point): number => Math.hypot(q.x - p.x, q.y - p.y)

const toward = (p: Point, q: Point, by: number): Point => {
  const length = between(p, q)
  const f = length > 0 ? by / length : 0
  return { x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f }
}

/** How far two lines from one hub run together. */
function shared(a: readonly Point[], b: readonly Point[]): number {
  let length = 0
  for (let i = 1; i < a.length && i < b.length; i++) {
    const p = a[i - 1]!
    const one = between(p, a[i]!)
    const two = between(p, b[i]!)
    const step = Math.min(one, two)
    if (between(toward(p, a[i]!, step), toward(p, b[i]!, step)) > 0.1) return length
    length += step
    if (Math.abs(one - two) > 0.1) return length
  }
  return length
}

/** A line's drawing with its turns rounded, whole and from `skip` on, and the points along it. */
function draw(
  points: readonly Point[],
  skip: number,
): { d: string; own: string | null; line: Point[]; length: number } {
  const n = points.length
  const lengths = points.slice(1).map((q, i) => between(points[i]!, q))
  const total = lengths.reduce((sum, length) => sum + length, 0)
  /** The radius at each turn: no more than its pieces have room for beside the next turn. */
  const radius = points.map((_, i) => {
    if (i === 0 || i === n - 1) return 0
    const before = lengths[i - 1]! / (i === 1 ? 1 : 2)
    const after = lengths[i]! / (i === n - 2 ? 1 : 2)
    return Math.min(TURN, before, after)
  })
  const f = (value: number): string => value.toFixed(1)
  const at = (p: Point): string => `${f(p.x)},${f(p.y)}`
  const line: Point[] = [points[0]!]
  const turns: string[] = []
  for (let i = 1; i < n - 1; i++) {
    const turn = points[i]!
    const p = toward(turn, points[i - 1]!, radius[i]!)
    const q = toward(turn, points[i + 1]!, radius[i]!)
    turns[i] = `L${at(p)} Q${at(turn)} ${at(q)}`
    for (let step = 0; step <= TURN_STEPS; step++) {
      const t = step / TURN_STEPS
      const u = 1 - t
      line.push({
        x: u * u * p.x + 2 * u * t * turn.x + t * t * q.x,
        y: u * u * p.y + 2 * u * t * turn.y + t * t * q.y,
      })
    }
  }
  line.push(points[n - 1]!)
  const rest = (from: number): string =>
    [...turns.slice(Math.max(1, from)), `L${at(points[n - 1]!)}`].join(' ')
  const d = `M${at(points[0]!)} ${rest(1)}`
  let own: string | null = skip > 0.5 ? null : d
  if (skip > 0.5 && skip < total - 0.5) {
    // It leaves the trunk with its own turn, so it starts a radius before the lines part.
    let passed = 0
    let i = 0
    while (passed + lengths[i]! < skip - 0.1) passed += lengths[i++]!
    const parts = Math.abs(passed + lengths[i]! - skip) < 0.1
    const back = parts ? radius[i + 1]! : Math.min(TURN, Math.max(0, skip - passed - radius[i]!))
    own = `M${at(toward(points[i]!, points[i + 1]!, skip - passed - back))} ${rest(i + 1)}`
  }
  return { d, own, line, length: total }
}

function drawn(
  specs: readonly EdgeSpec[],
  bundles: ReadonlyMap<string, Bundle>,
  tracks: Tracks,
  boxes: ReadonlyMap<string, NodeBox>,
  ways: Ways,
  self: string | null,
  before: ReadonlyMap<string, Point[][]>,
): { edges: EdgeGeom[]; drawn: Map<string, Point[][]> } {
  const lines = new Map([...before].map(([key, list]) => [key, [...list]]))
  const edges: EdgeGeom[] = []
  for (const spec of specs) {
    if (!spec.hops.every(([a, b]) => boxes.has(a) && boxes.has(b))) continue
    const geo = spec.hops.map(([a, b]): Hop => {
      const { key, hub, end } = bundleOf(spec, boxes.get(a)!, boxes.get(b)!, ways, self)
      const points = lineTo(bundles.get(key)!, end.id, boxes, ways, tracks)
      const others = lines.get(key) ?? []
      const skip = Math.max(0, ...others.map((other) => shared(points, other)))
      lines.set(key, [...others, points])
      const { d, own, line, length: straight } = draw(points, skip)
      const part = straight > 0 ? Math.min(1, skip / straight) : 0
      const forward = hub.id === a
      if (!forward) line.reverse()
      const last = between(points.at(-2)!, points.at(-1)!)
      const label = straight > 0 ? 1 - last / 2 / straight : 1
      const at = [0]
      for (let i = 1; i < line.length; i++) at.push(at[i - 1]! + between(line[i - 1]!, line[i]!))
      return {
        a,
        b,
        p: line[0]!,
        q: line.at(-1)!,
        d,
        own,
        ownFrom: forward ? part : 0,
        ownTo: forward ? 1 : 1 - part,
        label: forward ? label : 1 - label,
        line,
        at,
        length: at.at(-1)!,
      }
    })
    edges.push({ ...spec, geo, length: geo.reduce((sum, hop) => sum + hop.length, 0) })
  }
  return { edges, drawn: lines }
}

/** Lays the links out between the placed nodes, `self` being this computer's node. */
export function layoutEdges(
  specs: readonly EdgeSpec[],
  boxes: ReadonlyMap<string, NodeBox>,
  ways: Ways,
  self: string | null,
): { edges: EdgeGeom[]; plan: EdgePlan } {
  const bundles = bundled(specs, boxes, ways, self)
  const tracks = track(bundles, boxes, ways)
  const result = drawn(specs, bundles, tracks, boxes, ways, self, new Map())
  return { edges: result.edges, plan: { bundles, tracks, drawn: result.drawn } }
}

/** Lays more lines out beside a plan's, which stay where they are. */
export function layoutMore(
  specs: readonly EdgeSpec[],
  plan: EdgePlan,
  boxes: ReadonlyMap<string, NodeBox>,
  ways: Ways,
  self: string | null,
): EdgeGeom[] {
  if (specs.length === 0) return []
  const bundles = bundled(specs, boxes, ways, self, plan.bundles)
  const tracks = extend(plan, bundles, boxes, ways)
  return drawn(specs, bundles, tracks, boxes, ways, self, plan.drawn).edges
}

/** The point at `t` (0 to 1) of the way along a hop. */
export function hopPoint(hop: Hop, t: number): Point {
  const { line, at } = hop
  const along = t * hop.length
  let i = 1
  while (i < line.length - 1 && at[i]! < along) i++
  const p = line[i - 1]!
  const q = line[i] ?? p
  const piece = (at[i] ?? 0) - at[i - 1]!
  const f = piece > 0 ? clamp((along - at[i - 1]!) / piece, 0, 1) : 0
  return { x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f }
}

/** The point a fraction `f` along an edge's hops, by their lengths. */
export function edgePoint(edge: EdgeGeom, f: number): Point | null {
  if (edge.geo.length === 0 || edge.length <= 0) return null
  let at = f * edge.length
  for (const hop of edge.geo) {
    if (at <= hop.length) return hopPoint(hop, hop.length > 0 ? at / hop.length : 0)
    at -= hop.length
  }
  const last = edge.geo[edge.geo.length - 1]!
  return hopPoint(last, 1)
}

export interface Placement {
  /** Each node's anchor: where its box goes once its size is known. */
  anchors: Map<string, { x: number; y: number; ax: number; ay: number; slot: Slot }>
  /** The cloud band's box. */
  cloud: { x: number; y: number; w: number; h: number }
  /** Where the "N more" chip goes, when there is one. */
  more: Point | null
  /** The same for the right column. */
  moreRight: Point | null
  /** Where each side's label goes. */
  zones: { left: Point | null; right: Point | null }
  /** Where the columns begin. */
  top: number
  /** Where the lines run between the nodes. */
  ways: Ways
  /** The least height that holds it all; a lower stage scrolls. */
  height: number
}

export interface Columns {
  center: string | null
  left: string[]
  right: string[]
  tiles: string[]
  /** How many the left column folds into its chip, or would when it is unfolded. */
  more: number
  /** The same for the right column. */
  moreRight: number
}

/** The relays' band: its box's top and sides, and where its nodes and chips sit in it. */
export const BAND = {
  compact: { top: 10, side: 10, pad: 10, gap: 10, row: { y: 14, h: 26, bottom: 14 }, chipY: 10 },
  full: { top: 16, side: 20, pad: 14, gap: 12, row: { y: 50, h: 50, bottom: 18 }, chipY: 32 },
}
export const CHIP_H = 23
/**
 * The full view's groups of relays, but for a cell's width, which their names decide. The half row
 * shows that a longer one scrolls.
 */
export const GRID: Omit<RelayGrid, 'cell'> = {
  h: 22,
  gap: 2,
  pad: 8,
  head: 28,
  rows: 9.5,
  whole: 12,
}

/** The least the center's and the tiles' sides keep clear of the columns, for the lines there. */
const CLEAR = { compact: 20, full: 28, fleet: 28 }
/** What the full views keep free beside the columns. */
const FULL_PAD = 34
const TILE = { w: 132, h: 112, gap: 14 }
/** About the width of a column's "N more" chip, which the lines beside it keep clear of. */
const MORE_W = 96

/** The center card's greatest width, and the least a column's cards are narrowed to beside it. */
const CENTER_W = 260
const CARD_LEAST = 190

/**
 * The widest the full view's column cards may be for the center to stand between them, or null in
 * a stage too narrow for that. One long name would else put the center below a long column.
 */
export function cardRoom(width: number): number | null {
  const room = Math.floor((width - CENTER_W) / 2) - FULL_PAD - CLEAR.full
  return room >= CARD_LEAST ? room : null
}

/** What the chips' own rows or the groups add to the band, which moves the rest down. */
const extraOf = (relays: RelayBand, row: { y: number; h: number; bottom: number }): number =>
  relays.height - (row.y + row.h + row.bottom)

/**
 * Where each node goes in a stage `width` × `height`, below the relays' `band`. A stage too narrow
 * for the columns and what is between them puts the center below them, and the tiles in rows.
 */
export function place(
  layout: GraphLayout,
  columns: Columns,
  relays: RelayBand,
  sizes: Readonly<Record<string, { w: number; h: number }>>,
  width: number,
  height: number,
): Placement {
  const anchors: Placement['anchors'] = new Map()
  const compact = layout === 'compact'
  const clear = CLEAR[layout]
  const pad = compact ? 14 : FULL_PAD
  const { top: bandTop, side, pad: bandPad, row } = BAND[compact ? 'compact' : 'full']
  const cloud = { x: side, y: bandTop, w: width - side * 2, h: relays.height }
  for (const slot of relays.slots) {
    anchors.set(slot.id, {
      x: cloud.x + bandPad + slot.x,
      y: cloud.y + slot.y,
      ax: 0.5,
      ay: 0,
      slot: 'relay',
    })
  }
  const extra = extraOf(relays, row)
  const below = (share: number): number => extra + (height - extra) * share
  const widest = (ids: string[]): number => Math.max(0, ...ids.map((id) => sizes[id]?.w ?? 0))
  const tallest = (ids: string[]): number => Math.max(0, ...ids.map((id) => sizes[id]?.h ?? 0))
  const leftEnd = Math.max(
    columns.left.length > 0 ? pad + widest(columns.left) : 0,
    columns.more > 0 ? pad + MORE_W : 0,
  )
  const bottomOfBand = cloud.y + cloud.h
  if (layout === 'fleet') {
    const top = cloud.y + cloud.h + 72
    const least = Math.max(56, tallest(columns.left) + 6)
    const rows = columns.left.length + (columns.more > 0 ? 1 : 0)
    const step = Math.max(least, Math.min(86, (height - top - 40) / Math.max(1, rows)))
    columns.left.forEach((id, i) => {
      anchors.set(id, { x: pad, y: top + i * step, ax: 0, ay: 0, slot: 'left' })
    })
    const start = 0.35
    const end = Math.min(0.92, 1 - (pad / 2 + TILE.w / 2) / Math.max(1, width))
    const t = columns.tiles.length
    const between = ((end - start) * width) / Math.max(1, t - 1)
    const roomy =
      (t < 2 || between >= TILE.w + TILE.gap) && start * width - TILE.w / 2 >= leftEnd + clear
    // Lower for longer arcs, as far as the stage shows the tiles whole.
    const lowest = height - TILE.h / 2 - 16
    const y = Math.max(top + 100, Math.min(Math.max(top + 160, below(0.55)), lowest))
    let bottom = y + TILE.h / 2
    const gutters: Gutter[] = []
    /** A single row of tiles is open from above, and its first one also from the devices' side. */
    const topOf = (x: number, i: number): { from: number; to: number; side?: number } => ({
      from: x - TILE.w * 0.36,
      to: x + TILE.w * 0.36,
      ...(i === 0 ? { side: 0 } : {}),
    })
    const reach: Ways['reach'] = new Map(columns.left.map((id) => [id, { gutter: 0 }]))
    if (roomy) {
      columns.tiles.forEach((id, i) => {
        const x = (start + (t === 1 ? (end - start) / 2 : ((end - start) * i) / (t - 1))) * width
        anchors.set(id, { x, y, ax: 0.5, ay: 0.5, slot: 'tile' })
        reach.set(id, topOf(x, i))
        if (i === 0) gutters.push({ from: leftEnd, to: x - TILE.w / 2, cards: 'left' })
      })
      if (t === 0) gutters.push({ from: leftEnd, to: width - pad, cards: 'left' })
    } else {
      const least = Math.max(pad, leftEnd + clear)
      const across = Math.min(t, Math.max(1, Math.floor((width - pad - least) / (TILE.w + clear))))
      // What room is left goes to the devices' side first, whose lines carry labels.
      const spare = width - pad - least - across * (TILE.w + clear)
      const from = least + Math.max(0, Math.min(36, spare / 2))
      const room = width - pad - from
      const tall = Math.max(TILE.h, tallest(columns.tiles)) + TILE.gap
      const pitch = room / across
      for (let i = 0; i < across; i++) {
        const tile = from + (i + 0.5) * pitch - TILE.w / 2
        gutters.push({
          from: i === 0 ? leftEnd : tile - pitch + TILE.w,
          to: tile,
          cards: i === 0 && columns.left.length > 0 ? 'left' : 'right',
        })
      }
      columns.tiles.forEach((id, i) => {
        const x = from + ((i % across) + 0.5) * pitch
        reach.set(id, t <= across ? topOf(x, i) : { gutter: i % across })
        anchors.set(id, {
          x,
          y: top + (Math.floor(i / across) + 0.5) * tall,
          ax: 0.5,
          ay: 0.5,
          slot: 'tile',
        })
      })
      bottom = top + Math.ceil(t / across) * tall
    }
    return {
      anchors,
      cloud,
      more: columns.more > 0 ? { x: pad, y: top + columns.left.length * step + 4 } : null,
      moreRight: null,
      zones: { left: { x: pad, y: top - 26 }, right: null },
      top,
      ways: {
        band: bottomOfBand,
        lanes: { from: bottomOfBand + 6, to: top - 28 },
        gutters,
        reach,
        foot: false,
      },
      height: Math.max(top + rows * least, bottom) + 20,
    }
  }
  // Tall groups of relays take from the room the lines have below them.
  const top = cloud.y + cloud.h + (compact ? 38 : Math.max(84, 120 - extraOf(relays, row) / 3))
  const rowStep = compact ? 48 : 90
  const least = Math.max(compact ? 44 : 62, tallest([...columns.left, ...columns.right]) + 6)
  const fit = (count: number): number =>
    Math.max(least, Math.min(rowStep, (height - top - 30) / Math.max(1, count)))
  const middle = columns.center ? (sizes[columns.center] ?? { w: 0, h: 0 }) : { w: 0, h: 0 }
  const rightStart = Math.min(
    columns.right.length > 0 ? width - pad - widest(columns.right) : width,
    columns.moreRight > 0 ? width - pad - MORE_W : width,
  )
  const beside =
    (width - middle.w) / 2 >= leftEnd + clear && (width + middle.w) / 2 <= rightStart - clear
  const rightRows = columns.right.length + (columns.moreRight > 0 ? 1 : 0)
  const rows = Math.max(columns.left.length + (columns.more > 0 ? 1 : 0), rightRows)
  const leftStep = beside ? fit(columns.left.length + (columns.more > 0 ? 1 : 0)) : least
  const rightStep = beside ? fit(rightRows) : least
  const cy = beside
    ? compact
      ? Math.max(top + 30, below(0.6))
      : Math.max(top + 80, below(0.62))
    : top + rows * least + clear + middle.h / 2
  // Below the columns it stands under the room between them, which its lines come down through.
  const cx = beside
    ? width / 2
    : Math.max(pad + middle.w / 2, Math.min(width - pad - middle.w / 2, (leftEnd + rightStart) / 2))
  const reach: Ways['reach'] = new Map()
  for (const id of columns.left) reach.set(id, { gutter: 0 })
  for (const id of columns.right) reach.set(id, { gutter: 1 })
  let drop = { from: cx - middle.w * 0.36, to: cx + middle.w * 0.36 }
  let gutters: Gutter[] = [
    { from: leftEnd, to: cx - middle.w / 2, cards: 'left' },
    { from: cx + middle.w / 2, to: rightStart, cards: 'right' },
  ]
  if (!beside) {
    const from = Math.max(leftEnd, cx - middle.w / 2 + 12)
    const to = Math.min(rightStart, cx + middle.w / 2 - 12)
    const parts = 1 + Number(columns.left.length > 0) + Number(columns.right.length > 0)
    const part = (to - from) / parts
    const first = columns.left.length > 0 ? from + part : from
    drop = { from: first, to: first + part }
    gutters = [
      { from, to: first, cards: 'left' },
      { from: first + part, to, cards: 'right' },
    ]
  }
  if (columns.center) {
    anchors.set(columns.center, { x: cx, y: cy, ax: 0.5, ay: 0.5, slot: 'center' })
    reach.set(columns.center, drop)
  }
  columns.left.forEach((id, i) => {
    anchors.set(id, { x: pad, y: top + i * leftStep, ax: 0, ay: 0, slot: 'left' })
  })
  columns.right.forEach((id, i) => {
    anchors.set(id, { x: width - pad, y: top + i * rightStep, ax: 1, ay: 0, slot: 'right' })
  })
  return {
    anchors,
    cloud,
    more: columns.more > 0 ? { x: pad, y: top + columns.left.length * leftStep + 4 } : null,
    moreRight:
      columns.moreRight > 0
        ? { x: width - pad, y: top + columns.right.length * rightStep + 4 }
        : null,
    zones: compact
      ? { left: null, right: null }
      : { left: { x: pad, y: top - 28 }, right: { x: width - pad, y: top - 28 } },
    top,
    ways: {
      band: bottomOfBand,
      lanes: { from: bottomOfBand + 4, to: top - (compact ? 4 : 30) },
      gutters,
      reach,
      foot: !beside,
    },
    height: Math.max(
      top + rows * least + 10,
      (beside ? top + (compact ? 30 : 80) : cy) + middle.h / 2 + 16,
    ),
  }
}

/** A node's box from its anchor and measured size. */
export function boxOf(
  id: string,
  anchor: Placement['anchors'] extends Map<string, infer A> ? A : never,
  size: { w: number; h: number },
): NodeBox {
  return {
    id,
    slot: anchor.slot,
    x: Math.round(anchor.x - anchor.ax * size.w),
    y: Math.round(anchor.y - anchor.ay * size.h),
    w: size.w,
    h: size.h,
  }
}

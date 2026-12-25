// The diagram type's content: `diagram.json`, one or more pages of nodes and the edges between
// them. Everything in it is an agent's or a user's word, so it holds no markup, no address and no
// color of its own: text is plain, and colors are named from a fixed list. Read alike by the host,
// which checks it, and by whatever draws it.

export const DIAGRAM_FILE = 'diagram.json'

export const NODE_SHAPES = [
  'step',
  'decision',
  'start-end',
  'data',
  'text',
  'note',
  'lane',
] as const
export type NodeShape = (typeof NODE_SHAPES)[number]

export const DIAGRAM_COLORS = ['gray', 'blue', 'green', 'amber', 'red', 'violet'] as const
export type DiagramColor = (typeof DIAGRAM_COLORS)[number]

/** Which way a page reads: where its layout puts the next step. */
export const DIRECTIONS = ['right', 'down', 'left', 'up'] as const
export type Direction = (typeof DIRECTIONS)[number]

export const EDGE_ROUTES = ['elbow', 'curve', 'line'] as const
export type EdgeRoute = (typeof EDGE_ROUTES)[number]

export const EDGE_ARROWS = ['end', 'both', 'none'] as const
export type EdgeArrow = (typeof EDGE_ARROWS)[number]

export const SIDES = ['top', 'right', 'bottom', 'left'] as const
export type Side = (typeof SIDES)[number]

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

export interface DiagramNode {
  /** Its own on the page, and the same however its words change. */
  id: string
  shape: NodeShape
  text: string
  color?: DiagramColor
  /** The lane it stands in, by the lane's id. */
  lane?: string
  /** From the page's origin to its top left; Kettu gives a node without them a place. */
  x?: number
  y?: number
  w?: number
  h?: number
}

export type PlacedNode = DiagramNode & Box

export interface DiagramEdge {
  /** Stable identity on the page, used to distinguish parallel edges across merges. */
  id?: string
  from: string
  to: string
  text?: string
  /** Left out, an elbow. */
  route?: EdgeRoute
  dashed?: boolean
  /** Left out, at its end. */
  arrow?: EdgeArrow
  color?: DiagramColor
  /** The sides it leaves and reaches; left out, the ones that suit it. */
  fromSide?: Side
  toSide?: Side
}

export interface DiagramPage {
  id: string
  name: string
  /** Left out, right. */
  direction?: Direction
  nodes: DiagramNode[]
  edges: DiagramEdge[]
}

export type PlacedPage = Omit<DiagramPage, 'nodes'> & { nodes: PlacedNode[] }

export interface Diagram {
  title?: string
  pages: DiagramPage[]
}

export const DIAGRAM_LIMITS = {
  /** Of the file, in UTF-16 units, which bounds what is parsed at all. */
  file: 1_000_000,
  pages: 30,
  /** On one page. */
  nodes: 300,
  edges: 600,
  /** In the whole diagram. */
  allNodes: 1500,
  allEdges: 3000,
  title: 200,
  name: 120,
  text: 400,
  note: 2000,
  label: 120,
  /** How far from the origin a node may stand, and how large it may be. */
  place: 200_000,
  minSize: 16,
  size: 100_000,
} as const

const ID = /^[\p{L}\p{M}\p{N}_-]{1,64}$/u

export function isDiagramId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value) && value.isWellFormed()
}

export function isPlaced(node: DiagramNode): node is PlacedNode {
  return (
    node.x !== undefined && node.y !== undefined && node.w !== undefined && node.h !== undefined
  )
}

/** What tells an edge from the others of its page: its own id, or its ends and order between them. */
export function edgeKeys(edges: readonly DiagramEdge[]): string[] {
  const seen = new Map<string, number>()
  return edges.map((edge) => {
    if (edge.id !== undefined) return edge.id
    const ends = `${edge.from}>${edge.to}`
    const n = seen.get(ends) ?? 0
    seen.set(ends, n + 1)
    return `${ends}#${n}`
  })
}

/** Characters no text may hold: XML has no way to write them, or they reorder what is around. */
// eslint-disable-next-line no-control-regex -- these are what it looks for
const FORBIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069\ufffe\uffff]/g

/** Text without the characters a diagram refuses, its line ends all `\n`. */
export function cleanText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(FORBIDDEN, '').toWellFormed()
}

const MAX_PROBLEMS = 20

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A value from the file as a message may repeat it: short, and on one line. */
function quoted(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? 'nothing')
  const line = cleanText(text).replace(/\s+/g, ' ')
  return `"${line.length > 60 ? `${line.slice(0, 60).toWellFormed()}...` : line}"`
}

class Check {
  readonly problems: string[] = []

  add(problem: string): void {
    if (this.problems.length < MAX_PROBLEMS) this.problems.push(problem)
  }

  fields(value: Record<string, unknown>, at: string, allowed: readonly string[]): void {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) {
        this.add(`${at} has an unknown field ${quoted(key)}; it takes ${allowed.join(', ')}.`)
      }
    }
  }

  text(value: unknown, at: string, max: number, required: boolean): void {
    if (value === undefined) {
      if (required) this.add(`${at} is missing; give it as text.`)
      return
    }
    if (typeof value !== 'string') return void this.add(`${at} must be text.`)
    if (required && value.trim() === '') this.add(`${at} must not be empty.`)
    if (value.length > max && [...value].length > max)
      this.add(`${at} is longer than ${max} characters; shorten it.`)
    if (value !== cleanText(value)) this.add(`${at} holds control characters; remove them.`)
  }

  one(value: unknown, at: string, options: readonly string[]): void {
    if (value !== undefined && !(options as readonly unknown[]).includes(value))
      this.add(`${at} must be one of ${options.join(', ')}.`)
  }

  id(value: unknown, at: string): value is string {
    if (isDiagramId(value)) return true
    this.add(`${at} must be 1 to 64 letters, digits, _ or -.`)
    return false
  }

  number(value: unknown, at: string, min: number, max: number): void {
    if (value === undefined) return
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
      this.add(`${at} must be a number from ${min} to ${max}.`)
  }
}

const NODE_FIELDS = ['id', 'shape', 'text', 'color', 'lane', 'x', 'y', 'w', 'h']
const EDGE_FIELDS = [
  'id',
  'from',
  'to',
  'text',
  'route',
  'dashed',
  'arrow',
  'color',
  'fromSide',
  'toSide',
]

/**
 * The diagram in `text`, or what is wrong with it, each problem naming where, as
 * `pages[0].nodes[2].shape`.
 */
export function parseDiagram(text: string): { diagram: Diagram } | { problems: string[] } {
  const L = DIAGRAM_LIMITS
  if (text.length > L.file) {
    return {
      problems: [
        `${DIAGRAM_FILE} has ${text.length} characters; it holds at most ${L.file}. ` +
          'Split it into several diagrams.',
      ],
    }
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { problems: [`${DIAGRAM_FILE} is not valid JSON: ${(error as Error).message}.`] }
  }
  if (!isObject(value)) {
    return { problems: [`${DIAGRAM_FILE} must hold an object with a pages list.`] }
  }
  const check = new Check()
  check.fields(value, 'The diagram', ['title', 'pages'])
  check.text(value.title, 'title', L.title, false)
  const pages = value.pages
  if (!Array.isArray(pages) || pages.length === 0) {
    check.add(`pages must be a list of 1 to ${L.pages} pages.`)
    return { problems: check.problems }
  }
  if (pages.length > L.pages) {
    check.add(`The diagram has ${pages.length} pages; it holds at most ${L.pages}.`)
    return { problems: check.problems }
  }
  const ids = new Set<string>()
  let nodes = 0
  let edges = 0
  pages.forEach((page: unknown, i) => {
    const at = `pages[${i}]`
    if (!isObject(page)) {
      return void check.add(`${at} must be an object with id, name, nodes and edges.`)
    }
    check.fields(page, at, ['id', 'name', 'direction', 'nodes', 'edges'])
    if (check.id(page.id, `${at}.id`)) {
      if (ids.has(page.id)) check.add(`${at}.id ${quoted(page.id)} is another page's; change it.`)
      ids.add(page.id)
    }
    check.text(page.name, `${at}.name`, L.name, true)
    check.one(page.direction, `${at}.direction`, DIRECTIONS)
    nodes += Array.isArray(page.nodes) ? page.nodes.length : 0
    edges += Array.isArray(page.edges) ? page.edges.length : 0
    const known = checkNodes(check, page.nodes, `${at}.nodes`)
    if (known) checkEdges(check, page.edges, `${at}.edges`, known)
  })
  if (nodes > L.allNodes)
    check.add(`The diagram has ${nodes} nodes; it holds at most ${L.allNodes} over its pages.`)
  if (edges > L.allEdges)
    check.add(`The diagram has ${edges} edges; it holds at most ${L.allEdges} over its pages.`)
  if (check.problems.length > 0) return { problems: check.problems }
  const diagram = value as unknown as Diagram
  for (const page of diagram.pages) page.edges ??= []
  return { diagram }
}

/** The page's nodes by id with their shapes, or null when the list itself is not one. */
function checkNodes(check: Check, value: unknown, at: string): Map<string, unknown> | null {
  const L = DIAGRAM_LIMITS
  if (!Array.isArray(value)) {
    check.add(`${at} must be a list of nodes.`)
    return null
  }
  if (value.length > L.nodes) {
    check.add(
      `${at} has ${value.length} nodes; a page holds at most ${L.nodes}. Split it into pages.`,
    )
    return null
  }
  const known = new Map<string, unknown>()
  value.forEach((node: unknown, i) => {
    const where = `${at}[${i}]`
    if (!isObject(node)) {
      return void check.add(`${where} must be an object with id, shape and text.`)
    }
    check.fields(node, where, NODE_FIELDS)
    if (check.id(node.id, `${where}.id`)) {
      if (known.has(node.id)) {
        check.add(`${where}.id ${quoted(node.id)} is another node's on the page; change it.`)
      }
      known.set(node.id, node.shape)
    }
    if (node.shape === undefined) {
      check.add(`${where}.shape is missing; give one of ${NODE_SHAPES.join(', ')}.`)
    } else check.one(node.shape, `${where}.shape`, NODE_SHAPES)
    check.text(node.text, `${where}.text`, node.shape === 'note' ? L.note : L.text, true)
    check.one(node.color, `${where}.color`, DIAGRAM_COLORS)
    check.number(node.x, `${where}.x`, -L.place, L.place)
    check.number(node.y, `${where}.y`, -L.place, L.place)
    check.number(node.w, `${where}.w`, L.minSize, L.size)
    check.number(node.h, `${where}.h`, L.minSize, L.size)
    if ((node.x === undefined) !== (node.y === undefined)) {
      check.add(`${where} has only one of x and y; give both, or neither to have Kettu place it.`)
    }
  })
  value.forEach((node: unknown, i) => {
    if (!isObject(node) || node.lane === undefined) return
    const where = `${at}[${i}]`
    if (node.shape === 'lane') {
      check.add(`${where} is a lane, and a lane cannot stand in another; remove its lane.`)
    } else if (typeof node.lane !== 'string' || known.get(node.lane) !== 'lane') {
      check.add(`${where}.lane ${quoted(node.lane)} is no lane of the page.`)
    }
  })
  return known
}

function checkEdges(
  check: Check,
  value: unknown,
  at: string,
  known: ReadonlyMap<string, unknown>,
): void {
  const L = DIAGRAM_LIMITS
  // A page of loose nodes may leave its edges out.
  if (value === undefined) return
  if (!Array.isArray(value)) return void check.add(`${at} must be a list of edges.`)
  if (value.length > L.edges) {
    return void check.add(
      `${at} has ${value.length} edges; a page holds at most ${L.edges}. Split it into pages.`,
    )
  }
  const seenIds = new Set<string>()
  value.forEach((edge: unknown, i) => {
    const where = `${at}[${i}]`
    if (!isObject(edge)) return void check.add(`${where} must be an object with from and to.`)
    check.fields(edge, where, EDGE_FIELDS)
    if (edge.id !== undefined && check.id(edge.id, `${where}.id`)) {
      if (seenIds.has(edge.id)) {
        check.add(`${where}.id ${quoted(edge.id)} is another edge's on the page; change it.`)
      }
      seenIds.add(edge.id)
    }
    for (const end of ['from', 'to'] as const) {
      if (typeof edge[end] !== 'string') {
        check.add(`${where}.${end} is missing; give a node's id.`)
      } else if (!known.has(edge[end])) {
        check.add(`${where}.${end} ${quoted(edge[end])} is no node of the page.`)
      }
    }
    check.text(edge.text, `${where}.text`, L.label, false)
    check.one(edge.route, `${where}.route`, EDGE_ROUTES)
    check.one(edge.arrow, `${where}.arrow`, EDGE_ARROWS)
    check.one(edge.color, `${where}.color`, DIAGRAM_COLORS)
    check.one(edge.fromSide, `${where}.fromSide`, SIDES)
    check.one(edge.toSide, `${where}.toSide`, SIDES)
    if (edge.dashed !== undefined && typeof edge.dashed !== 'boolean') {
      check.add(`${where}.dashed must be true or false.`)
    }
  })
}

/** An object of `value`'s known fields in their order, those not given left out. */
function line(value: object, fields: readonly string[]): string {
  const record = value as Record<string, unknown>
  const parts = fields.flatMap((field) =>
    record[field] === undefined
      ? []
      : [`${JSON.stringify(field)}: ${JSON.stringify(record[field])}`],
  )
  return `{ ${parts.join(', ')} }`
}

/** The file of `diagram`: a node and an edge a line each, so an edit names one of them whole. */
export function diagramText(diagram: Diagram): string {
  const list = (items: readonly object[], fields: readonly string[]): string =>
    items.length === 0
      ? '[]'
      : `[\n${items.map((item) => `        ${line(item, fields)}`).join(',\n')}\n      ]`
  const pages = diagram.pages.map((page) =>
    [
      '    {',
      `      "id": ${JSON.stringify(page.id)},`,
      `      "name": ${JSON.stringify(page.name)},`,
      ...(page.direction ? [`      "direction": ${JSON.stringify(page.direction)},`] : []),
      `      "nodes": ${list(page.nodes, NODE_FIELDS)},`,
      `      "edges": ${list(page.edges, EDGE_FIELDS)}`,
      '    }',
    ].join('\n'),
  )
  const title = diagram.title === undefined ? '' : `  "title": ${JSON.stringify(diagram.title)},\n`
  return `{\n${title}  "pages": [\n${pages.join(',\n')}\n  ]\n}\n`
}

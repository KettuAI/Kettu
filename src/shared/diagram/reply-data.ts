// What the reply pictures read of Mermaid's parsed diagrams. Only the fields used are named, all
// of them optional where Mermaid may leave them out.

/** A node of `db.getData().nodes`. */
export interface MermaidGraphNode {
  id: string
  label?: string
  shape?: string
  isGroup?: boolean
  parentId?: string
  /** The way a group reads, when its author wrote one. */
  dir?: string
  cssClasses?: string
  cssStyles?: readonly string[]
  cssCompiledStyles?: readonly string[]
  attributes?: readonly { type?: string; name?: string; keys?: readonly string[] }[]
  annotations?: readonly string[]
  members?: readonly { text?: string }[]
  methods?: readonly { text?: string }[]
}

/** An edge of `db.getData().edges`. */
export interface MermaidGraphEdge {
  start: string
  end: string
  label?: string
  pattern?: string
  stroke?: string
  thickness?: string
  arrowTypeStart?: string
  arrowTypeEnd?: string
}

export interface MermaidGraphData {
  nodes: readonly MermaidGraphNode[]
  edges: readonly MermaidGraphEdge[]
  direction?: string
}

export interface MermaidSequenceActor {
  name: string
  description?: string
}

export interface MermaidSequenceMessage {
  type: number
  from?: string
  to?: string
  message?: unknown
  placement?: number
  activate?: boolean
}

export interface MermaidSequenceBox {
  name?: string
  fill?: string
  actorKeys?: readonly string[]
}

export interface MermaidSequenceDb {
  getActors: () =>
    | Map<string, MermaidSequenceActor>
    | Iterable<[string, MermaidSequenceActor] | MermaidSequenceActor>
  getMessages: () => readonly MermaidSequenceMessage[]
  getBoxes?: () => readonly MermaidSequenceBox[]
}

export interface MermaidGanttTask {
  task?: string
  section?: string
  startTime?: Date
  endTime?: Date
  active?: boolean
  done?: boolean
  crit?: boolean
  milestone?: boolean
  vert?: boolean
}

export interface MermaidMindNode {
  descr?: string
  class?: string
  children?: readonly MermaidMindNode[]
}

/** The parts of Mermaid's diagram databases the pictures are drawn from. */
export interface MermaidDb {
  getData?: () => MermaidGraphData
  getDirection?: () => string
  getActors?: MermaidSequenceDb['getActors']
  getMessages?: MermaidSequenceDb['getMessages']
  getBoxes?: MermaidSequenceDb['getBoxes']
  getDiagramTitle?: () => string
  /** A Gantt chart's section names, or a pie's parts. */
  getSections?: () => unknown
  getShowData?: () => boolean
  getTasks?: () => readonly MermaidGanttTask[]
  getAxisFormat?: () => string
  getTickInterval?: () => string | undefined
  getTodayMarker?: () => string
  getDisplayMode?: () => string
  getExcludes?: () => readonly string[]
  getMindmap?: () => MermaidMindNode | null | undefined
}

export interface ParsedMermaidDiagram {
  type: string
  db: MermaidDb
}

// The diagram type: pages of nodes and edges in JSON, or written as Mermaid text, which Kettu
// places, draws and exports as a picture or as Mermaid.

import {
  DIAGRAM_COLORS,
  DIAGRAM_FILE,
  DIAGRAM_LIMITS as L,
  DIRECTIONS,
  EDGE_ARROWS,
  EDGE_ROUTES,
  NODE_SHAPES,
  SIDES,
  parseDiagram,
} from '@shared/diagram/format'
import type { ContentDraft, TypePackage } from './registry'

function checkDiagram(draft: ContentDraft): string[] {
  const others = [...draft.paths].filter((path) => path !== DIAGRAM_FILE)
  const parsed = parseDiagram(draft.entry ?? '')
  return [
    ...(others.length > 0
      ? [`A diagram holds only ${DIAGRAM_FILE}; remove ${others.slice(0, 5).join(', ')}.`]
      : []),
    ...('problems' in parsed ? parsed.problems : []),
  ]
}

const GUIDANCE =
  `A diagram is JSON in ${DIAGRAM_FILE}: pages of nodes and the edges between them. Kettu draws ` +
  'it in the theme, places the nodes and leads the edges around them, lets the user comment on a ' +
  'node, presents it page by page and exports it as PNG, SVG and Mermaid. Choose a diagram for ' +
  'boxes and arrows: a flow, swimlanes, a system and its parts, states, a mind map. Choose a ' +
  'canvas instead for designed screens or free drawing, a sheet for charts of numbers, and a ' +
  'document for prose. To make one, call create_artifact_from_type with type diagram and either ' +
  'files diagram.mmd, a Mermaid flowchart alone, which Kettu turns into diagram.json (read the ' +
  `mermaid reference), or files ${DIAGRAM_FILE} (read the format reference). Give no x, y, w or ` +
  'h: Kettu places every node that has none. To change one, read_artifact first, then ' +
  `update_artifact with edits on ${DIAGRAM_FILE}, where each node and edge is one line, the whole ` +
  'file in files, or a whole page as Mermaid. Keep the id of every node that stays, also when its ' +
  'words change: a node with the same id keeps its place to the pixel, and only new ones are ' +
  `placed. Hard rules: a diagram holds only ${DIAGRAM_FILE}; text is plain, with no Markdown, HTML ` +
  'or links; colors are the named ones; leave the places the file has as they are; every write is ' +
  'checked, and a refusal names the field or the line to fix. Keep a page to what is read at a ' +
  'glance, about 5 to 25 nodes, and put the rest on further pages.'

const FORMAT =
  `${DIAGRAM_FILE} holds {"title": "Refunds", "pages": [{"id": "refund", "name": "A refund", ` +
  '"direction": "right", "nodes": [{"id": "support", "shape": "lane", "text": "Support"}, ' +
  '{"id": "check", "shape": "decision", "text": "Within 30 days?", "lane": "support"}, {"id": ' +
  '"pay", "shape": "step", "text": "Pay back", "color": "green", "lane": "support"}], "edges": ' +
  '[{"from": "check", "to": "pay", "text": "yes"}]}]}. title is optional. A page takes id, name, ' +
  `nodes, edges and direction, the way it reads: ${DIRECTIONS.join(', ')} (right by default). A ` +
  `node takes id, shape, text and optionally color and lane. shape is ${NODE_SHAPES.join(', ')}: ` +
  'step does something, decision asks a question, start-end begins or ends the flow, data stores ' +
  'something, text is loose words without a box, note is a remark beside the flow, and lane is a ' +
  'band that other nodes stand in by naming its id in "lane". Lanes stack in the order they are ' +
  `listed, and one never stands in another. color is ${DIAGRAM_COLORS.join(', ')}; use one only ` +
  'where it means something. An edge takes from and to, nodes of its page, and optionally text; ' +
  `route: ${EDGE_ROUTES.join(', ')} (elbow by default); arrow: ${EDGE_ARROWS.join(', ')} (end by ` +
  `default); dashed: true; color; fromSide and toSide: ${SIDES.join(', ')}, which Kettu picks when ` +
  'left out. Ids are 1 to 64 letters of any script, digits, _ or -, each its own on its page; a ' +
  'new line in text is "\\n". x, y, w and h are where Kettu or the user placed a node, in pixels ' +
  'from the top left. ' +
  `Limits: ${L.pages} pages, ${L.nodes} nodes and ${L.edges} edges on a page, ${L.allNodes} nodes ` +
  `and ${L.allEdges} edges in all, ${L.text} characters in a node, ${L.note} in a note, ` +
  `${L.label} on an edge, and ${L.file} in the file.`

const MERMAID =
  'Give one .mmd file per page, in files instead of diagram.json: diagram.mmd for a diagram of ' +
  "one page, or <page id>.mmd for each page of several, with the page's name as title in the front " +
  'matter (---, title: A refund, ---). Only flowcharts are read: flowchart or graph with LR, RL, ' +
  'TB, TD or BT; nodes A[step], A([start or end]), A{decision}, A[(data)], A>note]; edges -->, ' +
  '---, -.-> (dashed), <-->, with words as -->|yes| or -- yes -->; chains and A & B; and ' +
  'subgraph id [Name] ... end for a lane, one level deep. A node takes a color with ' +
  `A:::green or class A,B green (${DIAGRAM_COLORS.join(', ')}), and class A text makes it loose ` +
  'words. Shapes a diagram has not are drawn as the nearest one; style, linkStyle, click and ' +
  'other classDef lines are left out; the result names each such line. A line that cannot be read ' +
  'refuses the write and is named. Updating with a page as .mmd replaces what the page says and ' +
  'keeps what Mermaid cannot: places, sizes, colors it does not name, how edges run, and notes ' +
  `and loose words it leaves out, which are removed in ${DIAGRAM_FILE}.`

export const diagramType: TypePackage = {
  name: 'diagram',
  title: 'Diagram',
  summary:
    'A flow or structure of nodes and edges, with swimlanes, from JSON or Mermaid text; exported to PNG, SVG and Mermaid.',
  formats: { 1: { check: checkDiagram } },
  guidance: GUIDANCE,
  references: {
    format: { title: 'The format', text: FORMAT },
    mermaid: { title: 'Mermaid', text: MERMAID },
  },
  capabilities: ['content'],
  exports: ['png', 'svg', 'mmd'],
}

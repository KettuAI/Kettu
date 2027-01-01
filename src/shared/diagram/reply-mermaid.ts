// Mermaid diagrams in a reply: Mermaid parses the source, and Kettu lays it out to fit the column
// of text it stands in, in its own colors.

import { drawGantt, drawMind, drawPie } from './reply-charts'
import type { ParsedMermaidDiagram } from './reply-data'
import { drawingOf, type ReplyPicture, type ReplyPictureOptions } from './reply-draw'
import { drawGraph } from './reply-graph'
import { drawSequence } from './reply-sequence'

export type { ParsedMermaidDiagram } from './reply-data'
export type { ReplyPicture, ReplyPictureOptions, TextMeasureFn } from './reply-draw'

/**
 * Draws a parsed diagram, or returns null for a kind that is left to Mermaid's own renderer, such
 * as `gitGraph` or `timeline`, or for one with nothing in it.
 */
export function renderReplyMermaid(
  { type, db }: ParsedMermaidDiagram,
  options: ReplyPictureOptions,
): ReplyPicture | null {
  const d = drawingOf(options)
  if (type === 'sequence' && db.getActors && db.getMessages) {
    return drawSequence(
      {
        getActors: () => db.getActors!(),
        getMessages: () => db.getMessages!(),
        getBoxes: () => db.getBoxes?.() ?? [],
      },
      d,
    )
  }
  if (type === 'gantt') return drawGantt(db, d)
  if (type === 'pie') return drawPie(db, d)
  if (type === 'mindmap') return drawMind(db, d)
  if (/^(?:flowchart|stateDiagram|er|class)/.test(type) && db.getData) {
    const data = db.getData()
    const direction = data.direction ?? db.getDirection?.() ?? 'TB'
    return drawGraph(data, direction, type.startsWith('flowchart'), d)
  }
  return null
}

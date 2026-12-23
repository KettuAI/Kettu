// Comments on a diagram's nodes, told against its latest version. A node keeps its id, so its
// threads need no search: they only lose their nodes when those are gone.

import type { CommentThread } from '@shared/artifact-comments'
import { SNIPPET_CHARS } from '@shared/artifact-runtime/page-messages'
import { nodeName } from '@shared/diagram/drawing'
import { parseDiagram } from '@shared/diagram/format'

/** `threads` with those on nodes as version `head`, whose diagram is `text`, has them. */
export function currentNodeAnchors(
  threads: readonly CommentThread[],
  text: string | null,
  head: number,
): CommentThread[] {
  const parsed = text === null ? null : parseDiagram(text)
  const pages = parsed && 'diagram' in parsed ? parsed.diagram.pages : []
  return threads.map((thread) => {
    const { anchor } = thread
    if (!anchor.nodes || anchor.version === head) return thread
    const at = pages.findIndex((page) => page.id === anchor.nodes!.page)
    const page = pages[at]
    const first = page?.nodes.find((node) => anchor.nodes!.ids.includes(node.id))
    return {
      ...thread,
      anchor: {
        ...anchor,
        version: head,
        ...(page && { page: { number: at + 1, name: page.name } }),
        ...(first && { text: nodeName(first, SNIPPET_CHARS) }),
        missing: !first,
      },
    }
  })
}

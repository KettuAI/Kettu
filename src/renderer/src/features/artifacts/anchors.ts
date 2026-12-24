// What a comment or a selection points at, as the interface names it and as a session is told it:
// the user's words as they are, and what the page reported inside a block whose random boundary
// says it is data, so a page's text cannot pass for the user's.

import { isCommentUnsent, type CommentAnchor, type CommentThread } from '@shared/artifact-comments'
import { snippet } from '@shared/artifact-runtime/page-messages'
import { i18n } from '@renderer/lib/i18n'
import type { Picked, PickedGroup } from './editor'
import type { ShownVersion } from './use-artifact'

/** The anchor of a pick in the version shown: its page by number and name, and its element. */
export function anchorOf(picked: Picked, shown: ShownVersion): CommentAnchor {
  const page = picked.page === null ? null : (shown.canvas?.pages[picked.page] ?? null)
  const { selection } = picked
  if (selection.point) {
    return {
      version: shown.version,
      path: selection.path,
      page: page ? { number: page.number, name: page.name } : null,
      offset: null,
      tag: null,
      text: '',
      point: selection.point,
      missing: false,
    }
  }
  return {
    version: shown.version,
    path: selection.path,
    page: page ? { number: page.number, name: page.name } : null,
    offset: selection.src,
    tag: selection.tag,
    text: selection.text,
    missing: false,
  }
}

/** The anchors of a marquee multi-selection group in the version shown. */
export function anchorsOfGroup(group: PickedGroup, shown: ShownVersion): CommentAnchor[] {
  const page = group.page === null ? null : (shown.canvas?.pages[group.page] ?? null)
  const pageInfo = page ? { number: page.number, name: page.name } : null
  return group.selections.map((selection) => ({
    version: shown.version,
    path: selection.path,
    page: pageInfo,
    offset: selection.src,
    tag: selection.tag,
    text: selection.text,
    missing: false,
  }))
}

/** "“Refund” and 2 more" or the node's words, with no raw tag prefixes. */
function nodesLabel({ nodes, text }: CommentAnchor): string {
  const more = nodes!.ids.length - 1
  const label = snippet(text) || nodes!.ids[0]!
  return more > 0 ? i18n.t('artifacts:anchor.nodes', { text: label, count: more }) : label
}

/** Human-readable place name without raw HTML/Markdown tags (e.g. "Frame · Save changes", "Selected area"). */
export function anchorLabel(anchor: CommentAnchor): string {
  const page = anchor.page
    ? (anchor.page.name ?? i18n.t('artifacts:canvas.page', { number: anchor.page.number }))
    : null
  let element: string | null = null
  if (anchor.area) {
    element = i18n.t('artifacts:anchor.area')
  } else if (anchor.nodes) {
    element = nodesLabel(anchor)
  } else if (anchor.tag === 'cells') {
    element = anchor.text ? snippet(anchor.text) : null
  } else {
    const words = snippet(anchor.quote ?? anchor.text)
    if (words) {
      element = words
    } else if (anchor.tag === 'img' || anchor.tag === 'svg' || anchor.tag === 'picture') {
      element = i18n.t('artifacts:anchor.image')
    } else if (anchor.tag === 'table') {
      element = i18n.t('artifacts:anchor.table')
    } else if (anchor.tag === 'figure') {
      element = i18n.t('artifacts:anchor.figure')
    }
  }
  // A slide or a frame is often named after its own heading: one name says both.
  if (page && element && page !== element) {
    return i18n.t('artifacts:anchor.inPage', { page, element })
  }
  return element ?? page ?? i18n.t('artifacts:anchor.page')
}

/** A line around data that no text inside it holds, so the data cannot end it. */
export function boundary(texts: readonly string[]): string {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(8))
    const mark = `kettu-data-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
    if (!texts.some((text) => text.includes(mark))) return mark
  }
}

/** One line of what the page reported about an anchor, for inside the data block. */
function dataLine(anchor: CommentAnchor): string {
  const parts = [anchor.path]
  if (anchor.page) {
    const name = anchor.page.name === null ? '' : ` "${snippet(anchor.page.name)}"`
    parts.push(`page ${anchor.page.number}${name}`)
  }
  if (anchor.nodes) {
    parts.push(`page id ${anchor.nodes.page}, node ids ${anchor.nodes.ids.join(', ')}`)
  } else if (anchor.tag !== null) {
    const at =
      anchor.offset === null || anchor.missing
        ? ', made by a script'
        : ` at offset ${anchor.offset}`
    parts.push(`<${anchor.tag}>${at}`)
  }
  if (anchor.area) {
    const { x, y, w, h } = anchor.area
    parts.push(
      `area (${Math.round(x * 100)}%, ${Math.round(y * 100)}%, ${Math.round(w * 100)}%×${Math.round(h * 100)}%)`,
    )
  } else if (anchor.point) {
    parts.push(`point (${Math.round(anchor.point.x * 100)}%, ${Math.round(anchor.point.y * 100)}%)`)
  }
  const text = snippet(anchor.quote ?? anchor.text)
  return `${parts.join(', ')}${text ? `: "${text}"` : ''}`
}

export function block(mark: string, lines: string[]): string {
  return [mark, ...lines, mark].join('\n')
}

function indentContinuation(text: string, prefix: string): string {
  return text.replace(/\n/g, `\n${prefix}`)
}

/**
 * Formats a thread's comments for the prompt sent to a session so prior conversation context and
 * newly added unsent follow-up messages are clearly separated.
 */
function formatThreadBody(thread: CommentThread): string {
  if (thread.comments.length <= 1) return thread.comments[0]?.body ?? ''
  const hasHistory = thread.comments.some(
    (comment, index) => !isCommentUnsent(thread, comment, index),
  )
  if (!hasHistory) {
    return thread.comments.map((comment) => comment.body).join('\n')
  }
  const prior: string[] = []
  const followUps: string[] = []
  thread.comments.forEach((comment, index) => {
    if (isCommentUnsent(thread, comment, index)) {
      followUps.push(`  - ${indentContinuation(comment.body, '    ')}`)
    } else {
      const speaker = comment.author.session === null ? 'User' : 'Agent'
      prior.push(`  - ${speaker}: ${indentContinuation(comment.body, '    ')}`)
    }
  })
  if (followUps.length === 0) {
    return `\n${prior.join('\n')}`
  }
  return `\n  Previous:\n${prior.join('\n')}\n  New follow-up:\n${followUps.join('\n')}`
}

/** The message that sends comment threads to a session, with an optional user note for the batch. */
export function commentsPrompt(
  artifact: { id: string; title: string; version: number },
  threads: readonly CommentThread[],
  note?: string,
): string {
  const bodies = threads.map(formatThreadBody)
  const trimmedNote = note?.trim() ?? ''
  const data = [
    `artifact: "${snippet(artifact.title)}"`,
    ...threads.map((thread, i) => `${i + 1}. ${dataLine(thread.anchor)}`),
  ]
  const mark = boundary([...(trimmedNote ? [trimmedNote] : []), ...bodies, ...data])
  const comments = threads.map((thread, i) => {
    const body = bodies[i]!
    const sep = body.startsWith('\n') ? '' : ' '
    return `${i + 1}. (${thread.id})${sep}${body}`
  })
  return [
    i18n.t('artifacts:prompt.comments', { id: artifact.id, version: artifact.version }),
    ...(trimmedNote ? [trimmedNote] : []),
    comments.join('\n'),
    i18n.t('artifacts:prompt.data', { mark }),
    block(mark, data),
  ].join('\n\n')
}

/** The user's message with the element(s) they selected beside the session. */
export function selectionPrompt(
  text: string,
  selected: { artifactId: string; title: string; anchor: CommentAnchor; others?: CommentAnchor[] },
): string {
  const all = [selected.anchor, ...(selected.others ?? [])]
  const multi = all.length > 1
  const data = multi
    ? [
        `artifact: "${snippet(selected.title)}"`,
        ...all.map((item, i) => `${i + 1}. ${dataLine(item)}`),
      ]
    : [`artifact: "${snippet(selected.title)}"`, dataLine(selected.anchor)]
  const mark = boundary([text, ...data])
  return [
    text,
    multi
      ? i18n.t('artifacts:prompt.selections', {
          count: all.length,
          id: selected.artifactId,
          version: selected.anchor.version,
        })
      : i18n.t('artifacts:prompt.selection', {
          id: selected.artifactId,
          version: selected.anchor.version,
        }),
    i18n.t('artifacts:prompt.data', { mark }),
    block(mark, data),
  ].join('\n\n')
}

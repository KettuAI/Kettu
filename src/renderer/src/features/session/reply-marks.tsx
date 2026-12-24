import { useEffect, useEffectEvent, useId, useRef, useState, type RefObject } from 'react'
import { onAppEvent } from '@renderer/app/events'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { usePane } from '@renderer/features/split/pane-context'
import { prefersReducedMotion } from '@renderer/stores/settings'
import {
  commentsOf,
  useReplyComments,
  useReplyCommentsStore,
} from '@renderer/stores/reply-comments'
import type { ThreadJumps } from './thread'
import { useJumpToMessage } from './outline/use-jump'
import { holdWhole } from './markdown/chunk-window'
import { findPassage } from './passage-range'
import { letSmoothScroll } from './scroll-steady'

// Painted over the passages of comments waiting in the composer, and more strongly over the one
// whose row is pointed at. Highlights are named once for the document, so every thread on screen
// adds its ranges to the same two.
const MARK = 'reply-comment'
const MARK_HOVER = 'reply-comment-hover'
const QUOTE_REVEAL = 'reply-quote-reveal'
const QUOTE_REVEAL_MS = 1500

const marked = new Map<string, { all: Range[]; hover: Range[] }>()
let paintedAll: Range[] = []
let paintedHover: Range[] = []

function sameRange(a: Range, b: Range): boolean {
  return (
    a.startContainer === b.startContainer &&
    a.startOffset === b.startOffset &&
    a.endContainer === b.endContainer &&
    a.endOffset === b.endOffset
  )
}

function sameRanges(a: readonly Range[], b: readonly Range[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!sameRange(a[i]!, b[i]!)) return false
  }
  return true
}

function paint(): void {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight !== 'function') {
    return
  }
  const nextAll: Range[] = []
  const nextHover: Range[] = []
  for (const entry of marked.values()) {
    for (const r of entry.all) nextAll.push(r)
    for (const r of entry.hover) nextHover.push(r)
  }
  if (!sameRanges(paintedAll, nextAll)) {
    paintedAll = nextAll
    if (nextAll.length === 0) CSS.highlights.delete(MARK)
    else CSS.highlights.set(MARK, new Highlight(...nextAll))
  }
  if (!sameRanges(paintedHover, nextHover)) {
    paintedHover = nextHover
    if (nextHover.length === 0) CSS.highlights.delete(MARK_HOVER)
    else CSS.highlights.set(MARK_HOVER, new Highlight(...nextHover))
  }
}

function messageOf(column: HTMLElement, entryId: string): HTMLElement | null {
  return column.querySelector<HTMLElement>(
    `[data-agent-message][data-entry-id="${CSS.escape(entryId)}"]`,
  )
}

interface Badge {
  id: string
  number: number
  top: number
  left: number
}

const sameBadges = (a: Badge[], b: Badge[]): boolean =>
  a.length === b.length &&
  a.every((x, i) => {
    const y = b[i]!
    return x.id === y.id && x.number === y.number && x.top === y.top && x.left === y.left
  })

/**
 * The passages that comments waiting in the composer are on: a light tint over each and its
 * number at its end, without changing the messages' markup. The last child of the thread's
 * column, which it lies over.
 */
export function ReplyMarks({
  sessionId,
  viewport,
  content,
  jumps,
}: {
  sessionId: string
  viewport: RefObject<HTMLElement | null>
  content: RefObject<HTMLElement | null>
  jumps: ThreadJumps
}) {
  const key = useId()
  const paneId = usePane()?.paneId ?? null
  const comments = useReplyComments(sessionId)
  const hasComments = comments.length > 0
  const hovered = useReplyCommentsStore((s) => (hasComments ? s.hovered : null))
  const [badges, setBadges] = useState<Badge[]>([])
  if (!hasComments && badges.length > 0) setBadges([])
  const [layer, setLayer] = useState<HTMLDivElement | null>(null)
  const revealTimer = useRef<number | undefined>(undefined)
  const shown = useRef<(() => void) | null>(null)
  const shownTimer = useRef<number | undefined>(undefined)
  const releaseShown = (): void => {
    shown.current?.()
    shown.current = null
  }
  const { jumpTo } = useJumpToMessage(sessionId, viewport, content, jumps)

  useEffect(
    () => () => {
      window.clearTimeout(revealTimer.current)
      window.clearTimeout(shownTimer.current)
      if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
        CSS.highlights.delete(QUOTE_REVEAL)
      }
    },
    [],
  )

  useEffect(() => {
    if (comments.length === 0) {
      if (marked.delete(key)) paint()
      return
    }
    const column = layer?.parentElement
    if (!layer || !column) return
    let frame = 0
    // A passage is found by its offsets in the message's whole text.
    const held = new Map<HTMLElement, () => void>()
    const place = (): void => {
      frame = 0
      for (const [message, release] of held) {
        if (message.isConnected) continue
        release()
        held.delete(message)
      }
      const all: Range[] = []
      const hover: Range[] = []
      const next: Badge[] = []
      const origin = column.getBoundingClientRect()
      comments.forEach((comment, index) => {
        const message = messageOf(column, comment.entryId)
        if (message && !held.has(message)) held.set(message, holdWhole(message))
        const range = message && findPassage(message, comment)
        if (!range) return
        all.push(range)
        if (comment.id === hovered) hover.push(range)
        const rects = range.getClientRects()
        const last = rects[rects.length - 1]
        if (!last || (last.width === 0 && last.height === 0)) return
        next.push({
          id: comment.id,
          number: index + 1,
          top: Math.round(last.top - origin.top),
          left: Math.round(last.right - origin.left),
        })
      })
      const prev = marked.get(key)
      if (!prev || !sameRanges(prev.all, all) || !sameRanges(prev.hover, hover)) {
        if (all.length === 0 && hover.length === 0) {
          if (marked.delete(key)) paint()
        } else {
          marked.set(key, { all, hover })
          paint()
        }
      }
      setBadges((current) => (sameBadges(current, next) ? current : next))
    }
    const schedule = (): void => {
      if (!frame) frame = requestAnimationFrame(place)
    }
    schedule()
    // Streaming, a page rendered or a reflow moves or replaces the text the ranges are on.
    const mutations = new MutationObserver((records) => {
      if (records.some((r) => !layer.contains(r.target))) schedule()
    })
    mutations.observe(column, { childList: true, subtree: true, characterData: true })
    const resizeDefer = createShellResizeDeferrer(column, schedule)
    const sizes = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      schedule()
    })
    sizes.observe(column)
    return () => {
      cancelAnimationFrame(frame)
      for (const release of held.values()) release()
      resizeDefer.dispose()
      mutations.disconnect()
      sizes.disconnect()
      if (marked.delete(key)) paint()
    }
  }, [comments, hovered, key, layer])

  const revealTarget = useEffectEvent(
    (
      target: { entryId: string; start: number; end: number; passage: string },
      options?: { flash?: boolean; fallbackToMessage?: boolean },
    ) => {
      const view = viewport.current
      const column = content.current
      if (!view || !column) return
      const show = (): boolean => {
        const message = messageOf(column, target.entryId)
        if (!message) return false
        // Whole until the scroll there has ended, for the text above to keep its height.
        releaseShown()
        shown.current = holdWhole(message)
        window.clearTimeout(shownTimer.current)
        shownTimer.current = window.setTimeout(releaseShown, QUOTE_REVEAL_MS)
        const range = findPassage(message, target)
        const rect =
          range?.getBoundingClientRect() ??
          (options?.fallbackToMessage ? message.getBoundingClientRect() : undefined)
        if (!rect) return false
        const bounds = view.getBoundingClientRect()
        const top = view.scrollTop + rect.top - bounds.top - view.clientHeight / 3
        letSmoothScroll(view)
        view.scrollTo({ top, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
        if (
          options?.flash &&
          range &&
          typeof CSS !== 'undefined' &&
          'highlights' in CSS &&
          typeof Highlight === 'function'
        ) {
          window.clearTimeout(revealTimer.current)
          CSS.highlights.set(QUOTE_REVEAL, new Highlight(range))
          revealTimer.current = window.setTimeout(() => {
            CSS.highlights.delete(QUOTE_REVEAL)
          }, QUOTE_REVEAL_MS)
        }
        return true
      }
      if (show()) return
      void jumpTo({ entryId: target.entryId, pos: null }, { instant: true }).then((arrived) => {
        if (arrived) show()
      })
    },
  )

  const revealComment = useEffectEvent((commentId: string) => {
    const comment = commentsOf(sessionId).find((c) => c.id === commentId)
    if (comment) revealTarget(comment)
  })

  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind === 'reveal-comment' && event.sessionId === sessionId) {
          if (event.paneId === null || event.paneId === paneId) revealComment(event.commentId)
          return
        }
        if (event.kind === 'reveal-passage' && event.sessionId === sessionId) {
          if (event.paneId === null || event.paneId === paneId) {
            revealTarget(
              {
                entryId: event.entryId,
                start: event.start,
                end: event.end,
                passage: event.passage,
              },
              { flash: true, fallbackToMessage: true },
            )
          }
        }
      }),
    [sessionId, paneId],
  )

  if (comments.length === 0) return null
  return (
    <div ref={setLayer} aria-hidden className="ks-reply-marks">
      {badges.map((badge) => (
        <span
          key={badge.id}
          className="ks-reply-num ks-reply-mark"
          data-hovered={badge.id === hovered || undefined}
          style={{ top: badge.top, left: badge.left }}
        >
          {badge.number}
        </span>
      ))}
    </div>
  )
}

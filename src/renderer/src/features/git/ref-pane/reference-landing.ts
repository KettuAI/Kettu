// The one place that scrolls a pull request's Files view on its own: to a thread a jump goes to,
// or back to what the reader was looking at before the layout changed. Whatever draws a file's
// diff or a thread's note says so here, so a target drawn late is still met, and the reader's own
// scrolling always wins over it.

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { RefObject } from 'react'
import { DIFFS_TAG_NAME } from '@pierre/diffs'
import type { AnchorLine, ReadingAnchor, ReferenceReading } from './use-reference-reading'

/** The row of the conversations on no file listed, as the list names it. */
export const ELSEWHERE = '\0elsewhere'

// How long a target may take to be read and drawn before it is given up.
const WAIT_MS = 10_000
// After landing, how long a late change of layout above it, as highlighting, is still made up for.
const SETTLE_MS = 800
// How long scrolling rests before what the reader looks at is noted.
const CAPTURE_MS = 120
// A jump leaves this much of the view above its thread, at most, for the line it is on.
const JUMP_ROOM = 64

/** Signals from what draws a file's diff and its threads to what scrolls to them. */
export interface LandingSignals {
  /** A file's diff was drawn, or has none to draw (true), or went away (false). */
  drawn: (path: string, drawn: boolean) => void
  /** A thread's note was put in the page or taken out. */
  ping: () => void
}

export const LandingContext = createContext<LandingSignals | null>(null)

export function useLandingSignals(): LandingSignals | null {
  return useContext(LandingContext)
}

/** Where to scroll to. */
export interface LandTarget {
  /** Tells this target from the next, even to the same place. */
  key: string
  /** The file, or null for the conversations on no file listed. */
  path: string | null
  threadId: string | null
  line: AnchorLine | null
  /** Its top below the top of what can be read; null leaves a jump room for the line above. */
  offset: number | null
  /** A thread not found is said to be missing, as for a jump; else the file's head will do. */
  report: boolean
}

/** What a layout tells the scrolling about itself. */
export interface LandingLayout {
  layout: 'list' | 'split'
  /** The element holding `path`'s diff and threads, or null while there is none. */
  fileOf: (path: string | null) => HTMLElement | null
  /** The file an element in the view belongs to, null for elsewhere, undefined for none. */
  pathOf: (element: Element) => string | null | undefined
  /** What a pinned row covers at the top while a file's body is read. */
  reserve: () => number
}

export type LandingEnd = 'landed' | 'missed' | 'cancelled'

function findIn(file: HTMLElement, target: LandTarget): HTMLElement | null {
  if (target.threadId) {
    return file.querySelector<HTMLElement>(`[data-ref-thread="${CSS.escape(target.threadId)}"]`)
  }
  if (target.line) {
    const number = CSS.escape(target.line.number)
    for (const host of file.querySelectorAll(DIFFS_TAG_NAME)) {
      const root = host.shadowRoot
      if (!root) continue
      const row =
        root.querySelector<HTMLElement>(
          `[data-line="${number}"][data-line-type="${CSS.escape(target.line.type)}"]`,
        ) ?? root.querySelector<HTMLElement>(`[data-line="${number}"]`)
      if (row) return row
    }
    return null
  }
  return file
}

/**
 * Scrolls `scroller` to `target` once what it names is drawn, and keeps it there while what is
 * above it is drawn, until it rests in view. The reader's wheel, touch, keys or pointer stop it.
 * Returns the signals to give what draws the view.
 */
export function useLanding(
  scroller: RefObject<HTMLElement | null>,
  layout: LandingLayout,
  target: LandTarget | null,
  threadsReady: boolean,
  onEnd: (target: LandTarget, end: LandingEnd) => void,
): LandingSignals {
  const drawnPaths = useRef(new Set<string>())
  const wake = useRef<() => void>(() => {})
  const latest = useRef({ layout, threadsReady, onEnd })
  useLayoutEffect(() => {
    latest.current = { layout, threadsReady, onEnd }
    wake.current()
  })
  const signals = useMemo<LandingSignals>(
    () => ({
      drawn(path, drawn) {
        if (drawn) drawnPaths.current.add(path)
        else drawnPaths.current.delete(path)
        wake.current()
      },
      ping: () => wake.current(),
    }),
    [],
  )

  const key = target?.key ?? null
  const targetRef = useRef(target)
  useLayoutEffect(() => {
    targetRef.current = target
  })

  useLayoutEffect(() => {
    const node = scroller.current
    const goal = targetRef.current
    if (!node || !goal || key === null) return
    let frame = 0
    let over = false
    let settle = 0
    let steady = 0
    let neared = false
    const started = performance.now()

    const stop = (end: LandingEnd | null) => {
      if (over) return
      over = true
      if (frame) cancelAnimationFrame(frame)
      detach()
      if (end) latest.current.onEnd(goal, end)
    }

    const align = (element: HTMLElement, body: boolean, offset: number): boolean => {
      const box = node.getBoundingClientRect()
      const top = box.top + (body ? latest.current.layout.reserve() : 0)
      const delta = element.getBoundingClientRect().top - (top + offset)
      if (Math.abs(delta) <= 1) return false
      node.scrollTop += delta
      return true
    }

    const attempt = () => {
      frame = 0
      if (over) return
      const { layout: now, threadsReady: ready } = latest.current
      const file = now.fileOf(goal.path)
      const found = file ? findIn(file, goal) : null
      if (found) {
        const offset =
          goal.offset ?? (goal.threadId ? Math.min(node.clientHeight / 4, JUMP_ROOM) : 0)
        const moved = align(found, found !== file, offset)
        const box = node.getBoundingClientRect()
        const at = found.getBoundingClientRect().top
        const shown = at >= box.top - 1 && at < box.bottom
        const drawn = goal.path === null || drawnPaths.current.has(goal.path)
        steady = !moved && shown && drawn ? steady + 1 : 0
        if (steady < 2) schedule()
        else if (!settle) {
          // It rests in view; what is drawn above it a moment later is still made up for.
          settle = window.setTimeout(() => stop('landed'), SETTLE_MS)
        }
        return
      }
      if (settle) return
      if (performance.now() - started > WAIT_MS) {
        stop(goal.report && goal.threadId ? 'missed' : 'cancelled')
        return
      }
      if (!file) return
      // Brought near, a file's diff is drawn; until then only its head can be scrolled to.
      if (!neared) {
        neared = true
        align(file, false, 0)
      }
      const drawn = goal.path === null || drawnPaths.current.has(goal.path)
      if (!drawn || (goal.threadId && !ready)) return
      // Drawn, and still not there: a thread gone or never listed, or a line no longer in it.
      align(file, false, 0)
      stop(goal.report && goal.threadId ? 'missed' : 'landed')
    }

    const schedule = () => {
      if (!over && !frame) frame = requestAnimationFrame(attempt)
    }
    wake.current = schedule

    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    resized?.observe(node)
    for (const child of node.children) resized?.observe(child)
    // The reader scrolling, pressing a key or the pointer takes over from it.
    const intent = () => stop('cancelled')
    node.addEventListener('wheel', intent, { passive: true })
    node.addEventListener('touchstart', intent, { passive: true })
    node.addEventListener('pointerdown', intent)
    node.addEventListener('keydown', intent)
    const limit = window.setTimeout(schedule, WAIT_MS + 50)
    function detach() {
      wake.current = () => {}
      resized?.disconnect()
      window.clearTimeout(limit)
      window.clearTimeout(settle)
      node!.removeEventListener('wheel', intent)
      node!.removeEventListener('touchstart', intent)
      node!.removeEventListener('pointerdown', intent)
      node!.removeEventListener('keydown', intent)
    }
    schedule()
    return () => stop(null)
  }, [scroller, key])

  return signals
}

/** What the reader looks at in `node` now, as a thread, else a line, else a file's head. */
function captureIn(node: HTMLElement, layout: LandingLayout, scope: string): ReadingAnchor | null {
  const box = node.getBoundingClientRect()
  if (box.height === 0 || box.width === 0) return null
  const reserve = layout.reserve()
  const top = box.top + reserve
  // A thread in the upper half of the view, even one begun above it, is what is being read.
  for (const thread of node.querySelectorAll<HTMLElement>('[data-ref-thread]')) {
    const rect = thread.getBoundingClientRect()
    if (rect.bottom <= top + 1) continue
    if (rect.top >= box.top + box.height / 2) break
    const path = layout.pathOf(thread)
    const threadId = thread.dataset.refThread ?? null
    if (path === undefined || !threadId) break
    return { scope, path, threadId, line: null, offset: rect.top - top, layout: layout.layout }
  }
  // Else the line under the top, found where the diff draws it, inside its shadow root.
  const x = box.left + box.width * 0.55
  const y = top + 2
  const hit = document.elementFromPoint(x, y)
  const inner = hit?.shadowRoot?.elementFromPoint(x, y) ?? null
  const row = inner?.closest<HTMLElement>('[data-line]') ?? null
  if (hit && row?.dataset.line) {
    const path = layout.pathOf(hit)
    if (path !== undefined) {
      const line = { number: row.dataset.line, type: row.dataset.lineType ?? '' }
      const offset = row.getBoundingClientRect().top - top
      return { scope, path, threadId: null, line, offset, layout: layout.layout }
    }
  }
  // Else the file whose part is at the top, by its head.
  const at = document.elementFromPoint(x, y)
  const path = at && node.contains(at) ? layout.pathOf(at) : undefined
  if (path === undefined) return null
  const file = layout.fileOf(path)
  if (!file) return null
  const offset = file.getBoundingClientRect().top - box.top
  return { scope, path, threadId: null, line: null, offset, layout: layout.layout }
}

/**
 * Notes what the reader looks at in `scroller` once scrolling rests, and once more as the layout
 * goes if it had not yet, so the next layout can show the same.
 */
export function useNoteReading(
  scroller: RefObject<HTMLElement | null>,
  layout: LandingLayout,
  reading: ReferenceReading,
): void {
  const latest = useRef({ layout, scope: reading.state.scope })
  useLayoutEffect(() => {
    latest.current = { layout, scope: reading.state.scope }
  })
  const anchor = reading.anchor
  // A layout effect, so what its cleanup notes is read while the view is still in the page.
  useLayoutEffect(() => {
    const node = scroller.current
    if (!node) return
    let timer = 0
    const note = () => {
      timer = 0
      const { layout: now, scope } = latest.current
      if (!node.isConnected) return
      const taken = captureIn(node, now, scope)
      // At the very top there is nothing to keep but the top.
      if (taken || node.scrollTop <= 0) anchor.current = taken
    }
    const onScroll = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(note, CAPTURE_MS)
    }
    node.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      node.removeEventListener('scroll', onScroll)
      // Scrolling that had not rested yet is noted now, while its view is still there.
      if (timer) {
        window.clearTimeout(timer)
        note()
      }
    }
  }, [scroller, anchor])
}

/** The target that shows `anchor` again, when it belongs to `scope`. */
function anchorTarget(anchor: ReadingAnchor | null, scope: string, key: string): LandTarget | null {
  if (!anchor || anchor.scope !== scope) return null
  return {
    key,
    path: anchor.path,
    threadId: anchor.threadId,
    line: anchor.line,
    offset: anchor.offset,
    report: false,
  }
}

/**
 * The target that brings the reader back to what they looked at: once as the view shows, and again
 * whenever its width changes, which moves everything in it. `eligible` says whether this view
 * can show an anchor; a jump under way always wins, so the view clears the target for one.
 */
export function useReturn(
  scroller: RefObject<HTMLElement | null>,
  reading: ReferenceReading,
  eligible: (anchor: ReadingAnchor) => boolean,
): [LandTarget | null, () => void] {
  const [target, setTarget] = useState<LandTarget | null>(null)
  const latest = useRef(eligible)
  useLayoutEffect(() => {
    latest.current = eligible
  })
  const scope = reading.state.scope
  const anchor = reading.anchor
  useLayoutEffect(() => {
    const node = scroller.current
    if (!node) return
    let count = 0
    let width = node.clientWidth
    const back = () => {
      const taken = anchor.current
      if (!taken || !latest.current(taken)) return
      count++
      setTarget(anchorTarget(taken, scope, `return:${count}`))
    }
    back()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (node.clientWidth === width) return
      width = node.clientWidth
      back()
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [scroller, anchor, scope])
  const clear = useCallback(() => setTarget(null), [])
  return [target, clear]
}

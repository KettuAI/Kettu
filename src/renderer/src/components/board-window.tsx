import {
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react'
import {
  attachScrollSteady,
  letSmoothScroll,
  type ScrollSteady,
} from '@renderer/features/session/scroll-steady'
import { findVisibleRange } from '@renderer/lib/artifacts-virtual'
import { useUiScale } from '@renderer/lib/ui-scale'
import { prefersReducedMotion } from '@renderer/stores/settings'

interface Post {
  id: string
  kind: string
  typing?: boolean
}

interface BoardWindowProps<T extends Post> {
  ref: Ref<(row: HTMLElement) => void>
  messages: readonly T[]
  activeId: string | undefined
  picked: string | null
  opened: ReadonlySet<string>
  maxHeight: number
  fixed: boolean
  title: string
  empty: ReactNode
  newCount: (n: number) => string
  children: (message: T, index: number) => ReactNode
}

const atEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 24

export function BoardWindow<T extends Post>({
  ref,
  messages,
  activeId,
  picked,
  opened,
  maxHeight,
  fixed,
  title,
  empty,
  newCount,
  children,
}: BoardWindowProps<T>) {
  const viewport = useRef<HTMLDivElement>(null)
  const stream = useRef<HTMLDivElement>(null)
  const steady = useRef<ScrollSteady | null>(null)
  const reading = useRef<{ row: Element; offset: number } | null>(null)
  const following = useRef(true)
  const moving = useRef<HTMLElement | null>(null)
  const lastCount = useRef(messages.length)
  const [missed, setMissed] = useState(0)
  const scale = useUiScale()
  const [view, setView] = useState(() => ({
    heights: new Map<string, number>(),
    top: null as number | null,
    firstVisible: null as string | null,
    height: maxHeight,
    scale,
  }))
  const { rows, total, active, heights } = useMemo(() => {
    const rows = []
    const heights = new Map<string, number>()
    let total = 0
    let active = -1
    for (const message of messages) {
      if (message.id === activeId) active = rows.length
      const measured = scale === view.scale ? view.heights.get(message.id) : undefined
      if (measured !== undefined) heights.set(message.id, measured)
      const height = measured ?? (message.kind === 'spawn' ? 30 : 144) * scale
      rows.push({ top: total, height })
      total += height
    }
    return { rows, total, active, heights }
  }, [messages, view.heights, view.scale, scale, activeId])

  // A pixel offset at the old scale can put the reader's post outside the new window.
  const rescaling = scale !== view.scale
  const anchorIndex = rescaling ? messages.findIndex((m) => m.id === view.firstVisible) : -1
  const bottom = Math.max(0, total - view.height)
  const { start, end } = findVisibleRange(
    rows,
    Math.min(rows[anchorIndex]?.top ?? view.top ?? bottom, bottom),
    view.height,
    view.height,
  )

  // Only the reader owns an anchor. A smooth scroll can cross rows whose heights
  // change its destination, so finish at the measured position on scrollend.
  const place = (target: HTMLElement, animate: boolean) => {
    const el = viewport.current!
    const toEnd = target === el
    let top = el.scrollHeight - el.clientHeight
    if (!toEnd) {
      const row = target.getBoundingClientRect()
      const box = el.getBoundingClientRect()
      if (row.top >= box.top && row.bottom <= box.bottom) return
      top =
        el.scrollTop +
        (row.top < box.top || row.height > box.height ? row.top - box.top : row.bottom - box.bottom)
    }
    top = Math.max(0, Math.min(top, el.scrollHeight - el.clientHeight))
    const smooth = animate && !prefersReducedMotion()
    const stopping = !smooth && moving.current !== null
    if (!stopping && Math.abs(top - el.scrollTop) < 0.5) {
      if (toEnd) following.current = true
      return
    }
    following.current = toEnd
    moving.current = smooth ? target : null
    if (smooth) letSmoothScroll(el)
    el.scrollTo({ top, behavior: smooth ? 'smooth' : 'instant' })
  }
  useImperativeHandle(ref, () => (row) => place(row, true))

  const typing = messages.at(-1)?.typing
  const follow = useEffectEvent(() => {
    const added = messages.length - lastCount.current
    lastCount.current = messages.length
    if (following.current && !picked) place(viewport.current!, added > 0)
    else if (added > 0) setMissed((n) => n + added)
  })
  useLayoutEffect(() => {
    follow()
  }, [messages.length, typing, maxHeight])
  useLayoutEffect(() => {
    if (moving.current) return
    following.current = atEnd(viewport.current!)
    if (following.current) setMissed(0)
  }, [opened])

  // Read the corrected scroll offset and actual row heights together. The old
  // estimate could otherwise evict the row that moved the anchor.
  const sync = useEffectEvent(() => {
    const content = stream.current!
    const el = viewport.current!
    const height = el.clientHeight
    if (!height) return
    const top = el.scrollTop
    const box = el.getBoundingClientRect()
    let firstVisible: string | null = null
    reading.current = null
    let next = heights
    for (const row of content.children) {
      const id = row.getAttribute('data-message-id')
      if (!id) continue
      const bounds = row.getBoundingClientRect()
      if (!firstVisible && bounds.bottom > box.top + 1 && bounds.top < box.bottom) {
        firstVisible = id
        reading.current = { row, offset: bounds.top - box.top }
      }
      const measured = bounds.height
      if (measured <= 0 || Math.abs(measured - (heights.get(id) ?? 0)) < 0.5) continue
      if (next === heights) next = new Map(heights)
      next.set(id, measured)
    }
    if (next === heights && heights.size === view.heights.size && view.scale === scale) {
      const range = findVisibleRange(rows, top, height, height)
      if (range.start === start && range.end === end && view.firstVisible === firstVisible) return
    }
    setView({ heights: next, top, firstVisible, height, scale })
  })
  const resize = useEffectEvent(() => {
    if (following.current && !picked && !moving.current) place(viewport.current!, false)
    sync()
  })
  useLayoutEffect(() => {
    const content = stream.current!
    const el = viewport.current!
    const anchor = attachScrollSteady({
      viewport: el,
      content,
      holds: () => !following.current && el.scrollTop > 0,
    })
    steady.current = anchor
    const scroll = () => {
      if (!moving.current) following.current = atEnd(el)
      if (following.current) setMissed(0)
      anchor.scrolled()
      sync()
    }
    const finish = () => {
      const target = moving.current
      moving.current = null
      if (target?.isConnected) place(target, false)
    }
    const interrupt = () => {
      if (!moving.current) return
      moving.current = null
      following.current = atEnd(el)
      el.scrollTo({ top: el.scrollTop, behavior: 'instant' })
    }
    const inputs = ['wheel', 'touchmove', 'pointerdown', 'keydown']
    for (const name of inputs) el.addEventListener(name, interrupt, { passive: true })
    el.addEventListener('scroll', scroll)
    el.addEventListener('scrollend', finish)
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => resize())
    observer?.observe(el)
    observer?.observe(content)
    return () => {
      for (const name of inputs) el.removeEventListener(name, interrupt)
      el.removeEventListener('scroll', scroll)
      el.removeEventListener('scrollend', finish)
      observer?.disconnect()
      anchor.dispose()
      steady.current = null
    }
  }, [])
  useLayoutEffect(() => {
    const mark = reading.current
    if (rescaling && following.current && !picked) {
      place(viewport.current!, false)
    } else if (rescaling && mark?.row.isConnected && !moving.current) {
      const el = viewport.current!
      el.scrollTop +=
        mark.row.getBoundingClientRect().top - el.getBoundingClientRect().top - mark.offset
    }
    steady.current?.settle()
  })

  // Keep the keyboard tab stop mounted even when it is outside the visible slice.
  const indices = []
  if (active >= 0 && active < start) indices.push(active)
  for (let i = start; i < end; i++) indices.push(i)
  if (active >= end) indices.push(active)
  const items: ReactNode[] = []
  let last = 0
  for (const index of indices) {
    const { top, height } = rows[index]!
    const message = messages[index]!
    if (top > last)
      items.push(<div key={'gap-' + index} aria-hidden style={{ height: top - last }} />)
    items.push(
      <div key={message.id} data-message-id={message.id} className="grid min-w-0">
        {children(message, index)}
      </div>,
    )
    last = top + height
  }
  return (
    <>
      <div
        ref={viewport}
        className="ui-crsc__scroll"
        style={fixed ? { height: maxHeight } : { maxHeight }}
      >
        <div
          ref={stream}
          className={messages.length ? 'ui-crsc__stream' : undefined}
          role="region"
          aria-label={title}
        >
          {messages.length ? items : empty}
          {last < total && <div aria-hidden style={{ height: total - last }} />}
        </div>
      </div>
      {missed > 0 && (
        <button
          type="button"
          className="ui-crsc__new"
          onClick={() => {
            place(viewport.current!, true)
            setMissed(0)
          }}
        >
          {newCount(missed)}
        </button>
      )}
    </>
  )
}

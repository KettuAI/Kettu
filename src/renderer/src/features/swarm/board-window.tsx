import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { StreamMessage } from '@renderer/components/affect/collaboration-stream'
import { attachScrollSteady, type ScrollSteady } from '@renderer/features/session/scroll-steady'
import { findVisibleRange } from '@renderer/lib/artifacts-virtual'
import { useUiScale } from '@renderer/lib/ui-scale'

interface BoardWindowProps {
  messages: readonly StreamMessage[]
  activeId: string | undefined
  maxHeight: number
  title: string
  live: boolean
  children: (message: StreamMessage, index: number) => ReactNode
}

export function BoardWindow({
  messages,
  activeId,
  maxHeight,
  title,
  live,
  children,
}: BoardWindowProps) {
  const stream = useRef<HTMLDivElement>(null)
  const steady = useRef<ScrollSteady | null>(null)
  const scale = useUiScale()
  const [view, setView] = useState<{
    heights: Map<string, number>
    top: number | null
    height: number
  }>(() => ({ heights: new Map(), top: null, height: maxHeight }))
  const { heights } = view
  const { rows, total, active } = useMemo(() => {
    const rows = []
    let total = 0
    let active = -1
    for (const message of messages) {
      if (message.id === activeId) active = rows.length
      // A system line or a three-line preview with its sender and recipients, until measured.
      const height = heights.get(message.id) ?? (message.kind === 'spawn' ? 30 : 144) * scale
      rows.push({ top: total, height })
      total += height
    }
    return { rows, total, active }
  }, [messages, heights, scale, activeId])

  // The stream follows its last post on mount. Render that end before it reads scrollHeight.
  const { start, end } = findVisibleRange(
    rows,
    view.top ?? total - view.height,
    view.height,
    view.height,
  )

  // A newly mounted row can move the scroll anchor. Pair the corrected offset with the
  // actual heights, or the old estimate can evict the same row and undo the correction.
  const sync = useEffectEvent(() => {
    const content = stream.current!
    const viewport = content.parentElement!
    const height = viewport.clientHeight
    if (!height) return
    const top = viewport.scrollTop
    let next = heights
    for (const row of content.children) {
      const id = row.getAttribute('data-message-id')
      if (!id) continue
      const measured = row.getBoundingClientRect().height
      if (measured <= 0 || measured === heights.get(id)) continue
      if (next === heights) next = new Map(heights)
      next.set(id, measured)
    }
    if (next === heights) {
      const range = findVisibleRange(rows, top, height, height)
      if (range.start === start && range.end === end) return
    }
    setView({ heights: next, top, height })
  })

  useLayoutEffect(() => {
    const content = stream.current!
    const viewport = content.parentElement!
    const anchor = attachScrollSteady({ viewport, content, holds: () => viewport.scrollTop > 0 })
    steady.current = anchor
    const scroll = () => {
      anchor.scrolled()
      sync()
    }
    viewport.addEventListener('scroll', scroll)
    return () => {
      viewport.removeEventListener('scroll', scroll)
      anchor.dispose()
      steady.current = null
    }
  }, [])

  useLayoutEffect(() => {
    steady.current?.settle()
  })

  useLayoutEffect(() => {
    const content = stream.current!
    const measure = new ResizeObserver(() => sync())
    measure.observe(content.parentElement!)
    for (const row of content.children) {
      if (row.hasAttribute('data-message-id')) measure.observe(row)
    }
    return () => measure.disconnect()
  }, [messages, start, end, active])

  // Keep the keyboard tab stop mounted even when it is outside the visible slice.
  const indices = []
  if (active >= 0 && active < start) indices.push(active)
  for (let i = start; i < Math.min(end, messages.length); i++) indices.push(i)
  if (active >= end) indices.push(active)

  const items: ReactNode[] = []
  let bottom = 0
  for (const index of indices) {
    const { top, height } = rows[index]!
    const message = messages[index]!
    if (top > bottom)
      items.push(<div key={'gap-' + index} aria-hidden style={{ height: top - bottom }} />)
    items.push(
      <div key={message.id} data-message-id={message.id} className="grid">
        {children(message, index)}
      </div>,
    )
    bottom = top + height
  }
  return (
    <div
      ref={stream}
      className="ui-crsc__stream"
      role="log"
      aria-label={title}
      aria-live={live ? 'polite' : undefined}
    >
      {items}
      {bottom < total && <div aria-hidden style={{ height: total - bottom }} />}
    </div>
  )
}

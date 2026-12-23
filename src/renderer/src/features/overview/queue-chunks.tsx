// The rows of a group of the queue, which may be thousands: parts away from the screen are boxes
// of their height, so the queue opens and scrolls as a short one.

import type { ReactNode } from 'react'
import { chunksOf, useChunk } from '@renderer/features/plugin-views/row-chunk'

/** A row's height with its gap, for a part never drawn yet. */
const ROW_HEIGHT = 52

function QueueChunk<T extends { key: string }>({
  entries,
  first,
  activeKey,
  children,
}: {
  entries: readonly T[]
  first: boolean
  activeKey: string | null
  children: (entry: T) => ReactNode
}) {
  const { ref, drawn, height } = useChunk<HTMLDivElement>(first)
  // The arrow keys go on from the selected row, wherever the queue is scrolled to.
  const shown = drawn || entries.some((entry) => entry.key === activeKey)
  return (
    <div
      ref={ref}
      role="presentation"
      style={shown ? undefined : { height: height ?? entries.length * ROW_HEIGHT }}
    >
      {shown && entries.map(children)}
    </div>
  )
}

export function QueueChunks<T extends { key: string }>({
  entries,
  activeKey,
  children,
}: {
  entries: readonly T[]
  activeKey: string | null
  children: (entry: T) => ReactNode
}) {
  return chunksOf(entries).map((chunk, n) => (
    <QueueChunk key={n} entries={chunk} first={n === 0} activeKey={activeKey}>
      {children}
    </QueueChunk>
  ))
}

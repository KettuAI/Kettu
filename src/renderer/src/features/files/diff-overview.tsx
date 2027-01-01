import { memo, useLayoutEffect, useMemo, useState, type RefObject } from 'react'
import { DIFFS_TAG_NAME } from '@pierre/diffs'
import {
  mergeOverviewBands,
  nearestOverviewChange,
  splitOverviewGeometry,
  type OverviewGeometry,
} from '@shared/diff-overview'
import type { SplitDiffLayout } from '@shared/split-diff'
import type { DiffChange } from './diff-changes'
import { clampDiscussionTop, type DiffDiscussionMark } from './diff-discussions'

interface OverviewProps {
  discussions: readonly DiffDiscussionMark[]
  onGoTo: (index: number) => void
  onGoToDiscussion: (mark: DiffDiscussionMark) => void
}

export const SplitOverview = memo(function SplitOverview({
  layout,
  height,
  ...props
}: OverviewProps & { layout: SplitDiffLayout; height: number }) {
  const geometry = useMemo(() => splitOverviewGeometry(layout, height), [layout, height])
  return <DiffOverview {...props} {...geometry} />
})

/** A width-only resize can leave every hit target and discussion at the same position. */
function sameGeometry(previous: OverviewGeometry, { bands, threads }: OverviewGeometry): boolean {
  if (previous.bands.length !== bands.length || previous.threads.size !== threads.size) return false
  for (const [id, top] of threads) {
    if (previous.threads.get(id) !== top) return false
  }
  return bands.every((band, index) => {
    const old = previous.bands[index]!
    return (
      old.index === band.index &&
      old.tone === band.tone &&
      old.top === band.top &&
      old.height === band.height
    )
  })
}

export const UnifiedOverview = memo(function UnifiedOverview({
  scrollerRef,
  drawnTick,
  discussions,
  changes,
  ...props
}: OverviewProps & {
  scrollerRef: RefObject<HTMLDivElement | null>
  drawnTick: number
  changes: readonly DiffChange[]
  gone: boolean
}) {
  const [geometry, setGeometry] = useState<OverviewGeometry>({ bands: [], threads: new Map() })
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const host = scroller?.querySelector(DIFFS_TAG_NAME)
    if (!scroller || !host) return
    const measure = () => {
      const root = host.shadowRoot
      if (!root || scroller.scrollHeight <= 0) return
      const scale = 100 / scroller.scrollHeight
      const origin = scroller.getBoundingClientRect().top - scroller.scrollTop
      // Index the rendered rows once instead of querying the entire diff for each change.
      const removed = new Map<number, HTMLElement>()
      const added = new Map<number, HTMLElement>()
      const rows =
        changes.length === 0
          ? []
          : root.querySelectorAll<HTMLElement>(
              '[data-line][data-line-type="change-deletion"], [data-line][data-line-type="change-addition"]',
            )
      for (const row of rows) {
        const side = row.dataset.lineType === 'change-deletion' ? removed : added
        side.set(Number(row.dataset.line), row)
      }
      const bands: OverviewGeometry['bands'] = []
      const add = (index: number, tone: 'removed' | 'added', start: number, count: number) => {
        if (!count) return
        const side = tone === 'removed' ? removed : added
        const first = side.get(start)
        const last = side.get(start + count - 1)
        if (!first || !last) return
        const top = first.getBoundingClientRect().top
        const bottom = last.getBoundingClientRect().bottom
        bands.push({
          index,
          tone,
          top: (top - origin) * scale,
          height: (bottom - top) * scale,
        })
      }
      changes.forEach((change, index) => {
        add(index, 'removed', change.deletionStart, change.deletions)
        add(index, 'added', change.additionStart, change.additions)
      })
      const threads = new Map<string, number>()
      const notes =
        discussions.length === 0 ? [] : scroller.querySelectorAll<HTMLElement>('[data-thread-id]')
      for (const el of notes) {
        const id = el.dataset.threadId
        if (!id) continue
        // A discussion outside a partial patch can exist without a slot in the diff.
        const rect = el.getBoundingClientRect()
        if (rect.width === 0 && rect.height === 0) continue
        threads.set(id, (rect.top - origin) * scale)
      }
      const next = { bands, threads }
      setGeometry((previous) => (sameGeometry(previous, next) ? previous : next))
    }
    // Reobserve on discussion changes too: threads can move without a resize or redraw.
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    observer.observe(host)
    return () => observer.disconnect()
  }, [scrollerRef, drawnTick, changes, discussions])
  return <DiffOverview {...props} discussions={discussions} {...geometry} />
})

function DiffOverview({
  bands,
  threads,
  gone = false,
  discussions,
  onGoTo,
  onGoToDiscussion,
}: OverviewProps & OverviewGeometry & { gone?: boolean }) {
  const marks = useMemo(() => mergeOverviewBands(bands), [bands])
  return (
    <div
      aria-hidden
      className="kp-diff-overview"
      onClick={(event) => {
        const box = event.currentTarget.getBoundingClientRect()
        const nearest = nearestOverviewChange(bands, event.clientY - box.top, box.height)
        if (nearest !== null) onGoTo(nearest)
      }}
    >
      {marks.map((mark) => (
        <i
          key={`${mark.tone}:${mark.index}`}
          data-tone={gone ? 'gone' : mark.tone}
          style={{ top: `${mark.top}%`, height: `${mark.height}%` }}
        />
      ))}
      {discussions.map((mark) => (
        <button
          key={`disc:${mark.id}`}
          type="button"
          className="kp-diff-overview__disc"
          data-resolved={mark.resolved ? '' : undefined}
          title={mark.label}
          aria-label={mark.label}
          style={{ top: `${clampDiscussionTop(threads.get(mark.id) ?? mark.top)}%` }}
          onClick={(event) => {
            event.stopPropagation()
            onGoToDiscussion(mark)
          }}
        />
      ))}
    </div>
  )
}

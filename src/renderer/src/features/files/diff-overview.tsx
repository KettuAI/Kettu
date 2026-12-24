import { memo, useMemo } from 'react'
import type { DiffChanges } from './diff-changes'
import type { DiffDiscussionMark } from './diff-discussions'

interface Mark {
  tone: 'added' | 'removed' | 'mod' | 'gone'
  top: number
  height: number
}

// Closer than this they are one mark, so a file changed all over does not draw thousands.
const MERGE_PERCENT = 0.15

function marksOf({ list, lines }: DiffChanges, split: boolean): Mark[] {
  const marks: Mark[] = []
  const last: Partial<Record<Mark['tone'], Mark>> = {}
  const total = Math.max(1, lines)
  const add = (tone: Mark['tone'], from: number, count: number, denom: number) => {
    if (count === 0) return
    const top = (from / denom) * 100
    const height = (count / denom) * 100
    const before = last[tone]
    if (before && top - (before.top + before.height) < MERGE_PERCENT) {
      before.height = top + height - before.top
      return
    }
    marks.push((last[tone] = { tone, top, height }))
  }
  if (split) {
    // In split view each change spans max(deletions, additions) on the shared scroll axis, and
    // carries the three split colors: blue modified, green added, gray deleted.
    let saved = 0
    for (const change of list) saved += Math.min(change.deletions, change.additions)
    const splitTotal = Math.max(1, total - saved)
    let overlapSoFar = 0
    for (const change of list) {
      const tone: Mark['tone'] =
        change.deletions === 0 ? 'added' : change.additions === 0 ? 'gone' : 'mod'
      const span = Math.max(change.deletions, change.additions)
      add(tone, change.top - overlapSoFar, span, splitTotal)
      overlapSoFar += Math.min(change.deletions, change.additions)
    }
    return marks
  }
  for (const change of list) {
    add('removed', change.top, change.deletions, total)
    add('added', change.top + change.deletions, change.additions, total)
  }
  return marks
}

/**
 * The strip at the diff's right edge with every change of the whole file; a click goes to the
 * nearest one. The keyboard and screen readers have the step buttons for the same.
 */
export const DiffOverview = memo(function DiffOverview({
  changes,
  split = false,
  gone,
  onGoTo,
  discussions,
  onGoToDiscussion,
}: {
  changes: DiffChanges
  /** Whether the diff is shown side by side, whose colors are blue/green/gray. */
  split?: boolean
  /** The file was deleted, which its lines show in gray. */
  gone: boolean
  onGoTo: (index: number) => void
  /** Optional PR/MR review discussion marks along the strip. */
  discussions?: readonly DiffDiscussionMark[]
  onGoToDiscussion?: (mark: DiffDiscussionMark) => void
}) {
  const marks = useMemo(() => marksOf(changes, split), [changes, split])
  return (
    <div
      aria-hidden
      className="kp-diff-overview"
      onClick={(event) => {
        if (changes.list.length === 0) return
        const box = event.currentTarget.getBoundingClientRect()
        const ratio = Math.max(0, Math.min(1, (event.clientY - box.top) / box.height))
        if (split) {
          let saved = 0
          for (const change of changes.list) saved += Math.min(change.deletions, change.additions)
          const splitTotal = Math.max(1, changes.lines - saved)
          const target = ratio * splitTotal
          let nearest = 0
          let distance = Infinity
          let overlapSoFar = 0
          changes.list.forEach(({ top, deletions, additions }, index) => {
            const start = top - overlapSoFar
            const span = Math.max(deletions, additions)
            const away = Math.max(start - target, target - (start + span), 0)
            if (away < distance) [nearest, distance] = [index, away]
            overlapSoFar += Math.min(deletions, additions)
          })
          onGoTo(nearest)
          return
        }
        const line = ratio * changes.lines
        let nearest = 0
        let distance = Infinity
        changes.list.forEach(({ top, deletions, additions }, index) => {
          const away = Math.max(top - line, line - (top + deletions + additions), 0)
          if (away < distance) [nearest, distance] = [index, away]
        })
        onGoTo(nearest)
      }}
    >
      {marks.map((mark) => (
        <i
          key={`${mark.tone}:${mark.top}`}
          data-tone={gone ? 'gone' : mark.tone}
          style={{ top: `${mark.top}%`, height: `${mark.height}%` }}
        />
      ))}
      {discussions?.map((mark) => (
        <button
          key={`disc:${mark.id}`}
          type="button"
          className="kp-diff-overview__disc"
          data-resolved={mark.resolved ? '' : undefined}
          title={mark.label}
          aria-label={mark.label}
          style={{ top: `${mark.top}%` }}
          onClick={(event) => {
            event.stopPropagation()
            onGoToDiscussion?.(mark)
          }}
        />
      ))}
    </div>
  )
})

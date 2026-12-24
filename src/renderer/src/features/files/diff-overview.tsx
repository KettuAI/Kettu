import { memo, useMemo } from 'react'
import type { DiffChanges } from './diff-changes'

interface Mark {
  tone: 'added' | 'removed'
  top: number
  height: number
}

// Closer than this they are one mark, so a file changed all over does not draw thousands.
const MERGE_PERCENT = 0.15

function marksOf({ list, lines }: DiffChanges): Mark[] {
  const marks: Mark[] = []
  const last: Partial<Record<Mark['tone'], Mark>> = {}
  const add = (tone: Mark['tone'], from: number, count: number) => {
    if (count === 0) return
    const top = (from / lines) * 100
    const height = (count / lines) * 100
    const before = last[tone]
    if (before && top - (before.top + before.height) < MERGE_PERCENT) {
      before.height = top + height - before.top
      return
    }
    marks.push((last[tone] = { tone, top, height }))
  }
  for (const change of list) {
    add('removed', change.top, change.deletions)
    add('added', change.top + change.deletions, change.additions)
  }
  return marks
}

/**
 * The strip at the diff's right edge with every change of the whole file; a click goes to the
 * nearest one. The keyboard and screen readers have the step buttons for the same.
 */
export const DiffOverview = memo(function DiffOverview({
  changes,
  gone,
  onGoTo,
}: {
  changes: DiffChanges
  /** The file was deleted, which its lines show in gray. */
  gone: boolean
  onGoTo: (index: number) => void
}) {
  const marks = useMemo(() => marksOf(changes), [changes])
  return (
    <div
      aria-hidden
      className="kp-diff-overview"
      onClick={(event) => {
        const box = event.currentTarget.getBoundingClientRect()
        const line = ((event.clientY - box.top) / box.height) * changes.lines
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
    </div>
  )
})

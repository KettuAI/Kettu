import { useEffect, useId, useState } from 'react'
import { BubbleChatQuestionIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SidePassage } from '@shared/side-sessions'
import { followColumn } from '@renderer/features/session/follow-column'
import { passageRange } from '@renderer/features/session/passage-range'
import { Glyph } from '@renderer/features/shell/glyph'
import { pickSide, sideName } from './side-actions'
import { useAskedSides } from './use-sides'
import './side-marks.css'

// Painted under the passages; named once for the document, so every thread adds its ranges.
const MARK = 'side-passage'
const painted = new Map<string, Range[]>()

function paint(key: string, ranges: Range[]): void {
  if (typeof Highlight !== 'function' || !('highlights' in CSS)) return
  if (ranges.length > 0) painted.set(key, ranges)
  else if (!painted.delete(key)) return
  const all = [...painted.values()].flat()
  if (all.length > 0) CSS.highlights.set(MARK, new Highlight(...all))
  else CSS.highlights.delete(MARK)
}

interface Mark {
  id: string
  sideId: string
  name: string
  top: number
  left: number
}

const same = (a: readonly Mark[], b: readonly Mark[]): boolean =>
  a.length === b.length &&
  a.every((mark, i) => {
    const other = b[i]!
    return (
      mark.id === other.id &&
      mark.name === other.name &&
      mark.top === other.top &&
      mark.left === other.left
    )
  })

const idOf = (sideId: string, { entryId, start, end }: SidePassage): string =>
  `${sideId}:${entryId}:${start}:${end}`

/** The passages side chats were asked about: a line under each, and at its end the way there. */
export function SideMarks({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('session')
  const key = useId()
  const sides = useAskedSides(sessionId)
  const [layer, setLayer] = useState<HTMLDivElement | null>(null)
  const [marks, setMarks] = useState<Mark[]>([])
  const has = sides.some((side) => (side.side?.passages?.length ?? 0) > 0)
  if (!has && marks.length > 0) setMarks([])

  useEffect(() => {
    if (!layer || !has) return
    const stop = followColumn(layer, (find, origin) => {
      const ranges: Range[] = []
      const next: Mark[] = []
      for (const side of sides) {
        for (const passage of side.side?.passages ?? []) {
          const message = find(passage.entryId)
          const range = message && passageRange(message, passage.start, passage.end)
          const last = range && [...range.getClientRects()].at(-1)
          if (!range || !last || last.width + last.height === 0) continue
          ranges.push(range)
          next.push({
            id: idOf(side.id, passage),
            sideId: side.id,
            name: sideName(side),
            top: Math.round(last.top - origin.top),
            left: Math.round(last.right - origin.left),
          })
        }
      }
      paint(key, ranges)
      setMarks((current) => (same(current, next) ? current : next))
    })
    return () => {
      stop()
      paint(key, [])
    }
  }, [sides, has, key, layer])

  if (!has) return null
  return (
    <div ref={setLayer} className="ks-reply-marks">
      {marks.map((mark) => (
        <button
          key={mark.id}
          type="button"
          className="ks-side-mark"
          style={{ top: mark.top, left: mark.left }}
          aria-label={t('side.openMark', { name: mark.name })}
          title={mark.name}
          onClick={() => pickSide(sessionId, mark.sideId)}
        >
          <Glyph icon={BubbleChatQuestionIcon} size={11} />
        </button>
      ))}
    </div>
  )
}

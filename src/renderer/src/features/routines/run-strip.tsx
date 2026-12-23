// A routine's latest runs as a strip of bars, newest on the right, then a slot for its next run
// that fills as the run nears. Pointing at the strip raises the nearest bar, Dock-like, and opens
// a popover of that run that slides along with the pointer instead of closing and reopening.

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { RECENT_RUNS, type RunDigest } from '@shared/routines'

/** What the strip's last slot stands for. */
export interface StripSlot {
  kind: 'next' | 'queued' | 'paused' | 'off'
  /** How far along the wait is, 0 to 1. */
  progress: number
}

/** A point on the strip: a run by its index in `runs`, or the slot. */
export type StripPoint = number | 'slot'

/** Delay before the first popover opens, so a pointer passing over does not flash one. */
const OPEN_DELAY_MS = 120
/** Grace before the popover closes, so the pointer can cross the gap into it. */
const CLOSE_DELAY_MS = 180
/** Room the popover needs above the strip before it opens below it instead. */
const ROOM_ABOVE_PX = 200

function barKind(run: RunDigest): string {
  switch (run.status) {
    case 'succeeded':
      return 'ok'
    case 'failed':
    case 'timed_out':
      return 'bad'
    case 'skipped':
      return 'skip'
    case 'cancelled':
    case 'interrupted':
      return 'quiet'
    case 'waiting':
      return 'wait'
    default:
      return 'run'
  }
}

export function RunStrip({
  runs,
  slot,
  label,
  tabbable,
  renderTip,
  onOpen,
}: {
  /** Oldest first. */
  runs: readonly RunDigest[]
  slot: StripSlot | null
  label: string
  tabbable: boolean
  renderTip: (point: StripPoint) => ReactNode
  /** A run picked by a click or Enter, such as to open its session. */
  onOpen: (index: number) => void
}) {
  const tipId = useId()
  const strip = useRef<HTMLDivElement>(null)
  const tip = useRef<HTMLDivElement>(null)
  const bars = useRef(new Map<StripPoint, HTMLElement>())
  const [point, setPoint] = useState<StripPoint | null>(null)
  const [shown, setShown] = useState(false)
  const openTimer = useRef(0)
  const closeTimer = useRef(0)
  const shownRef = useRef(false)

  const visible = runs.slice(-RECENT_RUNS)
  const offset = runs.length - visible.length
  const pad = RECENT_RUNS - visible.length
  const points: StripPoint[] = [
    ...visible.map((_, i) => i + offset),
    ...(slot ? ['slot' as const] : []),
  ]

  useEffect(() => {
    shownRef.current = shown
  }, [shown])

  useEffect(
    () => () => {
      window.clearTimeout(openTimer.current)
      window.clearTimeout(closeTimer.current)
    },
    [],
  )

  const close = useCallback(() => {
    window.clearTimeout(openTimer.current)
    window.clearTimeout(closeTimer.current)
    shownRef.current = false
    setPoint(null)
    setShown(false)
  }, [])

  const hold = () => window.clearTimeout(closeTimer.current)
  const release = () => {
    window.clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(close, CLOSE_DELAY_MS)
  }

  const pointAt = (next: StripPoint, now: boolean) => {
    hold()
    setPoint(next)
    if (shownRef.current) return
    window.clearTimeout(openTimer.current)
    if (now) {
      shownRef.current = true
      setShown(true)
    } else {
      openTimer.current = window.setTimeout(() => {
        shownRef.current = true
        setShown(true)
      }, OPEN_DELAY_MS)
    }
  }

  // The nearest bar to the pointer, so the gaps and the band above the bars never drop out.
  const nearest = (x: number): StripPoint | null => {
    let best: StripPoint | null = null
    let distance = Infinity
    for (const key of points) {
      const el = bars.current.get(key)
      if (!el) continue
      const rect = el.getBoundingClientRect()
      const d = Math.abs(x - (rect.left + rect.width / 2))
      if (d < distance) {
        distance = d
        best = key
      }
    }
    return best
  }

  // Put the popover over its bar (under it when the page has no room above), its arrow on the
  // bar's middle. It moves by transform alone; its first placement jumps there, later ones slide.
  useLayoutEffect(() => {
    const box = strip.current
    const el = point === null ? undefined : bars.current.get(point)
    const pop = tip.current
    if (!shown || !box || !el || !pop) return
    const scroller = box.closest('.k-scroll')
    const room = scroller
      ? box.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      : Infinity
    pop.dataset.side = room < ROOM_ABOVE_PX ? 'below' : 'above'
    const center = el.offsetLeft + el.offsetWidth / 2
    const width = pop.offsetWidth
    const left = Math.round(
      Math.max(-14, Math.min(center - width / 2, box.offsetWidth - width + 14)),
    )
    pop.style.transform = `translateX(${left}px)`
    pop.style.setProperty('--k-rstrip-ax', `${center - left}px`)
    if (pop.dataset.placed === undefined) {
      pop.getBoundingClientRect()
      pop.dataset.placed = ''
    }
  }, [shown, point])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      if (point !== null) {
        event.stopPropagation()
        close()
      }
      return
    }
    if (event.key === 'Enter' && typeof point === 'number') {
      event.preventDefault()
      onOpen(point)
      return
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    event.stopPropagation()
    if (points.length === 0) return
    const at = point === null ? points.length : points.indexOf(point)
    const next =
      event.key === 'ArrowLeft' ? Math.max(0, at - 1) : Math.min(points.length - 1, at + 1)
    pointAt(points[next]!, true)
  }

  const hovered = point === null ? -1 : points.indexOf(point)
  // Which side of the pointed bar a bar is on, and how close: -2, -1, 1 or 2.
  const near = (key: StripPoint): number | undefined => {
    if (hovered < 0) return undefined
    const d = points.indexOf(key) - hovered
    return d !== 0 && Math.abs(d) <= 2 ? d : undefined
  }
  const content = shown && point !== null ? renderTip(point) : null

  return (
    <div className="k-rstrip" data-own-press="">
      <div
        ref={strip}
        className="k-rstrip__bars"
        role="group"
        tabIndex={tabbable ? 0 : -1}
        aria-label={label}
        aria-describedby={content ? tipId : undefined}
        data-active={point !== null || undefined}
        onPointerMove={(event) => {
          const next = nearest(event.clientX)
          if (next !== null && next !== point) pointAt(next, false)
          else hold()
        }}
        onPointerLeave={release}
        onClick={(event) => {
          // A tap comes without a hover, and focus has put the point on the newest run by now.
          // Only a click no pointer made, such as a screen reader's, opens the current point.
          const target = event.detail === 0 ? point : nearest(event.clientX)
          if (typeof target === 'number') onOpen(target)
        }}
        onKeyDown={onKeyDown}
        onFocus={(event) => {
          if (event.target !== event.currentTarget || point !== null) return
          const last = points.filter((key) => key !== 'slot').at(-1) ?? points.at(-1)
          if (last !== undefined) pointAt(last, true)
        }}
        onBlur={(event) => {
          if (!event.currentTarget.parentElement?.contains(event.relatedTarget as Node | null)) {
            close()
          }
        }}
      >
        {Array.from({ length: pad }, (_, i) => (
          <i key={`pad-${i}`} aria-hidden data-k="none" />
        ))}
        {visible.map((run, i) => {
          const key = i + offset
          return (
            <i
              key={run.id}
              ref={(el) => {
                if (el) bars.current.set(key, el)
                else bars.current.delete(key)
              }}
              aria-hidden
              data-k={barKind(run)}
              data-new={(!run.seen && run.endedAt !== null) || undefined}
              data-hover={point === key || undefined}
              data-near={near(key)}
            />
          )
        })}
        {slot && (
          <i
            ref={(el) => {
              if (el) bars.current.set('slot', el)
              else bars.current.delete('slot')
            }}
            aria-hidden
            className="k-rstrip__slot"
            data-slot={slot.kind}
            data-hover={point === 'slot' || undefined}
            style={{ '--k-rstrip-p': slot.progress } as CSSProperties}
          />
        )}
      </div>
      {content && (
        <div
          ref={tip}
          id={tipId}
          role="tooltip"
          className="k-rstrip__tip"
          onPointerEnter={hold}
          onPointerLeave={release}
        >
          {content}
        </div>
      )}
    </div>
  )
}

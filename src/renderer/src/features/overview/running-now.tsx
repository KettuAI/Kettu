// Docked Running Now popover for the bottom of Home's left list column.
// Adapted from affectUI Running Now (MIT, Hugeicons Free) using Kettu's theme tokens.

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  PauseIcon,
  PlayIcon,
  TaskDaily01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { RunningNowState, RunningNowTaskItem } from '@shared/home-inbox'
import { Icon } from '@renderer/components/affect/app-shell'
import { cn } from '@renderer/lib/utils'

export interface RunningNowLabels {
  title: string
  running: string
  needsYou: string
  needsYouOne: string
  needsYouBadge: string
  paused: string
  pausedCount: string
  done: string
  pause: string
  resume: string
  open: string
  openAll: string
  empty: string
  idle: string
}

export interface RunningNowProps {
  tasks: readonly RunningNowTaskItem[]
  onPause?: (task: RunningNowTaskItem) => void
  onResume?: (task: RunningNowTaskItem) => void
  onOpen?: (task: RunningNowTaskItem) => void
  onOpenAll?: () => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
  labels: RunningNowLabels
  className?: string
}

const num = new Intl.NumberFormat('en-US')

function progressOf(task: RunningNowTaskItem): number {
  if (task.state === 'done') return 1
  if (task.total > 0) return Math.min(1, Math.max(0, task.done / task.total))
  return task.state === 'needs-you' ? 0.45 : task.state === 'running' ? 0.65 : 0.35
}

function progressTone(task: RunningNowTaskItem, value: number): string {
  if (task.state === 'done') return 'done'
  if (task.state === 'paused') return 'paused'
  if (task.state === 'needs-you') return 'amber'
  if (value <= 0.25) return 'orange'
  if (value <= 0.5) return 'amber'
  return 'teal'
}

export function RunningNow({
  tasks,
  onPause,
  onResume,
  onOpen,
  onOpenAll,
  open: openProp,
  onOpenChange,
  labels,
  className,
}: RunningNowProps) {
  const [openState, setOpenState] = useState(false)
  const open = openProp ?? openState
  const setOpen = (next: boolean) => {
    if (openProp === undefined) setOpenState(next)
    onOpenChange?.(next)
  }

  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const panelId = useId()

  const running = tasks.filter((t) => t.state === 'running').length
  const waiting = tasks.filter((t) => t.state === 'needs-you').length
  const paused = tasks.filter((t) => t.state === 'paused').length
  const waitingWord = waiting === 1 ? labels.needsYouOne : labels.needsYou

  // Dismiss on outside pointerdown.
  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  })

  // Keep the popover inside viewport margins when narrow.
  const [shift, setShift] = useState(0)
  useLayoutEffect(() => {
    if (!open) return
    const fit = () => {
      const el = panelRef.current
      const root = rootRef.current
      if (!el || !root) return
      const box = root.getBoundingClientRect()
      const width = el.offsetWidth
      const left = box.left
      const vw = document.documentElement.clientWidth
      const next =
        left < 16
          ? 16 - left
          : left + width > vw - 16
            ? Math.max(16 - left, vw - 16 - left - width)
            : 0
      setShift(Math.round(next))
    }
    fit()
    window.addEventListener('resize', fit)
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit)
    if (rootRef.current) ro?.observe(rootRef.current)
    return () => {
      window.removeEventListener('resize', fit)
      ro?.disconnect()
    }
  }, [open])

  // Polite live announcements when a background task starts waiting or finishes.
  const announceRef = useRef<HTMLSpanElement>(null)
  const seen = useRef<Map<string, RunningNowState> | null>(null)
  useEffect(() => {
    const before = seen.current
    const current = new Map(tasks.map((t) => [t.id, t.state]))
    seen.current = current
    if (!before) return
    const said: string[] = []
    for (const task of tasks) {
      const prev = before.get(task.id)
      if (prev === task.state || prev === undefined) continue
      if (task.state === 'needs-you') said.push(`${task.title} ${labels.needsYouBadge}`)
      if (task.state === 'done') said.push(`${task.title}: ${labels.done}`)
    }
    if (said.length > 0 && announceRef.current) {
      announceRef.current.textContent = said.join('. ')
    }
  }, [tasks, labels.needsYouBadge, labels.done])

  const rowButtons = () => [
    ...(listRef.current?.querySelectorAll<HTMLButtonElement>('.k-rn__main') ?? []),
  ]

  const focusIn = (last = false) =>
    requestAnimationFrame(() => {
      const all = rowButtons()
      ;(
        all[last ? all.length - 1 : 0] ??
        panelRef.current?.querySelector<HTMLButtonElement>('button') ??
        panelRef.current
      )?.focus()
    })

  const onTriggerKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    if (!open) setOpen(true)
    focusIn(e.key === 'ArrowUp')
  }

  const onPanelKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
      return
    }
    const all = rowButtons()
    const li = (e.target as HTMLElement).closest?.('.k-rn__row')
    const idx = all.findIndex((btn) => btn.parentElement === li)
    if (idx < 0) return
    const next =
      e.key === 'ArrowDown'
        ? Math.min(all.length - 1, idx + 1)
        : e.key === 'ArrowUp'
          ? Math.max(0, idx - 1)
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? all.length - 1
              : null
    if (next === null) return
    e.preventDefault()
    all[next]?.focus()
  }

  const lastFocus = useRef<{ el: HTMLElement; id?: string; index: number } | null>(null)
  const onPanelFocus = (e: FocusEvent<HTMLDivElement>) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('.k-rn__row')
    lastFocus.current = {
      el: e.target as HTMLElement,
      id: li?.dataset.id,
      index: li ? rowButtons().findIndex((btn) => btn.parentElement === li) : -1,
    }
  }
  useLayoutEffect(() => {
    const f = lastFocus.current
    if (!open || !f || f.el.isConnected) return
    lastFocus.current = null
    const active = document.activeElement
    if (active && active !== document.body && active !== f.el) return
    const all = rowButtons()
    const same = all.find((btn) => btn.parentElement?.dataset.id === f.id)
    ;(
      same ??
      all[Math.min(f.index, all.length - 1)] ??
      panelRef.current?.querySelector<HTMLButtonElement>('button') ??
      panelRef.current
    )?.focus()
  })

  const summary =
    running || waiting
      ? [
          running ? `${num.format(running)} ${labels.running}` : '',
          waiting ? `${num.format(waiting)} ${waitingWord}` : '',
        ]
          .filter(Boolean)
          .join(', ')
      : paused
        ? `${num.format(paused)} ${labels.pausedCount}`
        : labels.idle

  return (
    <div
      ref={rootRef}
      className={cn('k-rn', className)}
      data-open={open || undefined}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open && e.target === triggerRef.current) {
          e.stopPropagation()
          setOpen(false)
        }
      }}
      onBlur={(e) => {
        if (open && e.relatedTarget && !rootRef.current?.contains(e.relatedTarget as Node)) {
          setOpen(false)
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="k-rn__trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`${labels.title}: ${summary}`}
        onClick={(e) => {
          setOpen(!open)
          if (!open && e.detail === 0) focusIn()
        }}
        onKeyDown={onTriggerKey}
      >
        {running || waiting ? (
          <>
            {running > 0 && (
              <span className="k-rn__part">
                <span className="k-rn__ring" aria-hidden="true" />
                <span className="k-rn__n">{num.format(running)}</span>
                <span className="k-rn__word">{labels.running}</span>
              </span>
            )}
            {running > 0 && waiting > 0 && (
              <span className="k-rn__sep" aria-hidden="true">
                ·
              </span>
            )}
            {waiting > 0 && (
              <span className="k-rn__part">
                <span className="k-rn__dot" aria-hidden="true" />
                <span className="k-rn__n">{num.format(waiting)}</span>
                <span className="k-rn__word">{waitingWord}</span>
              </span>
            )}
          </>
        ) : paused > 0 ? (
          <span className="k-rn__part">
            <span className="k-rn__ring" data-idle="" aria-hidden="true" />
            <span className="k-rn__n">{num.format(paused)}</span>
            <span className="k-rn__word">{labels.pausedCount}</span>
          </span>
        ) : (
          <span className="k-rn__part">
            <span className="k-rn__ring" data-idle="" aria-hidden="true" />
            <span className="k-rn__word">{labels.idle}</span>
          </span>
        )}
        <span className="k-rn__chev" aria-hidden="true">
          <Icon icon={ArrowDown01Icon} size={12} />
        </span>
      </button>

      <div
        ref={panelRef}
        id={panelId}
        className="k-rn__panel"
        style={shift ? { translate: `${shift}px 0` } : undefined}
        role="dialog"
        aria-label={labels.title}
        tabIndex={-1}
        hidden={!open}
        onKeyDown={onPanelKey}
        onFocus={onPanelFocus}
      >
        <div className="k-rn__head">
          <span className="k-rn__label">{labels.title}</span>
          <span className="k-rn__count">{num.format(tasks.length)}</span>
        </div>
        <div className="k-rn__body">
          {tasks.length > 0 ? (
            <ul ref={listRef} className="k-rn__list">
              {tasks.map((task) => (
                <RunningNowRow
                  key={task.id}
                  task={task}
                  labels={labels}
                  onPause={onPause}
                  onResume={onResume}
                  onOpen={(target) => {
                    setOpen(false)
                    onOpen?.(target)
                  }}
                />
              ))}
            </ul>
          ) : (
            <p className="k-rn__empty">{labels.empty}</p>
          )}
        </div>
        {onOpenAll && (
          <div className="k-rn__foot">
            <button
              type="button"
              className="k-rn__all"
              onClick={() => {
                setOpen(false)
                onOpenAll()
              }}
            >
              <Icon icon={TaskDaily01Icon} size={14} />
              <span>{labels.openAll}</span>
              <span className="k-rn__all-chev" aria-hidden="true">
                <Icon icon={ArrowRight01Icon} size={12} />
              </span>
            </button>
          </div>
        )}
      </div>

      <span ref={announceRef} className="k-home-sr" role="status" aria-live="polite" />
    </div>
  )
}

function RunningNowRow({
  task,
  labels,
  onPause,
  onResume,
  onOpen,
}: {
  task: RunningNowTaskItem
  labels: RunningNowLabels
  onPause?: (task: RunningNowTaskItem) => void
  onResume?: (task: RunningNowTaskItem) => void
  onOpen?: (task: RunningNowTaskItem) => void
}) {
  const value = progressOf(task)
  const tone = progressTone(task, value)
  const stepText =
    task.state === 'done'
      ? labels.done
      : task.state === 'paused'
        ? `${labels.paused} · ${task.step}`
        : task.step
  const stateLabel =
    task.state === 'needs-you'
      ? labels.needsYouBadge
      : task.state === 'paused'
        ? labels.paused
        : task.state === 'done'
          ? labels.done
          : labels.running

  return (
    <li className="k-rn__row" data-state={task.state} data-id={task.id}>
      <button
        type="button"
        className="k-rn__main"
        aria-label={`${task.title} – ${stateLabel}. ${stepText}`}
        onClick={() => onOpen?.(task)}
      >
        <RunningRing value={value} tone={tone} />
        <span className="k-rn__text">
          <span className="k-rn__title" dir="auto" title={task.title}>
            {task.title}
          </span>
          <span className="k-rn__step" dir="auto" title={stepText}>
            {stepText}
          </span>
        </span>
        {task.state === 'needs-you' ? (
          <span className="k-rn__badge">{labels.needsYouBadge}</span>
        ) : task.total > 0 ? (
          <span className="k-rn__steps">
            {num.format(task.done)}/{num.format(task.total)}
          </span>
        ) : null}
      </button>
      <span className="k-rn__act">
        {task.state === 'needs-you' ? (
          <button
            type="button"
            className="k-rn__btn k-rn__btn--text"
            aria-label={`${labels.open} ${task.title}`}
            onClick={() => onOpen?.(task)}
          >
            {labels.open}
          </button>
        ) : task.state === 'running' && task.canPause && onPause ? (
          <button
            type="button"
            className="k-rn__btn"
            aria-label={`${labels.pause} ${task.title}`}
            title={labels.pause}
            onClick={() => onPause(task)}
          >
            <Icon icon={PauseIcon} size={14} />
          </button>
        ) : task.state === 'paused' && task.canResume && onResume ? (
          <button
            type="button"
            className="k-rn__btn"
            aria-label={`${labels.resume} ${task.title}`}
            title={labels.resume}
            onClick={() => onResume(task)}
          >
            <Icon icon={PlayIcon} size={14} />
          </button>
        ) : task.state === 'done' ? (
          <span className="k-rn__btn k-rn__btn--done" aria-hidden="true">
            <Icon icon={Tick02Icon} size={14} />
          </span>
        ) : (
          <button
            type="button"
            className="k-rn__btn k-rn__btn--text"
            aria-label={`${labels.open} ${task.title}`}
            onClick={() => onOpen?.(task)}
          >
            {labels.open}
          </button>
        )}
      </span>
    </li>
  )
}

function RunningRing({ value, tone }: { value: number; tone: string }) {
  const r = 2
  const c = 2 * Math.PI * r
  return (
    <svg
      className="k-rn__mark"
      data-tone={tone}
      viewBox="0 0 14 14"
      width="14"
      height="14"
      aria-hidden="true"
    >
      <circle cx="7" cy="7" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle
        className="k-rn__pie"
        cx="7"
        cy="7"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth={r * 2}
        style={{ strokeDasharray: `${c * value} ${c}` } as CSSProperties}
        transform="rotate(-90 7 7)"
      />
    </svg>
  )
}

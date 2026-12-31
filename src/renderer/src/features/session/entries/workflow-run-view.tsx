// How the card of a started workflow is drawn: a title line that folds the card, a row per step on
// one grid, and the result. What it says comes from workflow-run-card.tsx.

import { useId, type PointerEvent, type ReactNode } from 'react'
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  MinusSignCircleIcon,
  MinusSignIcon,
  PauseCircleIcon,
  StopCircleIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { TaskStatus } from '@shared/workflow'
import { Glyph } from '@renderer/features/shell/glyph'
import { rowGlide } from '@renderer/lib/row-glide'
import { cn } from '@renderer/lib/utils'
import { TurnDots } from '../turn-dots'
import type { StepLook } from './workflow-run-model'

const rows = rowGlide('.ks-flow__row')

/** Names on hover, in full, what the row cuts or shows short, and only that. */
function nameCut(event: PointerEvent<HTMLElement>): void {
  const row = event.currentTarget
  const parts = [...(row.parentElement?.querySelectorAll<HTMLElement>('[data-cut]') ?? [])]
  row.title = parts
    .map((el) => {
      if (el.dataset.whole) return el.dataset.whole
      const cut = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1
      return cut ? el.textContent : ''
    })
    .filter(Boolean)
    .join('\n')
}

/** A part that opens and closes in place: its height and its content move together. */
export function RunFold({
  open,
  id,
  className,
  children,
}: {
  open: boolean
  id?: string
  className?: string
  children: ReactNode
}) {
  return (
    <div id={id} className={cn('ks-flow__fold', className)} data-open={open} inert={!open}>
      <div>{children}</div>
    </div>
  )
}

/** The card: its title line and, while it is open, what is below it. */
export function RunFrame({
  title,
  lead,
  sub,
  brief,
  shut,
  onShut,
  actions,
  late,
  error,
  children,
}: {
  title: string
  lead: ReactNode
  /** What the title line says beside the title. */
  sub: ReactNode
  /** What it says instead while the card is folded: what is going on. */
  brief?: ReactNode
  shut: boolean
  /** Folds or opens the card; absent for one with nothing below its title. */
  onShut?: (shut: boolean) => void
  actions?: ReactNode
  /** The button that waits for the user in a row, kept in the title line of a folded card. */
  late?: ReactNode
  error?: string | null
  children?: ReactNode
}) {
  const id = useId()
  return (
    <section className="ks-flow" data-shut={shut} aria-labelledby={`${id}-title`}>
      <header className="ks-flow__head">
        {onShut && (
          <button
            type="button"
            className="ks-flow__hit"
            aria-expanded={!shut}
            aria-controls={`${id}-body`}
            aria-labelledby={`${id}-title ${id}-sub`}
            onClick={() => onShut(!shut)}
          />
        )}
        <span className="ks-flow__icon">{lead}</span>
        <span className="ks-flow__title">
          <b id={`${id}-title`}>{title}</b>
          <span className="ks-flow__sub" id={`${id}-sub`}>
            <span data-for="open" aria-hidden={shut}>
              {sub}
            </span>
            <span data-for="shut" aria-hidden={!shut}>
              {brief ?? sub}
            </span>
          </span>
        </span>
        <span className="ks-flow__acts">
          {actions}
          {late && <span className="ks-flow__late">{late}</span>}
          {onShut && (
            <span className="ks-flow__chevron" aria-hidden>
              <Glyph icon={ArrowDown01Icon} size={15} strokeWidth={2} />
            </span>
          )}
        </span>
      </header>
      {error && (
        <p role="alert" className="ks-flow__error">
          {error}
        </p>
      )}
      {children && (
        <RunFold open={!shut} id={`${id}-body`}>
          {children}
        </RunFold>
      )}
    </section>
  )
}

/** The mark of a workflow that ended, before its title. */
export function RunEndIcon({ status }: { status: Exclude<TaskStatus, 'running'> }) {
  const icon =
    status === 'done'
      ? CheckmarkCircle02Icon
      : status === 'cancelled'
        ? StopCircleIcon
        : MinusSignCircleIcon
  return <Glyph icon={icon} size={17} className={cn(status === 'done' && 'ks-flow__ok')} />
}

function StepIcon({ look }: { look: StepLook }) {
  switch (look) {
    case 'done':
      return <Glyph icon={Tick02Icon} size={15} strokeWidth={2} />
    case 'run':
      return <TurnDots phase="working" />
    case 'ask':
      return <span className="ks-flow__dot" />
    case 'bad':
      return <Glyph icon={AlertCircleIcon} size={15} />
    case 'held':
      return <Glyph icon={PauseCircleIcon} size={15} />
    case 'cut':
      return <Glyph icon={MinusSignIcon} size={14} />
    case 'wait':
      return <span className="ks-flow__ahead" />
  }
}

/** The steps, a row each, with one hover fill gliding between them. */
export function RunSteps({ children }: { children: ReactNode }) {
  return (
    <ol className="ks-flow__steps" ref={rows}>
      {children}
    </ol>
  )
}

export function RunStepRow({
  look,
  state,
  name,
  open,
  onOpen,
  text,
  textKey,
  whole,
  end,
  below,
}: {
  look: StepLook
  /** How the step stands, for who cannot see its mark. */
  state: string
  name: string
  /** What a click on the row does, in words. */
  open: string
  onOpen: () => void
  /** What the step did, does or waits for. */
  text: ReactNode
  /** Changes with `text`, which then comes in anew. */
  textKey?: string
  /** The text in full, when what the row shows is short for it. */
  whole?: string
  /** Who did it and how long it took, or the button that helps it on. */
  end: ReactNode
  /** What opens under the row. */
  below?: ReactNode
}) {
  return (
    <>
      <li className="ks-flow__row" data-look={look}>
        <button
          type="button"
          className="ks-flow__hit"
          aria-label={`${open} · ${state}`}
          onClick={onOpen}
          onPointerEnter={nameCut}
        />
        <span className="ks-flow__icon" aria-hidden>
          <StepIcon look={look} />
        </span>
        <span className="ks-flow__name" data-cut>
          {name}
        </span>
        <span className="ks-flow__did">
          {text && (
            <span key={textKey} data-cut data-whole={whole}>
              {text}
            </span>
          )}
        </span>
        <span className="ks-flow__end">{end}</span>
      </li>
      {below}
    </>
  )
}

/** Rows a long workflow keeps folded, behind one line that says how many. */
export function RunFoldedRows({
  label,
  time,
  open,
  onOpen,
  children,
}: {
  label: string
  time?: string | null
  open: boolean
  onOpen: (open: boolean) => void
  children: ReactNode
}) {
  return (
    <>
      <li className="ks-flow__row" data-look="fold">
        <button
          type="button"
          className="ks-flow__hit"
          aria-expanded={open}
          aria-label={label}
          onClick={() => onOpen(!open)}
        />
        <span className="ks-flow__icon" aria-hidden>
          <Glyph icon={ArrowRight01Icon} size={13} strokeWidth={2} className="ks-flow__arrow" />
        </span>
        <span className="ks-flow__name">{label}</span>
        <span className="ks-flow__end">{time && <time>{time}</time>}</span>
      </li>
      <li className="ks-flow__fold ks-flow__rows" data-open={open} inert={!open}>
        <ol>{children}</ol>
      </li>
    </>
  )
}

/** The line under a result: its steps on the left, what to do with it on the right. */
export function RunFoot({
  label,
  open,
  onToggle,
  children,
}: {
  label: string
  /** Whether the part it shows is open; absent for a button that goes elsewhere. */
  open?: boolean
  onToggle: () => void
  children?: ReactNode
}) {
  return (
    <div className="ks-flow__foot">
      <button type="button" className="ks-flow__more" aria-expanded={open} onClick={onToggle}>
        <Glyph icon={ArrowRight01Icon} size={13} strokeWidth={2} className="ks-flow__arrow" />
        {label}
      </button>
      <span className="ks-flow__acts">{children}</span>
    </div>
  )
}

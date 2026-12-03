import { use, useEffect, useId, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { ArrowDown01Icon, ArrowUp01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { TrayStateContext } from './tray-state-context'

export type StateTone = 'danger' | 'amber' | 'neutral'

/** A button in a tray row, in the tray's own sizes. */
export function TrayButton({
  variant,
  className,
  ...props
}: { variant: 'ink' | 'quiet' | 'ghost' | 'amber' } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cn('ks-tray-btn', `ks-tray-btn--${variant}`, className)}
      {...props}
    />
  )
}

/**
 * The session's state as the tray's top row: a mark, a title and one short line, its actions at
 * the end. With `details`, Details opens the whole of it in the tray, as the queue opens.
 */
export function StateRow({
  tone,
  mark,
  title,
  note,
  error,
  hint,
  actions,
  details,
  live = false,
  ...data
}: {
  tone: StateTone
  mark: ReactNode
  title: ReactNode
  note?: ReactNode
  /** What the last action on it said went wrong, in the note's place. */
  error?: string | null
  /** The whole line, for the tooltip when it is cut off. */
  hint?: string
  actions?: ReactNode
  /** What Details shows: the whole error and the actions used less often. */
  details?: ReactNode
  /** A state that changes on its own, announced politely instead of as an alert. */
  live?: boolean
  [attr: `data-${string}`]: string | undefined
}) {
  const { t } = useTranslation('session')
  const tray = use(TrayStateContext)
  const panel = useId()
  const open = !!details && !!tray?.open
  const shown = error ?? note

  // A row without details never holds the tray open.
  useEffect(() => {
    if (!details && tray?.open) tray.onOpenChange(false)
  }, [details, tray])

  return (
    <section className="ks-tray__section" data-tray-state="" {...data}>
      <div className="ks-row" data-tone={tone} role={live ? 'status' : 'alert'}>
        <span
          className={cn('ks-row__mark', tone === 'danger' && 'ks-row__mark--danger')}
          aria-hidden
        >
          {mark}
        </span>
        <span className="ks-row__text" title={hint}>
          <b>{title}</b>
          {shown && (
            <>
              <i aria-hidden>·</i>
              <span className={error ? 'ks-row__error' : 'ks-row__sub'}>{shown}</span>
            </>
          )}
        </span>
        <div className="ks-row__end">
          {actions}
          {details && tray && (
            <button
              type="button"
              className="ks-more"
              aria-expanded={open}
              aria-controls={open ? panel : undefined}
              data-tray-collapse={open ? '' : undefined}
              onClick={() => tray.onOpenChange(!open)}
            >
              {t(open ? 'stateRow.hide' : 'stateRow.details')}
              <Glyph icon={open ? ArrowDown01Icon : ArrowUp01Icon} size={12} />
            </button>
          )}
        </div>
      </div>
      {open && (
        <div id={panel} className="ks-state__details">
          {details}
        </div>
      )}
    </section>
  )
}

/** The whole error or output in a state row's details, selectable and scrolling on its own. */
export function StateDetailText({ children }: { children: string }) {
  return (
    <pre className="ks-state__pre" data-selectable="" tabIndex={0}>
      {children}
    </pre>
  )
}

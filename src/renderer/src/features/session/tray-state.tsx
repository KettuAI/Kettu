import {
  use,
  useEffect,
  useId,
  type ButtonHTMLAttributes,
  type ReactElement,
  type ReactNode,
} from 'react'
import { ArrowDown01Icon, ArrowUp01Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { Notice, type NoticeButton } from './composer/notice'
import { TrayStateContext } from './tray-state-context'

export type StateTone = 'danger' | 'amber' | 'neutral'

type TrayButtonVariant = 'ink' | 'quiet' | 'ghost' | 'amber'

/** A button in a tray row, in the tray's own sizes. */
export function TrayButton({
  variant,
  className,
  ...props
}: { variant: TrayButtonVariant } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cn('ks-tray-btn', `ks-tray-btn--${variant}`, className)}
      {...props}
    />
  )
}

/** A button at the end of a state row. */
export interface StateAction extends NoticeButton {
  variant: TrayButtonVariant
  /** Before its name, such as dots while it works. */
  lead?: ReactNode
  trail?: ReactNode
  /** More for its element. */
  own?: { className?: string; [data: `data-${string}`]: string | undefined }
}

function StateButton({ label, onPress, variant, disabled, tip, lead, trail, own }: StateAction) {
  const content = (
    <>
      {lead}
      {label}
      {trail}
    </>
  )
  const button = { variant, disabled, onClick: onPress, ...own }
  if (tip === undefined) return <TrayButton {...button}>{content}</TrayButton>
  return (
    <Tooltip>
      <TooltipTrigger render={<TrayButton {...button} />}>{content}</TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
}

/**
 * The session's state as the tray's top row: a mark, a title and one short line, its actions at
 * the end. With `details`, Details opens the whole of it in the tray, as the queue opens.
 */
export function StateRow({
  kind,
  tone,
  mark,
  title,
  note,
  said = typeof note === 'string' ? note : undefined,
  error,
  hint,
  busy,
  actions = [],
  close,
  details,
  live = false,
  ...data
}: {
  /** What it is about, for a theme that draws these rows. */
  kind: string
  tone: StateTone
  mark: ReactElement
  title: string
  note?: ReactNode
  /** The note as plain text, where it is more than that. */
  said?: string
  /** What the last action on it said went wrong, in the note's place. */
  error?: string | null
  /** The whole line, for the tooltip when it is cut off. */
  hint?: string
  busy?: boolean
  actions?: readonly StateAction[]
  close?: { label: string; onPress: () => void; size?: number }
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
  const moreLabel = t(open ? 'stateRow.hide' : 'stateRow.details')
  const toggle = () => tray?.onOpenChange(!open)

  // A row without details never holds the tray open.
  useEffect(() => {
    if (!details && tray?.open) tray.onOpenChange(false)
  }, [details, tray])

  const row = (
    <>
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
          {actions.map((action) => (
            <StateButton key={action.id} {...action} />
          ))}
          {close && (
            <button
              type="button"
              className="ks-ibtn"
              aria-label={close.label}
              onClick={close.onPress}
            >
              <Glyph icon={Cancel01Icon} size={close.size ?? 13} />
            </button>
          )}
          {details && tray && (
            <button
              type="button"
              className="ks-more"
              aria-expanded={open}
              aria-controls={open ? panel : undefined}
              data-tray-collapse={open ? '' : undefined}
              onClick={toggle}
            >
              {moreLabel}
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
    </>
  )
  return (
    <section className="ks-tray__section" data-tray-state="" {...data}>
      <Notice
        kind={kind}
        place="tray"
        tone={tone === 'amber' ? 'warning' : tone}
        role={live ? 'status' : 'alert'}
        icon={mark}
        title={title}
        note={said}
        error={error}
        busy={busy}
        buttons={actions}
        close={close}
        details={
          details && tray
            ? { open, label: moreLabel, onToggle: toggle, content: details }
            : undefined
        }
      >
        {row}
      </Notice>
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

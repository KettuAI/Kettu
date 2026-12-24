import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { Cancel01Icon, RotateLeft01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { longAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { daysLeft } from './model'
import { versionNote } from './use-versions'
import { useShell } from './viewer-shell-context'

/** The least a notice gives up to fit: the time and the rest, then the long words. */
function fitNotice(el: HTMLElement): void {
  const text = el.querySelector<HTMLElement>('.avs-pill__text')
  const lead = text?.querySelector<HTMLElement>('b')
  if (!text || !lead) return
  for (const level of ['0', '1', '2', '3']) {
    el.dataset.level = level
    if (el.scrollWidth > el.clientWidth) continue
    // A long note after the time may be cut short; the time itself never is.
    const time = text.querySelector<HTMLElement>('[data-time]')
    const least = level === '0' && time ? lead.offsetWidth + time.offsetWidth : text.scrollWidth
    if (text.clientWidth >= Math.floor(least) || level === '2') return
  }
}

/**
 * The notice at the content's top, only while something goes on: what shows instead of the latest version, or what happens to the
 * whole artifact, who writes it, and what to do. `mark` takes the dot's place; a quiet action is a ghost button.
 */
export function Notice({
  lead,
  rest,
  mark,
  keepRest = false,
  actions,
  onClose,
}: {
  lead: ReactNode
  rest: ReactNode
  mark?: ReactNode
  /** Keep the rest when narrow too, as a short word that something is under way. */
  keepRest?: boolean
  actions: Array<{
    label: string
    /** Its word where the notice has little room. */
    short?: string
    busy?: boolean
    restores?: boolean
    quiet?: boolean
    /** Uses the viewer's light-blue primary action styling. */
    primary?: boolean
    run: () => void
  }>
  /** Puts away a notice that was only said once. */
  onClose?: () => void
}) {
  const { t } = useTranslation('artifacts')
  const { width } = useShell()
  const root = useRef<HTMLDivElement>(null)
  // Set on the element itself: each step is laid out to be judged, before anything is painted.
  useLayoutEffect(() => {
    if (root.current) fitNotice(root.current)
  })
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const observer = new ResizeObserver(() => fitNotice(el))
    observer.observe(el)
    return () => observer.disconnect()
  }, [width])
  return (
    <div
      ref={root}
      role="status"
      className="avs-pill__in"
      data-actions={actions.length > 0 || !!onClose || undefined}
    >
      {mark === undefined ? <span className="avs-pill__dot" aria-hidden /> : mark}
      <span className="avs-pill__text">
        <b>{lead}</b>
        <span className="avs-pill__rest" data-keep={keepRest || undefined}>
          {rest}
        </span>
      </span>
      {actions.map((action, i) => (
        <Button
          key={action.label}
          variant={i === 0 && !action.quiet ? 'secondary' : 'ghost'}
          size="sm"
          icon={action.restores ? <Icon icon={RotateLeft01Icon} size={16} /> : undefined}
          loading={action.busy}
          aria-label={action.short ? action.label : undefined}
          className={
            [i > 0 ? 'avs-pill__second' : '', action.primary ? 'avs-pill__pri' : '']
              .filter(Boolean)
              .join(' ') || undefined
          }
          onClick={action.run}
        >
          {action.short ? (
            <>
              <span className="avs-pill__long">{action.label}</span>
              <span className="avs-pill__short">{action.short}</span>
            </>
          ) : (
            action.label
          )}
        </Button>
      ))}
      {onClose && (
        <button
          type="button"
          className="avs-card__close"
          aria-label={t('viewer.dismiss')}
          title={t('viewer.dismiss')}
          onClick={onClose}
        >
          <Icon icon={Cancel01Icon} size={16} />
        </button>
      )}
    </div>
  )
}

/** " · 52 min ago · Three onboarding directions", after "Version 1 of 3". */
export function EarlierRest({ createdAt, note }: { createdAt: number; note: string | null }) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  const said = versionNote(note, t)
  return (
    <>
      <span data-time="">{` · ${longAgo(createdAt, now)}`}</span>
      {said && ` · ${said}`}
    </>
  )
}

/** " · just now", after "Deleted". */
export function DeletedAgo({ deletedAt }: { deletedAt: number }) {
  const now = useNow()
  return <span>{` · ${longAgo(deletedAt, now)}`}</span>
}

export function DaysLeft({ deletedAt }: { deletedAt: number }) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  return <span>{t('viewer.daysLeft', { count: daysLeft(deletedAt, now) })}</span>
}

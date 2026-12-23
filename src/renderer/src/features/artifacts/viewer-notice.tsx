import type { ReactNode } from 'react'
import { Cancel01Icon, RotateLeft01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { longAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { daysLeft } from './model'
import { versionNote } from './use-versions'
import { NOTICE_CLEAR, NOTICE_WORDS_PX, useShell } from './viewer-shell-context'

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
    run: () => void
  }>
  /** Puts away a notice that was only said once. */
  onClose?: () => void
}) {
  const { t } = useTranslation('artifacts')
  const { tier, width } = useShell()
  const snug = width > 0 && width - NOTICE_CLEAR[tier] < NOTICE_WORDS_PX
  return (
    <div
      role="status"
      className="avs-pill__in"
      data-actions={actions.length > 0 || !!onClose || undefined}
    >
      {mark ?? <span className="avs-pill__dot" aria-hidden />}
      <span className="avs-pill__text">
        <b>{lead}</b>
        {(keepRest || (tier !== 'narrow' && !snug)) && rest}
      </span>
      {actions.map((action, i) => (
        <Button
          key={action.label}
          variant={i === 0 && !action.quiet ? 'secondary' : 'ghost'}
          size="sm"
          icon={action.restores && !snug ? <Icon icon={RotateLeft01Icon} size={16} /> : undefined}
          loading={action.busy}
          aria-label={snug && action.short ? action.label : undefined}
          onClick={action.run}
        >
          {(snug && action.short) || action.label}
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
  return <span>{` · ${longAgo(createdAt, now)}${said ? ` · ${said}` : ''}`}</span>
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

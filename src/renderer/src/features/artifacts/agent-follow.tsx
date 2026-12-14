import type { ReactNode } from 'react'
import { ArrowDown01Icon, ArrowUp01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { AgentSight } from './agent-follow-model'
import './agent-follow.css'

/**
 * While the view follows an agent: an orange edge around the content and a bar that stops it.
 * Else, with the place of the agent writing out of sight: a chip at the foot that says where it
 * writes and follows it.
 */
export function AgentFollowLayer({
  following,
  chip,
}: {
  following: { name: string; mark: ReactNode; onStop: () => void } | null
  chip: {
    name: string
    mark: ReactNode
    place: string | null
    sight: AgentSight
    onFollow: () => void
  } | null
}) {
  const { t } = useTranslation('artifacts')
  if (following) {
    return (
      <>
        <div aria-hidden className="k-agf-edge" />
        <div className="k-agf-bar" role="status">
          <span aria-hidden className="k-agf-mark">
            {following.mark}
          </span>
          <span className="k-agf-words">
            <Trans
              t={t}
              i18nKey="viewer.follow.following"
              values={{ agent: following.name }}
              components={{ b: <b /> }}
            />
          </span>
          <span aria-hidden className="k-agf-sep" />
          <button type="button" className="k-agf-stop" onClick={following.onStop}>
            {t('viewer.follow.stop')}
          </button>
        </div>
      </>
    )
  }
  if (!chip || chip.sight === null || chip.sight === 'in') return null
  return (
    <div className="k-agf-chip" role="status">
      <span aria-hidden className="k-agf-mark k-agf-mark--ink">
        {chip.mark}
      </span>
      <span className="k-agf-words">
        {chip.place ? (
          <Trans
            t={t}
            i18nKey={chip.sight === 'away' ? 'viewer.follow.writingOn' : 'viewer.follow.writingIn'}
            values={{ agent: chip.name, place: chip.place }}
            components={{ b: <b /> }}
          />
        ) : (
          t('viewer.follow.writing', { agent: chip.name })
        )}
      </span>
      {chip.sight !== 'away' && (
        <HugeiconsIcon
          icon={chip.sight === 'above' ? ArrowUp01Icon : ArrowDown01Icon}
          size={14}
          strokeWidth={1.9}
          className="k-agf-arrow"
        />
      )}
      <span aria-hidden className="k-agf-sep" />
      <button type="button" className="k-agf-go" onClick={chip.onFollow}>
        {t('viewer.follow.follow')}
      </button>
    </div>
  )
}

import { useTranslation } from 'react-i18next'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { hostPlatform } from '@renderer/lib/platform'
import { switchHost } from '@renderer/stores/host-switch'
import { useOtherHost } from '@renderer/stores/hosts'
import { useHostLabel } from './host-label'
import { HostRoute } from './host-where'

/**
 * Over the list while only one of several computers is shown: which one, how it is reached, and
 * a way back to all of them.
 */
export function OnlyHostBar({ hostId }: { hostId: string | null }) {
  const { t } = useTranslation('sidebar')
  const host = useOtherHost(hostId)
  const label = useHostLabel(hostId)
  return (
    <div className="kettu-only-host" role="status">
      <HostIcon platform={hostId === null ? hostPlatform() : (host?.platform ?? '')} />
      <span className="kettu-only-host__text">
        {t('hostBar.only')}
        <b>{label}</b>
        <span className="kettu-only-host__route">
          <span aria-hidden>·</span>
          <HostRoute hostId={hostId} />
        </span>
      </span>
      <button
        type="button"
        className="kettu-only-host__all"
        onClick={() => switchHost(null, false)}
      >
        {t('hostBar.showAll')}
      </button>
    </div>
  )
}

import { ComputerPhoneSyncIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { barTipOffset } from '@renderer/lib/ui-scale'
import { useRemoteStore } from '@renderer/stores/remote'
import { openSettings } from '@renderer/stores/view'

/** Remote access, with a green dot while a paired phone or computer is online. */
export function RemoteButton({
  placement = 'footer',
  tabIndex,
}: {
  placement?: 'footer' | 'activity-bar'
  tabIndex?: number
} = {}) {
  const { t } = useTranslation('sidebar')
  const devices = useRemoteStore((s) => s.status?.devices.length ?? 0)
  const online = useRemoteStore((s) => (s.status?.online.length ?? 0) > 0)
  const label = t('account.remote', { count: devices })
  if (placement === 'activity-bar') {
    return (
      <Tooltip>
        <TooltipTrigger
          delay={500}
          render={
            <button
              type="button"
              data-ab-item="remoteAccess"
              tabIndex={tabIndex}
              aria-label={label}
              onClick={() => openSettings('remote')}
              className="kettu-ab-btn"
            />
          }
        >
          <Icon icon={ComputerPhoneSyncIcon} size={20} stroke={1.65} />
          {online && <span aria-hidden className="kettu-ab-dot" data-tone="green" />}
        </TooltipTrigger>
        <TooltipContent side="right" sideOffset={barTipOffset}>
          {label}
        </TooltipContent>
      </Tooltip>
    )
  }
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => openSettings('remote')}
      className="ui-as-icon-btn ui-as-user-action"
    >
      <Icon icon={ComputerPhoneSyncIcon} size={16} />
      {online && <span aria-hidden className="ui-as-user-action__dot kettu-remote-dot" />}
    </button>
  )
}

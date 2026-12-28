import { useState, type ComponentProps } from 'react'
import { useTranslation } from 'react-i18next'
import { isHostOnDemandWakeable } from '@shared/remote/hosts'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { HostChip } from '@renderer/features/session/composer/host-chip'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { HostMenuLoad } from '@renderer/features/settings/host-menu-load'
import { sshFailureText } from '@renderer/features/settings/host-text'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import {
  isAway,
  useActiveWorkspaceNewSessionScope,
  useOtherHosts,
  wakeOnDemandHost,
} from '@renderer/stores/hosts'
import { THIS_COMPUTER } from '@renderer/stores/view'

/**
 * Shared dropdown content for picking a host: column header with CPU and Memory labels, radio
 * items with OS icons and live load readings, and disabled offline rows.
 */
export function HostMenuContent({
  hostId,
  onChoose,
  disabled = false,
  allowedHostIds,
  title,
  side = 'top',
  align = 'start',
  sideOffset = 8,
}: {
  hostId: string | null
  onChoose: (hostId: string | null) => void
  disabled?: boolean
  /** Restricts the host list to these member host ids (null for this computer) when set. */
  allowedHostIds?: readonly (string | null)[]
  /** Left header label beside CPU and Memory; defaults to the session host header. */
  title?: string
  side?: ComponentProps<typeof DropdownMenuContent>['side']
  align?: ComponentProps<typeof DropdownMenuContent>['align']
  sideOffset?: number
}) {
  const { t } = useTranslation('session')
  const { t: ts } = useTranslation('settings')
  const allHosts = useOtherHosts()
  const here = useHostInfo(null)
  const showThisComputer = !allowedHostIds || allowedHostIds.includes(null)
  const hosts = allowedHostIds
    ? allHosts.filter((host) => allowedHostIds.includes(host.id))
    : allHosts

  return (
    <DropdownMenuContent
      side={side}
      align={align}
      sideOffset={sideOffset}
      restOnChecked
      className="k-host-menu"
    >
      <div className="k-host-menu__head" aria-hidden>
        <span className="k-host-menu__title">{title ?? t('newSession.hostsHeader')}</span>
        <span className="k-load-menu">
          <span className="k-load-menu__value">{ts('hosts.load.cpu')}</span>
          <span className="k-load-menu__value">{ts('hosts.load.mem')}</span>
        </span>
      </div>
      <DropdownMenuRadioGroup
        value={hostId ?? THIS_COMPUTER}
        onValueChange={(value) => {
          if (disabled) return
          const next = value === THIS_COMPUTER ? null : String(value)
          if (next !== null) wakeOnDemandHost(next)
          onChoose(next)
        }}
      >
        {showThisComputer && (
          <DropdownMenuRadioItem value={THIS_COMPUTER} check={false}>
            <HostIcon platform={here.platform} />
            <span className="k-host-menu__name">{here.name}</span>
            <HostMenuLoad hostId={null} />
          </DropdownMenuRadioItem>
        )}
        {hosts.map((host) => {
          const wakeable = isHostOnDemandWakeable(host)
          return (
            <DropdownMenuRadioItem
              key={host.id}
              value={host.id}
              disabled={isAway(host.connection) && !wakeable}
              check={false}
            >
              <HostIcon platform={host.platform} />
              <span className="k-host-menu__name">{host.name}</span>
              {isAway(host.connection) ? (
                <span className="k-host-menu__offline">
                  {host.connection.state === 'offline' && host.connection.disconnected
                    ? ts('hosts.state.disconnected')
                    : host.connection.state === 'offline' && host.connection.sshPaused
                      ? ts(`hosts.state.ssh.${host.connection.sshPaused}`)
                      : host.connection.state === 'offline' && host.connection.sshFailure
                        ? sshFailureText(ts, host.connection.sshFailure)
                        : host.connection.state === 'offline' && host.connection.wslPaused
                          ? ts(`hosts.state.wsl.${host.connection.wslPaused}`)
                          : t('newSession.hostOffline')}
                </span>
              ) : (
                <HostMenuLoad hostId={host.id} watch={host.connection.state === 'online'} />
              )}
            </DropdownMenuRadioItem>
          )
        })}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  )
}

/**
 * New session's host, the first of the tray's choices: this computer and the other hosts, whose
 * projects and agents follow it. With no other host there is nothing to choose, so it is shown
 * as the session's tray shows it.
 */
export function HostMenu({
  hostId,
  onChoose,
  disabled = false,
}: {
  hostId: string | null
  onChoose: (hostId: string | null) => void
  disabled?: boolean
}) {
  const { t } = useTranslation('session')
  const hosts = useOtherHosts()
  const workspaceScope = useActiveWorkspaceNewSessionScope()
  const chosen = useHostInfo(hostId)
  const [open, setOpen] = useState(false)
  if (disabled && open) setOpen(false)
  if (hosts.length === 0) return <HostChip hostId={hostId} />

  return (
    <DropdownMenu
      disabled={disabled}
      open={!disabled && open}
      onOpenChange={(next) => setOpen(!disabled && next)}
    >
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={t('newSession.host')}
            className="ui-as-tray-link kettu-tray-link--host"
          />
        }
      >
        <HostIcon platform={chosen.platform} className="size-3.5" />
        <span className="kettu-tray-link__text">{chosen.name}</span>
      </DropdownMenuTrigger>
      <HostMenuContent
        hostId={hostId}
        onChoose={onChoose}
        disabled={disabled}
        allowedHostIds={workspaceScope?.memberHostIds}
      />
    </DropdownMenu>
  )
}

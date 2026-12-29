import { DashboardSquare01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveHostScopeBar } from '@shared/computer-switcher'
import { Spinner } from '@renderer/components/ui/spinner'
import { connectionText, routeName } from '@renderer/features/settings/host-text'
import { Glyph } from '@renderer/features/shell/glyph'
import { hostPlatform, multiHost } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { switchHost } from '@renderer/stores/host-switch'
import {
  isAway,
  useHomeHost,
  useHostsStore,
  useOtherHosts,
  type OtherHost,
} from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { ComputerOsLogo, ComputersIcon } from './computer-glyphs'
import { resolveDesktopSwitcherState } from './host-switcher-model'
import { useThisComputerName } from './use-account'

function ScopeConnectionNote({ host }: { host: OtherHost }) {
  const { t: ts } = useTranslation('settings')
  const relayNodes = useHostsStore((s) =>
    host.connection.state === 'online' && 'relay' in host.connection && !host.connection.own
      ? (s.status?.relayNodes ?? null)
      : null,
  )
  const now = useNow()
  if (host.connection.state === 'online') {
    return (
      <>
        <i className="kettu-computers-dot" aria-hidden="true" />
        <span className="truncate">{routeName(ts, host, relayNodes)}</span>
      </>
    )
  }
  if (host.connection.state === 'connecting') {
    return (
      <>
        <Spinner className="size-3 shrink-0" />
        <span className="truncate">{ts('hosts.state.connecting')}</span>
      </>
    )
  }
  return <span className="truncate">{connectionText(ts, host, now)}</span>
}

/**
 * Sticky scope line above the session list when multiple computers exist and the sidebar is
 * narrowed to one computer or a workspace. Shows which computer is in view, its route or state,
 * and a button to return to all computers.
 */
export function HostScopeBar() {
  const { t } = useTranslation('sidebar')
  const hosts = useOtherHosts()
  const filter = useViewStore((s) => s.hostFilter)
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const selfName = useThisComputerName()
  const homeHost = useHomeHost()
  const isMultiHost = multiHost && hosts.length > 0

  if (!isMultiHost) return null

  const state = resolveDesktopSwitcherState({
    hosts,
    filter,
    workspaces,
    selfName,
    localPlatform: hostPlatform(),
    allHostsLabel: t('hosts.all'),
    onlineHostsLabel: (count) => t('hosts.onlineCount', { count }),
  })
  const scope = resolveHostScopeBar({
    isMultiHost,
    isAllSelected: state.isAllSelected,
    isOnlineSelected: state.isOnlineSelected,
    selectedWorkspace: state.selectedWorkspace,
    workspaceMemberCount: state.workspaceMemberNames.length,
    selectedRemote: state.selectedRemote
      ? {
          id: state.selectedRemote.id,
          name: state.selectedRemote.name,
          platform: state.selectedRemote.platform,
          away: state.indicator.away,
        }
      : null,
    selfName,
    localPlatform: hostPlatform(),
    homeHostAway: homeHost !== null && isAway(homeHost.connection),
    onlineLabel: state.name,
  })
  if (!scope) return null

  const targetHost =
    scope.kind === 'host' ? (scope.hostId === null ? homeHost : state.selectedRemote) : null

  return (
    <div
      className="kettu-host-scope"
      data-away={scope.kind === 'host' && scope.away ? '' : undefined}
    >
      <i className="kettu-host-scope__ic" aria-hidden="true">
        {scope.kind === 'workspace' ? (
          <Glyph icon={DashboardSquare01Icon} size={14} strokeWidth={1.75} />
        ) : scope.kind === 'online' ? (
          <ComputersIcon size={14} strokeWidth={1.8} />
        ) : (
          <ComputerOsLogo platform={scope.platform} size={13.5} />
        )}
      </i>
      <b className="kettu-host-scope__name" title={scope.name}>
        {scope.name}
      </b>
      {scope.kind === 'workspace' ? (
        <span className="kettu-host-scope__note">
          {t('computers.count', { count: scope.memberCount })}
        </span>
      ) : targetHost ? (
        <span className="kettu-host-scope__note">
          <ScopeConnectionNote host={targetHost} />
        </span>
      ) : null}
      <button
        type="button"
        className="kettu-host-scope__all"
        onClick={() => switchHost(null, false)}
      >
        {t('computers.showAll')}
      </button>
    </div>
  )
}

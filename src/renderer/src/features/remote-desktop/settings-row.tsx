// Restrained Remote Desktop status row in Settings › Remote Access:
// Follows the Marketplace single-home principle (no duplicate inline toggle);
// surfaces install/permission/switch/viewer status and jumps directly to Marketplace.

import { ComputerIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { nativePluginItemKey } from '@renderer/features/marketplace/native-plugin-hooks'
import { ItemLine, ItemRow } from '@renderer/features/settings/rows'
import { isMac, isWeb, isWindows } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { useRemoteDesktopHostStatus } from './remote-desktop-client'
import { useScreenPlugin } from './screen-plugin'

/** Compact 24px monitor badge matching the Settings native-plugin shortcut row style. */
function RemoteDesktopRowTile() {
  return (
    <span
      aria-hidden
      className="inline-flex size-6 items-center justify-center rounded-[7px] bg-(--ink) text-(--bg-surface)"
    >
      <Icon icon={ComputerIcon} size={15} />
    </span>
  )
}

/**
 * Settings › Remote Access › Remote Desktop shortcut row (local macOS & Windows desktop only):
 * displays current plugin installation, permission, switch, and active viewer status and opens
 * the Remote Desktop management page in Marketplace on click.
 */
export default function RemoteDesktopManageRow() {
  const { t } = useTranslation(['settings', 'sidebar'])
  const { hostId, useSettingsStore } = useHostScope()
  const rdEnabled = useSettingsStore((s) => s.settings.remoteDesktop.enabled)
  const { plugin, loaded } = useScreenPlugin()
  const canShow = (isMac || isWindows) && !isWeb && hostId === null && !(loaded && !plugin)
  const installed = loaded ? plugin?.installState === 'installed' : rdEnabled
  const { status, unknown } = useRemoteDesktopHostStatus(null, canShow && installed)

  if (!canShow) return null

  const statusLine = !installed
    ? t('remote.remoteDesktop.status.notInstalled')
    : status && !status.permissionsReady
      ? t('remote.remoteDesktop.status.permissionsRequired')
      : !rdEnabled
        ? t('remote.remoteDesktop.status.off')
        : unknown
          ? t('sidebar:work.unknown')
          : (status?.viewerCount ?? 0) > 0
            ? t('remote.remoteDesktop.status.connected', { count: status!.viewerCount })
            : t('remote.remoteDesktop.status.ready')

  const actionLabel = installed
    ? t('remote.remoteDesktop.manage')
    : t('remote.remoteDesktop.install')

  const handleOpen = (): void => {
    openMarketplace({
      item: plugin ? nativePluginItemKey(plugin.id) : undefined,
      tab: installed ? 'installed' : 'plugins',
      hostId: null,
    })
  }

  return (
    <ItemRow
      item="remote-desktop"
      label={installed ? t('remote.remoteDesktop.openAria') : t('remote.remoteDesktop.installAria')}
      tile={<RemoteDesktopRowTile />}
      name={t('remote.remoteDesktop.name')}
      right={<span className="text-xs text-(--muted)">{actionLabel}</span>}
      onOpen={handleOpen}
    >
      <ItemLine>{statusLine}</ItemLine>
    </ItemRow>
  )
}

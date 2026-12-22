// Restrained Remote Desktop status row in Settings › Remote Access:
// Follows the Marketplace single-home principle (no duplicate inline toggle);
// surfaces install/permission/switch/viewer status and jumps directly to Marketplace.

import { ComputerIcon } from '@hugeicons/core-free-icons'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { REMOTE_DESKTOP_PLUGIN_ID, type NativePluginRecord } from '@shared/native-plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { nativePluginItemKey } from '@renderer/features/marketplace/native-plugin-hooks'
import { useRemoteDesktopHostStatus } from '@renderer/features/remote-desktop/remote-desktop-client'
import { isMac, isWeb, isWindows } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { ItemLine, ItemRow } from './rows'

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

function useRemoteDesktopPlugin(enabled: boolean): {
  plugin: NativePluginRecord | null
  loaded: boolean
} {
  const [plugin, setPlugin] = useState<NativePluginRecord | null>(null)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (!enabled) return
    const api = window.kettu.nativePlugins
    if (!api) return
    let live = true
    const pick = (list: NativePluginRecord[]): NativePluginRecord | null =>
      list.find((item) => item.id === REMOTE_DESKTOP_PLUGIN_ID) ?? null
    const stop = api.onChanged((snapshot) => {
      if (!live) return
      setPlugin(pick(snapshot.plugins))
      setLoaded(true)
    })
    void api
      .list()
      .then((list) => {
        if (!live) return
        setPlugin(pick(list))
        setLoaded(true)
      })
      .catch(() => {
        if (live) setLoaded(true)
      })
    return () => {
      live = false
      stop()
    }
  }, [enabled])

  return { plugin, loaded }
}

/**
 * Settings › Remote Access › Remote Desktop shortcut row (local macOS & Windows desktop only):
 * displays current plugin installation, permission, switch, and active viewer status and opens
 * the Remote Desktop management page in Marketplace on click.
 */
export function RemoteDesktopManageRow() {
  const { t } = useTranslation(['settings', 'sidebar'])
  const { hostId, useSettingsStore } = useHostScope()
  const rdEnabled = useSettingsStore((s) => s.settings.remoteDesktop.enabled)
  const canShow = (isMac || isWindows) && !isWeb && hostId === null
  const { plugin, loaded } = useRemoteDesktopPlugin(canShow)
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
      item: nativePluginItemKey(REMOTE_DESKTOP_PLUGIN_ID),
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

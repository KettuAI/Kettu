// Settings › Notifications 中的灵动岛克制状态行：
// 遵循 Marketplace 单一家园原则，移除冗余内联开关；已安装时展示状态并直达 Marketplace 管理页，
// 未安装时展示柔和提示并引导前往 Marketplace › Discover › Plugins 按需安装。

import { useTranslation } from 'react-i18next'
import { DYNAMIC_ISLAND_PLUGIN_ID } from '@shared/native-plugins'
import { nativePluginItemKey } from '@renderer/features/marketplace/native-plugin-hooks'
import { isWeb } from '@renderer/lib/platform'
import { openMarketplace } from '@renderer/stores/view'
import { useDynamicIslandPlugin, useIslandState } from './island-state'
import { systemHas } from './model'
import { ItemLine, ItemRow } from './rows'

/** 24px 精简版灵动岛刘海胶囊图标，严格遵循主题令牌。 */
function IslandRowTile() {
  return (
    <span
      aria-hidden
      className="inline-flex size-6 items-center justify-center rounded-[7px] bg-(--ink) text-(--bg-surface)"
    >
      <svg width="16" height="16" viewBox="0 0 28 28" fill="none">
        <rect
          x="2"
          y="9"
          width="24"
          height="10"
          rx="5"
          fill="currentColor"
          fillOpacity="0.14"
          stroke="currentColor"
          strokeOpacity="0.32"
          strokeWidth="1.2"
        />
        <circle cx="8" cy="14" r="2.2" fill="var(--attention-dot)" />
        <rect
          x="13"
          y="12.75"
          width="9"
          height="2.5"
          rx="1.25"
          fill="currentColor"
          fillOpacity="0.88"
        />
      </svg>
    </span>
  )
}

/**
 * Settings › Notifications › Dynamic Island 克制状态行（仅 macOS 桌面端显示）：
 * 与通知插件行（PluginChannelRow）视觉完全一致，统一收口到 Marketplace 单一家园管理。
 */
export function IslandManageRow() {
  const { t } = useTranslation('settings')
  const islandState = useIslandState()
  const { plugin, loaded } = useDynamicIslandPlugin()

  if (isWeb || !systemHas('notifications.island')) return null

  const installed = loaded ? plugin?.installState === 'installed' : islandState.state !== 'off'
  const runState = plugin?.runState ?? islandState

  const statusLine = !installed
    ? t('notifications.island.status.notInstalled')
    : runState.state === 'running'
      ? t('notifications.island.status.running')
      : runState.state === 'starting'
        ? t('notifications.island.status.starting')
        : runState.state === 'failed'
          ? t('notifications.island.status.failed')
          : t('notifications.island.status.off')

  const actionLabel = installed
    ? t('notifications.island.manage')
    : t('notifications.island.install')

  const handleOpen = (): void => {
    if (installed) {
      openMarketplace({
        item: nativePluginItemKey(DYNAMIC_ISLAND_PLUGIN_ID),
        tab: 'installed',
        hostId: null,
      })
      return
    }
    openMarketplace({
      tab: 'plugins',
      hostId: null,
    })
  }

  return (
    <ItemRow
      item="island"
      label={installed ? t('notifications.island.openAria') : t('notifications.island.installAria')}
      tile={<IslandRowTile />}
      name={t('notifications.island.name')}
      right={<span className="text-xs text-(--muted)">{actionLabel}</span>}
      onOpen={handleOpen}
    >
      <ItemLine>{statusLine}</ItemLine>
    </ItemRow>
  )
}

/** 兼容旧引用导出名：统一导向克制状态行，不再渲染冗余内联开关。 */
export function IslandSwitch() {
  return <IslandManageRow />
}

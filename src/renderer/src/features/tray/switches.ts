// The panel's switches as their tiles show them: what each says in its state, and what a press does.

import { useContext } from 'react'
import AlignBoxTopCenterIcon from '@hugeicons/core-free-icons/AlignBoxTopCenterIcon'
import Coffee01Icon from '@hugeicons/core-free-icons/Coffee01Icon'
import ComputerPhoneSyncIcon from '@hugeicons/core-free-icons/ComputerPhoneSyncIcon'
import DarkModeIcon from '@hugeicons/core-free-icons/DarkModeIcon'
import Moon02Icon from '@hugeicons/core-free-icons/Moon02Icon'
import Sun03Icon from '@hugeicons/core-free-icons/Sun03Icon'
import VolumeHighIcon from '@hugeicons/core-free-icons/VolumeHighIcon'
import VolumeOffIcon from '@hugeicons/core-free-icons/VolumeOffIcon'
import type { IconSvgElement } from '@hugeicons/react'
import type { TraySwitch } from '@shared/tray'
import { ControllerContext } from './context'
import { t } from './i18n'
import { islandAction, islandTile, remoteAction, remoteTile } from './model'
import { useTrayStore } from './store'

export interface SwitchTileView {
  tone: 'off' | 'on' | 'warn' | 'danger' | 'busy'
  icon: IconSvgElement
  title: string
  short: string
  note: string
  noDot?: boolean
  tip?: string | null
  settingRow: TraySwitch
  onActivate(): void
}

function useRemote(): SwitchTileView {
  const controller = useContext(ControllerContext)!
  const remote = useTrayStore((s) => s.remote)
  const enabled = useTrayStore((s) => s.settings!.remote.enabled)
  const cloudOff = useTrayStore((s) => !s.settings!.cloud.enabled)
  const retrying = useTrayStore((s) => s.remoteRetrying)
  const tile = retrying ? ({ kind: 'starting' } as const) : remoteTile(remote, enabled, cloudOff)
  const action = remoteAction(tile)

  let tone: SwitchTileView['tone'] = 'off'
  let note = t('remote.off')
  let short = t('widgets.remoteShort')
  let tip = t('remote.hint.off')

  switch (tile.kind) {
    case 'starting':
      tone = 'busy'
      note = t('remote.starting')
      tip = t('remote.hint.starting')
      break
    case 'connecting':
      tone = 'busy'
      note = t('remote.connecting')
      tip = t('remote.hint.connecting')
      break
    case 'on':
      tone = 'on'
      note =
        tile.online > 0
          ? t('remote.online', { count: tile.online })
          : tile.devices > 0
            ? t('remote.devices', { count: tile.devices })
            : t('remote.noDevices')
      tip =
        tile.online > 0
          ? t('remote.hint.online', { count: tile.online })
          : tile.devices > 0
            ? t('remote.hint.noneOnline')
            : t('remote.hint.noDevices')
      break
    case 'relay-failed':
      tone = 'warn'
      note = t('remote.relayFailed')
      tip = t('remote.hint.relayFailed')
      break
    case 'conflict':
      tone = 'warn'
      note = t('remote.conflict')
      tip = t('remote.hint.conflict')
      break
    case 'failed':
      tone = 'danger'
      note = t('remote.failed')
      short = t('widgets.retryShort')
      tip = t('remote.hint.failed')
      break
  }

  return {
    tone,
    icon: ComputerPhoneSyncIcon,
    title: t('remote.title'),
    short,
    note,
    tip,
    settingRow: 'remote',
    onActivate: () => {
      if (action) controller.toggle('remote', action)
    },
  }
}

function useIsland(): SwitchTileView {
  const controller = useContext(ControllerContext)!
  const island = useTrayStore((s) => s.island)
  const enabled = useTrayStore((s) => s.settings!.notifications.island)
  const tile = islandTile(island, enabled)
  const action = islandAction(tile)

  const tone: SwitchTileView['tone'] =
    tile.kind === 'on' ? 'on' : tile.kind === 'failed' ? 'danger' : 'off'
  const note =
    tile.kind === 'on'
      ? t('island.on')
      : tile.kind === 'failed'
        ? t('island.failed')
        : t('island.off')
  const tip = tile.kind === 'failed' ? t(`island.hint.${tile.reason}`) : null

  return {
    tone,
    icon: AlignBoxTopCenterIcon,
    title: t('island.title'),
    short: tile.kind === 'failed' ? t('widgets.retryShort') : t('widgets.islandShort'),
    note,
    tip,
    settingRow: 'island',
    onActivate: () => controller.toggle('island', action),
  }
}

function useSound(): SwitchTileView {
  const controller = useContext(ControllerContext)!
  const enabled = useTrayStore((s) => s.settings!.notifications.sound)

  return {
    tone: enabled ? 'on' : 'off',
    icon: enabled ? VolumeHighIcon : VolumeOffIcon,
    title: t('sound.title'),
    short: t('sound.short'),
    note: enabled ? t('sound.on') : t('sound.muted'),
    settingRow: 'sound',
    onActivate: () => controller.toggle('sound', enabled ? 'off' : 'on'),
  }
}

function usePreventSleep(): SwitchTileView {
  const controller = useContext(ControllerContext)!
  const mode = useTrayStore((s) => s.settings!.remote.preventSleep)

  return {
    tone: mode === 'off' ? 'off' : 'on',
    icon: Coffee01Icon,
    title: t('awake.title'),
    short: t(`awake.short.${mode}`),
    note: t(`awake.mode.${mode}`),
    settingRow: 'prevent-sleep',
    onActivate: () => controller.toggle('prevent-sleep', 'cycle'),
  }
}

function useColorMode(): SwitchTileView {
  const controller = useContext(ControllerContext)!
  const mode = useTrayStore((s) => s.settings!.appearance.theme)
  const icon = mode === 'dark' ? Moon02Icon : mode === 'light' ? Sun03Icon : DarkModeIcon

  return {
    tone: 'off',
    noDot: true,
    icon,
    title: t('theme.title'),
    short: t(`theme.short.${mode}`),
    note: t(`theme.mode.${mode}`),
    settingRow: 'theme',
    onActivate: () => controller.toggle('theme', 'cycle'),
  }
}

/** Each switch's hook; a tile keeps its switch for as long as it stands. */
export const SWITCHES: Readonly<Record<TraySwitch, () => SwitchTileView>> = {
  remote: useRemote,
  island: useIsland,
  sound: useSound,
  'prevent-sleep': usePreventSleep,
  theme: useColorMode,
}

// 灵动岛原生插件状态订阅工具：供 Settings › Notifications 与相关入口实时读取。

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { IslandState } from '@shared/island'
import {
  DYNAMIC_ISLAND_PLUGIN_ID,
  type NativePluginRecord,
} from '@shared/native-plugins'

/** 订阅灵动岛实时运行态（`off` / `starting` / `running` / `failed`）。 */
export function useIslandState(): IslandState {
  const [state, setState] = useState<IslandState>({ state: 'off' })
  useEffect(() => {
    let live = true
    const stop = window.kettu.island.onChanged(setState)
    void window.kettu.island.status().then((next) => {
      if (live) setState(next)
    })
    return () => {
      live = false
      stop()
    }
  }, [])
  return state
}

/** 订阅 Tier 3 客户端原生插件列表中的 Dynamic Island 聚合记录。 */
export function useDynamicIslandPlugin(): {
  plugin: NativePluginRecord | null
  loaded: boolean
} {
  const [plugin, setPlugin] = useState<NativePluginRecord | null>(null)
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    let live = true
    const pick = (list: NativePluginRecord[]): NativePluginRecord | null =>
      list.find((item) => item.id === DYNAMIC_ISLAND_PLUGIN_ID) ?? null
    const stop = window.kettu.nativePlugins.onChanged((snapshot) => {
      if (!live) return
      setPlugin(pick(snapshot.plugins))
      setLoaded(true)
    })
    void window.kettu.nativePlugins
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
  }, [])
  return { plugin, loaded }
}

/** 根据灵动岛当前安装与运行状态返回克制的单行状态说明。 */
export function useIslandDescription(): string {
  const { t } = useTranslation('settings')
  const state = useIslandState()
  const { plugin, loaded } = useDynamicIslandPlugin()
  if (loaded && plugin && plugin.installState === 'not-installed') {
    return t('notifications.island.status.notInstalled')
  }
  if (state.state === 'failed') {
    return t(`notifications.island.failed.${state.reason}`)
  }
  if (state.state === 'running') {
    return t('notifications.island.status.running')
  }
  if (state.state === 'starting') {
    return t('notifications.island.status.starting')
  }
  return t('notifications.island.status.off')
}

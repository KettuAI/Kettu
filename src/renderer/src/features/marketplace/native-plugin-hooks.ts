// Tier 3 客户端原生插件的渲染层 Hooks 与共享实时状态：
// 单例 Zustand Store 复用同一条 IPC 订阅，供侧边栏、Marketplace 与 Settings › Updates 零重复订阅共享。

import { useEffect } from 'react'
import { create } from 'zustand'
import type { NativePluginId, NativePluginRecord } from '@shared/native-plugins'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'

/** Marketplace 视图 item 键前缀，用于标识客户端原生插件页面。 */
export const NATIVE_PLUGIN_ITEM_PREFIX = 'native:'

/** 构造客户端原生插件的 Marketplace 路由 item 键。 */
export function nativePluginItemKey(id: NativePluginId): string {
  return `${NATIVE_PLUGIN_ITEM_PREFIX}${id}`
}

/** 从 Marketplace 路由 item 键解析客户端原生插件 ID；不匹配返回 null。 */
export function parseNativePluginItemKey(item: string): NativePluginId | null {
  if (!item.startsWith(NATIVE_PLUGIN_ITEM_PREFIX)) return null
  const id = item.slice(NATIVE_PLUGIN_ITEM_PREFIX.length)
  return id.length > 0 ? id : null
}

interface NativePluginsState {
  plugins: NativePluginRecord[]
  loading: boolean
  error: string | null
  refresh(): Promise<void>
  checkUpdates(id?: NativePluginId | null): Promise<NativePluginRecord[]>
}

let subscribed = false

function ensureNativePluginsSubscribed(): void {
  if (subscribed || isWeb || typeof window === 'undefined' || !window.kettu?.nativePlugins) {
    if (!subscribed && (isWeb || typeof window === 'undefined' || !window.kettu?.nativePlugins)) {
      useNativePluginsStore.setState({ loading: false })
    }
    return
  }
  subscribed = true
  window.kettu.nativePlugins.onChanged((snapshot) => {
    useNativePluginsStore.setState({
      plugins: snapshot.plugins,
      loading: false,
      error: null,
    })
  })
  void useNativePluginsStore.getState().refresh()
}

export const useNativePluginsStore = create<NativePluginsState>()((set) => ({
  plugins: [],
  loading: !isWeb,
  error: null,
  async refresh() {
    if (isWeb || typeof window === 'undefined' || !window.kettu?.nativePlugins) {
      set({ plugins: [], loading: false, error: null })
      return
    }
    try {
      const next = await window.kettu.nativePlugins.list()
      set({ plugins: next, error: null, loading: false })
    } catch (err) {
      set({ error: errorMessage(err), loading: false })
    }
  },
  async checkUpdates(id) {
    if (isWeb || typeof window === 'undefined' || !window.kettu?.nativePlugins) return []
    const next = await window.kettu.nativePlugins.checkUpdates(id ?? null)
    set({ plugins: next, error: null, loading: false })
    return next
  },
}))

/** 订阅本机全部兼容的 Tier 3 客户端原生插件列表与实时状态。 */
export function useNativePlugins(): {
  plugins: NativePluginRecord[]
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
} {
  useEffect(() => {
    ensureNativePluginsSubscribed()
  }, [])
  const plugins = useNativePluginsStore((s) => s.plugins)
  const loading = useNativePluginsStore((s) => s.loading)
  const error = useNativePluginsStore((s) => s.error)
  const refresh = useNativePluginsStore((s) => s.refresh)
  return { plugins, loading, error, refresh }
}

/** 订阅单个客户端原生插件记录。 */
export function useNativePlugin(id: NativePluginId): {
  plugin: NativePluginRecord | null
  loading: boolean
  error: string | null
} {
  const { plugins, loading, error } = useNativePlugins()
  const plugin = plugins.find((item) => item.id === id) ?? null
  return { plugin, loading, error }
}

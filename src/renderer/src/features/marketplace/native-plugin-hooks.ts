// Tier 3 客户端原生插件的渲染层 Hooks 与路由键辅助函数：
// 与 `native-plugin-home.tsx` 分离以遵循 react-refresh/only-export-components 规范，
// 供 Marketplace 列表页与 Settings 状态行零冲突复用。

import { useCallback, useEffect, useState } from 'react'
import type { NativePluginId, NativePluginRecord } from '@shared/native-plugins'
import { errorMessage } from '@renderer/lib/host'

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

/** 订阅本机全部兼容的 Tier 3 客户端原生插件列表与实时状态。 */
export function useNativePlugins(): {
  plugins: NativePluginRecord[]
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
} {
  const [plugins, setPlugins] = useState<NativePluginRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const next = await window.kettu.nativePlugins.list()
      setPlugins(next)
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let live = true
    const stop = window.kettu.nativePlugins.onChanged((snapshot) => {
      if (!live) return
      setPlugins(snapshot.plugins)
      setLoading(false)
      setError(null)
    })
    void window.kettu.nativePlugins
      .list()
      .then((next) => {
        if (!live) return
        setPlugins(next)
        setError(null)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!live) return
        setError(errorMessage(err))
        setLoading(false)
      })
    return () => {
      live = false
      stop()
    }
  }, [])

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

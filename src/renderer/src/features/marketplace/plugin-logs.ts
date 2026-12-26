// What a plugin wrote to its log, read while its page is open.

import { useCallback, useEffect, useState } from 'react'
import {
  PLUGIN_LOG_BUFFER_LIMIT,
  type InstalledKettuPlugin,
  type PluginLogEntry,
} from '@shared/plugins'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'

/** When it last failed, by the most telling of its recent errors. */
export function latestError(logs: readonly PluginLogEntry[]): PluginLogEntry | null {
  let fallback: PluginLogEntry | null = null
  for (let i = logs.length - 1; i >= 0; i--) {
    const entry = logs[i]!
    if (entry.level !== 'error') continue
    fallback ??= entry
    if (!/disabled after \d+ crashes/i.test(entry.text)) return entry
  }
  return fallback
}

export interface PluginLogsHandle {
  logs: PluginLogEntry[]
  limit: number
  loading: boolean
  clearing: boolean
  refresh: () => void
  clear: () => Promise<void>
}

export function usePluginLogs(plugin: InstalledKettuPlugin | null): PluginLogsHandle {
  const scope = useHostScope()
  const pluginId = plugin?.contents.script ? plugin.id : null
  const revision = plugin
    ? `${plugin.id}:${plugin.enabled}:${plugin.scriptState ?? ''}:${plugin.updatedAt}`
    : null
  const [tick, setTick] = useState(0)
  const fetchKey = pluginId ? `${pluginId}:${revision ?? ''}:${tick}` : null
  const [state, setState] = useState<{
    key: string
    pluginId: string
    logs: PluginLogEntry[]
    limit: number
  } | null>(null)
  const [clearing, setClearing] = useState(false)

  useEffect(() => {
    if (!pluginId || !fetchKey) return
    let live = true
    scope
      .request('plugins.logs', { pluginId })
      .then((res) => {
        if (!live) return
        setState({ key: fetchKey, pluginId, logs: res.logs, limit: res.limit })
      })
      .catch(() => {
        if (!live) return
        setState((prev) =>
          prev?.pluginId === pluginId
            ? { ...prev, key: fetchKey }
            : { key: fetchKey, pluginId, logs: [], limit: PLUGIN_LOG_BUFFER_LIMIT },
        )
      })
    return () => {
      live = false
    }
  }, [scope, pluginId, fetchKey])

  const refresh = useCallback(() => setTick((n) => n + 1), [])

  const clear = useCallback(async () => {
    if (!pluginId || !fetchKey || clearing) return
    setClearing(true)
    try {
      await scope.request('plugins.clearLogs', { pluginId })
      setState((prev) => ({
        key: fetchKey,
        pluginId,
        logs: [],
        limit: prev?.pluginId === pluginId ? prev.limit : PLUGIN_LOG_BUFFER_LIMIT,
      }))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setClearing(false)
    }
  }, [scope, pluginId, fetchKey, clearing])

  return {
    logs: state?.pluginId === pluginId ? state.logs : [],
    limit: state?.pluginId === pluginId ? state.limit : PLUGIN_LOG_BUFFER_LIMIT,
    loading: Boolean(fetchKey && state?.key !== fetchKey),
    clearing,
    refresh,
    clear,
  }
}

// Reads what a plugin did from its host, which counts it, and leads to where the page shows it.

import { useCallback, useEffect, useState } from 'react'
import type { PluginActivityEntry } from '@shared/plugin-activity'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { useHostScope } from '@renderer/stores/host-scope'

/** The section's place on the page, which the notice of a recall leads to. */
export const ACTIVITY_SECTION = 'plugin-activity'

export function showPluginActivity(): void {
  document.getElementById(ACTIVITY_SECTION)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

const REFRESH_MS = 10_000

interface PluginActivityRead {
  /** Null until the host answered, and on a host that keeps no activity. */
  entries: PluginActivityEntry[] | null
  clear: () => Promise<void>
}

/** What an installed plugin did, read again while `live`: when the page comes back and every 10 s. */
export function usePluginActivity(
  plugin: InstalledKettuPlugin | null,
  live: boolean,
): PluginActivityRead {
  const scope = useHostScope()
  // A host that knows recalls keeps activity too.
  const pluginId = plugin && plugin.recall !== undefined ? plugin.id : null
  const [read, setRead] = useState<{ pluginId: string; entries: PluginActivityEntry[] } | null>(
    null,
  )
  useEffect(() => {
    if (!pluginId) return
    let open = true
    const load = () => {
      if (isPageHidden()) return
      scope
        .request('plugins.activity', { pluginId })
        .then(({ entries }) => {
          if (open) setRead({ pluginId, entries })
        })
        .catch((error: unknown) => {
          console.warn(`Could not read what ${pluginId} did`, error)
          if (open) setRead((last) => (last?.pluginId === pluginId ? last : null))
        })
    }
    load()
    if (!live) return () => void (open = false)
    const timer = setInterval(load, REFRESH_MS)
    const stop = subscribePageVisibility((hidden) => {
      if (!hidden) load()
    })
    return () => {
      open = false
      clearInterval(timer)
      stop()
    }
  }, [scope, pluginId, live])
  const clear = useCallback(async () => {
    if (!pluginId) return
    await scope.request('plugins.clearActivity', { pluginId })
    setRead({ pluginId, entries: [] })
  }, [scope, pluginId])
  return { entries: read && read.pluginId === pluginId ? read.entries : null, clear }
}

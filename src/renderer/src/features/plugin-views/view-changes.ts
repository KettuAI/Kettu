// What hosts say of plugins' views that have new data, handed to the views of this window that
// show one.

import type { PluginViewChange, PluginViewParams } from '@shared/plugin-views'

type Listener = (views: PluginViewChange[] | null) => void

const listeners = new Map<string, Set<Listener>>()

const keyOf = (hostId: string | null, pluginId: string): string => `${hostId ?? ''}/${pluginId}`

export function pluginViewChanged(
  hostId: string | null,
  pluginId: string,
  views: PluginViewChange[] | null,
): void {
  for (const listener of listeners.get(keyOf(hostId, pluginId)) ?? []) listener(views)
}

/** Calls `listener` whenever a view of the plugin changed on that host, until it is taken back. */
export function onPluginViewChanged(
  hostId: string | null,
  pluginId: string,
  listener: Listener,
): () => void {
  const key = keyOf(hostId, pluginId)
  const those = listeners.get(key) ?? new Set()
  listeners.set(key, those)
  those.add(listener)
  return () => {
    those.delete(listener)
    if (those.size === 0) listeners.delete(key)
  }
}

function sameParams(a: PluginViewParams, b: PluginViewParams): boolean {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

/** Whether what changed is a view as it was opened: null for every view, no params for any. */
export function isChanged(
  views: PluginViewChange[] | null,
  view: string,
  params: PluginViewParams,
): boolean {
  if (views === null) return true
  return views.some(
    (change) =>
      change.view === view && (change.params === undefined || sameParams(change.params, params)),
  )
}

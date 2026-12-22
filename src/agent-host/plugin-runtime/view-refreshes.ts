// Telling the windows that show a plugin's view to read it again, because its script said that it
// has new data. A script may say so as often as it likes: the first is told at once, and those
// that follow within a moment are told together.

import type { HostEvent } from '@shared/agent-host'
import type { PluginViewChange, PluginViewParams } from '@shared/plugin-views'

/** Windows hear of a plugin's views at most this often. */
export const REFRESH_EVERY_MS = 250
/** Past this many different ones at once, every view of the plugin is read again. */
const TOGETHER = 50

interface Waiting {
  /** Null when all of the plugin's views changed. */
  changes: Map<string, PluginViewChange> | null
  timer: NodeJS.Timeout
}

export class ViewRefreshes {
  /** The windows and devices that read a view of a plugin, by plugin. */
  private readonly readers = new Map<string, Set<string>>()
  private readonly waiting = new Map<string, Waiting>()

  constructor(
    private readonly deps: {
      open(portId: string): boolean
      send(portIds: string[], event: HostEvent): void
    },
  ) {}

  /** A window read a view, so it is one to tell. */
  read(pluginId: string, portId: string): void {
    const readers = this.readers.get(pluginId)
    if (readers) readers.add(portId)
    else this.readers.set(pluginId, new Set([portId]))
  }

  /** The views of the plugin that match have new data: one, or without `view` all of them. */
  changed(pluginId: string, view?: string, params?: PluginViewParams): void {
    const change = view === undefined ? null : { view, ...(params ? { params } : {}) }
    const waiting = this.waiting.get(pluginId)
    if (!waiting) {
      this.tell(pluginId, change ? [change] : null)
      this.wait(pluginId)
      return
    }
    if (change === null || waiting.changes === null) {
      waiting.changes = null
      return
    }
    waiting.changes.set(JSON.stringify([view, params ?? null]), change)
    if (waiting.changes.size > TOGETHER) waiting.changes = null
  }

  /** The plugin's script is gone, and what it was still going to say with it. */
  stopped(pluginId: string): void {
    const waiting = this.waiting.get(pluginId)
    if (!waiting) return
    clearTimeout(waiting.timer)
    this.waiting.delete(pluginId)
  }

  dispose(): void {
    for (const { timer } of this.waiting.values()) clearTimeout(timer)
    this.waiting.clear()
  }

  private wait(pluginId: string): void {
    const timer = setTimeout(() => {
      const waiting = this.waiting.get(pluginId)
      this.waiting.delete(pluginId)
      if (!waiting || waiting.changes?.size === 0) return
      this.tell(pluginId, waiting.changes && [...waiting.changes.values()])
      this.wait(pluginId)
    }, REFRESH_EVERY_MS)
    timer.unref()
    this.waiting.set(pluginId, { changes: new Map(), timer })
  }

  private tell(pluginId: string, views: PluginViewChange[] | null): void {
    const readers = this.readers.get(pluginId)
    if (!readers) return
    for (const portId of readers) if (!this.deps.open(portId)) readers.delete(portId)
    if (readers.size === 0) this.readers.delete(pluginId)
    else this.deps.send([...readers], { type: 'plugins.viewChanged', pluginId, views })
  }
}

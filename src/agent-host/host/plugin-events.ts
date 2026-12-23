// Tells plugins' scripts of what happened: every one that is loaded, or one. A script that is not
// loaded is told nothing and reads what it needs when it is, and one that fails stops nobody.

import type { PLUGIN_EVENTS } from '@shared/plugin-events'
import type { PluginHostClient } from '../plugin-runtime/client'

export class PluginEventSender {
  constructor(
    private readonly client: Pick<PluginHostClient, 'status' | 'deliverEvent'>,
    private readonly log: (level: 'warn', message: string) => void,
  ) {}

  toAll(name: (typeof PLUGIN_EVENTS)[number], payload: unknown): void {
    for (const { id } of this.client.status()) this.to(id, name, payload)
  }

  to(pluginId: string, event: string, payload: unknown): void {
    if (this.client.status().find((plugin) => plugin.id === pluginId)?.state !== 'active') return
    this.client.deliverEvent(pluginId, event, payload).catch((error: unknown) => {
      this.log('warn', `Could not deliver ${event} to ${pluginId}: ${(error as Error).message}`)
    })
  }
}

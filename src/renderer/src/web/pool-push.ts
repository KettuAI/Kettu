// This browser's Web Push subscription for the other computers of the page, each handed it over the
// connection the page keeps to it, as `WebPush` hands it to the page's own.

import type { SettingsFile } from '@shared/settings'
import type { HostPool } from './host-pool'
import { closeNotifications, syncPush } from './push'

export class PoolPush {
  private readonly subscribed = new Set<string>()

  constructor(
    private readonly pool: HostPool,
    private readonly settings: () => SettingsFile,
  ) {
    pool.api.onSession((hostId, change) => {
      if (change.kind === 'open') void this.sync(hostId)
    })
  }

  /** Whether the host has the subscription, to push to while the page is away. */
  active(hostId: string): boolean {
    return this.subscribed.has(hostId)
  }

  /** Hands it to every host connected now, as when notifications or their choices changed. */
  syncAll(): void {
    for (const { id } of this.pool.connected()) void this.sync(id)
  }

  private async sync(hostId: string): Promise<void> {
    const entry = this.pool.connected().find(({ id }) => id === hostId)
    if (!entry) return
    try {
      const synced = await syncPush(entry.link, this.settings(), entry.host.relay.id)
      if (!synced) return
      if (synced.subscribed) this.subscribed.add(hostId)
      else this.subscribed.delete(hostId)
      await closeNotifications(synced.withdrawn)
    } catch (error) {
      console.warn(`Could not hand ${entry.host.name} this browser's notifications`, error)
    }
  }
}

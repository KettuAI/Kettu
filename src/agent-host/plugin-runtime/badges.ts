// The badges plugins set on their pages, kept while their scripts are loaded.

import type { PluginBadge, PluginBadges } from '@shared/plugin-slots'
import { Paced } from './paced'

/** The windows hear of new badges at most this often. */
const TELL_EVERY_MS = 200

export class PluginBadgeBoard {
  private readonly byPlugin = new Map<string, Map<string, PluginBadge>>()
  private readonly paced = new Paced(TELL_EVERY_MS)

  constructor(private readonly changed: (badges: PluginBadges) => void) {}

  all(): PluginBadges {
    return Object.fromEntries(
      [...this.byPlugin].map(([id, badges]) => [id, Object.fromEntries(badges)]),
    )
  }

  set(pluginId: string, entry: string, badge: PluginBadge | null): void {
    const badges = this.byPlugin.get(pluginId) ?? new Map<string, PluginBadge>()
    if ((badges.get(entry) ?? null) === badge) return
    if (badge === null) badges.delete(entry)
    else badges.set(entry, badge)
    if (badges.size === 0) this.byPlugin.delete(pluginId)
    else this.byPlugin.set(pluginId, badges)
    this.tell()
  }

  clear(pluginId: string): void {
    if (this.byPlugin.delete(pluginId)) this.tell()
  }

  private tell(): void {
    this.paced.run('all', () => this.changed(this.all()))
  }
}

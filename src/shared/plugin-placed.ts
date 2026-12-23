// Plugins' entries of the menu bar's panel or the island, as a part of the app that knows no plugins
// follows them: which there are, and what those the user put there show. Each is asked by itself, so
// a slow or broken one keeps no other waiting.

import type { HostEvent, HostMethod, HostParams, HostResult } from './agent-host'
import type {
  PluginPlacedEntry,
  PluginPlacedSlot,
  PluginSlotItemsResult,
} from './plugin-slot-content'
import { pluginSlotKey, type PluginSlotKey } from './plugin-slot-key'

/** The agent host's methods and events that following takes. */
export const PLACED_METHODS = [
  'plugins.placed',
  'plugins.slotItems',
] as const satisfies readonly HostMethod[]
export const PLACED_EVENTS = [
  'plugins.changed',
  'plugins.items',
] as const satisfies readonly HostEvent['type'][]

export type PlacedRequest = <M extends (typeof PLACED_METHODS)[number]>(
  method: M,
  params: HostParams<M>,
) => Promise<HostResult<M>>

export interface PlacedEntry extends PluginPlacedEntry {
  key: PluginSlotKey
  /** What it shows; null for one that is not shown, or has not answered yet. */
  shows: PluginSlotItemsResult | null
}

export interface PlacedDeps {
  slot: PluginPlacedSlot
  request: PlacedRequest
  /** The entries, or what one shows, changed. */
  changed(entries: PlacedEntry[]): void
  warn(error: unknown): void
  /** The read of which entries there are ended, unless a newer one or a stop came before. */
  answered?(ok: boolean): void
}

export class PlacedEntries {
  private entries: PluginPlacedEntry[] = []
  private pinned: readonly PluginSlotKey[] = []
  private readonly shows = new Map<PluginSlotKey, PluginSlotItemsResult>()
  private readonly timers = new Map<PluginSlotKey, ReturnType<typeof setTimeout>>()
  /** Every start and stop begins a new round, and an answer to an older one is dropped. */
  private round = 0
  private following = false

  constructor(private readonly deps: PlacedDeps) {}

  /** Follows the entries, with what the pinned ones show; again when the user pins others. */
  async follow(pinned: readonly PluginSlotKey[]): Promise<void> {
    const round = this.begin()
    this.following = true
    this.pinned = [...pinned]
    try {
      const { entries } = await this.deps.request('plugins.placed', { slot: this.deps.slot })
      if (round !== this.round) return
      this.entries = entries
      this.deps.answered?.(true)
      const there = this.pinned.filter((key) => this.entry(key))
      for (const key of [...this.shows.keys()]) if (!there.includes(key)) this.shows.delete(key)
      this.tell()
      for (const key of there) void this.read(key, false)
    } catch (error) {
      if (round !== this.round) return
      this.deps.warn(error)
      this.deps.answered?.(false)
    }
  }

  /** Nothing is asked from now on. What was shown stays for the next time. */
  stop(): void {
    this.begin()
    this.following = false
  }

  /** The host is gone, and what it said with it. */
  clear(): void {
    this.stop()
    this.entries = []
    this.shows.clear()
    this.tell()
  }

  event(event: HostEvent): void {
    if (!this.following) return
    if (event.type === 'plugins.changed') void this.follow(this.pinned)
    if (event.type !== 'plugins.items' || event.sessionId !== null) return
    // The language changed, which the names are in too.
    if (event.again) return void this.follow(this.pinned)
    const key = pluginSlotKey(event.pluginId, event.entryId)
    if (!event.shows || !this.pinned.includes(key) || !this.entry(key)) return
    this.show(key, { ok: true, ...event.shows })
  }

  private begin(): number {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    return ++this.round
  }

  private entry(key: PluginSlotKey): PluginPlacedEntry | undefined {
    return this.entries.find((item) => pluginSlotKey(item.pluginId, item.entryId) === key)
  }

  private async read(key: PluginSlotKey, fresh: boolean): Promise<void> {
    const { round } = this
    const { pluginId, entryId } = this.entry(key)!
    const given = { pluginId, entryId, ...(fresh ? { fresh } : {}) }
    try {
      const shows = await this.deps.request('plugins.slotItems', given)
      if (round === this.round) this.show(key, shows)
    } catch (error) {
      if (round === this.round) this.deps.warn(error)
    }
  }

  private show(key: PluginSlotKey, shows: PluginSlotItemsResult): void {
    this.shows.set(key, shows)
    clearTimeout(this.timers.get(key))
    if (shows.ok && shows.refreshSeconds !== undefined) {
      const again = () => void this.read(key, true)
      this.timers.set(key, setTimeout(again, shows.refreshSeconds * 1000))
    }
    this.tell()
  }

  private tell(): void {
    this.deps.changed(
      this.entries.map((entry) => {
        const key = pluginSlotKey(entry.pluginId, entry.entryId)
        return { ...entry, key, shows: this.shows.get(key) ?? null }
      }),
    )
  }
}

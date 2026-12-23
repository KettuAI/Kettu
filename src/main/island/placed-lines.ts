// The plugins' lines on the island. The list the user picked counts as followed only once the host
// answered for it; a read that fails is tried again twice, then left until the settings change or
// the host is back.

import type { HostEvent } from '@shared/agent-host'
import { PlacedEntries, type PlacedDeps } from '@shared/plugin-placed'
import type { PluginSlotKey } from '@shared/plugin-slot-key'

export const RETRY_DELAYS_MS = [5_000, 30_000] as const

export class PlacedLines {
  private readonly placed: PlacedEntries
  private lines: readonly PluginSlotKey[] = []
  /**
   * How the last read of `lines` stands: `waiting` for a retry, `paused` when the island collapsed
   * before it, `failed` when none is left.
   */
  private read: 'none' | 'asking' | 'done' | 'waiting' | 'paused' | 'failed' = 'none'
  private retries = 0
  /** Whether it collapsed since the lines were last asked for by anything but a retry. */
  private held = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(deps: Omit<PlacedDeps, 'slot' | 'answered'>) {
    this.placed = new PlacedEntries({
      ...deps,
      slot: 'island.item',
      answered: (ok) => this.answered(ok),
    })
  }

  /** Follows these lines, none to stop; `again` also asks for the same ones when they failed. */
  follow(lines: readonly PluginSlotKey[], again: boolean): void {
    const same = lines.join() === this.lines.join()
    const failed = this.read === 'waiting' || this.read === 'paused' || this.read === 'failed'
    if (same && !(again && failed)) return
    this.clearTimer()
    this.lines = [...lines]
    this.retries = 0
    this.held = false
    if (lines.length === 0) {
      this.read = 'none'
      this.placed.clear()
    } else {
      this.ask()
    }
  }

  event(event: HostEvent): void {
    this.placed.event(event)
  }

  /** The island collapsed: a retry that waits does not run until it is expanded. */
  collapsed(): void {
    this.held = true
    if (this.read !== 'waiting') return
    this.clearTimer()
    this.read = 'paused'
  }

  expanded(): void {
    this.held = false
    if (this.read === 'paused') this.retry()
  }

  private ask(): void {
    this.read = 'asking'
    void this.placed.follow(this.lines)
  }

  private retry(): void {
    this.clearTimer()
    this.retries++
    this.ask()
  }

  private answered(ok: boolean): void {
    this.clearTimer()
    const delay = RETRY_DELAYS_MS[this.retries]
    if (ok) {
      this.read = 'done'
      this.retries = 0
    } else if (delay === undefined) {
      this.read = 'failed'
    } else if (this.held) {
      this.read = 'paused'
    } else {
      this.read = 'waiting'
      this.timer = setTimeout(() => this.retry(), delay)
    }
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}

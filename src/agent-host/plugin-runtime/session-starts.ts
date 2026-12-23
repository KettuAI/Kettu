// How many sessions a plugin has started, against the limits the user may set on its page. Without
// a limit it only counts, so one set later holds from the sessions that are there already.

import { pluginStarter } from '@shared/plugins'
import { startLimit } from '../session-tools/status'
import type { StartCandidate, ToolSession } from '../session-tools/types'

/** The window the daily limit counts in. */
export const PLUGIN_START_WINDOW_MS = 24 * 60 * 60_000

export interface PluginStartLimits {
  /** How many may work at once; null for no limit. */
  atOnce: number | null
  /** How many may start in 24 hours; null for no limit. */
  perDay: number | null
}

export interface SessionStartsDeps {
  /** The sessions started under `startedBy`. */
  startedBy(startedBy: string): ToolSession[]
  /** The same on the user's other computers, as far as they are known here. */
  elsewhere(startedBy: string): StartCandidate[]
  limits(pluginId: string): PluginStartLimits
  now(): number
}

/** A start under way, or one made: its session may be gone, and still counts for the day. */
interface RecordedStart {
  id: string | null
  at: number
}

export interface StartSlot {
  commit(sessionId: string): void
  release(): void
}

export class SessionStarts {
  private readonly recent = new Map<string, RecordedStart[]>()

  constructor(private readonly deps: SessionStartsDeps) {}

  /** How many sessions the plugin has working now, and how many it started in the last 24 hours. */
  counts(pluginId: string): { working: number; today: number } {
    const starter = pluginStarter(pluginId)
    const existing = this.deps.startedBy(starter)
    const recorded = this.fresh(pluginId)
    const starting = recorded.filter((entry) => entry.id === null).length
    const working = [...existing, ...this.deps.elsewhere(starter)].filter(
      (session) => startLimit(starter, [session], { working: 1 }) !== null,
    ).length
    const cutoff = this.deps.now() - PLUGIN_START_WINDOW_MS
    const listed = new Set(
      existing.filter((session) => session.createdAt > cutoff).map((session) => session.id),
    )
    const gone = recorded.filter((entry) => entry.id === null || !listed.has(entry.id)).length
    return { working: working + starting, today: listed.size + gone }
  }

  /**
   * Keeps a place for one more session, or throws for a limit it would pass. The place is taken at
   * once, so calls made side by side cannot pass the limit together.
   */
  reserve(pluginId: string): StartSlot {
    const limits = this.deps.limits(pluginId)
    const { working, today } = this.counts(pluginId)
    if (limits.atOnce !== null && working >= limits.atOnce) {
      throw new Error(
        `The user lets this plugin have ${limits.atOnce} sessions working at once. ` +
          'It can start another when one of them ends.',
      )
    }
    if (limits.perDay !== null && today >= limits.perDay) {
      throw new Error(
        `The user lets this plugin start ${limits.perDay} sessions in 24 hours. Try again later.`,
      )
    }
    const slot: RecordedStart = { id: null, at: this.deps.now() }
    const entries = [...this.fresh(pluginId), slot]
    this.recent.set(pluginId, entries)
    let settled = false
    return {
      commit: (sessionId) => {
        if (settled) return
        settled = true
        slot.id = sessionId
        slot.at = this.deps.now()
      },
      release: () => {
        if (settled) return
        settled = true
        const left = (this.recent.get(pluginId) ?? []).filter((entry) => entry !== slot)
        if (left.length > 0) this.recent.set(pluginId, left)
        else this.recent.delete(pluginId)
      },
    }
  }

  private fresh(pluginId: string): RecordedStart[] {
    const cutoff = this.deps.now() - PLUGIN_START_WINDOW_MS
    return (this.recent.get(pluginId) ?? []).filter(
      (entry) => entry.id === null || entry.at > cutoff,
    )
  }
}

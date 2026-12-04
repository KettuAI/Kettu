// How often the menu bar panel's openings may read an account's plan limits again. Main counts it,
// since the panel's page closes a minute after it hides and a new one would forget.

import { TRAY_LIMIT_KEYS, TRAY_LIMITS_STALE_MS } from '@shared/tray'

/** The account keys of a `tray:limits-due` call, or null for anything else. */
export function limitKeys(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > TRAY_LIMIT_KEYS.max) return null
  const keys: string[] = []
  for (const key of value) {
    if (typeof key !== 'string' || key.length === 0 || key.length > TRAY_LIMIT_KEYS.chars) {
      return null
    }
    if (!keys.includes(key)) keys.push(key)
  }
  return keys
}

export class LimitReads {
  // When each account was last read for an opening; older entries are forgotten as they lapse.
  private readonly asked = new Map<string, number>()

  constructor(private readonly everyMs = TRAY_LIMITS_STALE_MS) {}

  /** The keys an opening may read now, each counted as read from `now`. */
  take(keys: readonly string[], now: number): string[] {
    // A clock set back counts as time passed, so no account waits longer than it should.
    for (const [key, at] of this.asked) {
      if (now - at >= this.everyMs || now < at) this.asked.delete(key)
    }
    const due = keys.filter((key) => !this.asked.has(key))
    for (const key of due) this.asked.set(key, now)
    return due
  }
}

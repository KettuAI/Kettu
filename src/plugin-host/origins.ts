// Which call of a plugin's function the script works for at any moment. The engine runs all the jobs
// an entry into the script queued before the entry ends, so what runs in one follows from what led
// to it: the call itself, or the answer or the timer that an earlier entry of the call asked for.
// The script has no part in this and sees nothing of it.

import { joinedAsked, type PluginAsked } from '@shared/plugin-asked'

/** One call of the plugin that sessions asked for. */
export interface Origin {
  readonly asked: readonly PluginAsked[]
  /** Its host calls without an answer and its timers. */
  waits: number
}

export class CallOrigins {
  private current: Origin | null = null
  /** The calls that have not answered yet. */
  private readonly open = new Set<Origin>()

  /** A call begins; null for one no session asked for, which is the plugin's own work. */
  begin(asked: readonly PluginAsked[]): Origin | null {
    if (asked.length === 0) return null
    const origin: Origin = { asked, waits: 0 }
    this.open.add(origin)
    return origin
  }

  /** The call answered, or nobody waits for its answer any more. */
  end(origin: Origin | null): void {
    if (origin) this.open.delete(origin)
  }

  /** Runs one entry into the script, for the call that led to it. */
  within<T>(origin: Origin | null, run: () => T): T {
    const before = this.current
    this.current = origin
    try {
      return run()
    } finally {
      this.current = before
    }
  }

  /** Something the script asked for will enter it again for the same call; `left` once it has. */
  wait(): Origin | null {
    if (this.current) this.current.waits++
    return this.current
  }

  left(origin: Origin | null): void {
    if (origin) origin.waits--
  }

  /**
   * The sessions a host call is for: those of the call that led to it, and of each open call that
   * waits for nothing of its own. Such a call can only go on through other work of the script, as
   * when it put a job in a queue or shares a promise, so any of that work may be what it asked for.
   */
  asked(): PluginAsked[] {
    const lists = this.current ? [this.current.asked] : []
    for (const origin of this.open) {
      if (origin !== this.current && origin.waits === 0) lists.push(origin.asked)
    }
    return joinedAsked(lists)
  }
}

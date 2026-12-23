// Which call of a plugin's function the script works for at any moment. The engine runs all the jobs
// an entry into the script queued before the entry ends, so what runs in one follows from what led
// to it: the call itself, or the answer or the timer that an earlier entry of the call asked for.
// The script has no part in this and sees nothing of it.

import { joinedAsked, type PluginAsked } from '@shared/plugin-asked'

/** One call of the plugin that sessions asked for. */
export interface Origin {
  readonly asked: readonly PluginAsked[]
}

export class CallOrigins {
  private current: Origin | null = null
  /** The calls that have not ended yet. */
  private readonly open = new Set<Origin>()

  /** A call begins; null for one no session asked for, which is the plugin's own work. */
  begin(asked: readonly PluginAsked[]): Origin | null {
    if (asked.length === 0) return null
    const origin: Origin = { asked }
    this.open.add(origin)
    return origin
  }

  /** The call answered or failed, or its time ran out. */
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

  /** The call the script works for now, which what it asks for enters it again for. */
  now(): Origin | null {
    return this.current
  }

  /**
   * The sessions a host call is for: those of the call that led to it, and of every call that has
   * not ended. Such a call may have put a job in a queue or share a promise, so any work of the
   * script may be what it asked for.
   */
  asked(): PluginAsked[] {
    const origins = new Set(this.open)
    if (this.current) origins.add(this.current)
    return joinedAsked([...origins].map(({ asked }) => asked))
  }
}

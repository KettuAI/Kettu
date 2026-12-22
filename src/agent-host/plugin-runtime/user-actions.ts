// Which plugins are answering the user right now. Taking the user somewhere else, to a session or
// an artifact, is for the user to ask, so a script may do it only as the answer to a click: from
// the click until a few seconds after its listener answered, only in the window it was clicked in,
// and once: it uses up the clicks before it too, since the user has moved on from them.

/** How long after its listener answered a script may still take the user somewhere. */
export const AFTER_ANSWER_MS = 5_000
/** The longest a click stays one, however long its listener takes. */
export const CLICK_MS = 30_000

interface Click {
  portId: string
  /** When it stops counting. */
  until: number
}

export class UserActions {
  private readonly clicks = new Map<string, Set<Click>>()

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Runs what answers a click in a window, during and shortly after which it counts as one. */
  async during<T>(pluginId: string, portId: string, answer: () => Promise<T>): Promise<T> {
    const click: Click = { portId, until: this.now() + CLICK_MS }
    const open = this.current(pluginId)
    open.add(click)
    try {
      return await answer()
    } finally {
      click.until = Math.min(click.until, this.now() + AFTER_ANSWER_MS)
    }
  }

  /** The window of the plugin's latest click, which this uses up with all before it, or null. */
  take(pluginId: string): string | null {
    const open = this.current(pluginId)
    const latest = [...open].at(-1)
    open.clear()
    return latest?.portId ?? null
  }

  /** The window of the plugin's latest click, for what does not take the user anywhere. */
  latest(pluginId: string): string | null {
    return [...this.current(pluginId)].at(-1)?.portId ?? null
  }

  private current(pluginId: string): Set<Click> {
    const kept = this.clicks.get(pluginId)
    const open = kept ?? new Set<Click>()
    if (!kept) this.clicks.set(pluginId, open)
    const now = this.now()
    for (const click of open) if (click.until <= now) open.delete(click)
    return open
  }
}

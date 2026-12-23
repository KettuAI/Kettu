// What the user allowed just once in a session, by the keys `<bot>::<session>` of the manager's
// lists. It is for the call it was asked for, so it is taken back before the session's next one.

interface Taken {
  list: Map<string, unknown>
  key: string
  value: unknown
}

export class OnceGrants {
  /** Taken back for calls still being handed over. */
  private readonly taken = new Set<readonly Taken[]>()

  constructor(private readonly lists: readonly Map<string, unknown>[]) {}

  clearBot(botId: string): void {
    this.clear((key) => key.startsWith(`${botId}::`))
  }

  clearSession(sessionId: string): void {
    this.clear((key) => key.endsWith(`::${sessionId}`))
  }

  /** Also what is taken back at the moment: it never returns after this. */
  private clear(matches: (key: string) => boolean): void {
    for (const entries of this.taken) {
      if (entries.some(({ key }) => matches(key))) this.taken.delete(entries)
    }
    for (const list of this.lists) {
      for (const key of [...list.keys()]) if (matches(key)) list.delete(key)
    }
  }

  /**
   * Takes back what a session was allowed, for a call about to be handed to it. The answer ends
   * that, with `true` to give all of it back, which it does only when nothing was allowed or
   * cleared there since.
   */
  take(sessionId: string): (giveBack: boolean) => void {
    const entries = this.lists.flatMap((list) =>
      [...list]
        .filter(([key]) => key.endsWith(`::${sessionId}`))
        .map(([key, value]): Taken => ({ list, key, value })),
    )
    this.clearSession(sessionId)
    this.taken.add(entries)
    return (giveBack) => {
      if (!this.taken.delete(entries) || !giveBack) return
      if (entries.some(({ key }) => this.lists.some((list) => list.has(key)))) return
      for (const { list, key, value } of entries) list.set(key, value)
    }
  }
}

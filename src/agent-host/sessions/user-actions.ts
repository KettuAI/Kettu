// The sessions a request of the user is at work on, which are not let go for idleness meanwhile:
// under memory pressure an idle session is released at once, also the one a setting just reopened.

export class UserActions {
  private readonly counts = new Map<string, number>()

  /** `ended`: the last request at work on the session is done, so it may be let go again. */
  constructor(private readonly ended: (sessionId: string) => void) {}

  has(sessionId: string): boolean {
    return this.counts.has(sessionId)
  }

  async during<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    this.counts.set(sessionId, (this.counts.get(sessionId) ?? 0) + 1)
    try {
      return await run()
    } finally {
      const left = (this.counts.get(sessionId) ?? 1) - 1
      if (left > 0) this.counts.set(sessionId, left)
      else {
        this.counts.delete(sessionId)
        this.ended(sessionId)
      }
    }
  }
}

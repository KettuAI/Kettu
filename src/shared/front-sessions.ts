/**
 * Tracks foreground `sessions.show` synchronization with local and remote hosts.
 *
 * Key invariants:
 * - The deduplication key is only committed after the `sessions.show` RPC resolves, so a transient
 *   remote disconnect never permanently suppresses retries.
 * - While a request is in flight, identical non-forced syncs are coalesced, except when a visible
 *   session became unread (which must re-send immediately to beat race conditions).
 * - Out-of-order completions from superseded requests are ignored via a monotonic sequence number.
 */
export interface FrontSessionsSyncInput {
  sessionIds: string[]
  key: string
  unreadSessionIds?: readonly string[]
  force?: boolean
  send: (sessionIds: string[]) => Promise<unknown>
  onClearUnread?: (sessionIds: readonly string[]) => void
}

export class FrontSessionsTracker {
  private acknowledgedKey: string | null = ''
  private inFlightKey: string | null = null
  private seq = 0

  sync(input: FrontSessionsSyncInput): boolean {
    const unread = input.unreadSessionIds ?? []
    const hasUnread = unread.length > 0
    const shouldSend =
      input.force === true ||
      hasUnread ||
      (input.key !== this.acknowledgedKey && input.key !== this.inFlightKey)
    if (!shouldSend) return false

    if (hasUnread) {
      input.onClearUnread?.(unread)
    }

    const seq = ++this.seq
    this.inFlightKey = input.key
    void input.send(input.sessionIds).then(
      () => {
        if (seq !== this.seq) return
        this.acknowledgedKey = input.key
        this.inFlightKey = null
      },
      () => {
        if (seq !== this.seq) return
        this.inFlightKey = null
        if (this.acknowledgedKey === input.key) {
          this.acknowledgedKey = null
        }
      },
    )
    return true
  }

  reset(): void {
    this.acknowledgedKey = null
    this.inFlightKey = null
    this.seq++
  }
}

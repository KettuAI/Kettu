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
  /** Those the user opened just now, which the host has to hear of even when it shows them. */
  openedSessionIds?: readonly string[]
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
      (input.openedSessionIds?.length ?? 0) > 0 ||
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

export interface OpenedSessionsInput {
  /** The sessions in view. */
  shown: readonly string[]
  /** Those of every pane, the ones folded for lack of room included. */
  held: readonly string[]
  /** The session of the pane in focus. */
  focused: string | null
  /** The app changed the view itself, such as when it restores the last one. */
  automatic?: boolean
}

/**
 * Tells a session the user opened from one that only came into view: a restored layout, or a pane
 * that unfolds as the window grows. A window that hides must not report, so that its return opens
 * nothing.
 */
export class OpenedSessionsTracker {
  private shown = new Set<string>()
  private held = new Set<string>()
  /** Opened in a pane that is not in view yet. */
  private readonly pending = new Set<string>()

  note({ shown, held, focused, automatic = false }: OpenedSessionsInput): string[] {
    const all = new Set([...held, ...shown])
    for (const id of this.pending) if (!all.has(id)) this.pending.delete(id)
    if (automatic) {
      this.shown = all
      this.held = all
      return []
    }
    for (const id of all) if (!this.held.has(id)) this.pending.add(id)
    const opened = shown.filter(
      (id) => this.pending.has(id) || (id === focused && !this.shown.has(id)),
    )
    for (const id of opened) this.pending.delete(id)
    this.shown = new Set(shown)
    this.held = all
    return opened
  }
}

/** Input for syncing the active Bot workbench (`bots.show`) across local and paired hosts. */
export interface FrontBotSyncInput {
  hostId: string | null
  botId: string | null
  chatSessionId: string | null
  unread?: boolean
  force?: boolean
  send: (
    hostId: string | null,
    params: { botId: string | null; chatSessionId?: string | null },
  ) => Promise<unknown>
  onClearUnread?: () => void
}

function frontBotKey(
  hostId: string | null,
  botId: string | null,
  chatSessionId: string | null,
): string {
  if (botId === null) return ''
  return `${hostId ?? ''}\0${botId}\0${chatSessionId ?? ''}`
}

/**
 * Tracks foreground `bots.show` synchronization with the same reliability invariants as
 * `FrontSessionsTracker`:
 * - Only commits the deduplication key after `bots.show` resolves, so transient startup/remote
 *   errors never suppress later retries.
 * - Tracks which hosts previously heard a non-null `botId`, clears them when switching hosts or
 *   leaving the Bot workbench, and retains any host whose clear failed so the next sync retries.
 * - Coalesces identical in-flight non-forced syncs unless unread arrived on the shown Bot/chat.
 */
export class FrontBotTracker {
  private acknowledgedKey: string | null = ''
  private inFlightKey: string | null = null
  private readonly shownHosts = new Set<string | null>()
  private seq = 0

  sync(input: FrontBotSyncInput): boolean {
    const key = frontBotKey(input.hostId, input.botId, input.chatSessionId)
    const staleHosts = [...this.shownHosts].filter(
      (hostId) => input.botId === null || hostId !== input.hostId,
    )
    const hasUnread = input.unread === true
    const shouldSend =
      input.force === true ||
      hasUnread ||
      staleHosts.length > 0 ||
      (key !== this.acknowledgedKey && key !== this.inFlightKey)
    if (!shouldSend) return false

    if (input.botId !== null) {
      input.onClearUnread?.()
    }

    const seq = ++this.seq
    this.inFlightKey = key
    for (const hostId of staleHosts) this.shownHosts.delete(hostId)
    if (input.botId !== null) this.shownHosts.add(input.hostId)

    const clearTasks = staleHosts.map((hostId) => ({
      hostId,
      promise: input.send(hostId, { botId: null }),
    }))
    const mainPromise =
      input.botId !== null
        ? input.send(
            input.hostId,
            input.chatSessionId !== null
              ? { botId: input.botId, chatSessionId: input.chatSessionId }
              : { botId: input.botId },
          )
        : clearTasks.length === 0
          ? input.send(null, { botId: null })
          : null

    const promises = [
      ...clearTasks.map((task) => task.promise),
      ...(mainPromise ? [mainPromise] : []),
    ]
    void Promise.allSettled(promises).then((settled) => {
      let anyRejected = false
      for (let i = 0; i < clearTasks.length; i++) {
        if (settled[i]?.status === 'rejected') {
          anyRejected = true
          // Re-queue failed clears unless a newer sync already re-selected that host.
          this.shownHosts.add(clearTasks[i]!.hostId)
        }
      }
      if (mainPromise && settled[clearTasks.length]?.status === 'rejected') {
        anyRejected = true
      }
      if (seq !== this.seq) return
      this.inFlightKey = null
      if (!anyRejected) {
        this.acknowledgedKey = key
      } else if (this.acknowledgedKey === key) {
        this.acknowledgedKey = null
      }
    })
    return true
  }

  reset(): void {
    this.acknowledgedKey = null
    this.inFlightKey = null
    this.shownHosts.clear()
    this.seq++
  }
}

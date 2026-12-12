// The session titles a device's connection last carried from the agent host, so its activity names
// a session by the title it had at the time rather than by whatever it is called later.

/** Titles kept for one connection; past this many, the least recently told go first. */
const MAX_TITLES = 10_000
/** `sessions.list` requests waiting for their answer; more are not read. */
const MAX_LISTS = 16

type Summary = { id?: unknown; title?: unknown }

export class SessionTitles {
  private readonly titles = new Map<string, string | null>()
  private readonly lists = new Set<number>()

  /** The session's title as last told, null while it has none, undefined when never told. */
  get(sessionId: unknown): string | null | undefined {
    return typeof sessionId === 'string' ? this.titles.get(sessionId) : undefined
  }

  /** A request from the device: list and summary answers are read for their titles. */
  request(id: unknown, method: unknown): void {
    if (
      (method === 'sessions.list' ||
        method === 'sessions.listArchived' ||
        method === 'sessions.summary') &&
      typeof id === 'number' &&
      this.lists.size < MAX_LISTS
    ) {
      this.lists.add(id)
    }
  }

  /** A message from the agent host to the device. */
  received(data: Record<string, unknown>): void {
    const { type } = data
    if (type === 'event') {
      const event = data.event as { type?: unknown; summary?: Summary; sessionId?: unknown } | null
      if (event?.type === 'session.summary') this.keep(event.summary)
      else if (event?.type === 'session.removed' && typeof event.sessionId === 'string') {
        this.titles.delete(event.sessionId)
      }
    } else if ((type === 'response' || type === 'error') && this.lists.delete(data.id as number)) {
      if (type === 'response') {
        if (Array.isArray(data.result)) {
          for (const summary of data.result as Summary[]) this.keep(summary)
        } else if (typeof data.result === 'object' && data.result !== null) {
          const record = data.result as {
            full?: unknown
            changed?: unknown
            removed?: unknown
            items?: unknown
            summary?: Summary
            related?: unknown
          }
          // Handle `sessions.list({ since })` delta responses.
          if (record.full === true) this.titles.clear()
          if (Array.isArray(record.changed)) {
            for (const summary of record.changed as Summary[]) this.keep(summary)
          }
          if (Array.isArray(record.removed)) {
            for (const id of record.removed) {
              if (typeof id === 'string') this.titles.delete(id)
            }
          }
          // Handle `sessions.listArchived` paginated responses.
          if (Array.isArray(record.items)) {
            for (const item of record.items as Array<{ summary?: Summary } | null>) {
              this.keep(item?.summary)
            }
          }
          // Handle `sessions.summary` single/family hydration responses.
          if (record.summary) this.keep(record.summary)
          if (Array.isArray(record.related)) {
            for (const summary of record.related as Summary[]) this.keep(summary)
          }
        }
      }
    }
  }

  private keep(summary: Summary | undefined): void {
    const { id, title } = summary ?? {}
    if (typeof id !== 'string' || (title !== null && typeof title !== 'string')) return
    this.titles.delete(id)
    this.titles.set(id, title)
    if (this.titles.size > MAX_TITLES) this.titles.delete(this.titles.keys().next().value!)
  }
}

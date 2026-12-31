// How often each session was stopped, for what was asked before a stop and would go on after it.

export function sessionKey(hostId: string | null, sessionId: string): string {
  return `${hostId ?? ''}\0${sessionId}`
}

export class SessionStops {
  private readonly counts = new Map<string, number>()

  note(key: string): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1)
  }

  of(hostId: string | null, sessionId: string): number {
    return this.counts.get(sessionKey(hostId, sessionId)) ?? 0
  }
}

// Serializes queued-work drains across Bots so waking multiple Bots never races past the
// host-wide concurrency cap, while coalescing re-entrant drain requests into one follow-up pass.

export function queuedBotIds(
  requests: Iterable<{ botId: string; status: string; waitsFor?: string }>,
  options?: { include?: Iterable<string>; waitsFor?: string },
): Set<string> {
  const botIds = new Set<string>(options?.include ?? [])
  const waitsFor = options?.waitsFor
  for (const request of requests) {
    if (request.status !== 'queued') continue
    if (waitsFor === undefined || request.waitsFor === waitsFor) botIds.add(request.botId)
  }
  return botIds
}

export class BotQueueDrainer {
  private active: Promise<void> | null = null
  private readonly pending = new Set<string>()

  constructor(
    private readonly runPass: (botIds: ReadonlySet<string>) => Promise<void>,
    private readonly onIdle: () => void,
    private readonly isDisposed: () => boolean,
  ) {}

  drain(botIds: Iterable<string>): Promise<void> {
    for (const id of botIds) this.pending.add(id)
    if (this.pending.size === 0 || this.isDisposed()) return Promise.resolve()
    if (this.active) return this.active
    let settled = false
    const pass = (async () => {
      try {
        while (this.pending.size > 0 && !this.isDisposed()) {
          const batch = new Set(this.pending)
          this.pending.clear()
          await this.runPass(batch)
        }
      } finally {
        settled = true
        this.active = null
        this.pending.clear()
      }
      if (!this.isDisposed()) this.onIdle()
    })()
    if (!settled) this.active = pass
    return pass
  }

  clear(): void {
    this.pending.clear()
  }
}

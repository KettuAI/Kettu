// Asks the agent host, before a quit, to tell now of the synced changes it still holds back.

/** The most of a quit's time this takes, so that a host that hangs leaves some for the upload. */
const HAND_OVER_MS = 1_000

export class ChangeHandover {
  private readonly waiting = new Map<number, () => void>()
  private nextId = 1

  /** `post` sends the request, and answers whether the host could take it. */
  constructor(private readonly post: (requestId: number) => boolean) {}

  /** Resolves once the host has told of its changes, or cannot in time. */
  ask(): Promise<void> {
    const id = this.nextId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.answered(id), HAND_OVER_MS)
      this.waiting.set(id, () => {
        clearTimeout(timer)
        resolve()
      })
      if (!this.post(id)) this.answered(id)
    })
  }

  answered(id: number): void {
    const done = this.waiting.get(id)
    this.waiting.delete(id)
    done?.()
  }

  /** The host is gone. */
  end(): void {
    for (const id of [...this.waiting.keys()]) this.answered(id)
  }
}

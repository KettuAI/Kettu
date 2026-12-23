/**
 * Runs what is asked for a key at once, and what is asked again too soon after only when its time
 * comes: of several in between, the last one.
 */
export class Paced {
  private readonly waiting = new Map<string, { timer: NodeJS.Timeout; next: (() => void) | null }>()

  constructor(private readonly everyMs: number) {}

  run(key: string, action: () => void): void {
    const open = this.waiting.get(key)
    if (open) {
      open.next = action
      return
    }
    action()
    this.wait(key)
  }

  forget(key: string): void {
    clearTimeout(this.waiting.get(key)?.timer)
    this.waiting.delete(key)
  }

  dispose(): void {
    for (const key of [...this.waiting.keys()]) this.forget(key)
  }

  private wait(key: string): void {
    const timer = setTimeout(() => {
      const next = this.waiting.get(key)?.next
      this.waiting.delete(key)
      if (!next) return
      next()
      this.wait(key)
    }, this.everyMs)
    timer.unref()
    this.waiting.set(key, { timer, next: null })
  }
}

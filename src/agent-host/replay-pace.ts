// A replay hands a whole history to a session's target. Thousands of entries take long, so it
// goes in slices with a turn of the event loop between them: other sessions, the windows and the
// signal that stops it get their turn, and what the agent sends about the same session meanwhile
// is held until the history is in.

/** How long a slice runs, and how many items it takes at most, before the loop gets a turn. */
const SLICE_MS = 8
const SLICE_ITEMS = 200

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

export interface PaceOptions {
  signal?: AbortSignal | undefined
  /** Throws once the replay has no use left, as after its agent exited. */
  check?: () => void
}

/**
 * Runs `step` for each item in order, one slice of them at a time. After each wait it throws the
 * signal's reason when that aborted, or what `check` throws.
 */
export async function paced<T>(
  items: Iterable<T>,
  step: (item: T) => void | Promise<void>,
  { signal, check }: PaceOptions = {},
): Promise<void> {
  const verify = (): void => {
    signal?.throwIfAborted()
    check?.()
  }
  verify()
  let since = performance.now()
  let taken = 0
  for (const item of items) {
    if (taken >= SLICE_ITEMS || performance.now() - since >= SLICE_MS) {
      await nextTurn()
      verify()
      since = performance.now()
      taken = 0
    }
    taken++
    const pending = step(item)
    if (pending) {
      await pending
      verify()
    }
  }
}

interface Held {
  /** Replays running now; what is held goes out once none does. */
  runs: number
  /** Whether history is going in, so nothing may pass any more. */
  sealed: boolean
  events: (() => void)[]
  draining: boolean
}

/** Holds what an agent sends about a session while its history is replayed. */
export class ReplayGate {
  private readonly held = new Map<string, Held>()

  constructor(private readonly failed: (error: unknown) => void) {}

  /** Runs a replay of session `id`; what `keep` held meanwhile goes out, in order, after it. */
  async run<T>(id: string, replay: () => Promise<T>): Promise<T> {
    let held = this.held.get(id)
    if (!held) {
      held = { runs: 0, sealed: false, events: [], draining: false }
      this.held.set(id, held)
    }
    held.runs++
    try {
      return await replay()
    } finally {
      held.runs--
      if (held.runs === 0) {
        held.sealed = false
        if (held.events.length === 0 && !held.draining) this.held.delete(id)
        else void this.drain(id, held)
      }
    }
  }

  /** From now on everything about the session waits, since its history is going in. */
  seal(id: string): void {
    const held = this.held.get(id)
    if (held) held.sealed = true
  }

  /**
   * Keeps an event for after the replay; false when it may be handled now. One that is not `part`
   * of the conversation passes until the history goes in, unless an event before it waits.
   */
  keep(id: string, event: () => void, part = true): boolean {
    const held = this.held.get(id)
    if (!held || (!part && !held.sealed && held.events.length === 0)) return false
    held.events.push(event)
    return true
  }

  /** Resolves in the event's place among those held; null when nothing holds the session. */
  released(id: string): Promise<void> | null {
    if (!this.held.has(id)) return null
    return new Promise((resolve) => this.keep(id, resolve))
  }

  /** Waits a turn of the loop first, so whoever asked for the replay has taken its end. */
  private async drain(id: string, held: Held): Promise<void> {
    if (held.draining) return
    held.draining = true
    await nextTurn()
    while (held.runs === 0 && held.events.length > 0) {
      try {
        held.events.shift()!()
      } catch (error) {
        this.failed(error)
      }
      // A request that waited goes on before the event after it.
      await Promise.resolve()
    }
    held.draining = false
    if (held.runs === 0) this.held.delete(id)
  }
}

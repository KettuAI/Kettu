// What becomes of typing in a terminal while its connection is away. It is kept for a moment only
// and goes whole or not at all, so no command runs long after its Enter, or without its beginning.

/** How long typing waits for the connection before it is dropped. */
export const INPUT_HOLD_MS = 2_000

/** The most that waits, over all terminals; a single paste is at most 64 Ki characters. */
export const INPUT_HOLD_BYTES = 512 * 1024

/** Typed before the first connection, which it waits for however long that takes. */
export const BEFORE_FIRST_CONNECTION = Infinity

export interface TerminalInput {
  terminalId: string
  bytes: number
}

/** The typing a message to a host carries; null for any other message. */
export function terminalInput(method: unknown, params: unknown): TerminalInput | null {
  if (method !== 'terminals.input') return null
  const { id, data } = (params ?? {}) as { id?: unknown; data?: unknown }
  if (typeof id !== 'string' || typeof data !== 'string') return null
  return { terminalId: id, bytes: data.length * 2 }
}

/** The terminal a flow-control acknowledgement is for; null for any other message. */
export function terminalAck(method: string, params: unknown): string | null {
  if (method !== 'terminals.ack') return null
  const { id } = (params ?? {}) as { id?: unknown }
  return typeof id === 'string' ? id : null
}

interface Waiting<T> {
  since: number
  bytes: number
  items: T[]
}

/**
 * The typing in a queue that waits for its connection. Once any of a terminal's is too old, or too
 * much waits, all of that terminal's is dropped, and so is what is typed there until the next
 * connection: what is left of a line could be another command.
 */
export class HeldInput<T> {
  private readonly waiting = new Map<string, Waiting<T>>()
  private readonly lost = new Set<string>()
  private bytes = 0

  /** `drop` takes an item out of the queue; it never goes. */
  constructor(private readonly drop: (item: T) => void) {}

  /** Typing from `at` waits in the queue, unless it is dropped now. */
  hold(item: T, { terminalId, bytes }: TerminalInput, at: number): void {
    let waiting = this.waiting.get(terminalId)
    if (!waiting) {
      waiting = { since: at, bytes: 0, items: [] }
      this.waiting.set(terminalId, waiting)
    }
    waiting.since = Math.min(waiting.since, at)
    waiting.bytes += bytes
    waiting.items.push(item)
    this.bytes += bytes
    if (this.lost.has(terminalId) || late(waiting) || this.bytes > INPUT_HOLD_BYTES) {
      this.lose(terminalId, waiting)
    }
  }

  /** The connection is back: drops what is too old, and what is left in the queue goes. */
  release(): void {
    for (const [terminalId, waiting] of [...this.waiting]) {
      if (late(waiting)) this.lose(terminalId, waiting)
    }
    this.clear()
  }

  /** The queue was emptied. */
  clear(): void {
    this.waiting.clear()
    this.lost.clear()
    this.bytes = 0
  }

  private lose(terminalId: string, waiting: Waiting<T>): void {
    this.lost.add(terminalId)
    this.waiting.delete(terminalId)
    this.bytes -= waiting.bytes
    for (const item of waiting.items) this.drop(item)
  }
}

const late = ({ since }: { since: number }): boolean => Date.now() - since > INPUT_HOLD_MS

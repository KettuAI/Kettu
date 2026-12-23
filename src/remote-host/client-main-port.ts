// Main's port for a host's session, as the client's link to that host holds it: opened once the
// host welcomes a new session, tried again while it does not open, and closed with the session.
// What the host sends meanwhile waits here. Past a limit it is not dropped silently: main is told
// to read the host's state again, as a device that fell behind is.

import type { PortChannel } from '@shared/port-channel'
import type { Resync } from '@shared/remote/protocol'
import type { LogFn } from '../agent-host/storage'

/** Messages kept for main's port while it is on its way. */
export const MAX_WAITING = 1000

export interface MainPortOptions {
  hostId: string
  /** Asks for a port; null when there is none now. */
  open?(hostId: string): Promise<PortChannel | null>
  /** How long to wait after so many failures in a row. */
  retryDelay(failures: number): number
  /** What main sends on the port. */
  received(data: unknown): void
  log: LogFn
}

export class MainPort {
  private port: PortChannel | null = null
  /** What came for main before its port did. */
  private waiting: unknown[] = []
  private overflowed = false
  private timer: ReturnType<typeof setTimeout> | null = null
  /** Counts the sessions, so a port for one that went is closed when it comes. */
  private session = 0

  constructor(private readonly options: MainPortOptions) {}

  get opened(): boolean {
    return this.port !== null
  }

  /** Opens the port for a new session, trying again until it is there or `close` is called. */
  open(): void {
    this.close()
    void this.attempt(this.session, 1)
  }

  /** The session is gone: its port closes, and what waited for it goes. */
  close(): void {
    this.session++
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.waiting = []
    this.overflowed = false
    const port = this.port
    this.port = null
    port?.close()
  }

  send(message: unknown): void {
    if (this.port) return this.port.send(message)
    if (this.waiting.length >= MAX_WAITING) this.overflow()
    this.waiting.push(message)
  }

  private async attempt(session: number, tries: number): Promise<void> {
    const { hostId, open, log } = this.options
    if (!open) return
    const port = await open(hostId).catch(() => null)
    if (this.session !== session) return port?.close()
    if (!port) {
      if (tries === 1) log('warn', `Main's port for host ${hostId} did not open; trying again`)
      this.timer = setTimeout(() => {
        this.timer = null
        void this.attempt(session, tries + 1)
      }, this.options.retryDelay(tries))
      return
    }
    this.port = port
    port.onMessage((data) => this.options.received(data))
    for (const message of this.waiting.splice(0)) port.send(message)
  }

  /**
   * Too much waits: the session patches go, which a resync makes up for, then the oldest of the
   * rest if that frees too little. One resync stands for everything dropped until the port opens.
   */
  private overflow(): void {
    const resync: Resync = { type: 'resync' }
    let kept = this.waiting.filter((message) => !isPatches(message) && !isResync(message))
    // Room for the resync and the message that did not fit.
    if (kept.length > MAX_WAITING - 2) kept = kept.slice(-MAX_WAITING / 2)
    this.waiting = [...kept, resync]
    if (this.overflowed) return
    this.overflowed = true
    this.options.log(
      'warn',
      `Too much waits for main's port for host ${this.options.hostId}; dropped some and asked for a resync`,
    )
  }
}

function isResync(message: unknown): boolean {
  return (message as Partial<Resync> | null)?.type === 'resync'
}

function isPatches(message: unknown): boolean {
  const { type, event } = (message ?? {}) as { type?: unknown; event?: { type?: unknown } | null }
  return type === 'event' && event?.type === 'session.patches'
}

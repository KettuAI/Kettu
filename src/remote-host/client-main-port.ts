// Main's port for a host's session, as the client's link to that host holds it: opened once the
// host welcomes a new session, tried again while it does not open, and closed with the session.
// What the host sends meanwhile waits here. Past a limit it is not dropped silently: main is told
// to read the host's state again, as a device that fell behind is.

import type { PortChannel } from '@shared/port-channel'
import type { Resync } from '@shared/remote/protocol'
import type { LogFn } from '../agent-host/storage'
import { isPatches } from './main-states'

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
  private opening = false
  private reopenFailures = 0

  constructor(private readonly options: MainPortOptions) {}

  get opened(): boolean {
    return this.port !== null
  }

  /** Opens the port for a new session, trying again until it is there or `close` is called. */
  open(): void {
    this.close()
    void this.attempt(this.session, 1)
  }

  /** Reopens the port at once when a resumed session finds main's port closed or backing off. */
  ensureOpen(): void {
    if (this.port || this.opening) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.reopenFailures = 0
    void this.attempt(this.session, 1)
  }

  /** The session is gone: its port closes, and what waited for it goes. */
  close(): void {
    this.session++
    this.opening = false
    this.reopenFailures = 0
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
    this.opening = true
    const port = await open(hostId).catch(() => null)
    if (this.session !== session) {
      port?.close()
      return
    }
    this.opening = false
    if (!port) {
      if (tries === 1) log('warn', `Main's port for host ${hostId} did not open; trying again`)
      this.scheduleRetry(session, tries)
      return
    }
    this.port = port
    let attaching = true
    port.onClose(() => {
      if (this.session !== session || this.port !== port) return
      this.portClosed(session, attaching)
    })
    port.onMessage((data) => {
      if (this.session !== session || this.port !== port) return
      this.reopenFailures = 0
      this.options.received(data)
    })
    while (this.waiting.length > 0 && this.session === session && this.port === port) {
      const message = this.waiting.shift()!
      port.send(message)
    }
    attaching = false
  }

  private portClosed(session: number, immediate: boolean): void {
    this.port = null
    this.queueResync()
    this.options.log('warn', `Main's port for host ${this.options.hostId} closed; reopening`)
    if (this.opening || this.timer) return
    if (!immediate && this.reopenFailures === 0) {
      this.reopenFailures = 1
      void this.attempt(session, 1)
      return
    }
    const tries = Math.max(1, this.reopenFailures)
    this.reopenFailures = tries + 1
    this.scheduleRetry(session, tries)
  }

  private scheduleRetry(session: number, tries: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.session !== session || this.port || this.opening) return
      void this.attempt(session, tries + 1)
    }, this.options.retryDelay(tries))
  }

  private queueResync(): void {
    if (this.waiting.some(isResync)) return
    if (this.waiting.length >= MAX_WAITING) {
      this.overflow()
      return
    }
    this.waiting.unshift({ type: 'resync' } satisfies Resync)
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

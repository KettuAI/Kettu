// A device's forwards to dev servers on this host: a desktop app's page opens a port an agent of
// the session navigated it to, and each of its TCP connections comes as a two-way byte stream,
// connected here to this host's own loopback. Only the ports the agent host's browser calls name
// are granted, to that session and the device's session with the host, and go with the latter.

import net from 'node:net'
import { isBrowserForward, MAX_COMPANION_FORWARDS, type BrowserForward } from '@shared/browser'
import { portError, t } from '@shared/hosts-text'
import type { PortError } from '@shared/port-rpc'
import { MAX_FORWARDS, type StreamCancel, type StreamEnd } from '@shared/remote/streams'
import type { Transport } from '@shared/remote/transport'
import type { LogFn } from '../agent-host/storage'
import { HIGH_WATER } from './downloads'

/** Bytes a connection may hold for its dev server before the device's stream is given up. */
const MAX_UNWRITTEN = 8 * 1024 * 1024

/** Grants a device session keeps, over all its sessions' pages. */
const MAX_GRANTS = 256

/** Grace period after one side ends a forward while the open direction stays silent and unpaused. */
export const DEFAULT_HALF_CLOSE_TIMEOUT_MS = 60_000

export type Connect = (host: BrowserForward['host'], port: number) => net.Socket

const connectLoopback: Connect = (host, port) =>
  net.connect({ host, port, allowHalfOpen: true, autoSelectFamily: true })

export interface HostForwardsOptions {
  /** A JSON message on the session, in order with its bytes. */
  send(message: StreamEnd | StreamCancel): void
  sendBytes(stream: number, data: Uint8Array): void
  /** The session's outbox, which a connection waits on while it holds more than `highWater`. */
  transport: Pick<Transport, 'buffered' | 'drained'>
  highWater?: number
  max?: number
  halfCloseTimeoutMs?: number
  connect?: Connect
  log: LogFn
}

interface Forwarded {
  socket: net.Socket
  /** This side sent `stream.end`, as its dev server ended its direction. */
  sentEnd: boolean
  /** The device sent `stream.end`. */
  gotEnd: boolean
  /** It went without a word to the device: cancelled by it, or with its connection. */
  quiet: boolean
  /** True while `socket.pause()` waits on the device's transport outbox to drain. */
  readPaused: boolean
  /** True while `socket.write()` returned false waiting on the dev server to drain. */
  writePaused: boolean
  /** Grace timer active only while half-closed and the open direction is not paused. */
  halfCloseTimer: ReturnType<typeof setTimeout> | null
}

function grantKey(sessionId: string, host: string, port: number): string {
  return `${sessionId}\n${host}\n${port}`
}

export class HostForwards {
  private readonly grants = new Set<string>()
  private readonly forwards = new Map<number, Forwarded>()
  private draining = false

  constructor(private readonly options: HostForwardsOptions) {}

  /** A message from the agent host to the device: a call that names a forward grants its port(s). */
  observe(data: unknown): void {
    const { type, event } = (data ?? {}) as { type?: unknown; event?: unknown }
    if (type !== 'event' || typeof event !== 'object' || event === null) return
    const { type: name, call } = event as { type?: unknown; call?: unknown }
    if (name !== 'browser.call' || typeof call !== 'object' || call === null) return
    const { sessionId, forward, forwards } = call as {
      sessionId?: unknown
      forward?: unknown
      forwards?: unknown
    }
    if (typeof sessionId !== 'string' || !isBrowserForward(forward)) return
    this.grant(sessionId, forward)
    if (Array.isArray(forwards)) {
      for (const extra of forwards.slice(0, MAX_COMPANION_FORWARDS)) {
        if (isBrowserForward(extra)) this.grant(sessionId, extra)
      }
    }
  }

  private grant(sessionId: string, forward: BrowserForward): void {
    if (this.grants.size >= MAX_GRANTS) return
    this.grants.add(grantKey(sessionId, forward.host, forward.port))
  }

  has(stream: number): boolean {
    return this.forwards.has(stream)
  }

  /** The device's `forward.open` on `stream`, an id the session already took as the device's. */
  open(stream: number, value: Record<string, unknown>): void {
    const { sessionId, host, port } = value
    const forward = { host, port }
    if (
      typeof sessionId !== 'string' ||
      !isBrowserForward(forward) ||
      !this.grants.has(grantKey(sessionId, forward.host, forward.port))
    ) {
      return this.refuse(stream, portError('forbidden', 'remote.portNotOpened'))
    }
    const max = this.options.max ?? MAX_FORWARDS
    if (this.forwards.size >= max) {
      return this.refuse(stream, portError('busy', 'remote.forwardsBusy', { max }))
    }
    const socket = (this.options.connect ?? connectLoopback)(forward.host, forward.port)
    const forwarded: Forwarded = {
      socket,
      sentEnd: false,
      gotEnd: false,
      quiet: false,
      readPaused: false,
      writePaused: false,
      halfCloseTimer: null,
    }
    this.forwards.set(stream, forwarded)
    socket.on('data', (data: Buffer) => this.toDevice(stream, forwarded, data))
    socket.on('drain', () => {
      if (this.forwards.get(stream) !== forwarded || !forwarded.writePaused) return
      forwarded.writePaused = false
      if (forwarded.sentEnd && !forwarded.gotEnd) this.syncHalfCloseTimer(stream, forwarded)
    })
    socket.on('end', () => {
      if (this.forwards.get(stream) !== forwarded) return
      forwarded.sentEnd = true
      this.options.send({ type: 'stream.end', stream })
      this.syncHalfCloseTimer(stream, forwarded)
    })
    let failure: string | null = null
    socket.on('error', (error: NodeJS.ErrnoException) => {
      failure = error.code ?? error.name
    })
    socket.on('close', () => {
      if (this.forwards.get(stream) !== forwarded) return
      this.clearHalfCloseTimer(forwarded)
      this.forwards.delete(stream)
      if (forwarded.quiet || (forwarded.sentEnd && forwarded.gotEnd)) return
      if (failure) this.options.log('info', `A forward to port ${forward.port} failed: ${failure}`)
      const message =
        failure === 'ECONNREFUSED'
          ? t('remote.nothingListens', { port: forward.port })
          : t('remote.forwardEnded')
      this.options.send({ type: 'stream.cancel', stream, error: { code: 'unavailable', message } })
    })
  }

  /** Bytes from the device; false when `stream` is no forward's. */
  bytes(stream: number, data: Uint8Array): boolean {
    const forwarded = this.forwards.get(stream)
    if (!forwarded) return false
    if (forwarded.gotEnd) return true
    const ok = forwarded.socket.write(data)
    if (forwarded.socket.writableLength > MAX_UNWRITTEN) {
      this.drop(stream, forwarded)
      this.refuse(stream, portError('busy', 'remote.devServerSlow'))
      return true
    }
    if (ok === false) {
      forwarded.writePaused = true
      if (forwarded.sentEnd && !forwarded.gotEnd) this.clearHalfCloseTimer(forwarded)
    } else {
      forwarded.writePaused = false
      if (forwarded.sentEnd && !forwarded.gotEnd && data.byteLength > 0) {
        this.syncHalfCloseTimer(stream, forwarded)
      }
    }
    return true
  }

  /** The device ended its direction; false when `stream` is no forward's. */
  end(stream: number): boolean {
    const forwarded = this.forwards.get(stream)
    if (!forwarded) return false
    if (forwarded.gotEnd) return true
    forwarded.gotEnd = true
    forwarded.socket.end()
    this.syncHalfCloseTimer(stream, forwarded)
    return true
  }

  /** The device gave the connection up; false when `stream` is no forward's. */
  cancel(stream: number): boolean {
    const forwarded = this.forwards.get(stream)
    if (!forwarded) return false
    this.drop(stream, forwarded)
    return true
  }

  /** The device's connection dropped: its bytes on the way are lost, so its connections go. */
  dropConnections(): void {
    for (const [stream, forwarded] of [...this.forwards]) this.drop(stream, forwarded)
  }

  /** The device's session ended: its connections and grants go. */
  close(): void {
    this.dropConnections()
    this.grants.clear()
  }

  private toDevice(stream: number, forwarded: Forwarded, data: Buffer): void {
    if (this.forwards.get(stream) !== forwarded) return
    this.options.sendBytes(stream, new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    if (this.options.transport.buffered() <= (this.options.highWater ?? HIGH_WATER)) {
      if (forwarded.gotEnd && !forwarded.sentEnd && data.length > 0) {
        this.syncHalfCloseTimer(stream, forwarded)
      }
      return
    }
    // Every connection waits until the device has read what the session holds for it.
    for (const entry of this.forwards.values()) {
      entry.readPaused = true
      entry.socket.pause()
      if (entry.gotEnd && !entry.sentEnd) this.clearHalfCloseTimer(entry)
    }
    if (this.draining) return
    this.draining = true
    void this.options.transport.drained().then(() => {
      this.draining = false
      for (const [id, entry] of this.forwards) {
        if (!entry.readPaused) continue
        entry.readPaused = false
        entry.socket.resume()
        if (entry.gotEnd && !entry.sentEnd) this.syncHalfCloseTimer(id, entry)
      }
    })
  }

  private clearHalfCloseTimer(forwarded: Forwarded): void {
    if (!forwarded.halfCloseTimer) return
    clearTimeout(forwarded.halfCloseTimer)
    forwarded.halfCloseTimer = null
  }

  private syncHalfCloseTimer(stream: number, forwarded: Forwarded): void {
    this.clearHalfCloseTimer(forwarded)
    if (this.forwards.get(stream) !== forwarded) return
    if (forwarded.sentEnd === forwarded.gotEnd) return
    if (forwarded.gotEnd && forwarded.readPaused) return
    if (forwarded.sentEnd && forwarded.writePaused) return
    const timeoutMs = this.options.halfCloseTimeoutMs ?? DEFAULT_HALF_CLOSE_TIMEOUT_MS
    if (timeoutMs <= 0) return
    forwarded.halfCloseTimer = setTimeout(() => {
      forwarded.halfCloseTimer = null
      if (this.forwards.get(stream) !== forwarded) return
      if (forwarded.sentEnd === forwarded.gotEnd) return
      this.drop(stream, forwarded)
      this.refuse(stream, portError('timeout', 'remote.forwardEnded'))
    }, timeoutMs)
    forwarded.halfCloseTimer.unref?.()
  }

  private drop(stream: number, forwarded: Forwarded): void {
    this.clearHalfCloseTimer(forwarded)
    forwarded.quiet = true
    this.forwards.delete(stream)
    forwarded.socket.destroy()
  }

  private refuse(stream: number, error: PortError): void {
    this.options.send({ type: 'stream.cancel', stream, error })
  }
}

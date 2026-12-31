// Direct window <-> remote-host MessagePort bridge:
// - Streams high-frequency remote events (session.patches, terminal.data, git/files updates)
//   directly to renderer windows without passing through Electron main.
// - Routes eligible non-intercepted remote RPC requests and responses directly between the
//   requesting window and the peer host connection, notifying main only with lightweight session
//   ownership metadata for `sessions.open` and `sessions.snapshot`.

import type { HostEvent } from '@shared/agent-host'
import {
  isOtherHostMethod,
  MAIN_ONLY_REMOTE_METHODS,
  type FromHosts,
  type HostSessionMessage,
} from '@shared/host-sessions'
import { PatchPacer } from '@shared/patch-pacer'
import type { PortChannel } from '@shared/port-channel'
import type { PortError } from '@shared/port-rpc'
import { DEVICE_ID } from '@shared/remote/device'

/** Main-only events: handled strictly by main and never forwarded to renderer windows. */
const MAIN_ONLY_EVENTS = new Set([
  'attention',
  'browser.call',
  'browser.originDecided',
  'browser.turnEnded',
  'browser.askAnswered',
  'artifacts.runtime',
  'bot.handoffSettled',
])

/** Lightweight metadata events main also consumes (delivered to both main and windows). */
const MAIN_METADATA_EVENTS = new Set([
  'session.summary',
  'session.side',
  'session.removed',
  'reminder.changed',
  'agent.status',
  'agent.removed',
  'agent.options',
  'task.changed',
  'task.removed',
  'artifacts.changed',
  'artifacts.version',
  'projects.changed',
  'bot.changed',
  'bot.removed',
])

/**
 * High positive safe-integer base for direct window request IDs on `LinkRequests`, kept disjoint
 * from Electron main's `HostSessions.nextId` (starting at 1) and `LinkRequests.nextOwn` (< 0).
 */
export const DIRECT_REQUEST_ID_BASE = 2 ** 40

/** Internal remote-host -> main control notification for direct `sessions.open` / `snapshot`. */
export const DIRECT_SESSION_LEARNED_TYPE = 'direct-session-learned'

export type DirectRequestForwarder = (
  hostId: string,
  message: { type: 'request'; id: number; method: string; params: unknown },
) => boolean

export interface DirectWindowEventsOptions {
  /** Forwards a validated direct RPC request to the target peer host connection. */
  forwardRequest?: DirectRequestForwarder
}

interface WindowEntry {
  windowId: number
  port: PortChannel<FromHosts>
  /** Per-host patch pacers so each remote host preserves independent sequence coalescing. */
  pacers: Map<string, PatchPacer>
}

interface PendingDirectRequest {
  entry: WindowEntry
  hostId: string
  clientId: number
  method: string
}

const offline = (): PortError => ({
  code: 'host_offline',
  message: 'The host is not connected',
  log: 'The host is not connected',
})

const isDirectRequestId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id >= DIRECT_REQUEST_ID_BASE

export class DirectWindowEvents {
  private enabled = false
  private readonly windows = new Map<number, WindowEntry>()
  private readonly windowPaces = new Map<number, number>()
  private readonly inFlight = new Map<number, PendingDirectRequest>()
  private nextDirectId = DIRECT_REQUEST_ID_BASE
  private forwardRequest: DirectRequestForwarder | null

  constructor(options: DirectWindowEventsOptions = {}) {
    this.forwardRequest = options.forwardRequest ?? null
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  /** Number of direct RPC requests currently awaiting a response from a remote host. */
  get pendingRequestCount(): number {
    return this.inFlight.size
  }

  setRequestForwarder(forwarder: DirectRequestForwarder | null): void {
    this.forwardRequest = forwarder
  }

  /** Registers a renderer window's direct port; replaces and closes any prior port for `windowId`. */
  connectWindow(windowId: number, port: PortChannel<FromHosts>): void {
    if (!Number.isSafeInteger(windowId) || windowId <= 0) {
      port.close()
      return
    }
    const existing = this.windows.get(windowId)
    if (existing) {
      this.failPendingForEntry(existing)
      this.disposeEntry(existing)
      existing.port.close()
    }
    const entry: WindowEntry = { windowId, port, pacers: new Map() }
    this.windows.set(windowId, entry)
    port.onMessage((data) => this.fromWindow(entry, data))
    port.onClose(() => {
      if (this.windows.get(windowId) !== entry) return
      this.windows.delete(windowId)
      this.failPendingForEntry(entry)
      this.disposeEntry(entry)
    })
  }

  /** Sets a single window's remote patch pace; 0 immediately flushes queued patches for it. */
  setWindowPace(windowId: number, paceMs: number): void {
    if (!Number.isSafeInteger(windowId) || windowId <= 0) return
    const next = Number.isFinite(paceMs) && paceMs > 0 ? Math.round(paceMs) : 0
    if (next === 0) this.windowPaces.delete(windowId)
    else this.windowPaces.set(windowId, next)
    const entry = this.windows.get(windowId)
    if (!entry) return
    for (const pacer of entry.pacers.values()) {
      pacer.setPace(next)
    }
  }

  /** Cleans up pacers and fails all pending direct requests for a disconnected remote host. */
  hostClosed(hostId: string): void {
    for (const entry of this.windows.values()) {
      const pacer = entry.pacers.get(hostId)
      if (!pacer) continue
      pacer.dispose()
      entry.pacers.delete(hostId)
    }
    for (const [directId, pending] of [...this.inFlight]) {
      if (pending.hostId !== hostId) continue
      this.inFlight.delete(directId)
      if (this.windows.get(pending.entry.windowId) === pending.entry) {
        this.replyError(pending.entry, hostId, pending.clientId, offline())
      }
    }
  }

  /** Fails pending direct requests and closes every connected window port on shutdown. */
  closeAll(): void {
    for (const entry of [...this.windows.values()]) {
      this.windows.delete(entry.windowId)
      this.failPendingForEntry(entry)
      this.disposeEntry(entry)
      entry.port.close()
    }
    this.inFlight.clear()
    this.windowPaces.clear()
  }

  /**
   * Routes a message arriving from a remote peer host:
   * - Direct RPC responses (`id >= DIRECT_REQUEST_ID_BASE`) go straight to the asking window,
   *   sending only a lightweight `direct-session-learned` notice to main for open/snapshot.
   * - When direct event mode is disabled, all other messages pass through to `toMain`.
   * - When enabled, high-frequency events go directly to window ports without crossing main.
   */
  dispatch(hostId: string, data: unknown, toMain: (message: unknown) => void): void {
    if (typeof data !== 'object' || data === null) {
      toMain(data)
      return
    }
    const message = data as Record<string, unknown>
    const type = message.type
    // Never let a remote peer inject the internal session-learning control message.
    if (type === DIRECT_SESSION_LEARNED_TYPE) return
    if (type === 'response' || type === 'error') {
      if (isDirectRequestId(message.id)) {
        this.handleDirectResponse(hostId, message.id, message, toMain)
        return
      }
      toMain(data)
      return
    }
    if (!this.enabled) {
      toMain(data)
      return
    }
    if (type === 'resync') {
      toMain(data)
      this.sendMessageToWindows(hostId, data as HostSessionMessage)
      return
    }
    if (type === 'terminals.restarted' && Array.isArray(message.ids)) {
      this.sendMessageToWindows(hostId, data as HostSessionMessage)
      return
    }
    if (type === 'event') {
      const event = message.event as { type?: unknown } | undefined
      const eventType = typeof event?.type === 'string' ? event.type : null
      if (!eventType) {
        toMain(data)
        return
      }
      if (MAIN_ONLY_EVENTS.has(eventType)) {
        toMain(data)
        return
      }
      if (MAIN_METADATA_EVENTS.has(eventType)) {
        toMain(data)
      }
      this.sendEventToWindows(hostId, event as HostEvent, data as HostSessionMessage)
      return
    }
    toMain(data)
  }

  private fromWindow(entry: WindowEntry, data: unknown): void {
    if (this.windows.get(entry.windowId) !== entry) return
    if (typeof data !== 'object' || data === null) return
    const envelope = data as { kind?: unknown; hostId?: unknown; message?: unknown }
    if (envelope.kind !== undefined && envelope.kind !== 'request') return
    const { hostId, message } = envelope
    const { type, id, method, params } = (message ?? {}) as Record<string, unknown>
    if (type !== 'request' || typeof id !== 'number' || !Number.isSafeInteger(id)) {
      return
    }
    if (typeof hostId !== 'string' || !DEVICE_ID.test(hostId)) {
      this.replyError(entry, String(hostId), id, {
        code: 'invalid_params',
        message: 'A request for another host must name it',
      })
      return
    }
    if (!isOtherHostMethod(method) || MAIN_ONLY_REMOTE_METHODS.has(method)) {
      this.replyError(entry, hostId, id, {
        code: 'unknown_method',
        message: `Unknown method "${String(method)}"`,
      })
      return
    }
    if (!this.forwardRequest) {
      this.replyError(entry, hostId, id, offline())
      return
    }
    const directId = this.nextDirectId++
    this.inFlight.set(directId, { entry, hostId, clientId: id, method })
    let forwarded: boolean
    try {
      forwarded = this.forwardRequest(hostId, { type: 'request', id: directId, method, params })
    } catch (error) {
      this.inFlight.delete(directId)
      this.replyError(entry, hostId, id, {
        code: 'invalid_params',
        message: (error as Error).message,
      })
      return
    }
    if (!forwarded && this.inFlight.delete(directId)) {
      this.replyError(entry, hostId, id, offline())
    }
  }

  private handleDirectResponse(
    hostId: string,
    directId: number,
    message: Record<string, unknown>,
    toMain: (message: unknown) => void,
  ): void {
    const pending = this.inFlight.get(directId)
    if (!pending || pending.hostId !== hostId) return
    this.inFlight.delete(directId)
    if (
      message.type === 'response' &&
      (pending.method === 'sessions.open' || pending.method === 'sessions.snapshot')
    ) {
      const sessionId = (message.result as { session?: { id?: unknown } } | null)?.session?.id
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        toMain({ type: DIRECT_SESSION_LEARNED_TYPE, hostId, sessionId })
      }
    }
    if (this.windows.get(pending.entry.windowId) !== pending.entry) return
    const reply = { ...message, id: pending.clientId } as HostSessionMessage
    this.post(pending.entry, { kind: 'message', hostId, message: reply })
  }

  private failPendingForEntry(entry: WindowEntry): void {
    for (const [directId, pending] of [...this.inFlight]) {
      if (pending.entry !== entry) continue
      this.inFlight.delete(directId)
      this.replyError(entry, pending.hostId, pending.clientId, offline())
    }
  }

  private replyError(entry: WindowEntry, hostId: string, id: number, error: PortError): void {
    this.post(entry, {
      kind: 'message',
      hostId,
      message: { type: 'error', id, error },
    })
  }

  private sendMessageToWindows(hostId: string, message: HostSessionMessage): void {
    for (const entry of this.windows.values()) {
      this.post(entry, { kind: 'message', hostId, message })
    }
  }

  private sendEventToWindows(
    hostId: string,
    event: HostEvent,
    rawMessage: HostSessionMessage,
  ): void {
    const isPatchOrRemove = event.type === 'session.patches' || event.type === 'session.removed'
    for (const entry of this.windows.values()) {
      if (isPatchOrRemove) {
        const pace = this.windowPaces.get(entry.windowId) ?? 0
        const existing = entry.pacers.get(hostId)
        if (existing || pace > 0) {
          const pacer = existing ?? this.createPacer(entry, hostId, pace)
          pacer.enqueue(event)
          continue
        }
      }
      this.post(entry, { kind: 'message', hostId, message: rawMessage })
    }
  }

  private createPacer(entry: WindowEntry, hostId: string, paceMs: number): PatchPacer {
    const pacer = new PatchPacer((event) => {
      this.post(entry, { kind: 'message', hostId, message: { type: 'event', event } })
    })
    if (paceMs > 0) pacer.setPace(paceMs)
    entry.pacers.set(hostId, pacer)
    return pacer
  }

  private post(entry: WindowEntry, message: FromHosts): void {
    try {
      entry.port.send(message)
    } catch {
      // Ignore send errors racing with window port teardown; onClose cleans up mappings.
    }
  }

  private disposeEntry(entry: WindowEntry): void {
    for (const pacer of entry.pacers.values()) pacer.dispose()
    entry.pacers.clear()
  }
}

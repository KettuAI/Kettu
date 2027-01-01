// Relays each window's port to the sessions on other hosts: a request goes to the port of the
// host it names under an id of main's own, so windows never share one, and its answer comes back
// to the window that asked; each host's events and resyncs go to every window. A host's browser
// calls are main's to run, and its answers to them main's own requests, and what it says needs
// the user main's to notify about. Main also asks hosts on the same ports, and answers a window's
// media from them on its media scheme.

import { MessageChannelMain, type MessagePortMain, type WebContents } from 'electron'
import type { BotWorkspaceFileContent, DeviceBotWorkspaceFileContent } from '@shared/bots'
import type { DeviceFileContent, FileContent } from '@shared/files'
import {
  isOtherHostMethod,
  REMOTE_HOST_CALL_TIMEOUT_MS,
  type FromHosts,
  type HostSessionMessage,
} from '@shared/host-sessions'
import type { MediaFile, MediaGrant, MediaOpenResult } from '@shared/media'
import type { PortError } from '@shared/port-rpc'
import { DEVICE_ID } from '@shared/remote/device'
import { isHostOnDemandStandby, type HostStatus } from '@shared/remote/hosts'
import { MAX_MEDIA_STREAMS, type MediaReadParams } from '@shared/remote/streams'
import { t } from './i18n'
import { createLogger } from './log'
import { onPageGone } from './page-cleanup'

const log = createLogger('host-sessions')

/** How long a request waits for a host whose first connection is under way. */
export const HOLD_MS = 20_000

/** Fallback ceiling for in-flight RPCs to a connected host (shared with daemon host pool). */
export const CALL_TIMEOUT_MS = REMOTE_HOST_CALL_TIMEOUT_MS

/** Requests held for one host while it connects; more fail at once. */
const MAX_HELD = 500

/**
 * Explicit user-intent and targeted cross-host RPC methods that transparently wake a standby
 * `on_demand` host. Passive reads and mount-time polls (such as `sessions.list`, `sessions.open`,
 * `files.list`, `git.status`, `host.load.watch`, `usage.*`) stay excluded so app startup, layout
 * restoration, and background refreshes never wake a sleeping host unexpectedly.
 */
const ON_DEMAND_WAKE_METHODS: ReadonlySet<string> = new Set([
  'sessions.create',
  'sessions.send',
  'sessions.queue',
  'sessions.steer',
  'sessions.interruptSteer',
  'sessions.fork',
  'sessions.cancel',
  'sessions.goalAction',
  'sessions.retry',
  'sessions.cancelContinue',
  'sessions.planContinue',
  'sessions.resumeInterrupted',
  'sessions.rename',
  'sessions.moveToProject',
  'sessions.archive',
  'sessions.unarchive',
  'sessions.delete',
  'sessions.toolSend',
  'sessions.toolStop',
  'sessions.toolArchive',
  'sessions.toolRename',
  'sessions.toolInspect',
  'sessions.toolHistory',
  'sessions.toolCatalog',
  'sessions.toolSwitchAgent',
  'sessions.toolMarkRead',
  'sessions.toolRespondPermission',
  'sessions.botSend',
  'permissions.respond',
  'terminals.create',
  'terminals.attach',
  'terminals.input',
  'terminals.restart',
  'terminals.signIn',
  'terminals.rename',
  'terminals.takeOver',
  'terminals.handBack',
  'files.read',
  'files.write',
  'files.search',
  'files.mkdir',
  'files.rename',
  'files.delete',
  'media.open',
  'paths.complete',
  'projects.add',
  'bots.create',
  'bots.checkFolder',
  'bots.agentHandoff',
  'bots.agentHandoffFollowUp',
  'bots.moveIn',
  'artifacts.create',
  'artifacts.update',
  'computer.remoteCall',
  'computer.remoteControl',
])

/** Whether an explicit interactive RPC method should wake a standby `on_demand` host. */
export function shouldWakeOnDemandMethod(method: string): boolean {
  return ON_DEMAND_WAKE_METHODS.has(method)
}

/** Coordinates on-demand waking of standby SSH/WSL hosts for both RPC holds and bridge calls. */
export function createOnDemandHostWaker(deps: {
  hosts(): readonly HostStatus[] | null
  sessions: Pick<HostSessions, 'openHosts' | 'waitUntilOpen' | 'wakeFailed'>
  wakeSsh(hostId: string): Promise<{ ok: boolean }>
  wakeWsl(hostId: string): Promise<{ ok: boolean }>
  timeoutMs?: number
}): {
  trigger(hostId: string): boolean
  ensureOnline(hostId: string): Promise<boolean>
} {
  const trigger = (hostId: string): boolean => {
    const host = (deps.hosts() ?? []).find((entry) => entry.id === hostId)
    if (!isHostOnDemandStandby(host)) return false
    const start = host!.wsl ? deps.wakeWsl(hostId) : deps.wakeSsh(hostId)
    void start.then(
      (result) => {
        if (!result.ok) deps.sessions.wakeFailed(hostId)
      },
      () => deps.sessions.wakeFailed(hostId),
    )
    return true
  }
  const ensureOnline = async (hostId: string): Promise<boolean> => {
    if (deps.sessions.openHosts().includes(hostId)) return true
    const host = (deps.hosts() ?? []).find((entry) => entry.id === hostId)
    if (!host) return false
    if (host.connection.state === 'connecting') {
      return deps.sessions.waitUntilOpen(hostId, deps.timeoutMs)
    }
    if (!isHostOnDemandStandby(host)) return false
    const wait = deps.sessions.waitUntilOpen(hostId, deps.timeoutMs)
    if (!trigger(hostId)) {
      deps.sessions.wakeFailed(hostId)
      return false
    }
    return wait
  }
  return { trigger, ensureOnline }
}

/**
 * Per-host concurrency cap on outgoing `media.read` RPCs, kept below `MAX_MEDIA_STREAMS` so
 * multi-window or multi-image bursts queue cleanly instead of hitting remote host `busy` errors.
 */
export const MAX_CONCURRENT_MEDIA_READS = Math.max(1, MAX_MEDIA_STREAMS - 4)

/** The main end of a window's port, or what tests use in its place. */
export interface RelayPort {
  postMessage(message: unknown): void
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown
  on(event: 'close', listener: () => void): unknown
  start(): void
  close(): void
}

interface Window {
  port: RelayPort
  /** Takes the window's end off its page's cleanup: a reloaded page brings a new port. */
  leave?: () => void
}

type Answer = { type: 'response'; result: unknown } | { type: 'error'; error: PortError }

/** Who hears an answer: a window under the id it gave, or main itself. */
interface Asker {
  window: Window | null
  answer(answer: Answer): void
}

interface InFlight {
  hostId: string
  method: string
  asker: Asker
  timer: ReturnType<typeof setTimeout>
}

interface Held {
  asker: Asker
  method: string
  params: unknown
  timer: ReturnType<typeof setTimeout>
}

interface QueuedMediaRead {
  asker: Asker
  params: unknown
  probe: boolean
}

function isMediaProbe(params: unknown): boolean {
  return (
    typeof params === 'object' && params !== null && (params as { length?: unknown }).length === 0
  )
}

/** A file of another host's, as its media URL reads it again from the host. */
export interface HostMediaFile {
  hostId: string
  projectPath: string
  path: string
  /** The session that names it; null for a file of the project, as the Files pane opens one. */
  sessionId: string | null
  /** Optional Bot session id authorizing reads from a Bot-granted directory without thread-mention bypass. */
  grantSessionId?: string | null
}

/** Grants the window a URL for media on another host. */
export interface HostMediaGrants {
  grant(file: HostMediaFile, media: Omit<MediaFile, 'path'>): MediaGrant
}

export interface HostSessionsOptions {
  /** A port pair, which tests replace. */
  channel?: () => { port1: RelayPort; port2: RelayPort }
  holdMs?: number
  /** Custom fallback timeout (ms) for in-flight RPCs; defaults to CALL_TIMEOUT_MS. */
  callTimeoutMs?: number
  /** A host's `browser.call` event, for this computer's page of its session; windows never see it. */
  browserCall?(hostId: string, call: unknown): void
  /** A host's `browser.originDecided` event, for that page too. */
  originDecided?(hostId: string, event: unknown): void
  /** A host's `browser.turnEnded` or `browser.askAnswered` event, for that page too. */
  browserEvent?(hostId: string, event: unknown): void
  /** What a host says needs its owner, for this computer's notifications; windows never see it. */
  attention?(hostId: string, attention: unknown): void
  /** The host's session ended. */
  ended?(hostId: string): void
  /** A session with the host opened, so main's own reads of it may start. */
  opened?(hostId: string): void
  /** Each of a host's events but `attention`, for main's own use; the windows get it as well. */
  event?(hostId: string, event: unknown): void
  /** The host lost what it kept for this computer, so what was read of it is read again. */
  resync?(hostId: string): void
  /**
   * A host's event about its artifacts, for main's copy of them. An `artifacts.runtime` event is
   * main's alone, since only main opens streams there; the windows hear the others too.
   */
  artifactEvent?(hostId: string, event: { type: string }): void
  media?: HostMediaGrants
  /** 启用 remote-host -> 窗口事件直连后，主进程不再将远端事件逐窗口二次转发。 */
  directWindowEvents?: boolean
  /**
   * Triggers a wake for an `on_demand` standby host when an interactive RPC targets it.
   * Returns `true` when wake started (the RPC is held until the host opens or fails).
   */
  wakeOnDemand?(hostId: string): boolean
}

/** Built when needed, so its words follow the interface language. */
const offline = (): PortError => ({
  code: 'host_offline',
  message: t('hostSessions.offline'),
  log: 'The host is not connected',
})

export class HostSessions {
  private readonly hosts = new Map<string, RelayPort>()
  private readonly windows = new Set<Window>()
  private readonly inFlight = new Map<number, InFlight>()
  /** Main's own requests, by id, with their host and method, whose answers go nowhere. */
  private readonly own = new Map<number, { hostId: string; method: string }>()
  /** Remote session ids learned from trusted host responses and events, mapped to their host. */
  private readonly remoteSessions = new Map<string, string>()
  /** Methods an older host refused with `unknown_method` on the current connection. */
  private readonly unsupportedMethods = new Map<string, Set<string>>()
  private readonly held = new Map<string, Held[]>()
  /** In-flight `media.read` request ids per host (kept across window detach until the host replies). */
  private readonly mediaReadsInFlight = new Map<string, Set<number>>()
  /** Queued `media.read` requests waiting for a concurrency slot on a connected host. */
  private readonly mediaReadQueue = new Map<string, QueuedMediaRead[]>()
  /** The hosts whose first try is under way, where requests wait rather than fail. */
  private connecting = new Set<string>()
  /** Hosts currently waking on demand before their status flips to `connecting`. */
  private readonly waking = new Set<string>()
  /** One-shot waiters notified when a host's session port opens or waking fails. */
  private readonly openWaiters = new Map<string, Set<(opened: boolean) => void>>()
  private nextId = 1

  constructor(private readonly options: HostSessionsOptions = {}) {}

  /** Gives the page its port, with an opening for each host whose session is open. */
  connect(webContents: WebContents): void {
    if (webContents.isDestroyed()) return
    const { port1, port2 } = this.channel()
    const window = this.attach(port1)
    webContents.postMessage('host-sessions:port', null, [port2 as MessagePortMain])
    window.leave = onPageGone(webContents, () => this.detach(window))
  }

  /** A window's end: what tests and `connect` share. */
  attach(port: RelayPort): Window {
    const window: Window = { port }
    this.windows.add(window)
    port.on('message', ({ data }) => this.fromWindow(window, data))
    port.on('close', () => this.detach(window))
    port.start()
    for (const hostId of this.hosts.keys()) this.post(window, { kind: 'open', hostId })
    return window
  }

  /** A new session with the host: its port carries the host protocol until it closes. */
  opened(hostId: string, port: RelayPort): void {
    const previous = this.hosts.get(hostId)
    if (previous) this.ended(hostId, previous)
    this.unsupportedMethods.delete(hostId)
    this.waking.delete(hostId)
    this.hosts.set(hostId, port)
    this.resolveOpenWaiters(hostId, true)
    port.on('message', ({ data }) => this.fromHost(hostId, port, data))
    port.start()
    for (const window of this.windows) this.post(window, { kind: 'open', hostId })
    for (const held of this.held.get(hostId)?.splice(0) ?? []) {
      clearTimeout(held.timer)
      this.send(held.asker, hostId, held.method, held.params)
    }
    this.held.delete(hostId)
    this.options.opened?.(hostId)
  }

  /** The hosts whose session is open now. */
  openHosts(): string[] {
    return [...this.hosts.keys()]
  }

  /** The remote host that owns `sessionId`, as learned from trusted host replies, or null. */
  hostOfSession(sessionId: string): string | null {
    return this.remoteSessions.get(sessionId) ?? null
  }

  /** The session ended: its requests fail, and the windows hear of it. */
  closed(hostId: string, port: RelayPort): void {
    if (this.hosts.get(hostId) === port) this.ended(hostId, port)
  }

  /** The hosts as the remote host reports them; held requests fail once their host is not trying. */
  connections(hosts: readonly HostStatus[] | null): void {
    const list = hosts ?? []
    const byId = new Map(list.map((h) => [h.id, h]))
    this.connecting = new Set(
      list.filter((h) => h.connection.state === 'connecting').map((h) => h.id),
    )
    for (const hostId of [...this.waking]) {
      if (this.hosts.has(hostId)) {
        this.waking.delete(hostId)
        continue
      }
      if (this.connecting.has(hostId)) continue
      const current = byId.get(hostId)
      if (!current || !isHostOnDemandStandby(current)) {
        this.waking.delete(hostId)
        this.resolveOpenWaiters(hostId, false)
      }
    }
    for (const hostId of [...this.held.keys()]) {
      if (!this.connecting.has(hostId) && !this.waking.has(hostId)) this.failHeld(hostId)
    }
  }

  /** Resolves once `hostId`'s session port is open, or `false` on wake failure / timeout. */
  waitUntilOpen(hostId: string, timeoutMs = this.options.holdMs ?? HOLD_MS): Promise<boolean> {
    if (this.hosts.has(hostId)) return Promise.resolve(true)
    return new Promise((resolve) => {
      let waiters = this.openWaiters.get(hostId)
      if (!waiters) {
        waiters = new Set()
        this.openWaiters.set(hostId, waiters)
      }
      const finish = (opened: boolean): void => {
        clearTimeout(timer)
        waiters!.delete(finish)
        if (waiters!.size === 0) this.openWaiters.delete(hostId)
        resolve(opened)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref?.()
      waiters.add(finish)
    })
  }

  /** Marks an in-flight on-demand wake attempt as failed so waiters and held calls settle promptly. */
  wakeFailed(hostId: string): void {
    this.waking.delete(hostId)
    if (!this.hosts.has(hostId)) {
      this.resolveOpenWaiters(hostId, false)
      if (!this.connecting.has(hostId)) this.failHeld(hostId)
    }
  }

  private resolveOpenWaiters(hostId: string, opened: boolean): void {
    const waiters = this.openWaiters.get(hostId)
    if (!waiters) return
    this.openWaiters.delete(hostId)
    for (const finish of [...waiters]) finish(opened)
  }

  /**
   * Main's own request to a host whose session is open, as an answer to its browser call; false
   * when it is not. The host's reply is only logged when it is an error.
   */
  request(hostId: string, method: string, params: unknown): boolean {
    const port = this.hosts.get(hostId)
    if (!port) return false
    if (this.unsupportedMethods.get(hostId)?.has(method)) return false
    const mainId = this.nextId++
    try {
      port.postMessage({ type: 'request', id: mainId, method, params })
    } catch (error) {
      log.warn(`A request for a host could not be sent: ${(error as Error).message}`)
      return false
    }
    this.own.set(mainId, { hostId, method })
    return true
  }

  /** Main's own request to a host whose answer it awaits, held as a window's while it connects. */
  call(hostId: string, method: string, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.ask(
        {
          window: null,
          answer: (answer) =>
            answer.type === 'response' ? resolve(answer.result) : reject(answer.error),
        },
        hostId,
        method,
        params,
      )
    })
  }

  /** Kettu quits: every port closes. */
  close(): void {
    for (const [hostId, port] of [...this.hosts]) this.ended(hostId, port)
    for (const [mainId, request] of [...this.inFlight]) {
      clearTimeout(request.timer)
      this.inFlight.delete(mainId)
    }
    this.waking.clear()
    for (const hostId of [...this.openWaiters.keys()]) this.resolveOpenWaiters(hostId, false)
    for (const hostId of [...this.held.keys()]) this.failHeld(hostId)
    for (const window of [...this.windows]) {
      this.detach(window)
      window.port.close()
    }
  }

  private channel(): { port1: RelayPort; port2: RelayPort } {
    return this.options.channel?.() ?? new MessageChannelMain()
  }

  private ended(hostId: string, port: RelayPort): void {
    this.hosts.delete(hostId)
    this.unsupportedMethods.delete(hostId)
    this.mediaReadsInFlight.delete(hostId)
    const queuedMedia = this.mediaReadQueue.get(hostId) ?? []
    this.mediaReadQueue.delete(hostId)
    port.close()
    for (const [mainId, request] of [...this.own]) {
      if (request.hostId === hostId) this.own.delete(mainId)
    }
    this.options.ended?.(hostId)
    const endedError: PortError = {
      code: 'host_restarted',
      message: t('hostSessions.ended'),
      log: 'The connection to the host ended',
    }
    for (const [mainId, request] of [...this.inFlight]) {
      if (request.hostId !== hostId) continue
      clearTimeout(request.timer)
      this.inFlight.delete(mainId)
      request.asker.answer({ type: 'error', error: endedError })
    }
    for (const queued of queuedMedia) {
      queued.asker.answer({ type: 'error', error: endedError })
    }
    for (const window of this.windows) this.post(window, { kind: 'closed', hostId })
  }

  private detach(window: Window): void {
    if (!this.windows.delete(window)) return
    window.leave?.()
    for (const [mainId, request] of [...this.inFlight]) {
      if (request.asker.window === window) {
        clearTimeout(request.timer)
        this.inFlight.delete(mainId)
      }
    }
    for (const [hostId, list] of this.held) {
      const kept = list.filter((held) => {
        if (held.asker.window !== window) return true
        clearTimeout(held.timer)
        return false
      })
      if (kept.length > 0) this.held.set(hostId, kept)
      else this.held.delete(hostId)
    }
    for (const [hostId, list] of this.mediaReadQueue) {
      const kept = list.filter((entry) => entry.asker.window !== window)
      if (kept.length > 0) this.mediaReadQueue.set(hostId, kept)
      else this.mediaReadQueue.delete(hostId)
    }
  }

  private fromWindow(window: Window, data: unknown): void {
    if (typeof data !== 'object' || data === null) return
    const { hostId, message } = data as { hostId?: unknown; message?: unknown }
    const { type, id, method, params } = (message ?? {}) as Record<string, unknown>
    if (type !== 'request' || typeof id !== 'number' || !Number.isSafeInteger(id)) {
      log.warn('Ignored a message for another host that is no request')
      return
    }
    const asker = this.windowAsker(window, String(hostId), id)
    if (typeof hostId !== 'string' || !DEVICE_ID.test(hostId)) {
      return asker.answer({
        type: 'error',
        error: { code: 'invalid_params', message: 'A request for another host must name it' },
      })
    }
    if (!isOtherHostMethod(method)) {
      return asker.answer({
        type: 'error',
        error: { code: 'unknown_method', message: `Unknown method "${String(method)}"` },
      })
    }
    const media = this.options.media
    if (media && method === 'media.open') return this.openMedia(media, asker, hostId, params)
    if (media && method === 'files.read') {
      return this.ask(fileMedia(media, asker, hostId, params), hostId, method, params)
    }
    if (media && method === 'bots.workspaceRead') {
      return this.ask(botWorkspaceMedia(media, asker, hostId), hostId, method, params)
    }
    this.ask(asker, hostId, method, params)
  }

  private windowAsker(window: Window, hostId: string, id: number): Asker {
    return {
      window,
      answer: (answer) => {
        if (!this.windows.has(window)) return
        const message = { ...answer, id } as HostSessionMessage
        this.post(window, { kind: 'message', hostId, message })
      },
    }
  }

  /**
   * A window's `media.open` on another host, which a device may not make: the host is asked to
   * read none of the file, which it authorizes as it would open it, and the window gets a URL
   * main reads the file from.
   */
  private openMedia(media: HostMediaGrants, asker: Asker, hostId: string, params: unknown): void {
    const { projectPath, path, sessionId } = (params ?? {}) as Record<string, unknown>
    const read: MediaReadParams = {
      projectPath: projectPath as string,
      path: path as string,
      ...(typeof sessionId === 'string' ? { sessionId } : {}),
      offset: 0,
      length: 0,
    }
    this.ask(
      {
        window: asker.window,
        answer: (answer) => {
          if (answer.type === 'error') return asker.answer(answer)
          const result = answer.result as { kind?: unknown; media?: Omit<MediaFile, 'path'> }
          const opened: MediaOpenResult =
            result?.kind === 'granted' && result.media
              ? {
                  kind: 'granted',
                  grant: media.grant(
                    {
                      hostId,
                      projectPath: read.projectPath,
                      path: read.path,
                      sessionId: read.sessionId ?? null,
                    },
                    result.media,
                  ),
                }
              : { kind: openFailure(result?.kind) }
          asker.answer({ type: 'response', result: opened })
        },
      },
      hostId,
      'media.read',
      read,
    )
  }

  /** Sends now, wakes and holds for standby on-demand hosts, holds while connecting, or fails. */
  private ask(asker: Asker, hostId: string, method: string, params: unknown): void {
    if (this.hosts.has(hostId)) return this.send(asker, hostId, method, params)
    if (
      !this.connecting.has(hostId) &&
      !this.waking.has(hostId) &&
      shouldWakeOnDemandMethod(method) &&
      this.options.wakeOnDemand?.(hostId)
    ) {
      this.waking.add(hostId)
    }
    const list = this.held.get(hostId) ?? []
    if ((!this.connecting.has(hostId) && !this.waking.has(hostId)) || list.length >= MAX_HELD) {
      return asker.answer({ type: 'error', error: offline() })
    }
    const timer = setTimeout(() => {
      const waiting = this.held.get(hostId)
      const at = waiting?.indexOf(held) ?? -1
      if (at < 0) return
      waiting!.splice(at, 1)
      asker.answer({ type: 'error', error: offline() })
    }, this.options.holdMs ?? HOLD_MS)
    const held: Held = { asker, method, params, timer }
    list.push(held)
    this.held.set(hostId, list)
  }

  private failHeld(hostId: string): void {
    const list = this.held.get(hostId) ?? []
    this.held.delete(hostId)
    for (const held of list) {
      clearTimeout(held.timer)
      held.asker.answer({ type: 'error', error: offline() })
    }
  }

  private enqueueMediaRead(hostId: string, asker: Asker, params: unknown): void {
    let queue = this.mediaReadQueue.get(hostId)
    if (!queue) {
      queue = []
      this.mediaReadQueue.set(hostId, queue)
    }
    const entry: QueuedMediaRead = { asker, params, probe: isMediaProbe(params) }
    if (entry.probe) {
      let at = queue.length
      for (let i = 0; i < queue.length; i++) {
        if (!queue[i]!.probe) {
          at = i
          break
        }
      }
      queue.splice(at, 0, entry)
    } else {
      queue.push(entry)
    }
  }

  private releaseMediaRead(hostId: string, mainId: number): boolean {
    const active = this.mediaReadsInFlight.get(hostId)
    if (!active || !active.delete(mainId)) return false
    if (active.size === 0) this.mediaReadsInFlight.delete(hostId)
    return true
  }

  private drainMediaReads(hostId: string): void {
    while (
      this.hosts.has(hostId) &&
      (this.mediaReadsInFlight.get(hostId)?.size ?? 0) < MAX_CONCURRENT_MEDIA_READS
    ) {
      const queue = this.mediaReadQueue.get(hostId)
      const next = queue?.shift()
      if (!next) {
        this.mediaReadQueue.delete(hostId)
        break
      }
      if (queue && queue.length === 0) this.mediaReadQueue.delete(hostId)
      this.sendNow(next.asker, hostId, 'media.read', next.params)
    }
  }

  private send(asker: Asker, hostId: string, method: string, params: unknown): void {
    if (!this.hosts.has(hostId)) return asker.answer({ type: 'error', error: offline() })
    if (
      method === 'media.read' &&
      (this.mediaReadsInFlight.get(hostId)?.size ?? 0) >= MAX_CONCURRENT_MEDIA_READS
    ) {
      this.enqueueMediaRead(hostId, asker, params)
      return
    }
    this.sendNow(asker, hostId, method, params)
  }

  private sendNow(asker: Asker, hostId: string, method: string, params: unknown): void {
    const port = this.hosts.get(hostId)
    if (!port) return asker.answer({ type: 'error', error: offline() })
    const mainId = this.nextId++
    const timeoutMs = this.options.callTimeoutMs ?? CALL_TIMEOUT_MS
    const timer = setTimeout(() => {
      const pending = this.inFlight.get(mainId)
      if (!pending) return
      this.inFlight.delete(mainId)
      const released = pending.method === 'media.read' && this.releaseMediaRead(hostId, mainId)
      pending.asker.answer({
        type: 'error',
        error: {
          code: 'timeout',
          message: 'The remote host request timed out.',
          log: `Remote host request "${method}" timed out after ${timeoutMs} ms`,
        },
      })
      if (released) this.drainMediaReads(hostId)
    }, timeoutMs)
    timer.unref?.()
    this.inFlight.set(mainId, { hostId, method, asker, timer })
    if (method === 'media.read') {
      let active = this.mediaReadsInFlight.get(hostId)
      if (!active) {
        active = new Set()
        this.mediaReadsInFlight.set(hostId, active)
      }
      active.add(mainId)
    }
    try {
      port.postMessage({ type: 'request', id: mainId, method, params })
    } catch (error) {
      clearTimeout(timer)
      const removed = this.inFlight.delete(mainId)
      const released = method === 'media.read' && this.releaseMediaRead(hostId, mainId)
      if (removed) {
        asker.answer({
          type: 'error',
          error: { code: 'invalid_params', message: (error as Error).message },
        })
      }
      if (released) this.drainMediaReads(hostId)
    }
  }

  private fromHost(hostId: string, port: RelayPort, data: unknown): void {
    if (this.hosts.get(hostId) !== port || typeof data !== 'object' || data === null) return
    const message = data as Record<string, unknown>
    if (message.type === 'direct-session-learned') {
      const sessionId = message.sessionId
      const reportedHost = message.hostId
      if (
        typeof sessionId === 'string' &&
        sessionId.length > 0 &&
        (reportedHost === undefined || reportedHost === hostId)
      ) {
        this.remoteSessions.set(sessionId, hostId)
      }
      return
    }
    if (message.type === 'response' || message.type === 'error') {
      const own = typeof message.id === 'number' ? this.own.get(message.id) : undefined
      if (own?.hostId === hostId) {
        this.own.delete(message.id as number)
        if (message.type === 'error') {
          const error = message.error as { code?: unknown; message?: unknown } | undefined
          if (error?.code === 'unknown_method') {
            let unsupported = this.unsupportedMethods.get(hostId)
            if (!unsupported) {
              unsupported = new Set()
              this.unsupportedMethods.set(hostId, unsupported)
            }
            unsupported.add(own.method)
            return
          }
          log.warn(`Host ${hostId} refused ${own.method}: ${String(error?.message)}`)
        }
        return
      }
      const releasedMediaRead =
        typeof message.id === 'number' ? this.releaseMediaRead(hostId, message.id) : false
      const request = typeof message.id === 'number' ? this.inFlight.get(message.id) : undefined
      if (!request || request.hostId !== hostId) {
        if (releasedMediaRead) this.drainMediaReads(hostId)
        return
      }
      clearTimeout(request.timer)
      this.inFlight.delete(message.id as number)
      if (message.type === 'response') {
        this.learnSessionsFromResponse(hostId, request.method, message.result)
      }
      request.asker.answer(
        message.type === 'response'
          ? { type: 'response', result: message.result }
          : { type: 'error', error: message.error as PortError },
      )
      if (releasedMediaRead) this.drainMediaReads(hostId)
      return
    }
    const passed =
      message.type === 'event' ||
      message.type === 'resync' ||
      (message.type === 'terminals.restarted' && Array.isArray(message.ids))
    if (!passed) return
    const event = message.event as
      { type?: unknown; call?: unknown; attention?: unknown } | undefined
    if (message.type === 'event' && typeof event === 'object' && event !== null) {
      this.learnSessionsFromEvent(hostId, event as Record<string, unknown>)
    }
    if (message.type === 'event' && event?.type === 'attention') {
      this.options.attention?.(hostId, event.attention)
      return
    }
    if (message.type === 'resync') this.options.resync?.(hostId)
    if (message.type === 'event' && typeof event === 'object' && event !== null) {
      this.options.event?.(hostId, event)
    }
    if (message.type === 'event' && event?.type === 'browser.call') {
      this.options.browserCall?.(hostId, event.call)
      return
    }
    if (message.type === 'event' && event?.type === 'browser.originDecided') {
      this.options.originDecided?.(hostId, event)
      return
    }
    if (
      message.type === 'event' &&
      (event?.type === 'browser.turnEnded' || event?.type === 'browser.askAnswered')
    ) {
      this.options.browserEvent?.(hostId, event)
      return
    }
    if (
      message.type === 'event' &&
      typeof event?.type === 'string' &&
      event.type.startsWith('artifacts.')
    ) {
      this.options.artifactEvent?.(hostId, event as { type: string })
      if (event.type === 'artifacts.runtime') return
    }
    if (this.options.directWindowEvents) return
    for (const window of this.windows) {
      this.post(window, { kind: 'message', hostId, message: message as HostSessionMessage })
    }
  }

  private post(window: Window, message: FromHosts): void {
    try {
      window.port.postMessage(message)
    } catch (error) {
      log.warn(`A message for a window could not be sent: ${(error as Error).message}`)
    }
  }

  private learnSessionsFromResponse(hostId: string, method: string, result: unknown): void {
    if (method === 'sessions.list') {
      const items = Array.isArray(result)
        ? result
        : Array.isArray((result as { changed?: unknown } | null)?.changed)
          ? (result as { changed: unknown[] }).changed
          : []
      for (const item of items) {
        const id = (item as { id?: unknown } | null)?.id
        if (typeof id === 'string' && id.length > 0) this.remoteSessions.set(id, hostId)
      }
      const removed = (result as { removed?: unknown } | null)?.removed
      if (Array.isArray(removed)) {
        for (const id of removed) {
          if (typeof id === 'string' && this.remoteSessions.get(id) === hostId) {
            this.remoteSessions.delete(id)
          }
        }
      }
      return
    }
    if (method === 'sessions.sides') {
      const sides = (result as { sides?: unknown } | null)?.sides
      for (const side of Array.isArray(sides) ? sides : []) {
        const id = (side as { id?: unknown } | null)?.id
        if (typeof id === 'string' && id.length > 0) this.remoteSessions.set(id, hostId)
      }
      return
    }
    if (method === 'sessions.listArchived') {
      const items = (result as { items?: unknown } | null)?.items
      if (Array.isArray(items)) {
        for (const item of items) {
          const id = (item as { summary?: { id?: unknown } } | null)?.summary?.id
          if (typeof id === 'string' && id.length > 0) this.remoteSessions.set(id, hostId)
        }
      }
      return
    }
    if (method === 'sessions.summary') {
      const record = result as { summary?: { id?: unknown } | null; related?: unknown } | null
      const id = record?.summary?.id
      if (typeof id === 'string' && id.length > 0) this.remoteSessions.set(id, hostId)
      if (Array.isArray(record?.related)) {
        for (const item of record.related) {
          const relId = (item as { id?: unknown } | null)?.id
          if (typeof relId === 'string' && relId.length > 0) this.remoteSessions.set(relId, hostId)
        }
      }
      return
    }
    if (method === 'sessions.search') {
      const hits = (result as { hits?: unknown } | null)?.hits
      if (Array.isArray(hits)) {
        for (const hit of hits) {
          const id = (hit as { sessionId?: unknown } | null)?.sessionId
          if (typeof id === 'string' && id.length > 0) this.remoteSessions.set(id, hostId)
        }
      }
      return
    }
    if (
      method === 'sessions.create' ||
      method === 'sessions.fork' ||
      method === 'sessions.sideOpen' ||
      method === 'sessions.sideApart' ||
      method === 'sessions.import' ||
      method === 'sessions.prepare'
    ) {
      const id = (result as { id?: unknown } | null)?.id
      if (typeof id === 'string' && id.length > 0) this.remoteSessions.set(id, hostId)
      return
    }
    if (method === 'sessions.importBatch') {
      const results = (result as { results?: unknown } | null)?.results
      if (Array.isArray(results)) {
        for (const item of results) {
          const id = (item as { session?: { id?: unknown } } | null)?.session?.id
          if (typeof id === 'string' && id.length > 0) this.remoteSessions.set(id, hostId)
        }
      }
      return
    }
    if (method === 'sessions.open' || method === 'sessions.snapshot') {
      const id = (result as { session?: { id?: unknown } } | null)?.session?.id
      if (typeof id === 'string' && id.length > 0) this.remoteSessions.set(id, hostId)
    }
  }

  private learnSessionsFromEvent(hostId: string, event: Record<string, unknown>): void {
    if (event.type === 'session.summary' || event.type === 'session.side') {
      const id = (event.summary as { id?: unknown } | undefined)?.id
      if (typeof id === 'string' && id.length > 0) this.remoteSessions.set(id, hostId)
    } else if (event.type === 'session.patches') {
      const sessionId = (event.batch as { sessionId?: unknown } | undefined)?.sessionId
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        this.remoteSessions.set(sessionId, hostId)
      }
    } else if (event.type === 'session.removed') {
      const sessionId = event.sessionId
      if (typeof sessionId === 'string' && this.remoteSessions.get(sessionId) === hostId) {
        this.remoteSessions.delete(sessionId)
      }
    }
  }
}

function openFailure(kind: unknown): Exclude<MediaOpenResult['kind'], 'granted'> {
  return kind === 'forbidden' || kind === 'not_media' ? kind : 'not_found'
}

/** A window's `files.read`, whose media the host describes and main grants a URL for. */
function fileMedia(media: HostMediaGrants, asker: Asker, hostId: string, params: unknown): Asker {
  const fields = params as { projectPath?: unknown; sessionId?: unknown } | null
  const projectPath = fields?.projectPath
  const grantSessionId =
    typeof fields?.sessionId === 'string' && fields.sessionId.length > 0 ? fields.sessionId : null
  return {
    window: asker.window,
    answer: (answer) => {
      const content = answer.type === 'response' ? (answer.result as DeviceFileContent) : null
      if (content?.kind !== 'media' || typeof projectPath !== 'string') return asker.answer(answer)
      const file: HostMediaFile = {
        hostId,
        projectPath,
        path: content.path,
        sessionId: null,
        ...(grantSessionId ? { grantSessionId } : {}),
      }
      const result: FileContent = {
        kind: 'media',
        path: content.path,
        grant: media.grant(file, content.media),
      }
      asker.answer({ type: 'response', result })
    },
  }
}

/** A window's `bots.workspaceRead`, whose media the host describes and main grants a URL for. */
function botWorkspaceMedia(media: HostMediaGrants, asker: Asker, hostId: string): Asker {
  return {
    window: asker.window,
    answer: (answer) => {
      if (
        answer.type !== 'response' ||
        typeof answer.result !== 'object' ||
        answer.result === null
      ) {
        return asker.answer(answer)
      }
      const content = answer.result as DeviceBotWorkspaceFileContent
      if (
        !content.mediaFile ||
        typeof content.workspacePath !== 'string' ||
        content.workspacePath === ''
      ) {
        return asker.answer(answer)
      }
      const { mediaFile, ...rest } = content
      const file: HostMediaFile = {
        hostId,
        projectPath: content.workspacePath,
        path: content.path,
        sessionId: null,
      }
      const result: BotWorkspaceFileContent = {
        ...rest,
        media: media.grant(file, mediaFile),
      }
      asker.answer({ type: 'response', result })
    },
  }
}

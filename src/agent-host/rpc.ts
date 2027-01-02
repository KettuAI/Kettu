// The clients' ports, windows' and paired devices': the request/response/event envelope,
// validation and dispatch.

import {
  HOST_METHODS,
  type DeviceResult,
  type HostEvent,
  type HostMethod,
  type HostParams,
  type HostResult,
  type SessionViewer,
} from '@shared/agent-host'
import {
  downgradeEntriesDiffs,
  downgradeEntryDiffs,
  downgradePatchBatchDiffs,
} from '@shared/diff-hunks'
import { hostRequestLimit } from '@shared/host-request-limits'
import { PatchPacer } from '@shared/patch-pacer'
import type { PortChannel } from '@shared/port-channel'
import { isWorkCause, type WorkCause } from '@shared/perf'
import type { FromPort, PortError } from '@shared/port-rpc'
import { withOperation, writeLog } from '@shared/log/process-log'
import { isReadMethod, logDeviceAnswer, logRequest } from '@shared/log/requests'
import { forbiddenToDevices } from '@shared/remote/allow-list'
import type { PortDevice } from '@shared/remote/device'
import { findPlaces, isBinary } from '@shared/remote/places'
import { REMOVED_PLUGIN_METHODS } from '@shared/removed-methods'
import type { DigestedThreadEntry, ThreadEntry } from '@shared/thread'
import { HostError, isHostError } from './errors'
import { t } from './i18n'
import { recordHostPacerFlush, recordHostRpcTiming, rpcOpRing } from './perf'
import { eventWithoutPluginAgents, resultWithoutPluginAgents } from './plugin-runtime/older-clients'
import { because } from './spawn-counts'

export interface RequestContext {
  portId: string
  /** The paired device the port serves, or null for a window's. */
  device: PortDevice | null
}

/** A method's handler, which answers a paired device's port with its `DeviceResult`. */
export type Handlers = {
  [M in HostMethod]: (
    params: HostParams<M>,
    ctx: RequestContext,
  ) => Promise<HostResult<M> | DeviceResult<M>> | HostResult<M> | DeviceResult<M>
}

export type Validators = { [M in HostMethod]: (params: unknown) => HostParams<M> }

export interface PortHubDeps {
  handlers: Handlers
  validators: Validators
  /** A port closed: its watches and retains go with it. */
  closed(portId: string): void
  /** Sees every event broadcast, whether or not a port is open. */
  broadcasted?(event: HostEvent): void
  /** A request of this method was answered, whatever the answer. */
  onRequestEnd?(method: string): void
  /** A request is about to run, and what it was made for. */
  requested?(method: HostMethod, cause: WorkCause): void
  /** Whether nobody can see the window or the device of a port, told as it opens and changes. */
  hidden?(portId: string, hidden: boolean): void
  log(level: 'info' | 'warn' | 'error', message: string): void
}

const METHODS: ReadonlySet<string> = new Set(HOST_METHODS)
const REMOVED: ReadonlySet<string> = new Set(REMOVED_PLUGIN_METHODS)

/**
 * Requests one paired device may have running at once, those in `LIVE_METHODS` apart; the rest wait
 * in the order they came. Long operations, which have no time limit, such as installs and git's
 * network work, take no place.
 */
export const DEVICE_RUNNING = 8

/** Requests of each group, live or other, a paired device may have waiting; past it, 'busy'. */
export const DEVICE_WAITING = 256

/** Places for the requests in `LIVE_METHODS`, apart from `DEVICE_RUNNING`'s. */
export const DEVICE_LIVE_RUNNING = 8

/** Places for interactive session opens/turns, apart from both `normal` and `live`. */
export const DEVICE_INTERACTIVE_RUNNING = 8

/**
 * The requests that follow a session or settle what it waits for, with places of their own so a
 * session page that opens, or an answer, never waits behind reads that take seconds. Only quick
 * host-side calls are listed: none runs git, reaches the network or installs anything.
 */
const LIVE_METHODS: ReadonlySet<string> = new Set<HostMethod>([
  'sessions.watch',
  'sessions.unwatch',
  'sessions.show',
  'sessions.snapshot',
  'sessions.page',
  'sessions.pageWindow',
  'sessions.entry',
  'sessions.requests',
  'sessions.list',
  'sessions.summary',
  'sessions.outline',
  'bots.show',
  'host.load.watch',
  'host.load.unwatch',
  'sessions.cancel',
  'sessions.goalAction',
  'sessions.cancelContinue',
  'sessions.planContinue',
  'sessions.cancelRestart',
  'permissions.respond',
  'sessions.toolRespondPermission',
  'settings.answerChange',
  'routines.answerChange',
  'market.answerMcpChange',
  'market.answerExtensionChange',
  'bots.answerChange',
  'sessions.answerBotTargetAccess',
  'sessions.answerBotSshAccess',
  'sessions.answerReport',
  'sessions.answerMemory',
  'sessions.answerProjectMcp',
  'sessions.answerProjectHooks',
  'sessions.allowProjectConfig',
  'sessions.trustGeminiFolder',
  'control.answerAsk',
  'browser.answerOrigin',
  'artifacts.edits',
  'browser.tabs',
  'browser.reportTabs',
  'browser.bind',
  'devices.answerAccess',
  'surfaces.answerAccess',
  'computer.answerApp',
  'computer.declineSetup',
  'fileAccess.decline',
  'fileAccess.dismissFallback',
  'sessions.dismissNotice',
  'workflows.suggestions',
  'genui.saveState',
  'genui.submit',
  'genui.dismiss',
  'genui.promote',
  'cards.saveArtifact',
  'decisions.answer',
  'decisions.undo',
  'agentInbox.answer',
  'agentInbox.markRead',
  'agentInbox.markAllRead',
  'agentInbox.later',
  'agentInbox.reopen',
  'agentInbox.archive',
  'agentInbox.archiveReports',
  'agentInbox.mute',
  'agentInbox.removeSender',
  'agentInbox.restoreSender',
  'reminders.set',
  'reminders.cancel',
  'reminders.complete',
  'reminders.undo',
  'sessions.answerSshAccess',
  'sessions.answerSshExec',
  'sessions.answerSshRollout',
  'ssh.revokeLease',
  'ssh.stopForward',
  'ssh.cancelDraftProbe',
  'git.cancelGraph',
  'ssh.claimSignIn',
  'ssh.answerSignIn',
])

/**
 * User-initiated session open and turn-sending calls that may wake an agent process. They run on
 * their own bounded lane so background directory/git scans never stall opening or messaging a
 * session, while slow agent startup never blocks `LIVE_METHODS` cancellations or approvals.
 */
const INTERACTIVE_METHODS: ReadonlySet<string> = new Set<HostMethod>([
  // The composer waits for this check before submitting an Antigravity turn.
  'agents.checkSharedAccount',
  'sessions.open',
  'sessions.prompt',
  'sessions.send',
  'sessions.steer',
  'sessions.queue',
  'sessions.sendNow',
])

/** What a request was made for, as its window says; devices and older windows do not say. */
function causeOf(given: unknown, method: string): WorkCause {
  if (isWorkCause(given)) return given
  return INTERACTIVE_METHODS.has(method) ? 'user' : 'other'
}

/** Reads that tell the host something of the port, which each request must reach. */
const UNSHARED_READS = new Set(['watch', 'unwatch', 'waiting'])

/** Params past this length are not compared, and such a read always runs. */
const MAX_SHARED_KEY = 64 * 1024

type Outcome = { ok: true; result: unknown } | { ok: false; error: unknown }

const PORT_CLOSED = new HostError('unavailable', 'The port closed')

/** The places requests of one kind may run in, and those waiting for one, in order. */
interface Lane {
  limit: number
  running: number
  waiting: (() => void)[]
}

/** A paired device's requests: those running and waiting in each lane, and the reads they share. */
interface DeviceLoad {
  /** The port closed: what still waits is not run. */
  closed: boolean
  normal: Lane
  live: Lane
  interactive: Lane
  /** Reads in flight by method and params, whose answer every identical request gets. */
  shared: Map<string, Promise<Outcome>>
}

/**
 * The key under which identical reads of a port share one answer; null for an action, a read that
 * changes what the port follows, and params with bytes or too long to compare.
 */
function sharedKey(method: string, params: unknown): string | null {
  if (!isReadMethod(method) || UNSHARED_READS.has(method.slice(method.lastIndexOf('.') + 1))) {
    return null
  }
  let bytes = false
  const json = JSON.stringify(params ?? null, (_, value: unknown) => {
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) bytes = true
    return value
  })
  if (bytes || json.length > MAX_SHARED_KEY) return null
  return `${method}\0${json}`
}

const BLOB = /^[0-9a-f]{64}$/

/**
 * The value with each image it names by hash in the thread store as one that cannot show, for a
 * device that did not send `IMAGE_REFS_FEATURE` and decodes an image only with its bytes; the
 * same value when it names none.
 */
function withoutImageRefs<T>(value: T): T {
  if (Array.isArray(value)) {
    let out: unknown[] | null = null
    value.forEach((item: unknown, index) => {
      const next = withoutImageRefs(item)
      if (next !== item) (out ??= [...value])[index] = next
    })
    return (out ?? value) as T
  }
  if (typeof value !== 'object' || value === null) return value
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value
  const record = value as Record<string, unknown>
  if (
    record.kind === 'image' &&
    typeof record.blob === 'string' &&
    BLOB.test(record.blob) &&
    typeof record.data !== 'string'
  ) {
    return { kind: 'unsupported', label: String(record.mimeType) } as T
  }
  let out: Record<string, unknown> | null = null
  for (const key of Object.keys(record)) {
    const item = record[key]
    const next = withoutImageRefs(item)
    if (next !== item) (out ??= { ...record })[key] = next
  }
  return (out ?? value) as T
}

/** RPC methods whose results contain `entries: (ThreadEntry | DigestedThreadEntry)[]`. */
const ENTRY_LIST_METHODS: ReadonlySet<string> = new Set([
  'sessions.open',
  'sessions.snapshot',
  'sessions.page',
  'sessions.pageWindow',
  'sessions.requests',
])

/**
 * Expands structured diff hunks into plain `{ type: 'diff', path, oldText, newText }` items for
 * devices that did not negotiate `STRUCTURED_DIFF_FEATURE`. Returns `result` unchanged when no
 * structured diffs are present.
 */
function downgradeResponseDiffs(method: string, result: unknown): unknown {
  if (typeof result !== 'object' || result === null) return result
  if (method === 'sessions.entry') {
    const entry = result as ThreadEntry
    if (entry.kind !== 'tool') return result
    return downgradeEntryDiffs(entry)
  }
  if (!ENTRY_LIST_METHODS.has(method)) return result
  const page = result as { entries?: unknown }
  if (!Array.isArray(page.entries)) return result
  const next = downgradeEntriesDiffs(page.entries as (ThreadEntry | DigestedThreadEntry)[])
  return next === page.entries ? result : { ...page, entries: next }
}

function downgradeEventDiffs(event: HostEvent): HostEvent {
  if (event.type !== 'session.patches') return event
  const next = downgradePatchBatchDiffs(event.batch)
  return next === event.batch ? event : { type: 'session.patches', batch: next }
}

interface OutboundEventCache {
  bytesOnly?: HostEvent
  legacyDiffs?: HostEvent
  bytesAndLegacyDiffs?: HostEvent
}

function adaptOutboundEvent(
  event: HostEvent,
  readsRefs: boolean,
  readsDiffs: boolean,
  cache: OutboundEventCache,
): HostEvent {
  if (readsRefs && readsDiffs) return event
  if (!readsRefs && readsDiffs) return (cache.bytesOnly ??= withoutImageRefs(event))
  if (readsRefs && !readsDiffs) return (cache.legacyDiffs ??= downgradeEventDiffs(event))
  return (cache.bytesAndLegacyDiffs ??= withoutImageRefs(
    (cache.legacyDiffs ??= downgradeEventDiffs(event)),
  ))
}

/** A response's size as a device receives it: its JSON in UTF-8, binary values as their bytes. */
function responseBytes(response: FromPort<HostEvent>): number {
  if (findPlaces({ response }, 'response', isBinary).length === 0) {
    return Buffer.byteLength(JSON.stringify(response))
  }
  let binary = 0
  // The holder's own value, since a Buffer's toJSON runs before the replacer sees it.
  const json = JSON.stringify(response, function (this: Record<string, unknown>, key, value) {
    const own = this[key]
    if (!isBinary(own)) return value as unknown
    binary += own.byteLength
    return null
  })
  return Buffer.byteLength(json) + binary
}

function toPortError(error: unknown): PortError {
  if (isHostError(error)) return error.toPortError()
  return { code: 'internal', message: (error as Error)?.message ?? String(error) }
}

/** 需要先冲刷对应会话积压补丁再返回 RPC 响应的方法，保持补丁先于快照/分页到达的顺序。 */
const FLUSH_BEFORE_REPLY_METHODS = new Set([
  'sessions.open',
  'sessions.snapshot',
  'sessions.older',
  'sessions.page',
  'sessions.pageWindow',
  'sessions.entry',
  'sessions.requests',
])

export class PortHub {
  private readonly ports = new Map<string, PortChannel<FromPort<HostEvent>>>()
  /** The ports that serve a paired device, which may do less than a window. */
  private readonly devices = new Map<string, PortDevice>()
  /** 本地桌面窗口端口对应的 windowId，用于按窗口独立控制隐藏态推流节拍。 */
  private readonly windowIds = new Map<string, number>()
  /** 各窗口当前的补丁节拍毫秒数，供重连或晚建连的端口直接继承。 */
  private readonly windowPaces = new Map<number, number>()
  /** 本地桌面窗口端口各自的补丁节流合批器。 */
  private readonly pacers = new Map<string, PatchPacer>()
  /** What each device's port has running and waiting. */
  private readonly loads = new Map<string, DeviceLoad>()
  /** The ports that take only some events, by port: the menu bar panel's takes its few. */
  private readonly takes = new Map<string, ReadonlySet<string>>()
  private counter = 0
  private activeRequests = 0

  constructor(private readonly deps: PortHubDeps) {}

  get activeRequestCount(): number {
    return this.activeRequests
  }

  /**
   * Serves a window's port, or a paired device's when `device` names it; with `events`, the port
   * takes only those events.
   */
  add(
    channel: PortChannel<FromPort<HostEvent>>,
    device: PortDevice | null = null,
    events: readonly string[] | null = null,
    windowId: number | null = null,
  ): string {
    const portId = `port-${++this.counter}`
    this.ports.set(portId, channel)
    if (events) this.takes.set(portId, new Set(events))
    if (device) {
      this.devices.set(portId, device)
      this.loads.set(portId, {
        closed: false,
        normal: { limit: DEVICE_RUNNING, running: 0, waiting: [] },
        live: { limit: DEVICE_LIVE_RUNNING, running: 0, waiting: [] },
        interactive: { limit: DEVICE_INTERACTIVE_RUNNING, running: 0, waiting: [] },
        shared: new Map(),
      })
      this.deps.hidden?.(portId, false)
    } else if (typeof windowId === 'number' && Number.isSafeInteger(windowId) && windowId > 0) {
      this.windowIds.set(portId, windowId)
      const pacer = new PatchPacer(
        (event) => {
          this.ports.get(portId)?.send({ type: 'event', event })
        },
        {
          onEmit: ({ rawPatches, coalescedPatches, bytes }) =>
            recordHostPacerFlush(rawPatches, coalescedPatches, bytes),
        },
      )
      const pace = this.windowPaces.get(windowId) ?? 0
      if (pace > 0) pacer.setPace(pace)
      this.pacers.set(portId, pacer)
      // The menu bar panel's port, which takes only some events, stays open while nobody sees it.
      if (!events) this.deps.hidden?.(portId, pace > 0)
    }
    channel.onMessage((data) => void this.receive(portId, channel, data))
    channel.onClose(() => {
      if (!this.ports.delete(portId)) return
      this.devices.delete(portId)
      this.windowIds.delete(portId)
      this.pacers.get(portId)?.dispose()
      this.pacers.delete(portId)
      this.takes.delete(portId)
      this.forgetLoad(portId)
      this.deps.closed(portId)
    })
    return portId
  }

  /** 设置指定桌面窗口的补丁推流节拍；为 0 时立即同步冲刷该窗口积压的合并补丁。 */
  setWindowPace(windowId: number, paceMs: number): void {
    if (!Number.isSafeInteger(windowId) || windowId <= 0) return
    const next = Number.isFinite(paceMs) && paceMs > 0 ? Math.round(paceMs) : 0
    if (next === 0) this.windowPaces.delete(windowId)
    else this.windowPaces.set(windowId, next)
    for (const [portId, wid] of this.windowIds) {
      if (wid !== windowId) continue
      this.pacers.get(portId)?.setPace(next)
      this.deps.hidden?.(portId, next > 0)
    }
  }

  has(portId: string): boolean {
    return this.ports.has(portId)
  }

  /** The paired device an open port serves; null for a window's and for a closed port. */
  deviceOf(portId: string): PortDevice | null {
    return this.devices.get(portId) ?? null
  }

  /** Whether at least one full local desktop window port (non-device, non-panel) is connected. */
  hasLocalWindowPort(): boolean {
    for (const portId of this.ports.keys()) {
      if (!this.devices.has(portId) && !this.takes.has(portId)) return true
    }
    return false
  }

  /** All open full client ports (desktop windows and paired devices; excludes panel-only ports). */
  interactivePorts(): string[] {
    const out: string[] = []
    for (const portId of this.ports.keys()) {
      if (!this.takes.has(portId)) out.push(portId)
    }
    return out
  }

  /** Whether `portId` is an open full client port eligible to answer confirmation cards. */
  isInteractivePort(portId: string): boolean {
    return this.ports.has(portId) && !this.takes.has(portId)
  }

  /**
   * Whether `portId` is a window of the app or a paired device, where a request is the user's own:
   * not the menu bar panel, main's port, or a program that reached the host's socket unnamed.
   */
  isUserPort(portId: string): boolean {
    return (
      this.isInteractivePort(portId) && (this.devices.has(portId) || this.windowIds.has(portId))
    )
  }

  /** The latest open port of `deviceId` that runs browser calls, or null when it has none. */
  browserPort(deviceId: string): string | null {
    let found: string | null = null
    for (const [portId, device] of this.devices) {
      if (device.id === deviceId && device.browser) found = portId
    }
    return found
  }

  broadcast(event: HostEvent): void {
    this.deps.broadcasted?.(event)
    this.send(this.ports.keys(), event)
  }

  send(portIds: Iterable<string>, event: HostEvent): void {
    const cache: OutboundEventCache = {}
    for (const portId of portIds) {
      if (!this.takesEvent(portId, event)) continue
      const adapted = adaptOutboundEvent(
        event,
        this.readsImageRefs(portId),
        this.readsStructuredDiffs(portId),
        cache,
      )
      const sent = this.takesPluginAgents(portId) ? adapted : eventWithoutPluginAgents(adapted)
      if (!sent) continue
      const pacer = this.pacers.get(portId)
      if (pacer) pacer.enqueue(sent)
      else this.ports.get(portId)?.send({ type: 'event', event: sent })
    }
  }

  private takesEvent(portId: string, event: HostEvent): boolean {
    return this.takes.get(portId)?.has(event.type) ?? true
  }

  private forgetLoad(portId: string): void {
    const load = this.loads.get(portId)
    if (!load) return
    this.loads.delete(portId)
    load.closed = true
  }

  /** A window's port, or a device's that reads stored images by hash. */
  private readsImageRefs(portId: string): boolean {
    const device = this.devices.get(portId)
    return !device || device.imageRefs === true
  }

  /** A window's port, or a device's that negotiated `STRUCTURED_DIFF_FEATURE`. */
  private readsStructuredDiffs(portId: string): boolean {
    const device = this.devices.get(portId)
    return !device || device.structuredDiff === true
  }

  /** A window's port, or a device's that negotiated `PLUGIN_AGENTS_FEATURE`. */
  private takesPluginAgents(portId: string): boolean {
    const device = this.devices.get(portId)
    return !device || device.pluginAgents === true
  }

  /**
   * Who the ports `showing` are, as `to` is told: the host's windows as one, each device once, by
   * name, leaving out the computer or device `to` serves.
   */
  viewers(showing: readonly string[], to: string): SessionViewer[] {
    const own = this.devices.get(to)?.id ?? null
    let host = false
    const devices = new Map<string, PortDevice>()
    for (const portId of showing) {
      const device = this.devices.get(portId)
      if (!device) host ||= own !== null
      else if (device.id !== own) devices.set(device.id, device)
    }
    const named = [...devices.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    )
    return [
      ...(host ? [{ kind: 'host' as const }] : []),
      ...named.map(({ id, name, kind }) => ({
        kind: 'device' as const,
        id,
        name,
        ...(kind ? { deviceKind: kind } : {}),
      })),
    ]
  }

  closeAll(): void {
    for (const [portId, channel] of [...this.ports]) {
      this.ports.delete(portId)
      this.devices.delete(portId)
      this.windowIds.delete(portId)
      this.pacers.get(portId)?.dispose()
      this.pacers.delete(portId)
      this.takes.delete(portId)
      this.forgetLoad(portId)
      channel.close()
      this.deps.closed(portId)
    }
    this.windowPaces.clear()
  }

  private async receive(
    portId: string,
    channel: PortChannel<FromPort<HostEvent>>,
    data: unknown,
  ): Promise<void> {
    const message = data as Partial<
      Record<'type' | 'id' | 'method' | 'params' | 'cause' | 'ms', unknown>
    >
    // A device asks for a pace while it is in the background, and for none in the foreground.
    if (message?.type === 'pace' && this.devices.has(portId)) {
      this.deps.hidden?.(portId, typeof message.ms === 'number' && message.ms > 0)
      return
    }
    if (typeof message !== 'object' || message === null || message.type !== 'request') {
      this.deps.log('warn', `Port ${portId} sent a message that is not a request`)
      return
    }
    const id = message.id
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) {
      this.deps.log('warn', `Port ${portId} sent a request without a numeric id`)
      return
    }
    const arrived = performance.now()
    const reply = (response: FromPort<HostEvent>): FromPort<HostEvent> | null => {
      // The page may have gone while the request ran.
      if (!this.ports.has(portId)) return null
      // 读取会话状态类响应发出前，先冲刷对应会话积压的节流补丁，确保客户端看到的 seq 顺序不被打破。
      if (
        response.type === 'response' &&
        typeof method === 'string' &&
        FLUSH_BEFORE_REPLY_METHODS.has(method)
      ) {
        const pacer = this.pacers.get(portId)
        if (pacer?.hasPending) {
          const sid =
            typeof (message.params as { sessionId?: unknown } | null)?.sessionId === 'string'
              ? (message.params as { sessionId: string }).sessionId
              : null
          if (sid) pacer.flushSession(sid)
          else pacer.flushAll()
        }
      }
      let sent = response
      if (response.type === 'response') {
        let next = response.result
        if (!this.readsStructuredDiffs(portId) && typeof method === 'string') {
          next = downgradeResponseDiffs(method, next)
        }
        if (!this.readsImageRefs(portId)) {
          next = withoutImageRefs(next)
        }
        if (!this.takesPluginAgents(portId) && typeof method === 'string') {
          next = resultWithoutPluginAgents(method, next)
        }
        if (next !== response.result) sent = { ...response, result: next }
      }
      channel.send(sent)
      return sent
    }
    const method = message.method
    // Clients from before still ask for these: they learn why instead of taking it for an empty list.
    if (typeof method === 'string' && REMOVED.has(method)) {
      reply({
        type: 'error',
        id,
        error: { code: 'unavailable', message: t('marketPlugins.removed') },
      })
      return
    }
    if (typeof method !== 'string' || !METHODS.has(method)) {
      reply({
        type: 'error',
        id,
        error: { code: 'unknown_method', message: `Unknown method "${String(method)}"` },
      })
      return
    }
    const device = this.devices.get(portId)
    if (device && forbiddenToDevices(method, message.params)) {
      this.deps.log('warn', `Device ${device.id} asked for ${method}, which devices may not call`)
      reply({
        type: 'error',
        id,
        error: { code: 'forbidden', message: `A paired device may not call "${method}"` },
      })
      return
    }
    const op = `${portId}.${id}`
    const ctx = { portId, device: device ?? null }
    const clientLabel = device ? device.id : 'window'
    const ringToken = rpcOpRing.start(method, clientLabel, op, arrived)
    let finishedRing = false
    const finishRing = (errorCode?: string): void => {
      if (finishedRing) return
      finishedRing = true
      rpcOpRing.finish(ringToken, performance.now(), errorCode)
    }
    this.activeRequests++
    try {
      let ran = arrived
      const run = (): Promise<Outcome> => {
        ran = performance.now()
        const cause = causeOf(message.cause, method)
        this.deps.requested?.(method as HostMethod, cause)
        return because(cause, () =>
          withOperation(op, () => this.dispatch(method as HostMethod, message.params, ctx)),
        ).then(
          (result): Outcome => ({ ok: true, result }),
          (error: unknown): Outcome => ({ ok: false, error }),
        )
      }
      const load = this.loads.get(portId)
      const { outcome, shared } =
        load && device
          ? this.throttled(load, device.id, method, message.params, run)
          : { outcome: run(), shared: false }
      const answer = (response: FromPort<HostEvent>): void => {
        const sent = reply(response)
        const done = performance.now()
        const errorCode = sent && sent.type === 'error' ? sent.error.code : undefined
        finishRing(errorCode)
        if (!sent) return
        const totalMs = done - arrived
        const queueMs = Math.max(0, ran - arrived)
        const bytes = device ? responseBytes(sent) : 0
        withOperation(op, () => {
          recordHostRpcTiming({
            method,
            client: clientLabel,
            totalMs,
            queueMs,
            bytes,
            ...(errorCode ? { error: errorCode } : {}),
          })
          if (device) {
            logDeviceAnswer(method, {
              device: device.id,
              ms: Math.round(totalMs),
              waitedMs: Math.round(queueMs),
              bytes,
              shared,
              ...(errorCode ? { error: errorCode } : {}),
            })
          }
        })
      }
      const settled = await outcome
      if (settled === 'busy') {
        answer({
          type: 'error',
          id,
          error: { code: 'busy', message: t('hostError.tooManyRequests') },
        })
        return
      }
      if (settled.ok) {
        answer({ type: 'response', id, result: settled.result })
        return
      }
      const { error } = settled
      const portError = toPortError(error)
      // The request whose answer it shared logged the failure.
      if (shared) {
        answer({ type: 'error', id, error: portError })
        return
      }
      if (portError.code === 'internal') {
        this.deps.log('error', `${method} failed: ${(error as Error)?.stack ?? String(error)}`)
      } else if (!isReadMethod(method)) {
        withOperation(op, () => writeLog('info', 'request', `${method} failed: ${portError.code}`))
      }
      answer({ type: 'error', id, error: portError })
    } finally {
      finishRing()
      this.activeRequests--
      this.deps.onRequestEnd?.(method)
    }
  }

  /**
   * Runs a device's request within its bound, or shares the answer of the identical read already
   * in flight, which the request log counts as a repeat; 'busy' when too many wait.
   */
  private throttled(
    load: DeviceLoad,
    deviceId: string,
    method: string,
    params: unknown,
    run: () => Promise<Outcome>,
  ): { outcome: Promise<Outcome | 'busy'>; shared: boolean } {
    const key = sharedKey(method, params)
    const inFlight = key === null ? undefined : load.shared.get(key)
    if (inFlight) {
      logRequest(method, params, deviceId)
      return { outcome: inFlight, shared: true }
    }
    if (hostRequestLimit(method) === null) return { outcome: run(), shared: false }
    const lane = LIVE_METHODS.has(method)
      ? load.live
      : INTERACTIVE_METHODS.has(method)
        ? load.interactive
        : load.normal
    if (lane.running >= lane.limit && lane.waiting.length >= DEVICE_WAITING) {
      return { outcome: Promise.resolve('busy'), shared: false }
    }
    const outcome = this.slot(lane).then(async (): Promise<Outcome> => {
      try {
        return load.closed ? { ok: false, error: PORT_CLOSED } : await run()
      } finally {
        if (key !== null) load.shared.delete(key)
        lane.running--
        lane.waiting.shift()?.()
      }
    })
    if (key !== null) load.shared.set(key, outcome)
    return { outcome, shared: false }
  }

  /** Resolves once the lane has a free place, which the request then holds. */
  private slot(lane: Lane): Promise<void> {
    if (lane.running < lane.limit) {
      lane.running++
      return Promise.resolve()
    }
    return new Promise((resolve) =>
      lane.waiting.push(() => {
        lane.running++
        resolve()
      }),
    )
  }

  private async dispatch<M extends HostMethod>(
    method: M,
    raw: unknown,
    ctx: RequestContext,
  ): Promise<HostResult<M> | DeviceResult<M>> {
    let params: HostParams<M>
    try {
      params = this.deps.validators[method](raw)
    } catch (error) {
      if (isHostError(error)) throw error
      throw new HostError('invalid_params', (error as Error).message)
    }
    logRequest(method, params, ctx.device?.id ?? null)
    return this.deps.handlers[method](params, ctx)
  }
}

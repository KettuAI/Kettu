// Main's bridge to the notch island's helper: it starts and restarts the helper, follows the hosts
// through the island's own calls, sends the view and its changes, and turns what the helper sends
// back into answers and opens after checking each against what it sent. Nothing the helper sends
// reaches a host unchecked, and no method beyond the island's list is ever called.

import { hostname } from 'node:os'
import { ALREADY_ANSWERED, type HostEvent } from '@shared/agent-host'
import {
  attentionBackgroundTasks,
  attentionReminder,
  attentionTarget,
  attentionText,
} from '@shared/attention'
import type { HostAttention } from '@shared/remote/host-admin'
import type { IslandState } from '@shared/island'
import { shownPercent, type LimitView } from '@shared/plan-limits'
import { limitReaders } from '@shared/session-groups'
import {
  DEFAULT_ISLAND_DISPLAY,
  sameIslandDisplay,
  type IslandDisplay,
  type IslandStyle,
  type ReduceMotion,
} from '@shared/settings'
import { harnessOf, type AgentId } from '@shared/thread'
import type { PlacedEntry } from '@shared/plugin-placed'
import type { PluginSlotKey } from '@shared/plugin-slot-key'
import type { UpdateStatus } from '@shared/updates'
import { islandT, t } from '../i18n'
import {
  errorLog,
  errorText,
  HostFeed,
  isIslandHostMethod,
  type HostRequest,
  type IslandHostMethod,
} from './host-feed'
import {
  DISPLAY_FEATURE,
  ISLAND_PROTOCOL,
  islandLine,
  LineReader,
  parseIslandLineResult,
  WHOLE_TEXT_FEATURE,
  type AnswerResult,
  type ColorMode,
  type IslandHost,
  type IslandMark,
  type IslandToMain,
  type IslandView,
  type MainToIsland,
  type PopKind,
} from './protocol'
import type { NoticeAction } from './notices'
import { PlacedLines } from './placed-lines'
import {
  buildIslandSnapshot,
  buildOfflineSnapshot,
  type IslandSnapshot,
  type IslandSnapshotWriter,
  type SnapshotHostInput,
} from './snapshot'
import {
  buildView,
  collapsedViewChanged,
  diffView,
  mayStillAnswer,
  nextCollapsedStuckSyncAt,
  type BuiltView,
  type HostState,
} from './view'
import { limitPhrase } from './windows'

/** Changes this close together go as one message. */
export const COALESCE_MS = 50
/** A helper that crashes this often within `CRASH_WINDOW_MS` is not started again. */
const MAX_CRASHES = 3
const CRASH_WINDOW_MS = 60_000
const RESTART_DELAY_MS = 1_000
/** How long the helper gets to answer the hello, and to leave after `quit`. */
const READY_WAIT_MS = 10_000
const QUIT_WAIT_MS = 1_000
/** Lines in a row main cannot take before it counts the helper as broken. */
const MAX_BAD_LINES = 5
/** How often expanding the island may have the agents read their plan limits again. */
const LIMITS_EVERY_MS = 60_000
/** A tool call with no result for this long shows as stuck. */
export const STUCK_AFTER_MS = 5 * 60_000
/** Margin before `STUCK_AFTER_MS` at which a collapsed view flushes a deferred `toolSince`. */
export const STUCK_SYNC_MARGIN_MS = 2_000
/** What the helper may leave unread on its input before it counts as hung. */
const MAX_UNREAD_BYTES = 8 * 1024 * 1024
/** Answers that may wait for their hosts at once. */
const MAX_ANSWERS = 16
/** The latest pops whose click main still knows what to do with. */
const MAX_POP_ACTIONS = 16

/** The helper as a running process, which tests replace. */
export interface HelperProcess {
  write(line: string): void
  /** Bytes written and not yet read by the helper. */
  unread(): number
  onStdout(listener: (chunk: Uint8Array) => void): void
  onStderr(listener: (text: string) => void): void
  onExit(listener: (code: number | null, signal: string | null) => void): void
  kill(): void
}

/** A host's connection for the island: its requests, until it closes. */
export interface IslandConnection {
  request: HostRequest
  close(): void
}

export interface IslandLog {
  debug?(message: string): void
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface IslandBridgeDeps {
  /** The switch in Settings › Notifications (macOS notch-island helper). */
  enabled(): boolean
  /**
   * Whether the cross-platform sanitized JSON snapshot (`state/island-snapshot.json`) is enabled.
   * Defaults to `true` whenever `snapshot` is provided so Windows and Linux export snapshots
   * without enabling or spawning the macOS helper.
   */
  snapshotEnabled?: () => boolean
  snapshotTitles?: () => boolean
  /** Whether a kind's notification switch is on, which governs the island's pops too. */
  allowed(kind: HostAttention['kind'] | 'update'): boolean
  windowFocused(): boolean
  colorMode(): ColorMode
  /** Reduced-motion preference (`system` / `always`); defaults to `'system'` when omitted. */
  reduceMotion?: () => ReduceMotion
  /** Cutout presentation preference (`auto` / `notch` / `pill`); defaults to `'auto'` when omitted. */
  style?: () => IslandStyle
  /** Target display preference (`follow` / `cursor` / `fixed`); defaults to `{ mode: 'follow' }`. */
  display?: () => IslandDisplay
  version: string
  locale(): string
  strings(): Record<string, string>
  /** Starts the helper; null when this build has none. */
  spawn(): Promise<HelperProcess | null>
  /**
   * A connection to this computer's agent host, or null while it is not running; `onClose` hears
   * it end, as when the host restarts.
   */
  connectLocal(onEvent: (event: HostEvent) => void, onClose: () => void): IslandConnection | null
  /** Asks another host's agent host through main's relay to it, for the island's methods alone. */
  callRemote(hostId: string, method: IslandHostMethod, params: unknown): Promise<unknown>
  /** The other hosts whose session is open now. */
  openRemotes(): string[]
  /** Brings the window forward at a session or a task, at New session, or as it is for null. */
  open(target: IslandTarget | null): void
  /** Kettu's update now, for its notice. */
  updateStatus(): UpdateStatus | null
  /** Plan limit percentage display mode; defaults to `'used'` when omitted. */
  limitView?: () => LimitView
  /** The lines of plugins the user put on the island; none when omitted. */
  pluginLines?: () => PluginSlotKey[]
  /** A notice was clicked: restart into the update, or open the page it is about. */
  noticeAction(action: NoticeAction): void
  status(state: IslandState): void
  log: IslandLog
  now?: () => number
  /** Display name of this computer for snapshot export; defaults to OS hostname. */
  localHostName?: () => string
  /** Platform identifier of this computer (e.g. `process.platform`). */
  localPlatform?: string
  /** Optional throttled atomic writer for the sanitized read-only multi-host JSON snapshot. */
  snapshot?: IslandSnapshotWriter | null
}

export type IslandTarget =
  | { kind: 'session'; hostKey: string; sessionId: string; entryId?: string }
  | { kind: 'overview-request'; hostKey: string; sessionId: string; entryId: string }
  | { kind: 'task'; hostKey: string; taskId: string }
  | { kind: 'new-session' }

type Phase = 'off' | 'starting' | 'handshake' | 'running' | 'failed'

interface Host {
  key: string
  /** Null for this computer; another host's name, and whether its session is closed. */
  host: IslandHost | null
  feed: HostFeed
  request: HostRequest
}

const LOCAL = 'local'

const EMPTY_VIEW: IslandView = {
  rows: [],
  requests: [],
  notices: [],
  summary: { running: 0, waiting: 0, failed: 0, today: 0 },
}

const EMPTY_BUILT: BuiltView = {
  view: EMPTY_VIEW,
  rows: new Map(),
  requests: new Map(),
  owners: new Map(),
  notices: new Map(),
}

/** What a click on a pop with no row does. */
type PopAction = { kind: 'notice'; action: NoticeAction } | { kind: 'open'; target: IslandTarget }

const LIMIT_POP: Record<'near' | 'reached' | 'reset', PopKind> = {
  near: 'limit-near',
  reached: 'limit-reached',
  reset: 'limit-reset',
}

/** Routine high-frequency helper status lines (e.g. `view 157: ...`) logged at `debug`. */
const ROUTINE_HELPER_STDERR = /^(?:view|change)\s+\d+:/i
/** Helper stderr lines indicating crashes or errors that stay visible at `error`. */
const ERROR_HELPER_STDERR =
  /\b(?:fatal|panic|exception|abort(?:ed)?|crash(?:ed)?|segfault|error)\b/i
/** Helper stderr lines indicating warnings or failures that stay visible at `warn`. */
const WARN_HELPER_STDERR = /\b(?:warn(?:ing)?|failed|could not|unable to|dropped|invalid)\b/i

/** Routes a non-empty helper stderr line to the appropriate log level. */
export function logHelperStderrLine(log: IslandLog, line: string): void {
  const trimmed = line.trim()
  if (!trimmed) return
  if (ROUTINE_HELPER_STDERR.test(trimmed)) {
    log.debug?.(`helper: ${trimmed}`)
    return
  }
  if (ERROR_HELPER_STDERR.test(trimmed)) {
    log.error(`helper: ${trimmed}`)
    return
  }
  if (WARN_HELPER_STDERR.test(trimmed)) {
    log.warn(`helper: ${trimmed}`)
    return
  }
  log.info(`helper: ${trimmed}`)
}

export class IslandBridge {
  private phase: Phase = 'off'
  private failure: Extract<IslandState, { state: 'failed' }>['reason'] | null = null
  private helper: HelperProcess | null = null
  /** Set while main ends the helper on purpose, so its exit is no crash. */
  private stopping: HelperProcess | null = null
  /** 等待当前受控停止流程结束的回调队列（用于卸载前确保进程退出）。 */
  private stopWaiters: (() => void)[] = []
  private windowShown = false
  private crashes: number[] = []
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private readyTimer: ReturnType<typeof setTimeout> | null = null
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private stuckSyncTimer: ReturnType<typeof setTimeout> | null = null
  private stuckSyncAt: number | null = null
  private badLines = 0
  private seq = 0
  /** What the helper was last sent, which its answers and opens are checked against. */
  private sent: BuiltView = EMPTY_BUILT
  /** Whether the helper running now draws whole texts, as it said in its `ready`. */
  private wholeText = false
  /** Whether the helper panel is currently expanded; collapsed mode skips expanded-only diffs. */
  private expanded = false
  /** True when expanded-only changes were deferred while collapsed and must flush on open or pop. */
  private dirtyWhileCollapsed = false
  private readonly answering = new Set<string>()
  private readonly popActions = new Map<string, PopAction>()
  private popSeq = 0
  private limitsReadAt = -Infinity
  private readonly hosts = new Map<string, Host>()
  private local: IslandConnection | null = null
  private lines: PlacedEntry[] = []
  private readonly placed = new PlacedLines({
    request: (method, params) =>
      this.local?.request(method, params) ?? Promise.reject(new Error('Not connected')),
    changed: (entries) => {
      this.lines = entries
      this.changed()
    },
    warn: (error) => this.deps.log.warn(`Could not read a plugin's line: ${errorLog(error)}`),
  })
  private locale: string
  private colorMode: ColorMode
  private reduceMotion: ReduceMotion
  private helloAppearance: { colorMode: ColorMode; reduceMotion: ReduceMotion } | null = null
  private helloStyle: IslandStyle | null = null
  private helloDisplay: IslandDisplay | null = null
  private style: IslandStyle
  private display: IslandDisplay
  private supportsDisplay = false
  private lastWindowDisplayId: number | null = null
  private limitView: LimitView
  private quitting = false
  private snapshotWritten = false
  private snapshotTitles: boolean
  private readonly snapshot: IslandSnapshotWriter | null
  private readonly localPlatform: string
  /** The other hosts this computer knows, by id, with their names and platforms. */
  private known = new Map<string, { name: string; platform: string }>()

  constructor(private readonly deps: IslandBridgeDeps) {
    this.locale = deps.locale()
    this.colorMode = deps.colorMode()
    this.reduceMotion = deps.reduceMotion?.() ?? 'system'
    this.style = deps.style?.() ?? 'auto'
    this.display = deps.display?.() ?? DEFAULT_ISLAND_DISPLAY
    this.limitView = deps.limitView?.() ?? 'used'
    this.snapshot = deps.snapshot ?? null
    this.snapshotTitles = deps.snapshotTitles?.() ?? false
    this.localPlatform = deps.localPlatform ?? process.platform
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /**
   * The island runs, so the notifications of the kinds it shows stay quiet: they come back only
   * once it is turned off or stopped after repeated crashes.
   */
  showing(): boolean {
    return this.phase === 'running'
  }

  /**
   * Whether it shows this in place of a notification while it runs: all but a workflow task's,
   * and a reminder, whose notification can put it off.
   */
  shows(message: HostAttention): boolean {
    return (
      this.showing() &&
      !('taskId' in message) &&
      !attentionReminder(message) &&
      !(message.kind === 'turn-ended' && Boolean(message.inboxItemId))
    )
  }

  state(): IslandState {
    switch (this.phase) {
      case 'starting':
      case 'handshake':
        return { state: 'starting' }
      case 'running':
        return { state: 'running' }
      case 'failed':
        return { state: 'failed', reason: this.failure ?? 'crashed' }
      default:
        return { state: 'off' }
    }
  }

  /** The first window showed: the island starts now, so it never slows the launch. */
  firstWindowShown(): void {
    this.windowShown = true
    this.apply()
    if (this.snapshotActive()) {
      this.ensureHostsConnected()
      this.publishSnapshot()
    }
  }

  /** The settings changed: the switch, the language, the limit view, the style, or the color mode. */
  settingsChanged(): void {
    this.apply()
    this.followLines(true)
    const locale = this.deps.locale()
    const limitView = this.deps.limitView?.() ?? 'used'
    const limitViewChanged = limitView !== this.limitView
    this.limitView = limitView
    const style = this.deps.style?.() ?? 'auto'
    if (style !== this.style) {
      this.style = style
      if (this.phase === 'running') this.send({ type: 'style', style })
    }
    const display = this.deps.display?.() ?? DEFAULT_ISLAND_DISPLAY
    if (!sameIslandDisplay(display, this.display)) {
      this.display = display
      if (this.phase === 'running' && this.supportsDisplay) this.send({ type: 'display', display })
    }
    if (locale !== this.locale) {
      this.locale = locale
      if (this.phase === 'running') {
        this.send({ type: 'strings', locale, strings: this.deps.strings() })
        this.sendView()
      }
    } else if (limitViewChanged) {
      this.changed()
    }
    this.appearanceChanged()
    const titles = this.deps.snapshotTitles?.() ?? false
    const titlesChanged = titles !== this.snapshotTitles
    this.snapshotTitles = titles
    if (this.windowShown && this.snapshotActive()) {
      this.ensureHostsConnected()
      this.publishSnapshot()
      if (titlesChanged) void this.snapshot?.flush()
    } else if (!this.snapshotActive()) {
      this.snapshot?.cancel()
      if ((this.phase === 'off' || this.phase === 'failed') && !this.trackingHosts()) {
        this.disconnect()
      }
    }
  }

  appearanceChanged(): void {
    const colorMode = this.deps.colorMode()
    const reduceMotion = this.deps.reduceMotion?.() ?? 'system'
    if (colorMode === this.colorMode && reduceMotion === this.reduceMotion) return
    this.colorMode = colorMode
    this.reduceMotion = reduceMotion
    if (this.phase === 'running') this.send({ type: 'appearance', colorMode, reduceMotion })
  }

  /** Notifies the helper when Kettu's focused main window moves onto another display. */
  windowDisplayChanged(displayId: number): void {
    if (!Number.isSafeInteger(displayId) || displayId <= 0) return
    this.lastWindowDisplayId = displayId
    if (this.phase !== 'running' || !this.supportsDisplay) return
    this.send({ type: 'windowDisplay', displayId })
  }

  /** Settings' Try again after the island stopped. */
  retry(): void {
    if (this.phase !== 'failed') return
    this.crashes = []
    this.failure = null
    this.setPhase('off')
    this.apply()
  }

  /** This computer's agent host is ready, at launch or after a restart. */
  localHostReady(): void {
    if (this.quitting || this.local) return
    if (
      !this.trackingHosts() &&
      !(this.deps.enabled() && this.phase !== 'off' && this.phase !== 'failed')
    ) {
      return
    }
    this.connectLocal()
  }

  /** The other hosts this computer knows; one no longer listed leaves the island. */
  remoteHosts(hosts: readonly { id: string; name: string; platform?: string }[]): void {
    this.known = new Map(
      hosts.map((host) => [host.id, { name: host.name, platform: host.platform ?? 'unknown' }]),
    )
    if (!this.trackingHosts()) return
    this.syncRemoteHosts()
    this.changed()
  }

  /** A session with another host opened: it is read whole. */
  remoteOpened(hostId: string): void {
    const host = this.hosts.get(hostId)
    if (!host?.host) return
    host.host = { ...host.host, offline: false }
    this.loadRemote(host)
  }

  /** The session with another host ended: its rows stay, marked offline, without its requests. */
  remoteClosed(hostId: string): void {
    const host = this.hosts.get(hostId)
    if (!host?.host || host.host.offline) return
    host.host = { ...host.host, offline: true }
    this.changed()
  }

  /** Another host lost what it kept for this computer, so it is read whole again. */
  remoteResync(hostId: string): void {
    const host = this.hosts.get(hostId)
    if (host?.host && !host.host.offline) this.loadRemote(host)
  }

  /** One of another host's events, for its sessions and agents. */
  remoteEvent(hostId: string, event: unknown): void {
    const host = this.hosts.get(hostId)
    if (!host?.host || typeof event !== 'object' || event === null) return
    host.feed.event(event as HostEvent)
  }

  /** What another host says needs the user, popped as this computer's would be. */
  remoteAttention(hostId: string, attention: unknown): void {
    if (!this.hosts.get(hostId)?.host || typeof attention !== 'object' || attention === null) return
    this.attention(attention as HostAttention, hostId)
  }

  /** This computer's agent host stopped; it is read again once `localHostReady` says it is back. */
  localHostDown(): void {
    this.local?.close()
  }

  /**
   * What the host told main needs the user: the island pops it out unless a window in front shows
   * that session already, so a session that ends behind another one in Kettu still says so.
   */
  attention(message: HostAttention, hostKey = LOCAL): void {
    if (this.phase !== 'running' || !attentionTarget(message)) return
    if (!this.deps.allowed(message.kind)) return
    if (message.kind !== 'plan-limit' && 'taskId' in message) return
    if (attentionReminder(message)) return
    if (message.kind === 'turn-ended' && Boolean(message.inboxItemId)) return
    const front = 'front' in message ? message.front : undefined
    if (this.deps.windowFocused() && front?.any) return
    // Flush deferred collapsed diffs or queued 50ms batches before emitting a pop so the helper's
    // grown banner and request auto-expand see the exact latest row metadata and pending requests.
    if (this.dirtyWhileCollapsed || this.flushTimer !== null) {
      this.flushNow(true)
    }
    const { title, body } = attentionText(message)
    if (message.kind === 'plan-limit') {
      const { sessionId } = message
      const row = sessionId ? this.rowKeyOf(hostKey, sessionId) : null
      const action: PopAction | null = row
        ? null
        : sessionId
          ? { kind: 'open', target: { kind: 'session', hostKey, sessionId } }
          : { kind: 'notice', action: 'usage' }
      const percent =
        typeof message.usedPercent === 'number' && Number.isFinite(message.usedPercent)
          ? shownPercent(
              Math.min(100, Math.max(0, Math.round(message.usedPercent))),
              this.limitView,
            )
          : null
      const popTitle = this.limitPopTitle(message, hostKey, title, percent)
      this.send({
        type: 'pop',
        row,
        kind: LIMIT_POP[message.level],
        title: popTitle,
        body,
        mark: row ? null : this.markOf(hostKey, message.agentId),
        percent,
        action: action ? this.popAction(action) : null,
      })
      return
    }
    const row = message.kind === 'routine-paused' ? null : this.rowKeyOf(hostKey, message.sessionId)
    const fallbackAction =
      row === null && message.kind !== 'routine-paused'
        ? this.popAction({
            kind: 'open',
            target: { kind: 'session', hostKey, sessionId: message.sessionId },
          })
        : null
    const background = attentionBackgroundTasks(message)
    this.send({
      type: 'pop',
      row,
      kind: message.kind,
      title,
      body: background > 0 ? t('notifications.stillRunning', { count: background, body }) : body,
      ...(background > 0 ? { label: islandT('pop.replied') } : {}),
      ...(fallbackAction ? { action: fallbackAction } : {}),
    })
  }

  /** Kettu's update changed: its notice follows. */
  updatesChanged(): void {
    this.changed()
  }

  /**
   * Kettu's update, downloaded or waiting for a step of the user's, pops out once; false when the
   * island is not running or its switch is off, so a notification may say it instead.
   */
  updatePopped(ready: boolean, words: { title: string; body: string }): boolean {
    if (this.phase !== 'running' || !this.deps.allowed('update')) return false
    this.send({
      type: 'pop',
      row: null,
      kind: ready ? 'update' : 'update-manual',
      ...words,
      mark: null,
      action: this.popAction({ kind: 'notice', action: ready ? 'restart' : 'updates' }),
    })
    return true
  }

  /** Kettu quits: the helper is told to leave and ended if it stays, and the snapshot goes offline. */
  quit(): void {
    this.windowShown = false
    this.quitting = true
    if (this.snapshot) {
      this.snapshot.dispose(this.snapshotWritten ? this.buildOfflineSnapshot() : undefined)
    }
    this.stop()
  }

  /**
   * 优雅停止灵动岛进程并等待其彻底退出（最长等待 `QUIT_WAIT_MS` 后强杀）。
   * 用于 Tier 3 原生插件卸载或重启前释放二进制文件占用，并立即恢复系统通知兜底。
   */
  stopAndWait(): Promise<void> {
    if (!this.helper && !this.stopping) {
      this.stop()
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.stopWaiters.push(resolve)
      if (this.helper) this.stop()
    })
  }

  /** 触发所有等待 helper 退出完成的回调。 */
  private resolveStopWaiters(): void {
    if (this.stopWaiters.length === 0) return
    const waiters = this.stopWaiters
    this.stopWaiters = []
    for (const resolve of waiters) resolve()
  }

  /** Formats a near-limit pop title using this device's limit view when the window is known. */
  private limitPopTitle(
    message: Extract<HostAttention, { kind: 'plan-limit' }>,
    hostKey: string,
    fallbackTitle: string,
    percent: number | null,
  ): string {
    if (message.level !== 'near' || percent === null) return fallbackTitle
    const limits = this.hosts.get(hostKey)?.feed.agents.get(message.agentId)?.limits
    if (!limits?.length) return fallbackTitle
    let matched: (typeof limits)[number] | null = null
    for (const limit of limits) {
      if (!message.key.endsWith(`:${limit.window}`)) continue
      if (!matched || limit.window.length > matched.window.length) matched = limit
    }
    if (!matched) return fallbackTitle
    const formatted = islandT(
      this.limitView === 'left' ? 'pop.limitNearLeft' : 'pop.limitNearUsed',
      { limit: limitPhrase(matched), percent },
    )
    return attentionText({ ...message, title: formatted }).title
  }

  /** An agent's mark on a host, with its color when it is an added agent. */
  private markOf(hostKey: string, agentId: AgentId): IslandMark {
    const status = this.hosts.get(hostKey)?.feed.agents.get(agentId)
    return { harness: status?.harnessId ?? harnessOf(agentId), color: status?.color ?? null }
  }

  /** Keeps what a pop's click does, under a key the helper sends back; the oldest go first. */
  private popAction(action: PopAction): string {
    const key = `pop:${++this.popSeq}`
    this.popActions.set(key, action)
    for (const old of this.popActions.keys()) {
      if (this.popActions.size <= MAX_POP_ACTIONS) break
      this.popActions.delete(old)
    }
    return key
  }

  private rowKeyOf(hostKey: string, sessionId: string): string | null {
    for (const [key, row] of this.sent.rows) {
      if (row.hostKey === hostKey && row.sessionId === sessionId) return key
    }
    return null
  }

  private setPhase(phase: Phase): void {
    if (phase === this.phase) return
    this.phase = phase
    this.followLines()
    this.deps.status(this.state())
  }

  private apply(): void {
    const wanted = this.windowShown && this.deps.enabled()
    if (!wanted) {
      if (this.phase === 'failed' && !this.deps.enabled()) {
        // Turning the switch off and on again starts afresh.
        this.crashes = []
        this.failure = null
        this.setPhase('off')
      }
      this.stop()
      return
    }
    if (this.phase === 'off') void this.start()
  }

  private async start(): Promise<void> {
    this.setPhase('starting')
    let helper: HelperProcess | null
    try {
      helper = await this.deps.spawn()
    } catch (error) {
      this.deps.log.error(`Could not start the island: ${errorText(error)}`)
      helper = null
      if (this.phase === 'starting') {
        this.crashed()
        return
      }
    }
    if (this.phase !== 'starting') {
      helper?.kill()
      return
    }
    if (!helper) {
      this.fail('missing')
      return
    }
    this.helper = helper
    this.badLines = 0
    const reader = new LineReader(
      (line) => this.receive(helper, line),
      (reason) => this.badLine(helper, reason),
    )
    helper.onStdout((chunk) => reader.push(chunk))
    helper.onStderr((text) => {
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) logHelperStderrLine(this.deps.log, line)
      }
    })
    helper.onExit((code, signal) => this.exited(helper, code, signal))
    this.setPhase('handshake')
    this.readyTimer = setTimeout(() => {
      this.deps.log.warn('The island did not answer its hello')
      helper.kill()
    }, READY_WAIT_MS)
    this.helloAppearance = { colorMode: this.colorMode, reduceMotion: this.reduceMotion }
    this.helloStyle = this.style
    this.helloDisplay = this.display
    this.send({
      type: 'hello',
      protocol: ISLAND_PROTOCOL,
      version: this.deps.version,
      locale: this.locale,
      strings: this.deps.strings(),
      colorMode: this.colorMode,
      style: this.style,
      display: this.display,
      reduceMotion: this.reduceMotion,
      stuckAfterMs: STUCK_AFTER_MS,
    })
  }

  private stop(): void {
    this.clearTimers()
    if (!this.trackingHosts()) {
      this.snapshot?.cancel()
      this.disconnect()
    } else {
      this.resetHelperState()
    }
    const helper = this.helper
    this.helper = null
    if (this.phase !== 'failed') this.setPhase('off')
    if (!helper) return
    this.stopping = helper
    try {
      helper.write(islandLine({ type: 'quit' })!)
    } catch {
      // Its input already closed; the kill below ends it.
    }
    setTimeout(() => {
      if (this.stopping === helper) {
        helper.kill()
        if (this.stopping === helper) {
          this.stopping = null
          this.resolveStopWaiters()
        }
      }
    }, QUIT_WAIT_MS)
  }

  private fail(reason: 'crashed' | 'protocol' | 'missing'): void {
    this.clearTimers()
    if (!this.trackingHosts()) this.disconnect()
    else this.resetHelperState()
    const helper = this.helper
    this.helper = null
    this.failure = reason
    this.setPhase('failed')
    if (helper) {
      this.stopping = helper
      helper.kill()
    }
  }

  private clearTimers(): void {
    for (const timer of [this.restartTimer, this.readyTimer, this.flushTimer]) {
      if (timer) clearTimeout(timer)
    }
    this.restartTimer = this.readyTimer = this.flushTimer = null
    this.clearStuckSyncTimer()
  }

  private clearStuckSyncTimer(): void {
    if (this.stuckSyncTimer !== null) {
      clearTimeout(this.stuckSyncTimer)
      this.stuckSyncTimer = null
    }
    this.stuckSyncAt = null
  }

  private scheduleStuckSync(syncAt: number | null, now: number): void {
    if (syncAt === null) {
      this.clearStuckSyncTimer()
      return
    }
    if (this.stuckSyncTimer !== null && this.stuckSyncAt === syncAt) return
    this.clearStuckSyncTimer()
    this.stuckSyncAt = syncAt
    this.stuckSyncTimer = setTimeout(
      () => {
        this.stuckSyncTimer = null
        this.stuckSyncAt = null
        this.flushNow(true)
      },
      Math.max(COALESCE_MS, syncAt - now),
    )
  }

  private exited(helper: HelperProcess, code: number | null, signal: string | null): void {
    if (this.stopping === helper) {
      this.stopping = null
      this.resolveStopWaiters()
      return
    }
    if (this.helper !== helper) return
    this.helper = null
    this.deps.log.warn(`The island stopped (${signal ?? `exit code ${code}`})`)
    this.crashed()
  }

  /** The helper died or broke: it starts again, unless that keeps happening. */
  private crashed(): void {
    this.clearTimers()
    if (!this.trackingHosts()) this.disconnect()
    else this.resetHelperState()
    const now = this.now()
    this.crashes = [...this.crashes.filter((at) => now - at < CRASH_WINDOW_MS), now]
    if (this.crashes.length >= MAX_CRASHES) {
      this.deps.log.error(`The island crashed ${MAX_CRASHES} times within a minute; it stays off`)
      this.fail('crashed')
      return
    }
    this.setPhase('off')
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      this.apply()
    }, RESTART_DELAY_MS)
  }

  private badLine(helper: HelperProcess, reason: string): void {
    if (this.helper !== helper) return
    this.deps.log.warn(`Dropped a message from the island: ${reason}`)
    if (++this.badLines < MAX_BAD_LINES) return
    this.deps.log.warn('The island keeps sending what main cannot take; it starts again')
    helper.kill()
  }

  private receive(helper: HelperProcess, line: string): void {
    if (this.helper !== helper) return
    const parsed = parseIslandLineResult(line)
    if (!parsed.ok) {
      if (this.phase === 'running' && parsed.answerId) {
        // Release the helper's pending lock when a malformed/oversized answer is rejected.
        this.send({
          type: 'answered',
          id: parsed.answerId,
          result: 'failed',
          message: t('island.notWaiting'),
        })
      }
      this.badLine(helper, parsed.reason)
      return
    }
    this.badLines = 0
    this.handle(parsed.message)
  }

  private handle(message: IslandToMain): void {
    if (this.phase === 'handshake') {
      if (message.type !== 'ready') {
        this.deps.log.warn(`The island sent ${message.type} before it was ready`)
        return
      }
      if (this.readyTimer) clearTimeout(this.readyTimer)
      this.readyTimer = null
      if (message.protocol !== ISLAND_PROTOCOL) {
        this.deps.log.error(
          `The island speaks protocol ${message.protocol}, Kettu ${ISLAND_PROTOCOL}; it stays off`,
        )
        this.fail('protocol')
        return
      }
      this.deps.log.info(`The island ${message.version} is ready`)
      this.wholeText = message.features?.includes(WHOLE_TEXT_FEATURE) ?? false
      this.supportsDisplay = message.features?.includes(DISPLAY_FEATURE) ?? false
      this.setPhase('running')
      if (
        this.helloAppearance &&
        (this.helloAppearance.colorMode !== this.colorMode ||
          this.helloAppearance.reduceMotion !== this.reduceMotion)
      ) {
        this.send({
          type: 'appearance',
          colorMode: this.colorMode,
          reduceMotion: this.reduceMotion,
        })
      }
      if (this.helloStyle !== null && this.helloStyle !== this.style) {
        this.send({ type: 'style', style: this.style })
      }
      if (
        this.supportsDisplay &&
        this.helloDisplay !== null &&
        !sameIslandDisplay(this.helloDisplay, this.display)
      ) {
        this.send({ type: 'display', display: this.display })
      }
      if (this.supportsDisplay && this.lastWindowDisplayId !== null) {
        this.send({ type: 'windowDisplay', displayId: this.lastWindowDisplayId })
      }
      this.helloAppearance = null
      this.helloStyle = null
      this.helloDisplay = null
      this.ensureHostsConnected()
      this.sendView()
      this.publishSnapshot()
      return
    }
    if (this.phase !== 'running') return
    switch (message.type) {
      case 'ready':
        this.deps.log.warn('The island said it was ready twice')
        return
      case 'resync':
        this.sendView()
        return
      case 'open':
        this.expanded = false
        this.placed.collapsed()
        this.open(message.row)
        return
      case 'openRequest':
        this.expanded = false
        this.placed.collapsed()
        this.openRequest(message.request)
        return
      case 'notice':
        this.expanded = false
        this.placed.collapsed()
        this.notice(message.notice)
        return
      case 'newSession':
        this.expanded = false
        this.placed.collapsed()
        this.deps.open({ kind: 'new-session' })
        return
      case 'expanded':
        this.expanded = true
        this.placed.expanded()
        if (this.dirtyWhileCollapsed || this.flushTimer !== null) {
          this.flushNow(true)
        }
        this.readLimits()
        return
      case 'collapsed':
        this.expanded = false
        this.placed.collapsed()
        return
      case 'answer':
        void this.answer(message.id, message.request, message.option, message.seen)
    }
  }

  private open(row: string | null): void {
    if (row === null) {
      this.deps.open(null)
      return
    }
    const target = this.sent.rows.get(row)
    if (!target) {
      this.deps.log.warn('The island asked to open a row it was not sent')
      return
    }
    this.deps.open({ kind: 'session', ...target })
  }

  /** A notice the helper was sent, or a pop's action main keeps; anything else is refused. */
  private notice(key: string): void {
    const action = this.sent.notices.get(key)
    if (action) {
      this.deps.noticeAction(action)
      return
    }
    const pop = this.popActions.get(key)
    if (!pop) {
      this.deps.log.warn('The island asked for a notice it was not sent')
      return
    }
    if (pop.kind === 'notice') this.deps.noticeAction(pop.action)
    else this.deps.open(pop.target)
  }

  private openRequest(key: string): void {
    const owner = this.sent.owners.get(key)
    if (!owner) {
      this.deps.log.warn('The island asked to open a request it was not sent')
      return
    }
    this.deps.open(
      owner.taskId !== undefined
        ? { kind: 'task', hostKey: owner.hostKey, taskId: owner.taskId }
        : owner.decisionEntryId !== undefined
          ? {
              kind: 'overview-request',
              hostKey: owner.hostKey,
              sessionId: owner.sessionId,
              entryId: owner.decisionEntryId,
            }
          : {
              kind: 'session',
              hostKey: owner.hostKey,
              sessionId: owner.sessionId,
              ...(owner.entryId !== undefined ? { entryId: owner.entryId } : {}),
            },
    )
  }

  private readLimits(): void {
    const now = this.now()
    if (now - this.limitsReadAt < LIMITS_EVERY_MS) return
    this.limitsReadAt = now
    for (const host of this.hosts.values()) {
      if (host.host?.offline) continue
      for (const agentId of limitReaders([...host.feed.agents.values()])) {
        host.request('agents.refreshLimits', { agentId }).catch((error: unknown) => {
          this.deps.log.warn(`Could not read the plan limits of ${agentId}: ${errorLog(error)}`)
        })
      }
    }
  }

  /**
   * Answers a request the helper was sent and that still waits, with one of the options it was
   * sent; anything else is refused without reaching a host.
   */
  private async answer(
    id: string,
    requestKey: string,
    optionId: string,
    seen: string | undefined,
  ): Promise<void> {
    const reply = (result: AnswerResult) => this.send({ type: 'answered', id, ...result })
    const sent = this.sent.requests.get(requestKey)
    const call = sent?.answers.get(optionId)
    if (!sent || !call) {
      this.deps.log.warn(
        !sent
          ? `The island answered a request it was not sent (key length ${requestKey.length})`
          : `The island answered an option it was not sent (option "${optionId.slice(0, 32)}")`,
      )
      reply({ result: 'failed', message: t('island.notWaiting') })
      return
    }
    const host = this.hosts.get(sent.hostKey)
    const waiting = host?.feed.requests
      .get(sent.sessionId)
      ?.requests.find((request) => request.entryId === sent.entryId)
    if (!host || !waiting) {
      reply({ result: 'elsewhere' })
      return
    }
    if (!mayStillAnswer(sent, optionId, waiting, seen)) {
      this.deps.log.warn('The island allowed a request that it did not show all of')
      reply({ result: 'failed', message: t('island.openToAllow') })
      return
    }
    if (this.answering.has(requestKey) || this.answering.size >= MAX_ANSWERS) {
      reply({ result: 'failed', message: t('island.answerPending') })
      return
    }
    this.answering.add(requestKey)
    try {
      await host.request(call.method, call.params as never)
      reply({ result: 'answered' })
    } catch (error) {
      const data = (error as { code?: unknown; data?: { reason?: unknown } }) ?? {}
      if (data.code === 'not_found' && data.data?.reason === ALREADY_ANSWERED) {
        host.feed.reread(sent.sessionId)
        reply({ result: 'elsewhere' })
      } else {
        this.deps.log.warn(`Could not answer the island request: ${errorLog(error)}`)
        reply({ result: 'failed', message: errorText(error) })
      }
    } finally {
      this.answering.delete(requestKey)
    }
  }

  private connectLocal(): void {
    if (this.local) return
    const feed = new HostFeed({
      request: (method, params) => {
        if (!this.local) {
          return Promise.reject({
            code: 'host_restarted',
            message: t('island.notConnected'),
            log: 'Not connected',
          })
        }
        return this.local.request(method, params)
      },
      changed: () => this.changed(),
      warn: (message) => this.deps.log.warn(message),
    })
    const connection = this.deps.connectLocal(
      (event) => {
        feed.event(event)
        this.placed.event(event)
      },
      () => {
        if (this.local !== connection) return
        this.local = null
        this.followLines()
        feed.clear()
        this.hosts.delete(LOCAL)
      },
    )
    if (!connection) return
    this.local = connection
    this.hosts.set(LOCAL, { key: LOCAL, host: null, feed, request: connection.request })
    this.followLines()
    feed.load().then(
      // A reloaded host is sent whole, as after the agent host restarted.
      () => {
        if (this.phase === 'running' && this.local === connection) this.sendView()
      },
      (error: unknown) =>
        this.deps.log.warn(`Could not read this computer's sessions: ${errorLog(error)}`),
    )
  }

  /** Follows the plugins' lines while the island runs, and again once the user picks others. */
  private followLines(again = false): void {
    const shown = this.local !== null && this.phase !== 'off' && this.phase !== 'failed'
    this.placed.follow(shown ? (this.deps.pluginLines?.() ?? []) : [], again)
  }

  private addRemote(id: string, name: string, open: boolean): void {
    const request: HostRequest = (method, params) => {
      // The same few methods as this computer's, whatever a caller passes.
      if (!isIslandHostMethod(method)) {
        return Promise.reject({ code: 'forbidden', message: `${String(method)} is not allowed` })
      }
      return this.deps.callRemote(id, method, params) as never
    }
    const feed = new HostFeed({
      request,
      changed: () => this.changed(),
      warn: (message) => this.deps.log.warn(message),
    })
    const host: Host = { key: id, host: { id, name, offline: !open }, feed, request }
    this.hosts.set(id, host)
    if (open) this.loadRemote(host)
  }

  private loadRemote(host: Host): void {
    host.feed.load().catch((error: unknown) => {
      this.deps.log.warn(`Could not read the sessions of host ${host.key}: ${errorLog(error)}`)
    })
  }

  private snapshotActive(): boolean {
    return this.snapshot !== null && !this.quitting && (this.deps.snapshotEnabled?.() ?? true)
  }

  private trackingHosts(): boolean {
    if (this.quitting) return false
    return (
      (this.deps.enabled() && this.phase === 'running') ||
      (this.windowShown && this.snapshotActive())
    )
  }

  private syncRemoteHosts(): void {
    for (const [key, host] of [...this.hosts]) {
      if (key === LOCAL || this.known.has(key)) continue
      host.feed.clear()
      this.hosts.delete(key)
    }
    const open = new Set(this.deps.openRemotes())
    for (const [id, meta] of this.known) {
      const host = this.hosts.get(id)
      if (!host) this.addRemote(id, meta.name, open.has(id))
      else if (host.host && host.host.name !== meta.name) {
        host.host = { ...host.host, name: meta.name }
      }
    }
  }

  private ensureHostsConnected(): void {
    if (!this.trackingHosts()) return
    if (!this.local) this.connectLocal()
    this.syncRemoteHosts()
  }

  private resetHelperState(): void {
    this.answering.clear()
    this.popActions.clear()
    this.sent = EMPTY_BUILT
    this.wholeText = false
    this.supportsDisplay = false
    this.expanded = false
    this.dirtyWhileCollapsed = false
    this.helloAppearance = null
    this.helloStyle = null
    this.helloDisplay = null
    this.clearStuckSyncTimer()
  }

  private disconnect(): void {
    const local = this.local
    this.local = null
    local?.close()
    for (const host of this.hosts.values()) host.feed.clear()
    this.hosts.clear()
    this.resetHelperState()
  }

  private localHostDisplayName(): string {
    const name = this.deps.localHostName?.().trim()
    return name || hostname()
  }

  private snapshotHostInputs(): SnapshotHostInput[] {
    const localFeed = this.hosts.get(LOCAL)?.feed
    const emptySessions = new Map()
    const emptyRequests = new Map()
    const emptyTasks = new Map()
    const inputs: SnapshotHostInput[] = [
      {
        id: LOCAL,
        name: this.localHostDisplayName(),
        platform: this.localPlatform,
        online: !this.quitting && this.local !== null && this.hosts.has(LOCAL),
        sessions: localFeed?.sessions ?? emptySessions,
        botNames: localFeed?.botNames,
        requests: localFeed?.requests ?? emptyRequests,
        tasks: localFeed?.tasks ?? emptyTasks,
      },
    ]
    const remoteIds = [...this.known.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    for (const id of remoteIds) {
      const meta = this.known.get(id)!
      const tracked = this.hosts.get(id)
      inputs.push({
        id,
        name: tracked?.host?.name ?? meta.name,
        platform: meta.platform,
        online: !this.quitting && Boolean(tracked?.host && !tracked.host.offline),
        sessions: tracked?.feed.sessions ?? emptySessions,
        botNames: tracked?.feed.botNames,
        requests: tracked?.feed.requests ?? emptyRequests,
        tasks: tracked?.feed.tasks ?? emptyTasks,
      })
    }
    return inputs
  }

  private buildCurrentSnapshot = (): IslandSnapshot | null => {
    if (this.quitting) return null
    try {
      return buildIslandSnapshot({
        appVersion: this.deps.version,
        now: this.now(),
        quotaDisplayMode: this.limitView,
        includeSessionTitles: this.snapshotTitles,
        hosts: this.snapshotHostInputs(),
      })
    } catch (error) {
      this.deps.log.warn(`Could not build island snapshot: ${errorText(error)}`)
      return null
    }
  }

  private publishSnapshot(): void {
    if (!this.windowShown || !this.snapshotActive()) return
    this.snapshotWritten = true
    this.snapshot!.schedule(this.buildCurrentSnapshot)
  }

  private buildOfflineSnapshot(): IslandSnapshot {
    const remoteIds = [...this.known.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return buildOfflineSnapshot({
      appVersion: this.deps.version,
      now: this.now(),
      quotaDisplayMode: this.limitView,
      hosts: [
        {
          id: LOCAL,
          name: this.localHostDisplayName(),
          platform: this.localPlatform,
        },
        ...remoteIds.map((id) => {
          const meta = this.known.get(id)!
          const tracked = this.hosts.get(id)
          return {
            id,
            name: tracked?.host?.name ?? meta.name,
            platform: meta.platform,
          }
        }),
      ],
    })
  }

  private hostStates(): HostState[] {
    return [...this.hosts.values()].map(({ key, host, feed }) => ({
      key,
      host,
      sessions: feed.sessions,
      agents: feed.agents,
      options: feed.options,
      requests: feed.requests,
      tasks: feed.tasks,
      botNames: feed.botNames,
    }))
  }

  private changed(): void {
    this.publishSnapshot()
    if (this.phase !== 'running' || this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, COALESCE_MS)
  }

  /** The view now; null when what a host sent could not be read into one. */
  private build(now = this.now()): BuiltView | null {
    try {
      return buildView(
        this.hostStates(),
        now,
        this.deps.updateStatus(),
        this.limitView,
        this.lines,
        this.wholeText,
      )
    } catch (error) {
      this.deps.log.error(`Could not build the island's view: ${errorText(error)}`)
      return null
    }
  }

  private flushNow(force = false): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.flush(force)
  }

  private flush(force = false): void {
    if (this.phase !== 'running') return
    const now = this.now()
    const built = this.build(now)
    if (!built) return
    const change = diffView(this.sent.view, built.view)
    if (!change) {
      this.sent = built
      this.dirtyWhileCollapsed = false
      this.clearStuckSyncTimer()
      return
    }
    if (!force && !this.expanded) {
      const stuckSyncAt = nextCollapsedStuckSyncAt(
        this.sent.view,
        built.view,
        STUCK_AFTER_MS,
        STUCK_SYNC_MARGIN_MS,
      )
      const stuckDueNow = stuckSyncAt !== null && stuckSyncAt <= now
      if (!stuckDueNow && !collapsedViewChanged(this.sent.view, built.view, now, STUCK_AFTER_MS)) {
        this.dirtyWhileCollapsed = true
        this.scheduleStuckSync(stuckSyncAt, now)
        return
      }
    }
    this.dirtyWhileCollapsed = false
    this.clearStuckSyncTimer()
    this.sent = built
    this.send({ type: 'change', seq: ++this.seq, ...change })
  }

  private sendView(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    this.dirtyWhileCollapsed = false
    this.clearStuckSyncTimer()
    const built = this.build()
    if (!built) return
    this.sent = built
    this.send({ type: 'view', seq: ++this.seq, ...built.view })
  }

  private send(message: MainToIsland): void {
    const helper = this.helper
    if (!helper) return
    const line = islandLine(message)
    if (line === null) {
      this.deps.log.error(`A ${message.type} message for the island was too long to send`)
      return
    }
    if (helper.unread() > MAX_UNREAD_BYTES) {
      this.deps.log.warn('The island stopped reading its input; it starts again')
      helper.kill()
      return
    }
    try {
      helper.write(line)
    } catch (error) {
      this.deps.log.warn(`Could not write to the island: ${errorText(error)}`)
    }
  }
}

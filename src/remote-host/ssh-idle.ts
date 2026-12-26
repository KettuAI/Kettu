// Activity and idle auto-disconnect supervisor for an SSH host connection.
// Tracks live remote Agent sessions, busy terminals, and user-driven RPCs (ignoring passive
// telemetry like `host.load`), defers auto-disconnect while any local or remote work is active,
// and runs a final live session/terminal verification before closing `ssh -W` into standby.

/** RPC methods that are passive background telemetry/sync and must not reset the idle clock. */
const PASSIVE_RPC_METHODS: ReadonlySet<string> = new Set([
  'host.load',
  'host.load.watch',
  'host.load.unwatch',
  'host.status',
  'host.info',
  'sessions.show',
  'sessions.list',
  'projects.list',
  'agents.list',
  'agents.checkUpdates',
  'terminals.list',
  'terminals.ack',
  'usage.summary',
  'usage.limits',
  'usage.history',
  'routines.list',
  'plugins.list',
])

const ACTIVE_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'running',
  'awaiting_permission',
])

const DEFAULT_PROBE_TIMEOUT_MS = 3_000

/** Whether a session summary object represents an active turn or pending permission. */
export function isActiveRemoteSession(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (typeof record.status === 'string' && ACTIVE_SESSION_STATUSES.has(record.status)) return true
  if (record.running === true) return true
  if (typeof record.permissionCount === 'number' && record.permissionCount > 0) return true
  return false
}

/** Whether a `TerminalInfo` object represents a terminal running a foreground command or agent turn. */
export function isBusyRemoteTerminal(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (record.exitCode !== undefined && record.exitCode !== null) return false
  if (record.busy === true) return true
  if (record.commandPending === true) return true
  if (record.waiting !== undefined && record.waiting !== null) return true
  const control = record.control
  if (
    typeof control === 'object' &&
    control !== null &&
    typeof (control as { kind?: unknown }).kind === 'string' &&
    (control as { kind: string }).kind !== 'idle'
  ) {
    return true
  }
  return false
}

/** Whether an outgoing RPC method counts as interactive user/app activity. */
export function isInteractiveRpcMethod(method: unknown): boolean {
  return typeof method === 'string' && method.length > 0 && !PASSIVE_RPC_METHODS.has(method)
}

export interface SshIdleMonitorOptions {
  /** Current effective idle timeout in ms (`0` disables idle auto-disconnect). */
  timeoutMs(): number
  /** Whether the SSH connection is currently online and eligible to idle out. */
  isOnline(): boolean
  /** External live activity outside tracked sessions/terminals (in-flight RPCs, forwards, data lanes). */
  hasExternalWork(): boolean
  /** Optional live check against the connected host before dropping `ssh -W`. */
  probeRemoteBusy?: () => Promise<{
    sessions?: readonly unknown[] | null
    terminals?: readonly unknown[] | null
  } | null>
  /** Called once the host is verified idle past `timeoutMs()`. */
  onIdleDisconnect(): void
  /** Timeout for `probeRemoteBusy` before falling back to tracked state. */
  probeTimeoutMs?: number
  now?: () => number
}

/**
 * Tracks active remote sessions, busy terminals, and recent user interaction for one SSH `HostLink`.
 * Also drives idle auto-disconnect without resetting on passive telemetry polls.
 */
export class SshIdleMonitor {
  private readonly activeSessions = new Set<string>()
  private readonly busyTerminals = new Set<string>()
  /** Outgoing request IDs (`id > 0`) whose response shape should reconcile tracked state. */
  private readonly trackedRequests = new Map<number, string>()
  private lastActivityAt: number
  private timer: ReturnType<typeof setTimeout> | null = null
  private probing = false
  private generation = 0
  private readonly now: () => number

  constructor(private readonly options: SshIdleMonitorOptions) {
    this.now = options.now ?? Date.now
    this.lastActivityAt = this.now()
  }

  /** Whether any remote Agent session or terminal is currently tracked as active. */
  get hasTrackedWork(): boolean {
    return this.activeSessions.size > 0 || this.busyTerminals.size > 0
  }

  /** Whether either tracked remote work or external local work (forwards/tunnels/RPCs) is active. */
  hasActiveWork(): boolean {
    return this.hasTrackedWork || this.options.hasExternalWork()
  }

  /** Resets per-connection tracking when a fresh session opens (or resumes) and arms the timer. */
  onConnected(resumed: boolean): void {
    this.generation++
    this.probing = false
    if (!resumed) {
      this.activeSessions.clear()
      this.busyTerminals.clear()
      this.trackedRequests.clear()
    }
    this.lastActivityAt = this.now()
    this.reschedule()
  }

  /** Cancels timers and clears tracked state when the session ends or link closes. */
  onDisconnected(preserveTrackedWork = false): void {
    this.generation++
    this.probing = false
    this.clearTimer()
    this.trackedRequests.clear()
    if (!preserveTrackedWork) {
      this.activeSessions.clear()
      this.busyTerminals.clear()
    }
  }

  /** Records an outgoing RPC request sent over the link (ignores internal negative IDs). */
  observeRequest(message: Record<string, unknown>): void {
    const id = message.id
    const method = message.method
    if (typeof id !== 'number' || id <= 0 || typeof method !== 'string') return
    if (
      method === 'sessions.list' ||
      method === 'sessions.create' ||
      method === 'sessions.summary' ||
      method === 'sessions.snapshot' ||
      method === 'terminals.list' ||
      method === 'terminals.create' ||
      method === 'terminals.signIn' ||
      method === 'terminals.restart'
    ) {
      this.trackedRequests.set(id, method)
    } else if (method === 'terminals.kill') {
      const params = message.params as { id?: unknown } | undefined
      if (typeof params?.id === 'string') this.busyTerminals.delete(params.id)
    }
    if (isInteractiveRpcMethod(method)) {
      this.touchActivity()
    }
  }

  /** Records an incoming response or event delivered from the remote host. */
  observeIncoming(message: Record<string, unknown>): void {
    const type = message.type
    if (type === 'response' || type === 'error') {
      const id = message.id
      if (typeof id === 'number') {
        const method = this.trackedRequests.get(id)
        if (method) {
          this.trackedRequests.delete(id)
          if (type === 'response') this.applyResponse(method, message.result)
        }
      }
      this.reschedule()
      return
    }
    if (type === 'terminals.restarted') {
      if (Array.isArray(message.ids)) {
        for (const id of message.ids) {
          if (typeof id === 'string') this.busyTerminals.delete(id)
        }
      }
      this.reschedule()
      return
    }
    if (type !== 'event') return
    const event = message.event as Record<string, unknown> | undefined
    if (!event || typeof event !== 'object') return
    const eventType = event.type
    if (eventType === 'host.load') return

    if (eventType === 'session.summary') {
      const changedToIdle = this.applySessionSummary(event.summary)
      if (isActiveRemoteSession(event.summary) || changedToIdle) {
        this.touchActivity()
      } else {
        this.reschedule()
      }
      return
    }
    if (eventType === 'session.removed') {
      if (typeof event.sessionId === 'string') {
        const wasActive = this.activeSessions.delete(event.sessionId)
        if (wasActive) this.touchActivity()
        else this.reschedule()
      }
      return
    }
    if (eventType === 'session.patches' || eventType === 'session.patch') {
      this.touchActivity()
      return
    }
    if (eventType === 'terminal.info') {
      const changedToIdle = this.applyTerminalInfo(event.info)
      if (isBusyRemoteTerminal(event.info) || changedToIdle) {
        this.touchActivity()
      } else {
        this.reschedule()
      }
      return
    }
    if (eventType === 'terminal.removed') {
      if (typeof event.id === 'string') {
        const wasBusy = this.busyTerminals.delete(event.id)
        if (wasBusy) this.touchActivity()
        else this.reschedule()
      }
      return
    }
    if (
      eventType === 'terminal.data' ||
      eventType === 'terminal.replay' ||
      eventType === 'attention' ||
      eventType === 'browser.call'
    ) {
      this.touchActivity()
    }
  }

  /** Reconciles the full remote session set from a `sessions.list` payload. */
  reconcileSessions(sessions: readonly unknown[]): void {
    const prevHadActive = this.activeSessions.size > 0
    this.activeSessions.clear()
    for (const item of sessions) {
      if (typeof item === 'object' && item !== null) {
        const id = (item as { id?: unknown }).id
        if (typeof id === 'string' && isActiveRemoteSession(item)) {
          this.activeSessions.add(id)
        }
      }
    }
    if (prevHadActive && this.activeSessions.size === 0) {
      this.lastActivityAt = this.now()
    }
  }

  /** Reconciles the full remote terminal set from a `terminals.list` payload. */
  reconcileTerminals(terminals: readonly unknown[]): void {
    const prevHadBusy = this.busyTerminals.size > 0
    this.busyTerminals.clear()
    for (const item of terminals) {
      if (typeof item === 'object' && item !== null) {
        const id = (item as { id?: unknown }).id
        if (typeof id === 'string' && isBusyRemoteTerminal(item)) {
          this.busyTerminals.add(id)
        }
      }
    }
    if (prevHadBusy && this.busyTerminals.size === 0) {
      this.lastActivityAt = this.now()
    }
  }

  /** Marks activity now (e.g. external forward/data traffic finished) and re-arms the idle timer. */
  touchActivity(): void {
    this.lastActivityAt = this.now()
    this.reschedule()
  }

  /** Re-evaluates the idle timer after policy or external work changes. */
  reschedule(): void {
    this.clearTimer()
    if (!this.options.isOnline() || this.probing) return
    const timeoutMs = this.options.timeoutMs()
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    const remaining = Math.max(0, this.lastActivityAt + timeoutMs - this.now())
    const delay = this.hasActiveWork() ? Math.max(remaining, timeoutMs) : remaining
    this.timer = setTimeout(() => {
      this.timer = null
      void this.checkIdle()
    }, delay)
    this.timer.unref?.()
  }

  /** Stops all timers immediately. */
  stop(): void {
    this.generation++
    this.probing = false
    this.clearTimer()
    this.trackedRequests.clear()
    this.activeSessions.clear()
    this.busyTerminals.clear()
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private applyResponse(method: string, result: unknown): void {
    if (method === 'sessions.list' && Array.isArray(result)) {
      this.reconcileSessions(result)
      return
    }
    if (method === 'sessions.create' || method === 'sessions.summary') {
      this.applySessionSummary(result)
      return
    }
    if (method === 'sessions.snapshot' && typeof result === 'object' && result !== null) {
      this.applySessionSummary((result as { session?: unknown }).session)
      return
    }
    if (method === 'terminals.list' && Array.isArray(result)) {
      this.reconcileTerminals(result)
      return
    }
    if (
      method === 'terminals.create' ||
      method === 'terminals.signIn' ||
      method === 'terminals.restart'
    ) {
      this.applyTerminalInfo(result)
    }
  }

  private applySessionSummary(summary: unknown): boolean {
    if (typeof summary !== 'object' || summary === null) return false
    const id = (summary as { id?: unknown }).id
    if (typeof id !== 'string') return false
    if (isActiveRemoteSession(summary)) {
      this.activeSessions.add(id)
      return false
    }
    return this.activeSessions.delete(id)
  }

  private applyTerminalInfo(info: unknown): boolean {
    if (typeof info !== 'object' || info === null) return false
    const id = (info as { id?: unknown }).id
    if (typeof id !== 'string') return false
    if (isBusyRemoteTerminal(info)) {
      this.busyTerminals.add(id)
      return false
    }
    return this.busyTerminals.delete(id)
  }

  private async checkIdle(): Promise<void> {
    if (!this.options.isOnline() || this.probing) return
    const timeoutMs = this.options.timeoutMs()
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    if (this.hasActiveWork()) {
      this.lastActivityAt = this.now()
      this.reschedule()
      return
    }
    if (this.now() - this.lastActivityAt < timeoutMs) {
      this.reschedule()
      return
    }

    const gen = this.generation
    const activityBeforeProbe = this.lastActivityAt
    if (this.options.probeRemoteBusy) {
      this.probing = true
      try {
        const probeTimeout = this.options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
        const result = await raceTimeout(this.options.probeRemoteBusy(), probeTimeout)
        if (gen !== this.generation || !this.options.isOnline()) return
        if (result?.sessions) this.reconcileSessions(result.sessions)
        if (result?.terminals) this.reconcileTerminals(result.terminals)
      } catch {
        if (gen !== this.generation || !this.options.isOnline()) return
      } finally {
        if (gen === this.generation) this.probing = false
      }
    }

    if (gen !== this.generation || !this.options.isOnline()) return
    const currentTimeoutMs = this.options.timeoutMs()
    if (!Number.isFinite(currentTimeoutMs) || currentTimeoutMs <= 0) return
    if (
      this.lastActivityAt !== activityBeforeProbe ||
      this.hasActiveWork() ||
      this.now() - this.lastActivityAt < currentTimeoutMs
    ) {
      if (this.hasActiveWork()) this.lastActivityAt = this.now()
      this.reschedule()
      return
    }
    this.options.onIdleDisconnect()
  }
}

function raceTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), timeoutMs)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

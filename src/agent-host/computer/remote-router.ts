// Routes `computer_*` MCP tool calls and session control actions (`take-over`, `hand-back`,
// `stop`, `release`) either to this computer's local `ComputerUse` service or across the encrypted
// `HostBridge` to a paired desktop host when the optional `host` argument targets another computer.

import { randomUUID } from 'node:crypto'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  isComputerScreenToolName,
  isComputerToolName,
  type ComputerHold,
  type ComputerScreenToolName,
  type ComputerToolErrorCode,
  type ComputerToolErrorReason,
  type RemoteComputerCallResult,
  type RemoteComputerCaller,
  type RemoteComputerControlAction,
  type RemoteComputerHoldSnapshot,
} from '@shared/computer-use'
import type { HostBridgeAnswer, HostBridgeCall, HostBridgeRef } from '@shared/host-dispatch'
import { hostReachable, unreachableText } from '@shared/host-reach'
import type { ComputerUseView } from '@shared/thread'
import { HostError } from '../errors'
import type { LogFn } from '../storage'
import type { ComputerUse } from './service'
import { ComputerToolError, extractComputerHost } from './tools'

export interface ComputerToolsRouterDeps {
  local: ComputerUse | null
  /** Whether Computer use is currently enabled in host settings (defaults to local service state). */
  enabled?(): boolean
  resolveHost(hostRef: string): Promise<HostBridgeRef>
  bridge(call: HostBridgeCall): Promise<HostBridgeAnswer>
  localHostName(): string
  /** Same local turn-refusal policy (e.g. untrusted isolated Bot sessions cannot pivot remotely). */
  turnRefusal(sessionId: string): string | null
  sessionTitle(sessionId: string): string
  agent(sessionId: string): { id: string; name: string }
  using(sessionId: string, view: ComputerUseView | null): void
  stopped(sessionId: string): void
  /** Publishes an outgoing remote-target hold so the calling host registers global stop shortcut. */
  held?(hold: ComputerHold | null): void
  log: LogFn
}

interface ActiveRemoteHold {
  hostId: string
  hostName: string
  hold: RemoteComputerHoldSnapshot
}

interface PendingRemoteCall {
  hostId: string
  hostName: string
  count: number
}

interface AppliedRemoteControl {
  seq: number
  hostId: string
  action: 'take-over' | 'hand-back' | 'stop'
}

interface PendingRelease {
  hostName: string
  inFlight: Promise<boolean> | null
}

type RemoteControlOutcome =
  | { ok: true; hold: RemoteComputerHoldSnapshot | null }
  | { ok: false; code: 'offline' | 'failed'; message: string }

function failure(
  code: ComputerToolErrorCode,
  message: string,
  reason?: ComputerToolErrorReason,
): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { code, message, ...(reason ? { reason } : {}) },
    isError: true,
  }
}

function stoppedError(hostName?: string): CallToolResult {
  const message = hostName
    ? `Computer use on “${hostName}” was stopped by the user for this turn (user stop, not a ` +
      'pairing permission limit or offline host). Wait for their next message before using ' +
      `“${hostName}” again.`
    : 'Computer use was stopped by the user for this turn (user stop, not a settings or ' +
      'permission limit). Wait for their next message before using the computer again.'
  return failure('stopped', message, 'user_stopped')
}

function toView(
  hold: RemoteComputerHoldSnapshot,
  remoteHost: { hostId: string; hostName: string } | null,
): ComputerUseView {
  return {
    app: hold.app,
    appPath: hold.appPath,
    action: hold.action,
    control: hold.control,
    ...(hold.ask !== undefined ? { ask: hold.ask } : {}),
    ...(hold.surface !== undefined ? { surface: hold.surface } : {}),
    window: hold.window,
    act: hold.act,
    ...(remoteHost ? { remoteHost } : {}),
  }
}

export class ComputerToolsRouter {
  /** Unique router instance prefix so per-turn tokens stay distinct across restarts. */
  private readonly instanceId = randomUUID().replaceAll('-', '').slice(0, 12)
  /** Which paired remote computer each local session currently holds, if any. */
  private readonly activeRemote = new Map<string, ActiveRemoteHold>()
  /** In-flight remote calls so control actions still reach a host before the first call settles. */
  private readonly pendingRemote = new Map<string, PendingRemoteCall>()
  /** Local sessions holding this computer via full-screen Remote Desktop vision. */
  private readonly activeLocalScreen = new Set<string>()
  /** Remote hosts stopped by the user during a local session's current turn (hostId -> hostName). */
  private readonly stoppedRemote = new Map<string, Map<string, string>>()
  /** Local sessions stopped from local full-screen vision for the current turn. */
  private readonly stoppedLocalScreen = new Set<string>()
  /** Releases still in flight or needing retry before the next turn calls the same remote host. */
  private readonly pendingReleaseRemote = new Map<string, Map<string, PendingRelease>>()
  /** Local screen releases still in flight or needing retry before the next turn calls again. */
  private readonly pendingReleaseLocalScreen = new Map<
    string,
    { inFlight: Promise<boolean> | null }
  >()
  /** Per-session sequence bumped on each control action to drop stale out-of-order replies. */
  private readonly controlSeq = new Map<string, number>()
  /** Per-session sequence bumped on turn end so late replies never resurrect a finished turn. */
  private readonly turnSeq = new Map<string, number>()
  /** Latest confirmed remote control action per session for reconciling overlapping calls. */
  private readonly appliedControl = new Map<string, AppliedRemoteControl>()

  constructor(private readonly deps: ComputerToolsRouterDeps) {}

  /** Whether Computer use is currently enabled on this host. */
  enabled(): boolean {
    return this.deps.enabled ? this.deps.enabled() : (this.deps.local?.isEnabled() ?? true)
  }

  async call(sessionId: string, name: string, input: unknown): Promise<CallToolResult> {
    let hostRef: string | null
    let rest: Record<string, unknown>
    try {
      const extracted = extractComputerHost(input)
      hostRef = extracted.host
      rest = extracted.rest
    } catch (error) {
      if (error instanceof ComputerToolError) return failure(error.code, error.message)
      return failure('invalid', (error as Error)?.message ?? String(error))
    }

    if (!isComputerToolName(name)) {
      return failure('invalid', `Unknown tool ${name}.`)
    }

    if (!this.enabled()) {
      return failure(
        'unavailable',
        'Computer use is disabled in Kettu settings. Turn on “Allow agents to use this computer” in Settings › Permissions › Computer use first.',
        'host_disabled',
      )
    }

    if (!hostRef) {
      if (isComputerScreenToolName(name)) {
        return this.callLocalScreen(sessionId, name, rest)
      }
      if (!this.deps.local) {
        return failure(
          'unavailable',
          'Computer use is not available on this host: pass host to target a paired desktop computer.',
          'host_disabled',
        )
      }
      return this.deps.local.call(sessionId, name, rest)
    }

    const refusal = this.deps.turnRefusal(sessionId)
    if (refusal) return failure('unavailable', refusal, 'session_state')

    let target: HostBridgeRef
    try {
      target = await this.deps.resolveHost(hostRef)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return failure('unavailable', message, 'host_offline')
    }

    if (target.self || target.hostId === null) {
      if (isComputerScreenToolName(name)) {
        return this.callLocalScreen(sessionId, name, rest)
      }
      if (!this.deps.local) {
        return failure(
          'unavailable',
          'Computer use is not available on this host: it runs in the Kettu desktop app.',
          'host_disabled',
        )
      }
      return this.deps.local.call(sessionId, name, rest)
    }

    if (!hostReachable(target)) {
      const offline = `Computer “${target.name}” is offline.`
      return failure('unavailable', unreachableText(target, offline), 'host_offline')
    }

    if (this.stoppedRemote.get(sessionId)?.has(target.hostId)) {
      return stoppedError(target.name)
    }

    // Ensure any prior turn's release for this host completes (or retries if previously offline)
    // before the new turn's call reaches the target host.
    await this.flushPendingRemoteRelease(sessionId, target.hostId, target.name)
    if (this.stoppedRemote.get(sessionId)?.has(target.hostId)) {
      return stoppedError(target.name)
    }

    // If this session held a different remote computer earlier in the turn, release the old one.
    const previous = this.activeRemote.get(sessionId)
    if (previous && previous.hostId !== target.hostId) {
      this.activeRemote.delete(sessionId)
      this.deps.using(sessionId, null)
      this.publishOutgoingHold()
      void this.dispatchRemoteRelease(sessionId, previous.hostId, previous.hostName)
    }

    const caller = this.callerOf(sessionId)
    const callTurnSeq = this.turnSeq.get(sessionId) ?? 0
    const callControlSeq = this.controlSeq.get(sessionId) ?? 0
    this.trackPendingRemote(sessionId, target.hostId, target.name)

    let answer: HostBridgeAnswer
    try {
      answer = await this.deps.bridge({
        kind: 'computer_call',
        hostId: target.hostId,
        caller,
        tool: name,
        input: rest,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return failure('failed', `Remote computer use failed on “${target.name}”: ${message}`)
    } finally {
      this.releasePendingRemote(sessionId, target.hostId)
    }

    if (!answer.ok) {
      const code: ComputerToolErrorCode =
        answer.code === 'offline' ? 'unavailable' : answer.code === 'conflict' ? 'busy' : 'failed'
      return failure(code, answer.message)
    }

    const remote = answer.data as RemoteComputerCallResult
    const errorCode =
      remote.isError &&
      remote.structuredContent &&
      typeof remote.structuredContent.code === 'string'
        ? remote.structuredContent.code
        : null

    const turnActive = (this.turnSeq.get(sessionId) ?? 0) === callTurnSeq
    const alreadyStopped = this.stoppedRemote.get(sessionId)?.has(target.hostId) === true
    if (turnActive && !alreadyStopped) {
      if (errorCode === 'stopped') {
        const stopped = this.stoppedRemote.get(sessionId) ?? new Map<string, string>()
        stopped.set(target.hostId, target.name)
        this.stoppedRemote.set(sessionId, stopped)
        if (this.activeRemote.get(sessionId)?.hostId === target.hostId) {
          this.activeRemote.delete(sessionId)
          this.deps.using(sessionId, null)
          this.publishOutgoingHold()
        }
      } else if (remote.hold) {
        if (!this.isStaleCallHold(sessionId, target.hostId, callControlSeq, remote.hold)) {
          const remoteHost = { hostId: target.hostId, hostName: target.name }
          this.activeRemote.set(sessionId, { ...remoteHost, hold: remote.hold })
          this.deps.using(sessionId, toView(remote.hold, remoteHost))
          this.publishOutgoingHold()
        }
      } else if (
        (this.controlSeq.get(sessionId) ?? 0) === callControlSeq &&
        this.activeRemote.get(sessionId)?.hostId === target.hostId
      ) {
        this.activeRemote.delete(sessionId)
        this.deps.using(sessionId, null)
        this.publishOutgoingHold()
      }
    }

    return {
      content: remote.content,
      ...(remote.structuredContent ? { structuredContent: remote.structuredContent } : {}),
      ...(remote.isError ? { isError: true } : {}),
    }
  }

  /** Forwards Take over / Hand back / Stop from the local composer row or shortcut to remote or local screen holds. */
  async control(sessionId: string, action: 'take-over' | 'hand-back' | 'stop'): Promise<void> {
    const seq = this.bumpControlSeq(sessionId)
    const turnSeq = this.turnSeq.get(sessionId) ?? 0
    const tasks: Promise<void>[] = []

    if (this.activeLocalScreen.has(sessionId)) {
      if (action === 'stop') {
        this.stoppedLocalScreen.add(sessionId)
        this.activeLocalScreen.delete(sessionId)
        this.deps.using(sessionId, null)
        this.deps.stopped(sessionId)
        tasks.push(this.sendLocalScreenControl(sessionId, 'stop').then(() => {}))
      } else {
        tasks.push(
          this.sendLocalScreenControl(sessionId, action).then((result) => {
            if (!result.ok) {
              throw new HostError(
                result.code === 'offline' ? 'unavailable' : 'internal',
                result.message,
              )
            }
            if (
              (this.turnSeq.get(sessionId) ?? 0) !== turnSeq ||
              (this.controlSeq.get(sessionId) ?? 0) !== seq ||
              !this.activeLocalScreen.has(sessionId)
            ) {
              return
            }
            if (result.hold) {
              this.deps.using(sessionId, toView(result.hold, null))
            } else {
              this.activeLocalScreen.delete(sessionId)
              this.deps.using(sessionId, null)
            }
          }),
        )
      }
    }

    const active = this.activeRemote.get(sessionId)
    const target = active ?? this.pendingRemote.get(sessionId)
    if (target) {
      if (action === 'stop') {
        const stopped = this.stoppedRemote.get(sessionId) ?? new Map<string, string>()
        stopped.set(target.hostId, target.hostName)
        this.stoppedRemote.set(sessionId, stopped)
        this.appliedControl.set(sessionId, { seq, hostId: target.hostId, action: 'stop' })
        if (active) {
          this.activeRemote.delete(sessionId)
          this.deps.using(sessionId, null)
          this.publishOutgoingHold()
        }
        this.deps.stopped(sessionId)
        tasks.push(
          this.sendRemoteControl(target.hostId, target.hostName, sessionId, 'stop').then(() => {}),
        )
      } else {
        tasks.push(
          this.sendRemoteControl(target.hostId, target.hostName, sessionId, action).then(
            (result) => {
              if (!result.ok) {
                throw new HostError(
                  result.code === 'offline' ? 'unavailable' : 'internal',
                  result.message,
                )
              }
              if (
                (this.turnSeq.get(sessionId) ?? 0) !== turnSeq ||
                (this.controlSeq.get(sessionId) ?? 0) !== seq ||
                this.stoppedRemote.get(sessionId)?.has(target.hostId)
              ) {
                return
              }
              const current = this.activeRemote.get(sessionId)
              if (current && current.hostId !== target.hostId) return
              this.appliedControl.set(sessionId, { seq, hostId: target.hostId, action })
              if (result.hold) {
                this.activeRemote.set(sessionId, {
                  hostId: target.hostId,
                  hostName: target.hostName,
                  hold: result.hold,
                })
                this.deps.using(
                  sessionId,
                  toView(result.hold, { hostId: target.hostId, hostName: target.hostName }),
                )
                this.publishOutgoingHold()
                if (action === 'hand-back' && result.hold.control === 'you') {
                  throw new HostError(
                    'internal',
                    `Computer control on “${target.hostName}” is still held by the user.`,
                  )
                }
              } else if (current?.hostId === target.hostId) {
                this.activeRemote.delete(sessionId)
                this.deps.using(sessionId, null)
                this.publishOutgoingHold()
              }
            },
          ),
        )
      }
    }

    if (tasks.length > 0) await Promise.all(tasks)
  }

  /** Releases any remote or local screen hold (including stopped ones) when the turn ends. */
  turnEnded(sessionId: string): void {
    this.turnSeq.set(sessionId, (this.turnSeq.get(sessionId) ?? 0) + 1)
    this.bumpControlSeq(sessionId)
    this.appliedControl.delete(sessionId)
    const pending = this.pendingRemote.get(sessionId)
    this.pendingRemote.delete(sessionId)
    const stoppedRemotes = this.stoppedRemote.get(sessionId)
    this.stoppedRemote.delete(sessionId)
    const wasStoppedLocal = this.stoppedLocalScreen.delete(sessionId)
    const wasActiveLocal = this.activeLocalScreen.delete(sessionId)
    if (wasActiveLocal) {
      this.deps.using(sessionId, null)
    }
    if (wasActiveLocal || wasStoppedLocal) {
      void this.dispatchLocalScreenRelease(sessionId)
    }
    const active = this.activeRemote.get(sessionId)
    if (active) {
      this.activeRemote.delete(sessionId)
      this.deps.using(sessionId, null)
      this.publishOutgoingHold()
    }
    const hostsToRelease = new Map<string, string>()
    if (active) hostsToRelease.set(active.hostId, active.hostName)
    if (pending) hostsToRelease.set(pending.hostId, pending.hostName)
    if (stoppedRemotes) {
      for (const [hostId, hostName] of stoppedRemotes) hostsToRelease.set(hostId, hostName)
    }
    for (const [hostId, hostName] of hostsToRelease) {
      void this.dispatchRemoteRelease(sessionId, hostId, hostName)
    }
  }

  /** Cleans up when the local session leaves memory. */
  forget(sessionId: string): void {
    this.turnEnded(sessionId)
    this.pendingReleaseRemote.delete(sessionId)
    this.pendingReleaseLocalScreen.delete(sessionId)
    this.turnSeq.delete(sessionId)
    this.controlSeq.delete(sessionId)
  }

  /** Releases every active or stopped remote or local screen hold when the host shuts down. */
  async shutdown(): Promise<void> {
    const remoteTargets = new Map<string, { sessionId: string; hostId: string; hostName: string }>()
    const addRemote = (sessionId: string, hostId: string, hostName: string) => {
      remoteTargets.set(`${sessionId}\0${hostId}`, { sessionId, hostId, hostName })
    }
    for (const [sessionId, active] of this.activeRemote) {
      addRemote(sessionId, active.hostId, active.hostName)
    }
    for (const [sessionId, pending] of this.pendingRemote) {
      addRemote(sessionId, pending.hostId, pending.hostName)
    }
    for (const [sessionId, stopped] of this.stoppedRemote) {
      for (const [hostId, hostName] of stopped) addRemote(sessionId, hostId, hostName)
    }
    for (const [sessionId, pendingMap] of this.pendingReleaseRemote) {
      for (const [hostId, entry] of pendingMap) addRemote(sessionId, hostId, entry.hostName)
    }
    const localEntries = new Set<string>([
      ...this.activeLocalScreen,
      ...this.stoppedLocalScreen,
      ...this.pendingReleaseLocalScreen.keys(),
    ])
    this.activeRemote.clear()
    this.pendingRemote.clear()
    this.activeLocalScreen.clear()
    this.stoppedRemote.clear()
    this.stoppedLocalScreen.clear()
    this.pendingReleaseRemote.clear()
    this.pendingReleaseLocalScreen.clear()
    this.appliedControl.clear()
    this.controlSeq.clear()
    this.turnSeq.clear()
    this.publishOutgoingHold()
    await Promise.allSettled([
      ...[...remoteTargets.values()].map(({ sessionId, hostId, hostName }) =>
        this.sendRemoteControl(hostId, hostName, sessionId, 'release'),
      ),
      ...[...localEntries].map((sessionId) => this.sendLocalScreenControl(sessionId, 'release')),
    ])
  }

  private callerOf(sessionId: string): RemoteComputerCaller {
    const agent = this.deps.agent(sessionId)
    const turnSeq = this.turnSeq.get(sessionId) ?? 0
    return {
      sourceHostName: this.deps.localHostName() || 'Paired computer',
      sourceSessionId: sessionId,
      agentId: agent.id,
      agentName: agent.name || 'Agent',
      sessionTitle: this.deps.sessionTitle(sessionId) || 'Untitled',
      turnId: `${this.instanceId}:${turnSeq}`,
    }
  }

  private async callLocalScreen(
    sessionId: string,
    tool: ComputerScreenToolName,
    input: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const refusal = this.deps.turnRefusal(sessionId)
    if (refusal) return failure('unavailable', refusal, 'session_state')
    if (this.stoppedLocalScreen.has(sessionId)) return stoppedError()
    await this.flushPendingLocalScreenRelease(sessionId)
    if (this.stoppedLocalScreen.has(sessionId)) return stoppedError()

    let answer: HostBridgeAnswer
    try {
      answer = await this.deps.bridge({
        kind: 'remote_desktop_agent_call',
        deviceId: 'local',
        caller: this.callerOf(sessionId),
        tool,
        input,
      })
    } catch (error) {
      return failure(
        'failed',
        `Screen vision action failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }

    if (!answer.ok) {
      const code: ComputerToolErrorCode =
        answer.code === 'offline' ? 'unavailable' : answer.code === 'conflict' ? 'busy' : 'failed'
      return failure(code, answer.message)
    }

    const result = answer.data as RemoteComputerCallResult
    const errorCode =
      result.isError &&
      result.structuredContent &&
      typeof result.structuredContent.code === 'string'
        ? result.structuredContent.code
        : null

    if (errorCode === 'stopped') {
      this.stoppedLocalScreen.add(sessionId)
      if (this.activeLocalScreen.delete(sessionId)) {
        this.deps.using(sessionId, null)
      }
    } else if (result.hold) {
      this.activeLocalScreen.add(sessionId)
      this.deps.using(sessionId, toView(result.hold, null))
    } else if (this.activeLocalScreen.delete(sessionId)) {
      this.deps.using(sessionId, null)
    }

    return {
      content: result.content,
      ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
      ...(result.isError ? { isError: true } : {}),
    }
  }

  private publishOutgoingHold(): void {
    if (!this.deps.held) return
    const latest = [...this.activeRemote.entries()].at(-1)
    if (!latest) {
      this.deps.held(null)
      return
    }
    const [sessionId, active] = latest
    const agent = this.deps.agent(sessionId)
    this.deps.held({
      sessionId,
      agentId: agent.id,
      agentName: agent.name || 'Agent',
      targetHostName: active.hostName,
      app: active.hold.app,
      appPath: null,
      window: null,
      control: active.hold.control,
      act: active.hold.act,
    })
  }

  private bumpControlSeq(sessionId: string): number {
    const next = (this.controlSeq.get(sessionId) ?? 0) + 1
    this.controlSeq.set(sessionId, next)
    return next
  }

  private trackPendingRemote(sessionId: string, hostId: string, hostName: string): void {
    const existing = this.pendingRemote.get(sessionId)
    if (existing && existing.hostId === hostId) {
      existing.count += 1
      existing.hostName = hostName
      return
    }
    this.pendingRemote.set(sessionId, { hostId, hostName, count: 1 })
  }

  private releasePendingRemote(sessionId: string, hostId: string): void {
    const existing = this.pendingRemote.get(sessionId)
    if (!existing || existing.hostId !== hostId) return
    if (existing.count <= 1) this.pendingRemote.delete(sessionId)
    else existing.count -= 1
  }

  private isStaleCallHold(
    sessionId: string,
    hostId: string,
    callControlSeq: number,
    hold: RemoteComputerHoldSnapshot,
  ): boolean {
    const applied = this.appliedControl.get(sessionId)
    if (!applied || applied.seq <= callControlSeq || applied.hostId !== hostId) return false
    return applied.action === 'hand-back' && hold.control === 'you'
  }

  private dispatchRemoteRelease(
    sessionId: string,
    hostId: string,
    hostName: string,
  ): Promise<boolean> {
    const byHost = this.pendingReleaseRemote.get(sessionId) ?? new Map<string, PendingRelease>()
    const entry: PendingRelease = { hostName, inFlight: null }
    byHost.set(hostId, entry)
    this.pendingReleaseRemote.set(sessionId, byHost)
    const run = this.sendRemoteControl(hostId, hostName, sessionId, 'release').then((result) => {
      const currentMap = this.pendingReleaseRemote.get(sessionId)
      if (currentMap?.get(hostId) !== entry) return result.ok
      if (result.ok) {
        currentMap.delete(hostId)
        if (currentMap.size === 0) this.pendingReleaseRemote.delete(sessionId)
      } else {
        entry.inFlight = null
      }
      return result.ok
    })
    entry.inFlight = run
    return run
  }

  private async flushPendingRemoteRelease(
    sessionId: string,
    hostId: string,
    hostName: string,
  ): Promise<void> {
    const entry = this.pendingReleaseRemote.get(sessionId)?.get(hostId)
    if (!entry) return
    if (entry.inFlight) {
      const ok = await entry.inFlight
      if (ok || this.pendingReleaseRemote.get(sessionId)?.get(hostId) !== entry) return
    }
    await this.dispatchRemoteRelease(sessionId, hostId, hostName)
  }

  private dispatchLocalScreenRelease(sessionId: string): Promise<boolean> {
    const entry: { inFlight: Promise<boolean> | null } = { inFlight: null }
    this.pendingReleaseLocalScreen.set(sessionId, entry)
    const run = this.sendLocalScreenControl(sessionId, 'release').then((result) => {
      if (this.pendingReleaseLocalScreen.get(sessionId) !== entry) return result.ok
      if (result.ok) this.pendingReleaseLocalScreen.delete(sessionId)
      else entry.inFlight = null
      return result.ok
    })
    entry.inFlight = run
    return run
  }

  private async flushPendingLocalScreenRelease(sessionId: string): Promise<void> {
    const entry = this.pendingReleaseLocalScreen.get(sessionId)
    if (!entry) return
    if (entry.inFlight) {
      const ok = await entry.inFlight
      if (ok || this.pendingReleaseLocalScreen.get(sessionId) !== entry) return
    }
    await this.dispatchLocalScreenRelease(sessionId)
  }

  private async sendLocalScreenControl(
    sourceSessionId: string,
    action: RemoteComputerControlAction,
  ): Promise<RemoteControlOutcome> {
    try {
      const answer = await this.deps.bridge({
        kind: 'remote_desktop_agent_control',
        deviceId: 'local',
        sourceSessionId,
        action,
      })
      if (!answer.ok) {
        return {
          ok: false,
          code: answer.code === 'offline' ? 'offline' : 'failed',
          message: answer.message || `Screen control (${action}) failed.`,
        }
      }
      const hold =
        typeof answer.data === 'object' && answer.data !== null
          ? ((answer.data as { hold?: RemoteComputerHoldSnapshot | null }).hold ?? null)
          : null
      return { ok: true, hold }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return { ok: false, code: 'failed', message: `Screen control (${action}) failed: ${detail}` }
    }
  }

  private async sendRemoteControl(
    hostId: string,
    hostName: string,
    sourceSessionId: string,
    action: RemoteComputerControlAction,
  ): Promise<RemoteControlOutcome> {
    try {
      const answer = await this.deps.bridge({
        kind: 'computer_control',
        hostId,
        sourceSessionId,
        action,
      })
      if (!answer.ok) {
        this.deps.log(
          'warn',
          `Remote computer control (${action}) on host ${hostId} failed: ${answer.message}`,
        )
        return {
          ok: false,
          code: answer.code === 'offline' ? 'offline' : 'failed',
          message: answer.message || `Remote computer control (${action}) failed on “${hostName}”.`,
        }
      }
      const hold =
        typeof answer.data === 'object' && answer.data !== null
          ? ((answer.data as { hold?: RemoteComputerHoldSnapshot | null }).hold ?? null)
          : null
      return { ok: true, hold }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.deps.log(
        'warn',
        `Remote computer control (${action}) on host ${hostId} failed: ${detail}`,
      )
      return {
        ok: false,
        code: 'failed',
        message: `Remote computer control (${action}) failed on “${hostName}”: ${detail}`,
      }
    }
  }
}

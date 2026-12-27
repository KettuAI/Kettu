// Routes `computer_*` MCP tool calls and session control actions (`take-over`, `hand-back`,
// `stop`, `release`) either to this computer's local `ComputerUse` service or across the encrypted
// `HostBridge` to a paired desktop host when the optional `host` argument targets another computer.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  isComputerScreenToolName,
  isComputerToolName,
  type ComputerHold,
  type ComputerScreenToolName,
  type ComputerToolErrorCode,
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

type RemoteControlOutcome =
  | { ok: true; hold: RemoteComputerHoldSnapshot | null }
  | { ok: false; code: 'offline' | 'failed'; message: string }

function failure(code: ComputerToolErrorCode, message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { code, message },
    isError: true,
  }
}

function stoppedError(): CallToolResult {
  return failure(
    'stopped',
    'The user stopped computer use for this turn. Wait for their next message before using the ' +
      'computer again.',
  )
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
  /** Which paired remote computer each local session currently holds, if any. */
  private readonly activeRemote = new Map<string, ActiveRemoteHold>()
  /** In-flight remote calls so control actions still reach a host before the first call settles. */
  private readonly pendingRemote = new Map<string, PendingRemoteCall>()
  /** Local sessions holding this computer via full-screen Remote Desktop vision. */
  private readonly activeLocalScreen = new Set<string>()
  /** Remote hosts stopped by the user during a local session's current turn. */
  private readonly stoppedRemote = new Map<string, Set<string>>()
  /** Local sessions stopped from local full-screen vision for the current turn. */
  private readonly stoppedLocalScreen = new Set<string>()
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
        )
      }
      return this.deps.local.call(sessionId, name, rest)
    }

    const refusal = this.deps.turnRefusal(sessionId)
    if (refusal) return failure('unavailable', refusal)

    let target: HostBridgeRef
    try {
      target = await this.deps.resolveHost(hostRef)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return failure('unavailable', message)
    }

    if (target.self || target.hostId === null) {
      if (isComputerScreenToolName(name)) {
        return this.callLocalScreen(sessionId, name, rest)
      }
      if (!this.deps.local) {
        return failure(
          'unavailable',
          'Computer use is not available on this host: it runs in the Kettu desktop app.',
        )
      }
      return this.deps.local.call(sessionId, name, rest)
    }

    if (!hostReachable(target)) {
      const offline = `Computer “${target.name}” is offline.`
      return failure('unavailable', unreachableText(target, offline))
    }

    if (this.stoppedRemote.get(sessionId)?.has(target.hostId)) {
      return stoppedError()
    }

    // If this session held a different remote computer earlier in the turn, release the old one.
    const previous = this.activeRemote.get(sessionId)
    if (previous && previous.hostId !== target.hostId) {
      this.activeRemote.delete(sessionId)
      this.deps.using(sessionId, null)
      this.publishOutgoingHold()
      void this.sendRemoteControl(previous.hostId, previous.hostName, sessionId, 'release')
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
        const set = this.stoppedRemote.get(sessionId) ?? new Set<string>()
        set.add(target.hostId)
        this.stoppedRemote.set(sessionId, set)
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
        const set = this.stoppedRemote.get(sessionId) ?? new Set<string>()
        set.add(target.hostId)
        this.stoppedRemote.set(sessionId, set)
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

  /** Releases any remote or local screen hold when the local session's turn ends. */
  turnEnded(sessionId: string): void {
    this.turnSeq.set(sessionId, (this.turnSeq.get(sessionId) ?? 0) + 1)
    this.bumpControlSeq(sessionId)
    this.appliedControl.delete(sessionId)
    this.pendingRemote.delete(sessionId)
    this.stoppedRemote.delete(sessionId)
    this.stoppedLocalScreen.delete(sessionId)
    if (this.activeLocalScreen.delete(sessionId)) {
      this.deps.using(sessionId, null)
      void this.sendLocalScreenControl(sessionId, 'release')
    }
    const active = this.activeRemote.get(sessionId)
    if (!active) return
    this.activeRemote.delete(sessionId)
    this.deps.using(sessionId, null)
    this.publishOutgoingHold()
    void this.sendRemoteControl(active.hostId, active.hostName, sessionId, 'release')
  }

  /** Cleans up when the local session leaves memory. */
  forget(sessionId: string): void {
    this.turnEnded(sessionId)
    this.turnSeq.delete(sessionId)
    this.controlSeq.delete(sessionId)
  }

  /** Releases every active remote or local screen hold when the host shuts down. */
  async shutdown(): Promise<void> {
    const remoteEntries = [...this.activeRemote.entries()]
    const localEntries = [...this.activeLocalScreen]
    this.activeRemote.clear()
    this.pendingRemote.clear()
    this.activeLocalScreen.clear()
    this.stoppedRemote.clear()
    this.stoppedLocalScreen.clear()
    this.appliedControl.clear()
    this.controlSeq.clear()
    this.turnSeq.clear()
    this.publishOutgoingHold()
    await Promise.allSettled([
      ...remoteEntries.map(([sessionId, active]) =>
        this.sendRemoteControl(active.hostId, active.hostName, sessionId, 'release'),
      ),
      ...localEntries.map((sessionId) => this.sendLocalScreenControl(sessionId, 'release')),
    ])
  }

  private callerOf(sessionId: string): RemoteComputerCaller {
    const agent = this.deps.agent(sessionId)
    return {
      sourceHostName: this.deps.localHostName() || 'Paired computer',
      sourceSessionId: sessionId,
      agentId: agent.id,
      agentName: agent.name || 'Agent',
      sessionTitle: this.deps.sessionTitle(sessionId) || 'Untitled',
    }
  }

  private async callLocalScreen(
    sessionId: string,
    tool: ComputerScreenToolName,
    input: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const refusal = this.deps.turnRefusal(sessionId)
    if (refusal) return failure('unavailable', refusal)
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

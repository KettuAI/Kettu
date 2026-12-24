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
  /** Local sessions holding this computer via full-screen Remote Desktop vision. */
  private readonly activeLocalScreen = new Set<string>()
  /** Remote hosts stopped by the user during a local session's current turn. */
  private readonly stoppedRemote = new Map<string, Set<string>>()
  /** Local sessions stopped from local full-screen vision for the current turn. */
  private readonly stoppedLocalScreen = new Set<string>()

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
      void this.sendRemoteControl(previous.hostId, sessionId, 'release')
    }

    const caller = this.callerOf(sessionId)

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
      const remoteHost = { hostId: target.hostId, hostName: target.name }
      this.activeRemote.set(sessionId, { ...remoteHost, hold: remote.hold })
      this.deps.using(sessionId, toView(remote.hold, remoteHost))
      this.publishOutgoingHold()
    } else if (this.activeRemote.get(sessionId)?.hostId === target.hostId) {
      this.activeRemote.delete(sessionId)
      this.deps.using(sessionId, null)
      this.publishOutgoingHold()
    }

    return {
      content: remote.content,
      ...(remote.structuredContent ? { structuredContent: remote.structuredContent } : {}),
      ...(remote.isError ? { isError: true } : {}),
    }
  }

  /** Forwards Take over / Hand back / Stop from the local composer row or shortcut to remote or local screen holds. */
  control(sessionId: string, action: 'take-over' | 'hand-back' | 'stop'): void {
    if (this.activeLocalScreen.has(sessionId)) {
      if (action === 'stop') {
        this.stoppedLocalScreen.add(sessionId)
        this.activeLocalScreen.delete(sessionId)
        this.deps.using(sessionId, null)
        this.deps.stopped(sessionId)
        void this.sendLocalScreenControl(sessionId, 'stop')
      } else {
        void this.sendLocalScreenControl(sessionId, action).then((hold) => {
          if (!this.activeLocalScreen.has(sessionId)) return
          if (hold) {
            this.deps.using(sessionId, toView(hold, null))
          } else {
            this.activeLocalScreen.delete(sessionId)
            this.deps.using(sessionId, null)
          }
        })
      }
    }
    const active = this.activeRemote.get(sessionId)
    if (!active) return
    if (action === 'stop') {
      const set = this.stoppedRemote.get(sessionId) ?? new Set<string>()
      set.add(active.hostId)
      this.stoppedRemote.set(sessionId, set)
      this.activeRemote.delete(sessionId)
      this.deps.using(sessionId, null)
      this.publishOutgoingHold()
      this.deps.stopped(sessionId)
      void this.sendRemoteControl(active.hostId, sessionId, 'stop')
      return
    }
    void this.sendRemoteControl(active.hostId, sessionId, action).then((hold) => {
      if (this.activeRemote.get(sessionId)?.hostId !== active.hostId) return
      if (hold) {
        this.activeRemote.set(sessionId, { ...active, hold })
        this.deps.using(
          sessionId,
          toView(hold, { hostId: active.hostId, hostName: active.hostName }),
        )
        this.publishOutgoingHold()
      } else {
        this.activeRemote.delete(sessionId)
        this.deps.using(sessionId, null)
        this.publishOutgoingHold()
      }
    })
  }

  /** Releases any remote or local screen hold when the local session's turn ends. */
  turnEnded(sessionId: string): void {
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
    void this.sendRemoteControl(active.hostId, sessionId, 'release')
  }

  /** Cleans up when the local session leaves memory. */
  forget(sessionId: string): void {
    this.turnEnded(sessionId)
  }

  /** Releases every active remote or local screen hold when the host shuts down. */
  async shutdown(): Promise<void> {
    const remoteEntries = [...this.activeRemote.entries()]
    const localEntries = [...this.activeLocalScreen]
    this.activeRemote.clear()
    this.activeLocalScreen.clear()
    this.stoppedRemote.clear()
    this.stoppedLocalScreen.clear()
    this.publishOutgoingHold()
    await Promise.allSettled([
      ...remoteEntries.map(([sessionId, active]) =>
        this.sendRemoteControl(active.hostId, sessionId, 'release'),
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

  private async sendLocalScreenControl(
    sourceSessionId: string,
    action: RemoteComputerControlAction,
  ): Promise<RemoteComputerHoldSnapshot | null> {
    try {
      const answer = await this.deps.bridge({
        kind: 'remote_desktop_agent_control',
        deviceId: 'local',
        sourceSessionId,
        action,
      })
      if (!answer.ok || typeof answer.data !== 'object' || answer.data === null) return null
      return (answer.data as { hold?: RemoteComputerHoldSnapshot | null }).hold ?? null
    } catch {
      return null
    }
  }

  private async sendRemoteControl(
    hostId: string,
    sourceSessionId: string,
    action: RemoteComputerControlAction,
  ): Promise<RemoteComputerHoldSnapshot | null> {
    try {
      const answer = await this.deps.bridge({
        kind: 'computer_control',
        hostId,
        sourceSessionId,
        action,
      })
      if (!answer.ok || typeof answer.data !== 'object' || answer.data === null) return null
      return (answer.data as { hold?: RemoteComputerHoldSnapshot | null }).hold ?? null
    } catch (error) {
      this.deps.log(
        'warn',
        `Remote computer control (${action}) on host ${hostId} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      return null
    }
  }
}

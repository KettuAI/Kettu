// Routes `computer_*` MCP tool calls and session control actions (`take-over`, `hand-back`,
// `stop`, `release`) either to this computer's local `ComputerUse` service or across the encrypted
// `HostBridge` to a paired desktop host when the optional `host` argument targets another computer.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  isComputerToolName,
  type ComputerToolErrorCode,
  type RemoteComputerCallResult,
  type RemoteComputerCaller,
  type RemoteComputerControlAction,
  type RemoteComputerHoldSnapshot,
} from '@shared/computer-use'
import type { HostBridgeAnswer, HostBridgeCall, HostBridgeTarget } from '@shared/host-dispatch'
import type { ComputerUseView } from '@shared/thread'
import type { LogFn } from '../storage'
import type { ComputerUse } from './service'
import { ComputerToolError, extractComputerHost } from './tools'

export interface ComputerToolsRouterDeps {
  local: ComputerUse | null
  resolveHost(hostRef: string): Promise<HostBridgeTarget>
  bridge(call: HostBridgeCall): Promise<HostBridgeAnswer>
  localHostName(): string
  /** Same local turn-refusal policy (e.g. untrusted isolated Bot sessions cannot pivot remotely). */
  turnRefusal(sessionId: string): string | null
  sessionTitle(sessionId: string): string
  agent(sessionId: string): { id: string; name: string }
  using(sessionId: string, view: ComputerUseView | null): void
  stopped(sessionId: string): void
  log: LogFn
}

interface ActiveRemoteHold {
  hostId: string
  hostName: string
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
  remoteHost: { hostId: string; hostName: string },
): ComputerUseView {
  return {
    app: hold.app,
    appPath: hold.appPath,
    action: hold.action,
    control: hold.control,
    window: hold.window,
    act: hold.act,
    remoteHost,
  }
}

export class ComputerToolsRouter {
  /** Which paired remote computer each local session currently holds, if any. */
  private readonly activeRemote = new Map<string, ActiveRemoteHold>()
  /** Remote hosts stopped by the user during a local session's current turn. */
  private readonly stoppedRemote = new Map<string, Set<string>>()

  constructor(private readonly deps: ComputerToolsRouterDeps) {}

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

    if (!hostRef) {
      if (!this.deps.local) {
        return failure(
          'unavailable',
          'Computer use is not available on this host: pass host to target a paired desktop computer.',
        )
      }
      return this.deps.local.call(sessionId, name, rest)
    }

    if (!isComputerToolName(name)) {
      return failure('invalid', `Unknown tool ${name}.`)
    }

    const refusal = this.deps.turnRefusal(sessionId)
    if (refusal) return failure('unavailable', refusal)

    let target: HostBridgeTarget
    try {
      target = await this.deps.resolveHost(hostRef)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return failure('unavailable', message)
    }

    if (target.self || target.hostId === null) {
      if (!this.deps.local) {
        return failure(
          'unavailable',
          'Computer use is not available on this host: it runs in the Kettu desktop app.',
        )
      }
      return this.deps.local.call(sessionId, name, rest)
    }

    if (!target.online) {
      return failure('unavailable', `Computer “${target.name}” is offline.`)
    }

    if (this.stoppedRemote.get(sessionId)?.has(target.hostId)) {
      return stoppedError()
    }

    // If this session held a different remote computer earlier in the turn, release the old one.
    const previous = this.activeRemote.get(sessionId)
    if (previous && previous.hostId !== target.hostId) {
      this.activeRemote.delete(sessionId)
      this.deps.using(sessionId, null)
      void this.sendRemoteControl(previous.hostId, sessionId, 'release')
    }

    const agent = this.deps.agent(sessionId)
    const caller: RemoteComputerCaller = {
      sourceHostName: this.deps.localHostName() || 'Paired computer',
      sourceSessionId: sessionId,
      agentId: agent.id,
      agentName: agent.name || 'Agent',
      sessionTitle: this.deps.sessionTitle(sessionId) || 'Untitled',
    }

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
      }
    } else if (remote.hold) {
      const remoteHost = { hostId: target.hostId, hostName: target.name }
      this.activeRemote.set(sessionId, remoteHost)
      this.deps.using(sessionId, toView(remote.hold, remoteHost))
    } else if (this.activeRemote.get(sessionId)?.hostId === target.hostId) {
      this.activeRemote.delete(sessionId)
      this.deps.using(sessionId, null)
    }

    return {
      content: remote.content,
      ...(remote.structuredContent ? { structuredContent: remote.structuredContent } : {}),
      ...(remote.isError ? { isError: true } : {}),
    }
  }

  /** Forwards Take over / Hand back / Stop from the local composer row or shortcut to a remote hold. */
  control(sessionId: string, action: 'take-over' | 'hand-back' | 'stop'): void {
    const active = this.activeRemote.get(sessionId)
    if (!active) return
    if (action === 'stop') {
      const set = this.stoppedRemote.get(sessionId) ?? new Set<string>()
      set.add(active.hostId)
      this.stoppedRemote.set(sessionId, set)
      this.activeRemote.delete(sessionId)
      this.deps.using(sessionId, null)
      this.deps.stopped(sessionId)
      void this.sendRemoteControl(active.hostId, sessionId, 'stop')
      return
    }
    void this.sendRemoteControl(active.hostId, sessionId, action).then((hold) => {
      if (this.activeRemote.get(sessionId)?.hostId !== active.hostId) return
      if (hold) {
        this.deps.using(sessionId, toView(hold, active))
      } else {
        this.activeRemote.delete(sessionId)
        this.deps.using(sessionId, null)
      }
    })
  }

  /** Releases any remote computer hold when the local session's turn ends. */
  turnEnded(sessionId: string): void {
    this.stoppedRemote.delete(sessionId)
    const active = this.activeRemote.get(sessionId)
    if (!active) return
    this.activeRemote.delete(sessionId)
    this.deps.using(sessionId, null)
    void this.sendRemoteControl(active.hostId, sessionId, 'release')
  }

  /** Cleans up when the local session leaves memory. */
  forget(sessionId: string): void {
    this.turnEnded(sessionId)
  }

  /** Releases every active remote computer hold when the host shuts down. */
  async shutdown(): Promise<void> {
    const entries = [...this.activeRemote.entries()]
    this.activeRemote.clear()
    this.stoppedRemote.clear()
    await Promise.allSettled(
      entries.map(([sessionId, active]) =>
        this.sendRemoteControl(active.hostId, sessionId, 'release'),
      ),
    )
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

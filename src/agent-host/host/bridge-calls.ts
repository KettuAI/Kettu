// The calls to paired computers this host sends through its parent, main or the daemon, which holds
// the connections: each ends after a limit, and what the parent still answers after it is used
// where it can be.

import type { BotRemoteAnswer, BotRemoteCall } from '@shared/bots'
import type { HostToMain } from '@shared/host-control'
import type { HostBridgeAnswer, HostBridgeCall } from '@shared/host-dispatch'
import { unansweredCall } from '@shared/host-reach'
import type { LogFn } from '../storage'
import {
  HOST_BRIDGE_CALL_TIMEOUT_MS,
  HOST_BRIDGE_CLEANUP_TIMEOUT_MS,
  HOST_BRIDGE_DISCOVERY_TIMEOUT_MS,
  HOST_BRIDGE_DISPATCH_TIMEOUT_MS,
  HOST_BRIDGE_UPLOAD_TIMEOUT_MS,
  LATE_REMOTE_DISPATCH_TTL_MS,
} from './timings'

/** A session a paired computer started for a Bot, told after the call for it had timed out. */
export interface LateDispatch {
  hostId: string
  botId: string
  requestId: string
  data: { sessionId?: unknown; branch?: unknown; worktree?: unknown; baseBranch?: unknown }
}

export interface BridgeCallsHost {
  send(message: HostToMain): void
  log: LogFn
  lateDispatch(late: LateDispatch): Promise<void>
  /** The Bots' list of computers, which came after its limit. */
  lateBotTargets(data: unknown): void
  /** The sessions' list of computers, which came after its limit; `hostsOnly` as asked. */
  lateTargets(data: unknown, hostsOnly: boolean): void
  /** Whether macOS paused the parent, which is then why it does not answer. */
  mainPaused(): boolean
}

/** Lists that timed out, by call, until the parent answers one or a newer one. */
class LateLists<T> {
  private readonly waiting = new Map<number, T>()

  add(callId: number, asked: T): void {
    this.waiting.set(callId, asked)
  }

  /** What the call asked when its answer is still news; older calls' answers no longer are. */
  take(callId: number): T | null {
    const asked = this.waiting.get(callId) ?? null
    this.answered(callId)
    return asked
  }

  answered(callId: number): void {
    for (const id of this.waiting.keys()) if (id <= callId) this.waiting.delete(id)
  }

  clear(): void {
    this.waiting.clear()
  }
}

const STOPPED = {
  ok: false,
  code: 'offline',
  message: 'Kettu stopped before the remote host answered.',
} as const

export class BridgeCalls {
  private readonly botCalls = new Map<
    number,
    { list: boolean; resolve: (answer: BotRemoteAnswer) => void }
  >()
  private readonly hostCalls = new Map<
    number,
    { list: boolean; resolve: (answer: HostBridgeAnswer) => void }
  >()
  /** Timed-out `dispatch_session` calls kept briefly, so a late reply still adopts its session. */
  private readonly lateDispatches = new Map<
    number,
    { hostId: string; botId: string; requestId: string; expiresAt: number }
  >()
  private readonly lateBotLists = new LateLists<true>()
  private readonly lateHostLists = new LateLists<{ hostsOnly: boolean }>()
  private nextCall = 1

  constructor(private readonly host: BridgeCallsHost) {}

  /** Forwards a cross-computer Bot bridge call to the parent. */
  callBots(call: BotRemoteCall): Promise<BotRemoteAnswer> {
    const callId = this.nextCall++
    const timeoutMs =
      call.kind === 'list_targets' ||
      call.kind === 'list_remote_bots' ||
      call.kind === 'account_context'
        ? HOST_BRIDGE_DISCOVERY_TIMEOUT_MS
        : call.kind === 'dispatch_session' || call.kind === 'move_bot'
          ? HOST_BRIDGE_DISPATCH_TIMEOUT_MS
          : HOST_BRIDGE_CALL_TIMEOUT_MS
    return new Promise<BotRemoteAnswer>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.botCalls.delete(callId)) return
        if (call.kind === 'list_targets') this.lateBotLists.add(callId, true)
        if (call.kind === 'dispatch_session' && call.bot.requestId) {
          const now = Date.now()
          for (const [id, entry] of this.lateDispatches) {
            if (entry.expiresAt <= now) this.lateDispatches.delete(id)
          }
          this.lateDispatches.set(callId, {
            hostId: call.hostId,
            botId: call.bot.botId,
            requestId: call.bot.requestId,
            expiresAt: now + LATE_REMOTE_DISPATCH_TTL_MS,
          })
        }
        const paused = this.host.mainPaused()
        const message = `Remote Bot bridge timed out after ${timeoutMs} ms (${call.kind}).`
        resolve({
          ok: false,
          code: 'timeout',
          message: unansweredCall(message, paused),
          ...(paused ? { paused } : {}),
        })
      }, timeoutMs)
      timer.unref?.()
      this.botCalls.set(callId, {
        list: call.kind === 'list_targets',
        resolve: (answer) => {
          clearTimeout(timer)
          resolve(answer)
        },
      })
      this.host.send({ type: 'host:bot-remote-call', callId, call })
    })
  }

  /** `bot-remote-result`: the parent's answer to a Bot bridge call. */
  botResult(callId: number, answer: BotRemoteAnswer): void {
    const pending = this.botCalls.get(callId)
    if (pending) {
      this.botCalls.delete(callId)
      if (pending.list && answer.ok) this.lateBotLists.answered(callId)
      pending.resolve(answer)
      return
    }
    if (this.lateBotLists.take(callId)) {
      if (answer.ok) this.host.lateBotTargets(answer.data)
      return
    }
    const late = this.lateDispatches.get(callId)
    if (!late) return
    this.lateDispatches.delete(callId)
    if (!answer.ok || !answer.data || typeof answer.data !== 'object') return
    const { hostId, botId, requestId } = late
    void this.host
      .lateDispatch({ hostId, botId, requestId, data: answer.data as LateDispatch['data'] })
      .catch((error: unknown) => {
        this.host.log(
          'warn',
          `Could not adopt late remote Bot dispatch ${requestId}: ${String(error)}`,
        )
      })
  }

  /** Forwards a cross-host bridge call to the parent. */
  callHost(call: HostBridgeCall): Promise<HostBridgeAnswer> {
    const callId = this.nextCall++
    const timeoutMs =
      call.kind === 'list_targets'
        ? HOST_BRIDGE_DISCOVERY_TIMEOUT_MS
        : call.kind === 'computer_call' || call.kind === 'remote_desktop_agent_call'
          ? 95_000
          : call.kind === 'upload_attachment'
            ? HOST_BRIDGE_UPLOAD_TIMEOUT_MS
            : call.kind === 'remove_attachments'
              ? HOST_BRIDGE_CLEANUP_TIMEOUT_MS
              : HOST_BRIDGE_CALL_TIMEOUT_MS
    return new Promise<HostBridgeAnswer>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.hostCalls.delete(callId)) return
        if (call.kind === 'list_targets') {
          this.lateHostLists.add(callId, { hostsOnly: call.hostsOnly === true })
        }
        const paused = this.host.mainPaused()
        const message = `Remote host bridge timed out after ${timeoutMs} ms (${call.kind}).`
        resolve({
          ok: false,
          code: 'offline',
          message: unansweredCall(message, paused),
          remoteCode: 'timeout',
          ...(paused ? { paused } : {}),
        })
      }, timeoutMs)
      timer.unref?.()
      this.hostCalls.set(callId, {
        list: call.kind === 'list_targets',
        resolve: (answer) => {
          clearTimeout(timer)
          resolve(answer)
        },
      })
      this.host.send({ type: 'host:bridge-call', callId, call })
    })
  }

  /** `host-bridge-result`: the parent's answer to a cross-host bridge call. */
  hostResult(callId: number, answer: HostBridgeAnswer): void {
    const pending = this.hostCalls.get(callId)
    if (pending) {
      this.hostCalls.delete(callId)
      if (pending.list && answer.ok) this.lateHostLists.answered(callId)
      pending.resolve(answer)
      return
    }
    const late = this.lateHostLists.take(callId)
    if (late && answer.ok) this.host.lateTargets(answer.data, late.hostsOnly)
  }

  /** Ends what is still waited for, as the host stops. */
  stop(): void {
    for (const { resolve } of this.botCalls.values()) resolve(STOPPED)
    this.botCalls.clear()
    this.lateDispatches.clear()
    this.lateBotLists.clear()
    for (const { resolve } of this.hostCalls.values()) resolve(STOPPED)
    this.hostCalls.clear()
    this.lateHostLists.clear()
  }
}

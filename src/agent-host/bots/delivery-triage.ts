// Coordinates Bot-first triage and chat-based settlement of waiting/stuck worktree deliveries.
// When a rule-based delivery stops short or fails a step and its completion report is routed to
// an active Bot chat, the delivery stays out of Waiting for you while that chat turn runs:
// - If the Bot chat finishes normally, the delivery settles as handled in chat (`passedAt`).
// - If reporting is skipped/fails, the Bot pauses, the chat is closed/archived, or the turn
//   fails/cancels, `triaging` clears so the card falls back to Waiting for you and notifies once.

import type { Bot, BotRequest, BotView } from '@shared/bots'
import { botDeliveryCanAct, botDeliveryWaits } from '@shared/bot-delivery'
import { deliveryEndTriage, deliveryPassed } from './delivery'
import type { RequestLedger } from './request-ledger'

export interface DeliveryTriageHost {
  disposed(): boolean
  now(): number
  readonly bots: Map<string, Bot>
  readonly requests: RequestLedger
  isChatRunning(sessionId: string): boolean
  chatSessionOfRequest(bot: Bot, request: BotRequest): string | null
  persistRequests(): Promise<void>
  syncDeliveryCard(bot: Bot, request: BotRequest): void
  emitRequest(request: BotRequest): void
  emitBotChanged(bot: Bot): Promise<BotView>
  syncRemoteDelivery(request: BotRequest): Promise<void>
  noteDeliveryStuck(bot: Bot, request: BotRequest, waited: boolean): void
}

export class DeliveryTriage {
  /** Triaging requests queued in `pendingReports` awaiting flush to a Bot chat. */
  private readonly pending = new Set<string>()
  /** Per-chat FIFO queue of turns, each holding the triaging request IDs sent for that turn. */
  private readonly queues = new Map<string, string[][]>()
  /** Chat sessions with a tracked turn running or just sent, ready to settle on `turnEnded`. */
  private readonly armed = new Set<string>()

  constructor(private readonly host: DeliveryTriageHost) {}

  markPending(requestId: string): void {
    this.pending.add(requestId)
  }

  hasPending(requestId: string): boolean {
    return this.pending.has(requestId)
  }

  /** Drops tracking for a request whose delivery moved on (re-reported, merged, discarded, etc.). */
  clear(requestId: string): void {
    this.pending.delete(requestId)
    for (const [sessionId, queue] of this.queues) {
      let changed = false
      for (const slot of queue) {
        const idx = slot.indexOf(requestId)
        if (idx >= 0) {
          slot.splice(idx, 1)
          changed = true
        }
      }
      if (changed) this.pruneSession(sessionId, queue)
    }
  }

  clearAll(): void {
    this.pending.clear()
    this.queues.clear()
    this.armed.clear()
  }

  /**
   * Reconciles persisted `delivery.triaging` flags on host startup: requests still sitting in
   * restored `pendingReports` resume triage; any others (whose chat turn was interrupted by
   * restart) immediately clear `triaging` so they fall back to Waiting for you.
   */
  reconcileOnStart(pendingReportIds: ReadonlySet<string>): boolean {
    let dirty = false
    for (const req of this.host.requests.values()) {
      if (req.delivery?.triaging !== true) continue
      if (
        req.status === 'delivered' &&
        req.archivedAt === null &&
        !req.supersededBy &&
        pendingReportIds.has(req.id)
      ) {
        this.pending.add(req.id)
        continue
      }
      req.delivery = deliveryEndTriage(req.delivery)
      dirty = true
    }
    return dirty
  }

  /**
   * Registers a report batch about to be sent to `sessionId`, returning a rollback callback to
   * invoke if sending fails. Pass `{ requeue: true }` when redirecting the batch to a fallback chat
   * so pending triage stays intact until the fallback succeeds or fails.
   */
  beforeSend(
    sessionId: string,
    requestIds: readonly string[],
  ): (options?: { requeue?: boolean }) => Promise<void> {
    const ids = requestIds.filter(
      (id) => this.pending.has(id) && this.host.requests.get(id)?.delivery?.triaging === true,
    )
    const queue = this.queues.get(sessionId) ?? []
    const running = this.host.isChatRunning(sessionId)
    if (ids.length === 0) {
      if (queue.length === 0 && !running) return async () => {}
      const addedPlaceholder = queue.length === 0 && running
      if (addedPlaceholder) queue.push([])
      queue.push([])
      this.queues.set(sessionId, queue)
      this.armed.add(sessionId)
      return async () => {
        const current = this.queues.get(sessionId)
        if (current && current.length > 0 && current[current.length - 1]!.length === 0) {
          current.pop()
          if (addedPlaceholder && current.length === 1 && current[0]!.length === 0) current.pop()
          this.pruneSession(sessionId, current)
        }
      }
    }
    for (const id of ids) this.pending.delete(id)
    const addedPlaceholder = queue.length === 0 && running
    if (addedPlaceholder) queue.push([])
    const slot = [...ids]
    queue.push(slot)
    this.queues.set(sessionId, queue)
    this.armed.add(sessionId)
    return async (options) => {
      const current = this.queues.get(sessionId)
      if (current) {
        const idx = current.lastIndexOf(slot)
        if (idx >= 0) current.splice(idx, 1)
        if (addedPlaceholder && current.length === 1 && current[0]!.length === 0) current.pop()
        this.pruneSession(sessionId, current)
      }
      if (options?.requeue) {
        for (const id of ids) {
          if (this.host.requests.get(id)?.delivery?.triaging === true) this.pending.add(id)
        }
        return
      }
      await this.escalateRequests(ids)
    }
  }

  /** Marks a tracked chat as armed when it becomes active. */
  onChatActive(sessionId: string): void {
    if (this.queues.has(sessionId)) this.armed.add(sessionId)
  }

  /**
   * Called when a Bot chat turn finishes. On normal completion, settles the turn's triaging
   * deliveries as handled in chat (`passedAt`). On failure or cancellation (which pauses queued
   * prompts), escalates all queued triaging deliveries for that chat to Waiting for you.
   */
  async onChatTurnEnded(sessionId: string, ok: boolean): Promise<void> {
    if (!this.armed.has(sessionId)) return
    const queue = this.queues.get(sessionId)
    if (!queue || queue.length === 0) {
      this.armed.delete(sessionId)
      return
    }
    if (!ok) {
      const ids = queue.flat()
      this.queues.delete(sessionId)
      this.armed.delete(sessionId)
      if (ids.length > 0) await this.escalateRequests(ids)
      return
    }
    const slot = queue.shift() ?? []
    this.pruneSession(sessionId, queue)
    if (this.queues.has(sessionId)) this.armed.add(sessionId)
    if (slot.length > 0) await this.settleTriagedRequests(slot)
  }

  /** Escalates all triaging deliveries attached to a chat that was archived, deleted, or detached. */
  async onChatUnavailable(sessionId: string): Promise<void> {
    const queue = this.queues.get(sessionId)
    if (!queue) return
    const ids = queue.flat()
    this.queues.delete(sessionId)
    this.armed.delete(sessionId)
    if (ids.length > 0) await this.escalateRequests(ids)
  }

  /** Escalates any pending (not yet sent) triaging deliveries belonging to `botId`. */
  async escalateBotPending(botId: string): Promise<void> {
    const ids: string[] = []
    for (const id of this.pending) {
      if (this.host.requests.get(id)?.botId === botId) ids.push(id)
    }
    if (ids.length > 0) await this.escalateRequests(ids)
  }

  /** Clears `triaging` on requests whose report could not be handled by the Bot chat. */
  async escalateRequests(requestIds: readonly string[]): Promise<void> {
    if (this.host.disposed() || requestIds.length === 0) return
    const now = this.host.now()
    const escalated: BotRequest[] = []
    for (const id of requestIds) {
      this.pending.delete(id)
      const req = this.host.requests.get(id)
      if (!req?.delivery || req.delivery.triaging !== true) continue
      req.delivery = deliveryEndTriage(req.delivery)
      req.updatedAt = now
      escalated.push(req)
    }
    if (escalated.length === 0) return
    await this.host.persistRequests()
    if (this.host.disposed()) return
    const botsToEmit = new Set<string>()
    for (const req of escalated) {
      const bot = this.host.bots.get(req.botId)
      if (bot) {
        this.host.syncDeliveryCard(bot, req)
        botsToEmit.add(bot.id)
      }
      this.host.emitRequest(req)
      void this.host.syncRemoteDelivery(req).catch(() => {})
      if (bot) this.host.noteDeliveryStuck(bot, req, false)
    }
    for (const botId of botsToEmit) {
      const bot = this.host.bots.get(botId)
      if (bot) await this.host.emitBotChanged(bot)
    }
  }

  /** Settles triaging deliveries as handled in chat (`passedAt`) after the Bot chat turn finishes. */
  private async settleTriagedRequests(requestIds: readonly string[]): Promise<void> {
    if (this.host.disposed() || requestIds.length === 0) return
    const now = this.host.now()
    const settled: BotRequest[] = []
    for (const id of requestIds) {
      this.pending.delete(id)
      const req = this.host.requests.get(id)
      if (!req || req.archivedAt !== null || req.supersededBy || req.status !== 'delivered') {
        continue
      }
      if (!req.delivery || req.delivery.triaging !== true) continue
      const next = deliveryPassed(req.delivery, now, { inChat: true })
      if (next === req.delivery) continue
      req.delivery = next
      req.updatedAt = now
      settled.push(req)
    }
    await this.commitSettled(settled)
  }

  /**
   * Marks waiting or triaging delivery cards belonging to `chatSessionId` as continued in chat so
   * they stop showing the waiting ring and sidebar attention dot once the user replies via prompt,
   * while preserving card merge/discard controls until the worktree is settled or reworked.
   */
  async settleWaitingInChat(botId: string, chatSessionId: string): Promise<void> {
    if (this.host.disposed()) return
    const bot = this.host.bots.get(botId)
    if (!bot) return
    const now = this.nowSafe()
    const settled: BotRequest[] = []
    for (const req of this.host.requests.values()) {
      if (req.botId !== botId || req.archivedAt !== null || req.supersededBy) continue
      if (!req.delivery || (!botDeliveryWaits(req.delivery) && req.delivery.triaging !== true)) {
        continue
      }
      if (this.host.chatSessionOfRequest(bot, req) !== chatSessionId) continue
      if (req.delivery.reportedAt > now) continue
      const next = deliveryPassed(req.delivery, now, { inChat: true })
      if (next === req.delivery) continue
      this.clear(req.id)
      req.delivery = next
      req.updatedAt = now
      settled.push(req)
    }
    await this.commitSettled(settled)
  }

  /** Marks a single work request's waiting or triaging delivery card as continued outside the card. */
  async settleWaitingRequest(requestId: string): Promise<void> {
    if (this.host.disposed()) return
    const req = this.host.requests.get(requestId)
    if (!req || req.archivedAt !== null || req.supersededBy) return
    if (!req.delivery || (!botDeliveryCanAct(req.delivery) && req.delivery.triaging !== true))
      return
    const now = this.nowSafe()
    if (req.delivery.reportedAt > now) return
    const next = deliveryPassed(req.delivery, now)
    if (next === req.delivery) return
    this.clear(req.id)
    req.delivery = next
    req.updatedAt = now
    await this.commitSettled([req])
  }

  private nowSafe(): number {
    return this.host.now()
  }

  private async commitSettled(settled: readonly BotRequest[]): Promise<void> {
    if (settled.length === 0) return
    await this.host.persistRequests()
    if (this.host.disposed()) return
    const botsToEmit = new Set<string>()
    for (const req of settled) {
      const bot = this.host.bots.get(req.botId)
      if (bot) {
        this.host.syncDeliveryCard(bot, req)
        botsToEmit.add(bot.id)
      }
      this.host.emitRequest(req)
      void this.host.syncRemoteDelivery(req).catch(() => {})
    }
    for (const botId of botsToEmit) {
      const bot = this.host.bots.get(botId)
      if (bot) await this.host.emitBotChanged(bot)
    }
  }

  private pruneSession(sessionId: string, queue: string[][]): void {
    const hasIds = queue.some((slot) => slot.length > 0)
    if (queue.length === 0 || (!hasIds && !this.host.isChatRunning(sessionId))) {
      this.queues.delete(sessionId)
      this.armed.delete(sessionId)
    } else {
      this.queues.set(sessionId, queue)
    }
  }
}

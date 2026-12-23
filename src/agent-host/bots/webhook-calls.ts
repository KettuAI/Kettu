// The calls each Bot's webhooks received: every one is kept in the database, and the latest of
// each webhook at hand here for its page.

import {
  BOT_VIEW_WEBHOOK_CALLS,
  BOT_VIEW_WEBHOOK_CALLS_ALL,
  botPageOf,
  type BotPageCursor,
} from '@shared/bot-paging'
import type { BotWebhookDelivery } from '@shared/bots'
import { BOT_WEBHOOK_CALLS_LOADED } from './bot-records'

export interface WebhookCallStore {
  saveWebhookCalls(calls: readonly { botId: string; call: BotWebhookDelivery }[]): Promise<boolean>
  webhookCall(webhookId: string, id: string): Promise<BotWebhookDelivery | null>
  webhookCallPage(
    webhookId: string,
    before: BotPageCursor | null,
    limit: number,
  ): Promise<{ calls: BotWebhookDelivery[]; before: BotPageCursor | null } | null>
  removeWebhookCalls(webhookId: string): Promise<void>
}

type Change = (call: BotWebhookDelivery) => BotWebhookDelivery

const keyOf = (call: Pick<BotWebhookDelivery, 'webhookId' | 'id'>) =>
  `${call.webhookId}\n${call.id}`
const callCursor = (call: BotWebhookDelivery): BotPageCursor => ({ at: call.at, id: call.id })

export class WebhookCallLog {
  /** The latest calls of each webhook, by Bot, in the order they were recorded, newest first. */
  private readonly recent = new Map<string, Map<string, BotWebhookDelivery[]>>()
  private readonly unsaved = new Map<string, { botId: string; call: BotWebhookDelivery }>()
  /** Changes waiting for their call to be read from the database, in the order they were made. */
  private readonly reading = new Map<
    string,
    { botId: string; webhookId: string; changes: Change[]; done: Promise<void> }
  >()
  private saving: Promise<void> | null = null
  private failing = false

  constructor(
    private readonly store: WebhookCallStore,
    /** Called when calls could not be saved, and once they are, for the file that keeps them. */
    private readonly unsavedChanged: () => void,
  ) {}

  /** Starts from what was saved, leaving out the calls of webhooks that are gone. */
  restore(
    calls: readonly { botId: string; call: BotWebhookDelivery }[],
    unsaved: readonly { botId: string; call: BotWebhookDelivery }[],
    exists: (botId: string, webhookId: string) => boolean,
  ): void {
    this.recent.clear()
    this.unsaved.clear()
    const known = new Set<string>()
    const kept = [...unsaved, ...calls]
      .filter(({ botId, call }) => {
        if (known.has(keyOf(call)) || !exists(botId, call.webhookId)) return false
        known.add(keyOf(call))
        return true
      })
      .sort((a, b) => b.call.at - a.call.at)
    for (const { botId, call } of kept) this.listOf(botId, call.webhookId).push(call)
    for (const item of unsaved) {
      if (exists(item.botId, item.call.webhookId)) this.unsaved.set(keyOf(item.call), item)
    }
    // Once they are saved, the file they came from is written again without them.
    this.failing = unsaved.length > 0
    if (this.unsaved.size > 0) this.flush()
    else if (this.failing) this.unsavedChanged()
  }

  private listOf(botId: string, webhookId: string): BotWebhookDelivery[] {
    let entries = this.recent.get(botId)
    if (!entries) this.recent.set(botId, (entries = new Map()))
    let list = entries.get(webhookId)
    if (!list) entries.set(webhookId, (list = []))
    return list
  }

  /** The latest calls of a Bot's webhooks, the newest first, as its view carries them. */
  latest(botId: string): BotWebhookDelivery[] {
    return [...(this.recent.get(botId)?.values() ?? [])]
      .flatMap((list) => list.slice(0, BOT_VIEW_WEBHOOK_CALLS))
      .sort((a, b) => b.at - a.at)
      .slice(0, BOT_VIEW_WEBHOOK_CALLS_ALL)
  }

  find(botId: string, webhookId: string | undefined, id: string): BotWebhookDelivery | undefined {
    if (!webhookId) return undefined
    return this.recent
      .get(botId)
      ?.get(webhookId)
      ?.find((call) => call.id === id)
  }

  /** Puts a call first in its webhook's list, in place of what was recorded of it before. */
  record(botId: string, call: BotWebhookDelivery): void {
    const list = this.listOf(botId, call.webhookId)
    const at = list.findIndex((item) => item.id === call.id)
    if (at >= 0) list.splice(at, 1)
    list.unshift(call)
    if (list.length > BOT_WEBHOOK_CALLS_LOADED) list.length = BOT_WEBHOOK_CALLS_LOADED
    this.save(botId, call)
  }

  /** Changes a call among the latest; false when none matches or it stays as it is. */
  change(botId: string, match: (call: BotWebhookDelivery) => boolean, change: Change): boolean {
    for (const list of this.recent.get(botId)?.values() ?? []) {
      const at = list.findIndex(match)
      if (at < 0) continue
      const next = change(list[at]!)
      if (next === list[at]) return false
      list[at] = next
      this.save(botId, next)
      return true
    }
    return false
  }

  /** As `change`, for one call by its id. */
  amend(botId: string, id: string, fields: Partial<BotWebhookDelivery>): boolean {
    return this.change(
      botId,
      (item) => item.id === id,
      (item) => ({ ...item, ...fields }),
    )
  }

  /**
   * Notes whether the result of the work a call started reached its callback address. True when
   * the call is among the latest.
   */
  markCallback(
    botId: string,
    webhookId: string,
    call: { requestId: string | null; deliveryId: string | null },
    sent: boolean,
  ): boolean {
    const mark = (item: BotWebhookDelivery): BotWebhookDelivery => ({
      ...item,
      callback: sent ? 'sent' : 'failed',
    })
    if (
      this.change(botId, (item) => item.id === call.deliveryId, mark) ||
      this.change(
        botId,
        (item) => item.requestId === call.requestId && item.outcome === 'opened',
        mark,
      )
    ) {
      return true
    }
    if (call.deliveryId) void this.changeStored(botId, webhookId, call.deliveryId, mark)
    return false
  }

  /** As `amend`, also for a call that left the latest since; true when it is among them. */
  amendStored(
    botId: string,
    webhookId: string,
    id: string,
    fields: Partial<BotWebhookDelivery>,
  ): boolean {
    if (this.amend(botId, id, fields)) return true
    void this.changeStored(botId, webhookId, id, (call) => ({ ...call, ...fields }))
    return false
  }

  /** A call as it is now, also one that left the latest; null when it was never recorded. */
  async stored(botId: string, webhookId: string, id: string): Promise<BotWebhookDelivery | null> {
    await this.reading.get(keyOf({ webhookId, id }))?.done
    const held = this.held(botId, webhookId, id)
    if (held) return held
    const read = await this.store.webhookCall(webhookId, id)
    return this.held(botId, webhookId, id) ?? read
  }

  /** A call among the latest or not saved yet, which is newer than what the database has of it. */
  private held(botId: string, webhookId: string, id: string): BotWebhookDelivery | undefined {
    return this.find(botId, webhookId, id) ?? this.unsaved.get(keyOf({ webhookId, id }))?.call
  }

  /**
   * As `change`, for one call that may have left the latest since. Changes made while it is read
   * are put on top of each other, and a call not saved yet is changed as it waits.
   */
  async changeStored(botId: string, webhookId: string, id: string, change: Change): Promise<void> {
    const key = keyOf({ webhookId, id })
    const before = this.reading.get(key)
    if (before) {
      before.changes.push(change)
      return before.done
    }
    const held = this.held(botId, webhookId, id)
    if (held) return this.put(botId, held, change)
    const changes = [change]
    const read = async (): Promise<void> => {
      let kept: boolean
      let call: BotWebhookDelivery | null
      try {
        call = await this.store.webhookCall(webhookId, id)
      } finally {
        // Removing its webhook or Bot takes it out, and it must not be saved again.
        kept = this.reading.get(key)?.changes === changes
        if (kept) this.reading.delete(key)
      }
      const now = this.held(botId, webhookId, id) ?? call
      if (kept && now) {
        this.put(botId, now, (item) => changes.reduce((last, next) => next(last), item))
      }
    }
    // Set before it runs, so that it finds itself here.
    const done = Promise.resolve().then(read)
    this.reading.set(key, { botId, webhookId, changes, done })
    return done
  }

  private put(botId: string, call: BotWebhookDelivery, change: Change): void {
    if (this.change(botId, (item) => item === call, change)) return
    const next = change(call)
    if (next !== call) this.save(botId, next)
  }

  async page(
    botId: string,
    webhookId: string,
    before: BotPageCursor | null,
    limit: number,
  ): Promise<{ calls: BotWebhookDelivery[]; before: BotPageCursor | null }> {
    await this.settled()
    const page = await this.store.webhookCallPage(webhookId, before, limit)
    if (page) return page
    const held = botPageOf(this.listOf(botId, webhookId), callCursor, before, limit)
    return { calls: held.items, before: held.before }
  }

  removeEntry(botId: string, webhookId: string): void {
    this.recent.get(botId)?.delete(webhookId)
    for (const [key, item] of this.unsaved) {
      if (item.call.webhookId === webhookId) this.unsaved.delete(key)
    }
    for (const [key, item] of this.reading) {
      if (item.webhookId === webhookId) this.reading.delete(key)
    }
    void this.settled().then(() => this.store.removeWebhookCalls(webhookId))
  }

  removeBot(botId: string): void {
    this.recent.delete(botId)
    for (const [key, item] of this.unsaved) if (item.botId === botId) this.unsaved.delete(key)
    for (const [key, item] of this.reading) if (item.botId === botId) this.reading.delete(key)
  }

  /** The latest calls of every webhook, for the file an older version reads. */
  forOlder(): Record<string, BotWebhookDelivery[]> {
    const out: Record<string, BotWebhookDelivery[]> = {}
    for (const botId of this.recent.keys()) {
      const calls = this.latest(botId)
      if (calls.length > 0) out[botId] = calls
    }
    return out
  }

  /** Calls the database does not have yet, for the runtime file. */
  waiting(): Record<string, BotWebhookDelivery[]> {
    const out: Record<string, BotWebhookDelivery[]> = {}
    for (const { botId, call } of this.unsaved.values()) (out[botId] ??= []).push(call)
    return out
  }

  /** Resolves once every change made so far is saved, or waits in the file for the database. */
  async settled(): Promise<void> {
    while (this.reading.size > 0 || this.saving) {
      await Promise.all([this.saving, ...[...this.reading.values()].map((item) => item.done)])
    }
  }

  private save(botId: string, call: BotWebhookDelivery): void {
    this.unsaved.set(keyOf(call), { botId, call })
    this.flush()
  }

  private flush(): void {
    this.saving ??= Promise.resolve().then(async () => {
      try {
        // Whatever was recorded while one batch was on its way goes with the next.
        for (;;) {
          const batch = [...this.unsaved]
          if (batch.length === 0) return
          const saved = await this.store.saveWebhookCalls(batch.map(([, item]) => item))
          if (!saved) {
            this.failing = true
            this.unsavedChanged()
            return
          }
          for (const [key, item] of batch) {
            if (this.unsaved.get(key) === item) this.unsaved.delete(key)
          }
          if (this.failing) this.unsavedChanged()
          this.failing = false
        }
      } finally {
        this.saving = null
      }
    })
  }
}

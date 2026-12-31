// Lines and cards a Bot's work leaves in its chat.

import type {
  Patch,
  BotHandoffEntry,
  BotHandoffDispatchRef,
  BotChannelReplyEntry,
  BotReceiptJob,
  BotReceiptEntry,
  BotNoticeEntry,
  BotDeliveryEntry,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { SessionRecord } from '../storage'
import type { StoredEntry } from '../threads/model'
import type { Live, TurnSender } from './live'

/** What it needs of the session manager. */
export interface BotEntriesHost {
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  nextId(live: Live, prefix?: string): string
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  touch(sessionId: string): void
  readEntry(record: SessionRecord, entryId: string): Promise<StoredEntry | null>
  revive(sessionId: string): Promise<Live>
  inFrontForUnread(sessionId: string, sender?: TurnSender | null): boolean
  updateBadge(): void
}

/** Adds handoffs, events, replies and requests to a Bot's chat. */
export class BotEntries {
  constructor(private readonly host: BotEntriesHost) {}

  /** Appends an @Bot handoff event row inside a regular user session or Bot main chat. */
  addBotHandoffEntry(
    sessionId: string,
    params: {
      botId: string
      botName: string
      botHandle: string
      botSessionId: string | null
      prompt: string
      title?: string
      fromBot?: true
    },
  ): string | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: BotHandoffEntry = {
      kind: 'bot_handoff',
      id: this.host.nextId(live),
      botId: params.botId,
      botName: params.botName,
      botHandle: params.botHandle,
      botSessionId: params.botSessionId,
      prompt: params.prompt,
      status: 'sent',
      summary: null,
      ...(params.title ? { title: params.title } : {}),
      ...(params.fromBot ? { fromBot: true as const } : {}),
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    this.host.checkpoint(live)
    this.host.touch(live.id)
    return entry.id
  }

  /** Updates an @Bot handoff row inside a regular session, reviving closed unarchived threads as needed. */
  async updateBotHandoffEntry(
    sessionId: string,
    entryId: string,
    changes: {
      status: 'sent' | 'completed' | 'failed'
      summary: string | null
      endedAt?: number
      dispatches?: BotHandoffDispatchRef[]
    },
  ): Promise<void> {
    let live = this.host.live.get(sessionId)
    if (!live) {
      const record = this.host.records.get(sessionId)
      // Skip deleted or archived source sessions without unarchiving or spawning an agent.
      if (!record || record.archivedAt !== undefined) return
      const storedEntry = await this.host.readEntry(record, entryId)
      if (storedEntry?.entry.kind !== 'bot_handoff') return
      try {
        live = await this.host.revive(sessionId)
      } catch {
        return
      }
    }
    if (live.thread.byId[entryId]?.kind !== 'bot_handoff') return
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    if (
      (changes.status === 'completed' || changes.status === 'failed') &&
      !this.host.inFrontForUnread(live.id, live.sender)
    ) {
      live.unread = true
      this.host.updateBadge()
    }
    this.host.checkpoint(live)
    this.host.touch(live.id)
  }

  /** Adds Kettu's line for something the user did to a Bot, such as pausing it, to its chat. */
  async addBotEvent(
    sessionId: string,
    event: { botId: string; botName: string; event: 'paused' | 'resumed'; at: number },
  ): Promise<void> {
    const record = this.host.records.get(sessionId)
    if (!record || record.archivedAt !== undefined) return
    let live = this.host.live.get(sessionId)
    if (!live) {
      try {
        live = await this.host.revive(sessionId)
      } catch {
        return
      }
    }
    this.host.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'bot_event',
          id: this.host.nextId(live),
          ...event,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    this.host.checkpoint(live)
    this.host.touch(live.id)
  }

  /** Adds a Bot channel chat's reply line or waiting card, reviving a closed thread for it. */
  async addBotChannelReplyEntry(
    sessionId: string,
    draft: Omit<BotChannelReplyEntry, 'id' | 'after' | 'kind'>,
  ): Promise<string | null> {
    const record = this.host.records.get(sessionId)
    if (!record || record.archivedAt !== undefined) return null
    let live = this.host.live.get(sessionId)
    if (!live) {
      try {
        live = await this.host.revive(sessionId)
      } catch {
        return null
      }
    }
    const entry: BotChannelReplyEntry = {
      kind: 'bot_channel_reply',
      ...draft,
      id: this.host.nextId(live),
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    this.host.checkpoint(live)
    this.host.touch(live.id)
    return entry.id
  }

  /** Settles a Bot channel chat's waiting reply card: sent, kept in Kettu or failed. */
  async updateBotChannelReplyEntry(
    sessionId: string,
    entryId: string,
    changes: Partial<
      Pick<BotChannelReplyEntry, 'state' | 'body' | 'files' | 'by' | 'at' | 'edited' | 'error'>
    >,
  ): Promise<void> {
    const record = this.host.records.get(sessionId)
    if (!record) return
    let live = this.host.live.get(sessionId)
    if (!live) {
      try {
        live = await this.host.revive(sessionId)
      } catch {
        return
      }
    }
    if (live.thread.byId[entryId]?.kind !== 'bot_channel_reply') return
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    this.host.checkpoint(live)
    this.host.touch(live.id)
  }

  /**
   * Puts a job a Bot's chat handed out on that chat's receipt: on the row of the same job, else on
   * the card of the turn handing it out, else on a new card. A job an older dispatch card tracks
   * updates that card instead.
   */
  upsertBotReceiptJob(sessionId: string, botId: string, job: BotReceiptJob): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    const { order, byId } = live.thread
    for (const id of order) {
      const entry = byId[id]
      if (entry?.kind === 'bot_receipt' && entry.jobs.some((j) => j.requestId === job.requestId)) {
        const jobs = entry.jobs.map((j) => (j.requestId === job.requestId ? job : j))
        this.host.emit(live, [{ op: 'entry.update', id, changes: { jobs } }])
        this.host.touch(live.id)
        return
      }
      if (entry?.kind === 'bot_dispatch' && entry.requestId === job.requestId) {
        this.host.emit(live, [
          {
            op: 'entry.update',
            id,
            changes: { status: job.status, sessionId: job.sessionId, branch: job.branch },
          },
        ])
        this.host.touch(live.id)
        return
      }
    }
    for (let i = order.length - 1; i >= 0; i--) {
      const entry = byId[order[i]!]
      if (!entry) continue
      if (entry.kind === 'user' || entry.kind === 'turn_end') break
      if (entry.kind === 'bot_receipt' && entry.botId === botId) {
        this.host.emit(live, [
          { op: 'entry.update', id: entry.id, changes: { jobs: [...entry.jobs, job] } },
        ])
        this.host.touch(live.id)
        return
      }
    }
    const entry: BotReceiptEntry = {
      kind: 'bot_receipt',
      id: this.host.nextId(live),
      botId,
      jobs: [job],
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    this.host.touch(live.id)
  }

  /**
   * Updates a Bot's notice or delivery card for a request in a chat, or adds it when `adds`, reviving
   * a closed chat without starting its agent.
   */
  async upsertBotRequestCard(
    sessionId: string,
    draft: Omit<BotNoticeEntry, 'id' | 'after'> | Omit<BotDeliveryEntry, 'id' | 'after'>,
    adds = true,
  ): Promise<void> {
    const record = this.host.records.get(sessionId)
    if (!record || record.archivedAt !== undefined) return
    let live = this.host.live.get(sessionId)
    if (!live) {
      try {
        live = await this.host.revive(sessionId)
      } catch {
        return
      }
    }
    const existing = Object.values(live.thread.byId).find(
      (entry) =>
        entry.kind === draft.kind &&
        (entry as BotNoticeEntry | BotDeliveryEntry).requestId === draft.requestId,
    )
    if (existing) {
      this.host.emit(live, [{ op: 'entry.update', id: existing.id, changes: draft }])
    } else if (adds) {
      const entry = {
        ...draft,
        id: this.host.nextId(live),
        after: agentEntryBefore(live.thread),
      } as BotNoticeEntry | BotDeliveryEntry
      this.host.emit(live, [{ op: 'entry.add', entry }])
      if (!this.host.inFrontForUnread(live.id, live.sender)) {
        live.unread = true
        this.host.updateBadge()
      }
    }
    this.host.checkpoint(live)
    this.host.touch(live.id)
  }
}

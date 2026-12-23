// The chats of a Bot that lives on another computer now: they stay here, archived and read-only,
// until the user deletes them or the Bot comes back. Its work sessions stay too, and name the
// computer the Bot lives on.

import type { BotChat, BotSessionRef } from '@shared/bots'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'

/** What the Bot knows of its chats when it leaves. */
export interface LeavingBotChats {
  chats: readonly BotChat[]
  defaultSessionId: string | null
}

/** A chat kept for a Bot that left. */
export interface KeptBotChat {
  botId: string
  sessionId: string
  /** Absent for a session the Bot no longer listed as a chat. */
  chat?: BotChat
  isDefault: boolean
}

/** A work session here whose Bot lives, or lived, on another computer. */
export interface AwayBotWork {
  botId: string
  sessionId: string
  /** The job of the Bot it was started for. */
  requestId: string
}

/** What it needs of the session manager. */
export interface MovedBotChatsHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  now(): number
  botRecords(botId: string): SessionRecord[]
  isNonEmptyBotMain(record: SessionRecord): boolean
  delete(sessionId: string): Promise<void>
  archive(sessionId: string): Promise<void>
  restoreBotChat(sessionId: string): Promise<void>
  saveIndex(dirtyIds: readonly string[]): void
  touch(sessionId: string): void
  update(live: Live, changes: { bot: BotSessionRef }): void
}

/** Refuses what would change a chat whose Bot is on another computer. */
export function refuseMovedChat(record: SessionRecord): void {
  if (record.movedChat) throw new HostError('restricted', t('session.botMoved'))
}

export class MovedBotChats {
  constructor(private readonly host: MovedBotChatsHost) {}

  /**
   * Keeps the chats of a Bot that leaves. Each is marked, and that is on disk, before anything
   * else of the Bot goes, so a stop halfway loses none and opens none again. Returns the ids of the
   * chats without a message, which are removed.
   */
  async keep(botId: string, leaving: LeavingBotChats): Promise<string[]> {
    const { host } = this
    const at = host.now()
    const empty: string[] = []
    const kept: SessionRecord[] = []
    for (const record of host.botRecords(botId)) {
      if (record.origin !== 'bot_main') continue
      if (record.movedChat) {
        if (record.archivedAt === undefined) kept.push(record)
        continue
      }
      if (!host.isNonEmptyBotMain(record)) {
        empty.push(record.id)
        continue
      }
      const chat = leaving.chats.find((item) => item.sessionId === record.id)
      record.movedChat = {
        at,
        ...(record.archivedAt !== undefined ? { archivedAt: record.archivedAt } : {}),
        ...(chat ? { chat: { ...chat } } : {}),
        ...(leaving.defaultSessionId === record.id ? { isDefault: true as const } : {}),
      }
      const live = host.live.get(record.id)
      if (live && live.record !== record) live.record.movedChat = record.movedChat
      kept.push(record)
    }
    if (kept.length > 0) {
      host.saveIndex(kept.map((record) => record.id))
      await host.deps.file.flush()
    }
    for (const record of kept) {
      if (record.archivedAt === undefined) {
        try {
          await host.archive(record.id)
        } catch (error) {
          host.deps.diagnostics.log(
            'warn',
            `Could not close chat ${record.id} of moved Bot ${botId}: ${String(error)}`,
          )
          record.archivedAt = at
          host.saveIndex([record.id])
        }
      }
      host.touch(record.id)
    }
    const removed: string[] = []
    for (const id of empty) {
      try {
        await host.delete(id)
        removed.push(id)
      } catch {
        // Gone already.
      }
    }
    await host.deps.file.flush()
    return removed
  }

  /** Every chat kept here for a Bot that left. */
  list(): KeptBotChat[] {
    const out: KeptBotChat[] = []
    for (const record of this.host.records.values()) {
      const { bot, movedChat } = record
      if (!bot || !movedChat) continue
      out.push({
        botId: bot.botId,
        sessionId: record.id,
        ...(movedChat.chat ? { chat: { ...movedChat.chat } } : {}),
        isDefault: movedChat.isDefault === true,
      })
    }
    return out
  }

  /**
   * Gives a Bot that is back its chats, each as open or archived as it was when the Bot left.
   * Returns the ids of those that could not be reopened and stay archived.
   */
  async giveBack(botId: string): Promise<string[]> {
    const { host } = this
    const closed: string[] = []
    for (const record of host.botRecords(botId)) {
      const moved = record.movedChat
      if (!moved) continue
      delete record.movedChat
      const live = host.live.get(record.id)
      if (live) delete live.record.movedChat
      if (moved.archivedAt !== undefined) {
        record.archivedAt = moved.archivedAt
        host.saveIndex([record.id])
        host.touch(record.id)
        continue
      }
      try {
        await host.restoreBotChat(record.id)
      } catch (error) {
        host.deps.diagnostics.log(
          'warn',
          `Could not reopen chat ${record.id} of Bot ${botId}: ${String(error)}`,
        )
        closed.push(record.id)
        host.saveIndex([record.id])
        host.touch(record.id)
      }
    }
    return closed
  }

  private setWorkHome(record: SessionRecord, homeHostId: string | null): void {
    if (!record.bot) return
    const bot: BotSessionRef = { ...record.bot, homeHostId }
    record.bot = bot
    const live = this.host.live.get(record.id)
    if (live) {
      live.record.bot = bot
      this.host.update(live, { bot })
    }
    this.host.touch(record.id)
  }

  /** Points the work sessions of a Bot that leaves at its new home. */
  sendWorkAway(botId: string, hostId: string): void {
    const work = this.host.botRecords(botId).filter((record) => record.origin === 'bot_work')
    for (const record of work) this.setWorkHome(record, hostId)
    if (work.length > 0) this.host.saveIndex(work.map((record) => record.id))
  }

  /** The work sessions here that name another computer as their Bot's home. */
  workAway(): AwayBotWork[] {
    const out: AwayBotWork[] = []
    for (const { id, origin, bot } of this.host.records.values()) {
      if (origin !== 'bot_work' || typeof bot?.homeHostId !== 'string' || !bot.requestId) continue
      out.push({ botId: bot.botId, sessionId: id, requestId: bot.requestId })
    }
    return out
  }

  /** Makes these work sessions the ones of a Bot that lives on this computer. */
  takeWorkBack(sessionIds: readonly string[]): void {
    for (const id of sessionIds) {
      const record = this.host.records.get(id)
      if (record) this.setWorkHome(record, null)
    }
    if (sessionIds.length > 0) this.host.saveIndex(sessionIds)
  }
}

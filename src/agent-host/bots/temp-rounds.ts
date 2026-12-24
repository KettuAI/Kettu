// When the Bots' temporary folders are swept, what holds a round back, and what the log says.

import { realpath } from 'node:fs/promises'
import { BOT_SPACE_TEMP_KEEP_MS, BOT_TERMINAL_STATUSES, type BotRequest } from '@shared/bots'
import type { Platform } from '@shared/platform'
import type { Exec } from '../git/exec'
import { isInside, samePath } from '../paths'
import { workDir } from '../sessions/worktree-records'
import type { LogFn, SessionRecord } from '../storage'
import type { BotHandoffRecord, BotStorage } from './storage'

export interface TempRoundsHost {
  readonly storage: Pick<BotStorage, 'sweepTemp' | 'workspaceDir' | 'requests'>
  readonly platform: Platform
  readonly git: Exec | undefined
  readonly bots: ReadonlyMap<string, unknown>
  readonly requests: { values(): Iterable<BotRequest> }
  readonly handoffs: ReadonlyMap<string, BotHandoffRecord>
  now(): number
  /** Whether nothing may be cleared at all, as while Kettu quits or moves its data. */
  stopped(): boolean
  /** Why a session keeps the Bot's space, whose folder has these paths; `undefined` when unknown. */
  sessionHold(botId: string, folders: readonly string[]): string | null | undefined
  log: LogFn
}

/** What a hold needs of the sessions on this computer. */
export interface SpaceSessions {
  /** Whether part of the session list did not read. */
  readonly listIncomplete: boolean
  allRecords(): Iterable<SessionRecord>
  isWorkSessionActive(sessionId: string): boolean
  isSessionWaiting(sessionId: string): boolean
  sessionHoldReason(sessionId: string): string | null
  isSessionArchived(sessionId: string): boolean
}

function isUnfinished(record: SessionRecord): boolean {
  return (
    (record.queue?.length ?? 0) > 0 ||
    (record.pendingInterSession?.length ?? 0) > 0 ||
    (record.waitingDecisions?.length ?? 0) > 0 ||
    record.interrupted !== undefined ||
    // Work a used-up plan stopped counts as failed, yet goes on once the plan resets.
    record.lastTurn?.reason === 'limit' ||
    record.lastTurn?.continuesAt != null
  )
}

/**
 * Why a session of the Bot, one started from there, or any that works in its folder still needs
 * its files; null when all of them are done.
 */
export function spaceHold(
  sessions: SpaceSessions,
  botId: string,
  folders: readonly string[],
  platform: Platform,
): string | null {
  if (sessions.listIncomplete) return 'the list of sessions did not read whole'
  const records = new Map<string, SessionRecord>()
  for (const record of sessions.allRecords()) records.set(record.id, record)
  const isOfBot = (first: SessionRecord): boolean => {
    const seen = new Set<string>()
    let record: SessionRecord | undefined = first
    while (record && !seen.has(record.id)) {
      seen.add(record.id)
      const at = workDir(record)
      if (record.bot?.botId === botId) return true
      if (folders.some((dir) => samePath(at, dir, platform) || isInside(at, dir, platform))) {
        return true
      }
      const starter: string | null = record.startedBy ?? record.parentId
      record = starter === null ? undefined : records.get(starter)
    }
    return false
  }
  for (const record of records.values()) {
    if (!isOfBot(record)) continue
    const { id } = record
    if (
      sessions.isWorkSessionActive(id) ||
      sessions.isSessionWaiting(id) ||
      sessions.sessionHoldReason(id) !== null
    ) {
      return 'a session is still at work or waits'
    }
    if (isUnfinished(record) && !sessions.isSessionArchived(id)) {
      return 'a session stopped before it was done'
    }
  }
  return null
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export class TempRounds {
  private running: Promise<void> | null = null
  /** What the log already said about each Bot's folder, so a round repeats none of it. */
  private readonly told = new Map<string, Set<string>>()

  constructor(private readonly host: TempRoundsHost) {}

  /** Clears what nothing changed in for a week from every Bot's temporary folder. */
  sweep(): Promise<void> {
    this.running ??= this.round().finally(() => (this.running = null))
    return this.running
  }

  private async round(): Promise<void> {
    for (const botId of [...this.host.bots.keys()]) {
      if (this.host.stopped()) return
      try {
        await this.sweepBot(botId)
      } catch (error) {
        this.host.log('warn', `Could not clear Bot ${botId}'s temporary folder: ${String(error)}`)
      }
    }
  }

  private async sweepBot(botId: string): Promise<void> {
    const { storage, platform, git, log } = this.host
    const folder = storage.workspaceDir(botId)
    const folders = [...new Set([folder, await realpath(folder).catch(() => folder)])]
    const hold = (): string | null => this.holdOf(botId, folders)
    const now = this.host.now()
    const swept = await storage.sweepTemp(botId, now, BOT_SPACE_TEMP_KEEP_MS, platform, {
      ...(git ? { git } : {}),
      hold,
    })
    for (const { name, bytes } of swept.removed) {
      log('info', `Cleared ${JSON.stringify(name)} (${sizeText(bytes)}) from ${botId}/tmp`)
    }
    const before = this.told.get(botId)
    const said = new Set(
      swept.kept.map(({ name, why }) => `Kept ${JSON.stringify(name)} in ${botId}/tmp: ${why}`),
    )
    if (swept.held) said.add(`Did not clear ${botId}/tmp: ${swept.held}`)
    for (const line of said) if (!before?.has(line)) log('info', line)
    // A round that ended early did not look at the rest, about which nothing changed.
    this.told.set(botId, swept.held ? new Set([...(before ?? []), ...said]) : said)
  }

  /** Why nothing of the Bot may be cleared now. */
  private holdOf(botId: string, folders: readonly string[]): string | null {
    const { storage, requests, handoffs } = this.host
    if (this.host.stopped()) return 'Kettu is about to stop'
    if (!storage.requests.readWhole) return 'the list of work did not read whole'
    for (const request of requests.values()) {
      if (request.botId !== botId || request.archivedAt !== null) continue
      if (!BOT_TERMINAL_STATUSES.has(request.status)) return 'work is not finished'
    }
    for (const handoff of handoffs.values()) {
      if (handoff.botId === botId || handoff.fromBotId === botId) return 'a hand-off is open'
    }
    const held = this.host.sessionHold(botId, folders)
    return held === undefined ? 'its sessions are not known' : held
  }
}

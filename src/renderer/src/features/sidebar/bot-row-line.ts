// What a Bot's sidebar row says under its name: the loudest of its work, or the agent and model it
// runs when it has none.

import { groupBotAttempts, type BotRequest, type BotView } from '@shared/bots'
import type { Platform } from '@shared/platform'

/** Another computer the work runs on or waits for, named as the Bot's home host lists it. */
export interface BotLineHost {
  name: string
  platform: Platform
}

export type BotLine =
  | { kind: 'needs'; title: string | null }
  | { kind: 'failed'; title: string }
  | {
      kind: 'working'
      /** The one piece of work, when only one runs and none waits in the queue. */
      title: string | null
      working: number
      queued: number
      host: BotLineHost | null
    }
  | { kind: 'waiting-host'; host: BotLineHost }
  | { kind: 'done'; title: string }
  /** Paused: it takes no new work and stops once the `finishing` it runs are done. */
  | { kind: 'paused'; finishing: number }
  | { kind: 'idle' }

const hostOf = (request: BotRequest): BotLineHost => ({
  name: request.targetHostName,
  platform: request.targetPlatform,
})

/**
 * The loudest state first: waiting for the user, failed, paused, working, waiting for a computer,
 * done and unseen, idle. Retries count once, as their latest attempt.
 */
export function botRowLine(bot: BotView, requests: readonly BotRequest[]): BotLine {
  const open = requests.filter((r) => r.archivedAt === null)
  const { rows } = groupBotAttempts(open)
  const newest = (list: BotRequest[]) => list.sort((a, b) => b.updatedAt - a.updatedAt)[0]

  // The host counts the main chat's own question in `needsYouCount` beside the work's.
  const workAsking = open.filter((r) => r.status === 'waiting_user' || r.status === 'failed')
  const waiting = newest(rows.filter((r) => r.status === 'waiting_user'))
  if (waiting || bot.needsYouCount > workAsking.length) {
    return { kind: 'needs', title: waiting?.waitingTitle ?? waiting?.title ?? null }
  }
  const failed = newest(rows.filter((r) => r.status === 'failed'))
  if (failed) return { kind: 'failed', title: failed.title }

  const working = rows.filter((r) => r.status === 'running' || r.status === 'received')
  if (bot.paused) return { kind: 'paused', finishing: working.length }
  const queued = rows.filter((r) => r.status === 'queued')
  if (working.length > 0 || queued.length > 0 || bot.status === 'running') {
    // A computer is named only when all of the work runs on one other than the Bot's home.
    const away = working.length > 0 && working.every((r) => r.targetHostId !== null)
    const sameHost = away && working.every((r) => r.targetHostId === working[0]!.targetHostId)
    return {
      kind: 'working',
      title: working.length === 1 && queued.length === 0 ? working[0]!.title : null,
      working: working.length,
      queued: queued.length,
      host: sameHost ? hostOf(working[0]!) : null,
    }
  }

  const waitingHost = newest(rows.filter((r) => r.status === 'waiting_host'))
  if (waitingHost) return { kind: 'waiting-host', host: hostOf(waitingHost) }

  if (bot.unread) {
    const done = rows
      .filter((r) => r.status === 'delivered')
      .sort((a, b) => (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt))[0]
    if (done) return { kind: 'done', title: done.title }
  }
  return { kind: 'idle' }
}

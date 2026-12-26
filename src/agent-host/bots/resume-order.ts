// Which Bot sessions go on after a restart, in what order and with what words.

import { type Bot, type BotGrantLevel, type BotRequest, compareBotQueue } from '@shared/bots'
import type { FromSession, SessionInterrupted, StopReason } from '@shared/thread'
import { t } from '../i18n'
import { hostOutdated } from './webhook-fields'
import { plannedLimitContinueAt } from './work-state'

/** Work that gave its slot up waiting for the user: timed out, or queued to carry on. */
export function isReleased(request: BotRequest): boolean {
  return (
    request.status === 'approval_timeout' ||
    (request.status === 'queued' && request.releasedAt !== undefined)
  )
}

/** Extracts the turn failure error from a session status update, or null when not failed. */
export function updateTurnFailureError(update: {
  status: string
  error?: string | null
  lastTurnReason?: StopReason | 'failed' | 'limit' | null
}): string | null {
  if (typeof update.error === 'string' && update.error.trim() !== '') return update.error
  if (update.lastTurnReason === 'limit') return 'Plan limit reached.'
  if (update.lastTurnReason === 'failed') return 'Turn failed.'
  if (update.status === 'failed') return 'Session failed.'
  return null
}

/** Classifies a cut-work session probe into working, settled, or cut off. */
export function evaluateCutProbe(
  request: BotRequest,
  update: {
    status: string
    error?: string | null
    workPending?: boolean
    lastTurnEndedAt?: number | null
    lastTurnReason?: StopReason | 'failed' | 'limit' | null
    lastTurnContinuesAt?: number | null
    interrupted?: SessionInterrupted | null
  },
  hasOpenChildWork: boolean,
): 'working' | 'settle' | 'cut_off' {
  const plannedContinue = plannedLimitContinueAt(update) !== null
  const failed = !plannedContinue && updateTurnFailureError(update) !== null
  const working =
    update.status === 'running' ||
    update.status === 'starting' ||
    update.status === 'awaiting_permission' ||
    (!failed && update.workPending === true)
  if (working) return 'working'
  if (plannedContinue || update.lastTurnReason === 'cancelled') return 'settle'
  if (!failed && hasOpenChildWork) return 'settle'
  const ended = update.lastTurnEndedAt
  const cutOff =
    failed ||
    (update.interrupted ?? null) !== null ||
    ended === null ||
    (ended !== undefined &&
      request.cutAt !== undefined &&
      ended < request.cutAt &&
      (request.status === 'running' || isQueuedResume(request)))
  return cutOff ? 'cut_off' : 'settle'
}

/** 重启后本机自动恢复中断 bot_work 任务的默认最大并发数，避免冷启动瞬间打满 CPU/内存诱发二次 OOM。 */
export const DEFAULT_STARTUP_AUTO_RESUME_CONCURRENCY = 2

/**
 * Whether interrupted work waits for the user instead of resuming on its own. Between two scheduled
 * runs nothing was cut off, so only an update, which the user asked for, may start it again.
 */
export function continuesOnlyByUser(interrupted: SessionInterrupted | null | undefined): boolean {
  if (!interrupted) return false
  if (interrupted.waitingForUser === true) return true
  return (
    interrupted.scheduled === true &&
    interrupted.waitingBackground === true &&
    interrupted.reason !== 'update'
  )
}

/** How many times in a row cut off work resumes on its own without its agent getting further. */
const MAX_RESUMES = 3

export const CUT_TOO_OFTEN =
  'Kettu was restarted several times in a row before this work got any further, so it stopped.'

/** Whether work that is cut off now has resumed on its own as often as it may. */
export function isResumedOut(request: Pick<BotRequest, 'interruptions'>): boolean {
  return (request.interruptions ?? 0) >= MAX_RESUMES
}

/** Whether work was cut off once more after that, and so waits for the user. */
export function isLeftToUser(request: Pick<BotRequest, 'interruptions'>): boolean {
  return (request.interruptions ?? 0) > MAX_RESUMES
}

/** Leaves work to the user as if it had been cut off that often: it stays until they decide. */
export const LEFT_TO_USER = MAX_RESUMES + 1

/** 因启动恢复并发节流或并发上限暂缓自动续跑、正在排队等待槽位的中断任务。 */
export function isQueuedResume(request: BotRequest): boolean {
  return (
    request.status === 'queued' &&
    request.cutAt !== undefined &&
    request.sessionId !== null &&
    request.releasedAt === undefined
  )
}

/** 计算中断任务的最近活跃时间戳（优先取 updatedAt，缺失时回退到 startedAt / createdAt）。 */
function startupResumeActivityAt(
  request: Pick<BotRequest, 'updatedAt' | 'startedAt' | 'createdAt'>,
): number {
  if (typeof request.updatedAt === 'number' && request.updatedAt > 0) return request.updatedAt
  if (typeof request.startedAt === 'number' && request.startedAt > 0) return request.startedAt
  return request.createdAt
}

/** 排序可自动恢复的中断任务：新中断任务按最近活跃/创建时间倒序优先；此前已排队的保留队列顺序。 */
export function compareAutoResumeCandidates(
  a: { request: BotRequest; wasQueued: boolean },
  b: { request: BotRequest; wasQueued: boolean },
): number {
  if (a.wasQueued && b.wasQueued) {
    const queueDiff = compareBotQueue(a.request, b.request)
    if (queueDiff !== 0) return queueDiff
  }
  const activityDiff = startupResumeActivityAt(b.request) - startupResumeActivityAt(a.request)
  if (activityDiff !== 0) return activityDiff
  if (a.wasQueued !== b.wasQueued) return a.wasQueued ? 1 : -1
  const createdDiff = b.request.createdAt - a.request.createdAt
  if (createdDiff !== 0) return createdDiff
  return a.request.id.localeCompare(b.request.id)
}

export const RESUME_PROMPT =
  'The computer this session runs on went to sleep, shut down or lost its connection while you were working, which cut your turn off. Review the current state of the workspace, do not repeat side effects that already happened, then continue the task from where you left off.'

export const RESUME_BACKGROUND_PROMPT =
  'The computer this session runs on went to sleep, shut down or lost its connection while you were waiting on background tasks or subagents. Check the current workspace and background work state, do not repeat side effects that already happened, and restart or continue any unfinished work.'

/**
 * Marks Kettu's prompt that resumes a Bot's work as Kettu's own: drawn as an event line, never a
 * user turn, and reporting to no session.
 */
export function resumeFrom(
  bot: Pick<Bot, 'name'>,
  reason: 'cut' | 'background' | 'released',
): FromSession {
  return { sessionId: '', title: bot.name, report: false, event: { kind: 'resumed', reason } }
}

/** The first version that resumes work from outside at the level it is sent with. */
const RESUME_LEVEL_VERSION = '0.1.98'

/**
 * `from` for work someone outside asked for that goes on on a paired computer, with the level it
 * runs at there. Fails when that computer does not say it goes by the level of each message.
 */
export function resumeFromOutside(
  bot: Pick<Bot, 'id' | 'name' | 'avatar'>,
  from: FromSession,
  work: { level: BotGrantLevel; asker: Pick<FromSession, 'access' | 'role' | 'askedIn'> },
  there: { hostName: string; outsideTurns?: true; outsideOnly?: true } | null,
): FromSession {
  if (there && there.outsideTurns !== true && there.outsideOnly !== true) {
    throw hostOutdated(
      t('bot.work.resumeNeedsUpdate', { name: there.hostName, version: RESUME_LEVEL_VERSION }),
    )
  }
  const { level, asker } = work
  return {
    ...from,
    ...asker,
    outside: true,
    access: level === 'read' ? 'ask' : (asker.access ?? 'act'),
    bot: { id: bot.id, name: bot.name, avatar: bot.avatar, level },
  }
}

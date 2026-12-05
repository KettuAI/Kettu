import { describe, expect, it } from 'vitest'
import { BOT_APPROVAL_EXPIRE_MS, BOT_APPROVAL_RELEASE_MS, type BotRequest } from '@shared/bots'
import type { BotDelivery } from '@shared/bot-delivery'
import {
  approvalMinutesLeft,
  botDeliveryOutcome,
  botDoneWeek,
  botErrorOneLine,
  botNotDoneBuckets,
  botNotDoneCategory,
  botRecordResult,
  botTaskLists,
  botWorkRecord,
  canArchiveBotRequest,
  expiryHoursLeft,
  hasUndeliveredWorktree,
  isInterruptedWaitingRequest,
  isMissingSessionFailure,
  isReleasedRequest,
  needsCleanupConfirm,
} from './bot-tasks'

const DAY_MS = 24 * 60 * 60_000
// Noon, so "today" has room on both sides.
const NOW = new Date(2026, 11, 4, 12, 0, 0).getTime()

let seq = 0
function req(overrides: Partial<BotRequest> = {}): BotRequest {
  seq++
  return {
    id: `req-${seq}`,
    botId: 'bot-dev',
    title: `Task ${seq}`,
    prompt: '',
    source: { kind: 'main' },
    targetHostId: null,
    targetHostName: 'MacBook Pro',
    targetPlatform: 'darwin',
    projectPath: '/Users/dev/app',
    projectName: 'app',
    agentId: 'claude-code',
    model: null,
    scope: { level: 'commands', web: true },
    worktree: false,
    branch: null,
    sessionId: `work-${seq}`,
    status: 'running',
    summary: null,
    error: null,
    dedupKey: null,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 60_000,
    startedAt: NOW - 60_000,
    endedAt: null,
    archivedAt: null,
    ...overrides,
  }
}

describe('botTaskLists', () => {
  it('sorts requests into the groups by their state', () => {
    const you = req({ status: 'waiting_user', waitingUserSince: NOW - 5 * 60_000 })
    const running = req({ status: 'running' })
    const received = req({ status: 'received' })
    const queued = req({ status: 'queued', startedAt: null })
    const host = req({ status: 'waiting_host', waitingSince: NOW - 60_000 })
    const timedOut = req({ status: 'approval_timeout', releasedAt: NOW - 60_000 })
    const failedToday = req({ status: 'failed', endedAt: NOW - 60_000 })
    const failedYesterday = req({ status: 'failed', endedAt: NOW - DAY_MS })
    const deliveredToday = req({ status: 'delivered', endedAt: NOW - 30_000 })
    const deliveredYesterday = req({ status: 'delivered', endedAt: NOW - DAY_MS })
    const cancelled = req({ status: 'cancelled', endedAt: NOW - 60_000 })

    const lists = botTaskLists(
      [
        you,
        running,
        received,
        queued,
        host,
        timedOut,
        failedToday,
        failedYesterday,
        deliveredToday,
        deliveredYesterday,
        cancelled,
      ],
      NOW,
    )
    expect(lists.you).toEqual([you])
    expect(lists.running.map((r) => r.id).sort()).toEqual([running.id, received.id].sort())
    expect(lists.queued).toEqual([queued])
    expect(lists.host).toEqual([host])
    expect(lists.notDone.map((r) => r.id).sort()).toEqual([timedOut.id, failedToday.id].sort())
    expect(lists.today).toEqual([deliveredToday])
    // Everything that ended in the last week counts, cancelled and timed out included.
    expect(lists.weekCount).toBe(6)
  })

  it('keeps queued work first in line first, and released work queued again with it', () => {
    const later = req({ status: 'queued', createdAt: NOW - 1_000 })
    const earlier = req({ status: 'queued', createdAt: NOW - 9_000 })
    const released = req({ status: 'queued', createdAt: NOW - 5_000, releasedAt: NOW - 2_000 })
    const lists = botTaskLists([later, earlier, released], NOW)
    expect(lists.queued.map((r) => r.id)).toEqual([earlier.id, released.id, later.id])
  })

  it('counts only the latest attempt of a task', () => {
    const first = req({ status: 'failed', endedAt: NOW - 60_000, taskId: 'task-a', attempt: 1 })
    const retry = req({ status: 'running', taskId: 'task-a', attempt: 2 })
    first.supersededBy = retry.id
    const lists = botTaskLists([first, retry], NOW)
    expect(lists.running).toEqual([retry])
    expect(lists.notDone).toEqual([])
  })

  it('leaves archived requests out of the live groups but counts them for the week', () => {
    const archived = req({ status: 'delivered', endedAt: NOW - 60_000, archivedAt: NOW })
    const archivedRunning = req({ status: 'running', archivedAt: NOW })
    const lists = botTaskLists([archived, archivedRunning], NOW)
    expect(lists.today).toEqual([])
    expect(lists.running).toEqual([])
    expect(lists.weekCount).toBe(1)
  })
})

describe('botDoneWeek', () => {
  it('lists what did not get done first, then deliveries day by day, for the last week', () => {
    const today = req({ status: 'delivered', endedAt: NOW - 60_000 })
    const todayLater = req({ status: 'delivered', endedAt: NOW - 1_000 })
    const twoDays = req({ status: 'delivered', endedAt: NOW - 2 * DAY_MS })
    const tooOld = req({ status: 'delivered', endedAt: NOW - 8 * DAY_MS })
    const expired = req({ status: 'expired', endedAt: NOW - 3 * DAY_MS })
    const timedOut = req({ status: 'approval_timeout', updatedAt: NOW - 10_000 })
    const running = req({ status: 'running' })

    const week = botDoneWeek([today, todayLater, twoDays, tooOld, expired, timedOut, running], NOW)
    expect(week.notDone.map((r) => r.id)).toEqual([timedOut.id, expired.id])
    expect(week.days.map((d) => d.requests.map((r) => r.id))).toEqual([
      [todayLater.id, today.id],
      [twoDays.id],
    ])
    expect(week.total).toBe(5)
  })
})

describe('waiting on the user', () => {
  it('counts down to the slot being given up', () => {
    const waiting = req({ status: 'waiting_user', waitingUserSince: NOW - 10 * 60_000 })
    expect(approvalMinutesLeft(waiting, NOW)).toBe(BOT_APPROVAL_RELEASE_MS / 60_000 - 10)
    expect(approvalMinutesLeft(waiting, NOW + BOT_APPROVAL_RELEASE_MS)).toBe(0)
    expect(approvalMinutesLeft(req({ status: 'running' }), NOW)).toBeNull()
  })

  it('counts the day released work may wait from when it first asked', () => {
    const released = req({
      status: 'approval_timeout',
      askedAt: NOW - 2 * 60 * 60_000,
      releasedAt: NOW - 90 * 60_000,
    })
    expect(isReleasedRequest(released)).toBe(true)
    expect(expiryHoursLeft(released, NOW)).toBe(BOT_APPROVAL_EXPIRE_MS / 3_600_000 - 2)

    const queuedAgain = req({ status: 'queued', askedAt: NOW, releasedAt: NOW })
    expect(isReleasedRequest(queuedAgain)).toBe(true)
    expect(isReleasedRequest(req({ status: 'queued' }))).toBe(false)

    const host = req({ status: 'waiting_host', waitingSince: NOW - 23 * 60 * 60_000 })
    expect(expiryHoursLeft(host, NOW)).toBe(1)
    expect(expiryHoursLeft(req({ status: 'running' }), NOW)).toBeNull()
  })
})

function delivery(overrides: Partial<BotDelivery> = {}): BotDelivery {
  return {
    summary: 'Retry after the session expires',
    checks: [{ name: 'Tests', ok: true }],
    checksMs: null,
    rule: 'Open a PR, merge into dev once CI is green',
    steps: [],
    base: 'dev',
    added: 1,
    removed: 0,
    files: 1,
    reportedAt: NOW,
    ...overrides,
  }
}

describe('a delivered change', () => {
  it('waits under Needs you while its role file said nothing and the user has not chosen', () => {
    const waits = req({ status: 'delivered', endedAt: NOW - 1, delivery: delivery({ rule: null }) })
    const chosen = req({
      status: 'delivered',
      endedAt: NOW - 1,
      delivery: delivery({ rule: null, choice: 'push_pr' }),
    })
    const lists = botTaskLists([waits, chosen], NOW)
    expect(lists.you).toEqual([waits])
    expect(lists.today).toEqual([chosen])
    expect(botDeliveryOutcome(waits.delivery)).toEqual({ kind: 'choose', stuck: null })
  })

  it('waits under Needs you once a step failed or its turn ended with steps left', () => {
    const merge = { kind: 'merge' as const, state: 'failed' as const, into: 'main' }
    const failed = req({
      status: 'delivered',
      endedAt: NOW - 1,
      delivery: delivery({ steps: [{ kind: 'push', state: 'done' }, merge] }),
    })
    const left = req({
      status: 'delivered',
      endedAt: NOW - 1,
      delivery: delivery({
        steps: [
          { kind: 'push', state: 'todo' },
          { kind: 'merge', state: 'todo' },
        ],
        stoppedAt: NOW - 1,
      }),
    })
    expect(botTaskLists([failed, left], NOW).you).toEqual([failed, left])
    expect(botDeliveryOutcome(failed.delivery)).toEqual({
      kind: 'choose',
      stuck: { step: merge, failed: true },
    })
    expect(botDeliveryOutcome(left.delivery)).toMatchObject({
      kind: 'choose',
      stuck: { step: { kind: 'push' }, failed: false },
    })
  })

  it('tells merged, open and discarded changes apart', () => {
    expect(
      botDeliveryOutcome(
        delivery({
          steps: [
            { kind: 'pr', state: 'done', pr: 4031 },
            { kind: 'merge', state: 'done' },
            { kind: 'cleanup', state: 'done' },
          ],
          cleanedAt: NOW,
        }),
      ),
    ).toEqual({ kind: 'merged', pr: 4031 })
    expect(
      botDeliveryOutcome(
        delivery({ rule: 'Open a PR', steps: [{ kind: 'pr', state: 'done', pr: 7 }] }),
      ),
    ).toEqual({ kind: 'waitsMerge', pr: 7 })
    expect(
      botDeliveryOutcome(
        delivery({
          steps: [
            { kind: 'ci', state: 'running' },
            { kind: 'merge', state: 'todo' },
          ],
        }),
      ),
    ).toEqual({ kind: 'delivering', pr: null })
    expect(botDeliveryOutcome(delivery({ rule: null, choice: 'discard' }))).toEqual({
      kind: 'discarded',
    })
  })
})

describe('the work record', () => {
  it('lists every job by the day it came in, newest first, each retried task once', () => {
    const first = req({ title: 'Fix login', status: 'failed', createdAt: NOW - 3_600_000 })
    const retry = req({
      title: 'Fix login',
      status: 'delivered',
      taskId: first.id,
      attempt: 2,
      createdAt: NOW - 60_000,
      startedAt: NOW - 60_000,
      endedAt: NOW,
      workedMs: 19 * 60_000,
    })
    first.supersededBy = retry.id
    const yesterday = req({
      title: 'Deploy failed',
      status: 'delivered',
      source: { kind: 'webhook', channelTitle: 'Deploy failed' },
      createdAt: NOW - DAY_MS,
      workedMs: 8 * 60_000,
      archivedAt: NOW,
    })
    const days = botWorkRecord([first, retry, yesterday], {
      query: '',
      source: 'all',
      result: 'all',
    })
    expect(days.map((d) => d.requests.map((r) => r.id))).toEqual([[retry.id], [yesterday.id]])
    expect(days[0]!.minutes).toBe(19)
  })

  it('filters by words, source and result', () => {
    const chat = req({ title: 'Fix login', status: 'running', projectName: 'KettuAI' })
    const hook = req({
      title: 'Look into it',
      status: 'delivered',
      source: { kind: 'webhook', channelTitle: 'Deploy failed' },
    })
    const waits = req({
      title: 'Update changelog',
      status: 'delivered',
      projectName: 'website',
      delivery: delivery({ rule: null }),
    })
    const all = [chat, hook, waits]
    const ids = (filter: Parameters<typeof botWorkRecord>[1]) =>
      botWorkRecord(all, filter).flatMap((d) => d.requests.map((r) => r.id))
    expect(ids({ query: 'deploy', source: 'all', result: 'all' })).toEqual([hook.id])
    expect(ids({ query: 'kettuai', source: 'all', result: 'all' })).toEqual([chat.id])
    expect(ids({ query: '', source: 'webhook', result: 'all' })).toEqual([hook.id])
    expect(ids({ query: '', source: 'all', result: 'needsYou' })).toEqual([waits.id])
    expect(botRecordResult(chat)).toBe('working')
  })
})

describe('not-done dock helpers', () => {
  it('classifies failure reasons and groups top buckets by frequency', () => {
    const r1 = req({ status: 'failed', error: "You've hit your usage limit. Upgrade to Pro." })
    const r2 = req({ status: 'failed', error: 'Codex: The usage limit has been reached.' })
    const r3 = req({ status: 'failed', error: 'git worktree add: Preparing worktree (new branch)' })
    const r4 = req({ status: 'failed', error: 'git worktree add: already checked out' })
    const r5 = req({ status: 'approval_timeout' })
    const r6 = req({ status: 'failed', error: 'litellm.BadRequestError: OpenAIException' })
    const r7 = req({ status: 'expired' })
    const r8 = req({ status: 'failed', error: '401 Unauthorized: invalid API key' })

    expect(botNotDoneCategory(r1)).toBe('usageLimit')
    expect(botNotDoneCategory(r3)).toBe('worktree')
    expect(botNotDoneCategory(r5)).toBe('timeout')
    expect(botNotDoneCategory(r6)).toBe('api')
    expect(botNotDoneCategory(r7)).toBe('expired')
    expect(botNotDoneCategory(r8)).toBe('auth')

    expect(botNotDoneBuckets([r1, r2, r3, r4, r5])).toEqual([
      { category: 'usageLimit', count: 2 },
      { category: 'worktree', count: 2 },
      { category: 'timeout', count: 1 },
    ])
    expect(botErrorOneLine('  line 1\n  line 2  ')).toBe('line 1 line 2')
    expect(botErrorOneLine('   ')).toBeNull()
  })

  it('allows archiving finished or timed-out requests but protects running and awaiting-delivery ones', () => {
    expect(canArchiveBotRequest(req({ status: 'failed' }))).toBe(true)
    expect(canArchiveBotRequest(req({ status: 'approval_timeout' }))).toBe(true)
    expect(canArchiveBotRequest(req({ status: 'expired' }))).toBe(true)
    expect(canArchiveBotRequest(req({ status: 'delivered' }))).toBe(true)
    expect(canArchiveBotRequest(req({ status: 'delivered', archivedAt: NOW }))).toBe(false)
    expect(
      canArchiveBotRequest(req({ status: 'delivered', delivery: delivery({ rule: null }) })),
    ).toBe(false)
    expect(canArchiveBotRequest(req({ status: 'running' }))).toBe(false)
    expect(canArchiveBotRequest(req({ status: 'waiting_user' }))).toBe(false)
  })

  it('识别中断待恢复、原会话丢失、未交付工作树与清理二次确认条件', () => {
    // 1. 中断待恢复：waiting_user 且无审批等待元数据
    expect(isInterruptedWaitingRequest(req({ status: 'waiting_user' }))).toBe(true)
    expect(
      isInterruptedWaitingRequest(req({ status: 'waiting_user', waitingUserSince: NOW - 1_000 })),
    ).toBe(false)
    expect(isInterruptedWaitingRequest(req({ status: 'waiting_user', askedAt: NOW - 1_000 }))).toBe(
      false,
    )
    expect(
      isInterruptedWaitingRequest(req({ status: 'waiting_user', waitingTitle: 'Approve bash' })),
    ).toBe(false)
    expect(isInterruptedWaitingRequest(req({ status: 'running' }))).toBe(false)

    // 2. 原会话丢失识别与分类
    const lostByError = req({
      status: 'failed',
      error: 'Work session no longer exists.',
      sessionId: null,
    })
    const lostByRemoteNotFound = req({
      status: 'failed',
      error: 'Session not found.',
      sessionId: null,
    })
    const lostByNullSession = req({
      status: 'failed',
      error: 'Unexpected drop',
      sessionId: null,
      startedAt: NOW - 10_000,
    })
    const normalFailed = req({
      status: 'failed',
      error: 'BadRequestError: upstream 502',
      sessionId: 'work-ok',
    })
    expect(isMissingSessionFailure(lostByError)).toBe(true)
    expect(isMissingSessionFailure(lostByRemoteNotFound)).toBe(true)
    expect(isMissingSessionFailure(lostByNullSession)).toBe(true)
    expect(isMissingSessionFailure(normalFailed)).toBe(false)
    expect(botNotDoneCategory(lostByError)).toBe('sessionLost')
    expect(botNotDoneCategory(lostByRemoteNotFound)).toBe('sessionLost')

    // 3. 未交付工作树检测
    expect(hasUndeliveredWorktree(req({ status: 'failed', worktree: false }))).toBe(false)
    expect(
      hasUndeliveredWorktree(req({ status: 'failed', worktree: true, branch: 'bot/fix-502' })),
    ).toBe(true)
    expect(
      hasUndeliveredWorktree(
        req({
          status: 'failed',
          worktree: true,
          delivery: delivery({ cleanedAt: NOW }),
        }),
      ),
    ).toBe(false)
    expect(
      hasUndeliveredWorktree(
        req({
          status: 'delivered',
          worktree: true,
          delivery: delivery({
            steps: [
              { kind: 'pr', state: 'done', pr: 12 },
              { kind: 'merge', state: 'done' },
            ],
          }),
        }),
      ),
    ).toBe(false)
    expect(
      hasUndeliveredWorktree(
        req({
          status: 'delivered',
          worktree: true,
          delivery: delivery({ rule: null }),
        }),
      ),
    ).toBe(true)

    // 4. 是否需要原地确认条
    expect(needsCleanupConfirm(req({ status: 'failed', worktree: false }))).toBe(false)
    expect(needsCleanupConfirm(req({ status: 'expired', worktree: false }))).toBe(false)
    expect(needsCleanupConfirm(req({ status: 'cancelled', worktree: false }))).toBe(false)
    expect(
      needsCleanupConfirm(req({ status: 'failed', worktree: true, branch: 'bot/fix-502' })),
    ).toBe(true)
    expect(needsCleanupConfirm(req({ status: 'running', worktree: false }))).toBe(true)
    expect(needsCleanupConfirm(req({ status: 'waiting_user', worktree: false }))).toBe(true)
    expect(needsCleanupConfirm(req({ status: 'approval_timeout', worktree: false }))).toBe(true)
    expect(
      needsCleanupConfirm(req({ status: 'delivered', delivery: delivery({ rule: null }) })),
    ).toBe(true)
    expect(needsCleanupConfirm(req({ status: 'delivered', worktree: false }))).toBe(false)
  })
})

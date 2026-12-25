import { describe, expect, it, vi } from 'vitest'
import type { HostActivitySnapshot } from '@shared/host-control'
import {
  DEFAULT_CHOICES,
  LIVE_ACTIVITY_V3,
  LIVE_ACTIVITY_V4,
  type DevicePush,
  type FollowSubject,
  type PushFollowTarget,
  type StoredFollowEnd,
} from '@shared/remote/push'
import { FOLLOW_DONE_END_MS, Notifier, followUpdateKey, type PushJob } from './notifier'

const APNS_TOKEN = 'a1'.repeat(32)
const START_TOKEN = 'b2'.repeat(32)
const UPDATE_TOKEN = 'c3'.repeat(32)
const FOLLOW_TOKEN_1 = '11'.repeat(32)
const FOLLOW_TOKEN_2 = '22'.repeat(32)
const FOLLOW_TOKEN_3 = '33'.repeat(32)

function makeDevice(
  follows: PushFollowTarget[] = [],
  overrides: {
    version?: number
    choices?: Partial<DevicePush['choices']>
    followEnds?: StoredFollowEnd[]
    update?: string
  } = {},
): { id: string; push: DevicePush } {
  return {
    id: 'phone',
    push: {
      target: {
        apns: { token: APNS_TOKEN, environment: 'sandbox' },
        activity: {
          start: START_TOKEN,
          ...(overrides.update === undefined
            ? { update: UPDATE_TOKEN }
            : { update: overrides.update }),
          version: overrides.version ?? LIVE_ACTIVITY_V4,
          ...(follows.length > 0 ? { follows } : {}),
        },
      },
      choices: { ...DEFAULT_CHOICES, ...overrides.choices },
      ...(overrides.followEnds ? { followEnds: overrides.followEnds } : {}),
    },
  }
}

function emptySnap(follow?: HostActivitySnapshot['follow']): HostActivitySnapshot {
  return {
    running: [],
    error: [],
    ended: [],
    limit: null,
    waitingMeta: {},
    ...(follow ? { follow } : {}),
  }
}

type FollowJob = Extract<PushJob, { type: 'follow' }>
const followJobsOf = (jobs: PushJob[], token?: string): FollowJob[] =>
  jobs.filter(
    (job): job is FollowJob =>
      job.type === 'follow' && (token === undefined || job.token === token),
  )

describe('Notifier followed Live Activity cards (#9844)', () => {
  it('applies exact coverage rules for bot, project, session, and task subjects', () => {
    vi.useFakeTimers()
    try {
      const now = 1_762_560_000_000
      vi.setSystemTime(now)
      const device = makeDevice([
        { token: FOLLOW_TOKEN_1, subject: { kind: 'bot', botId: 'bot-dev' } },
        { token: FOLLOW_TOKEN_2, subject: { kind: 'project', path: '/work/kettu' } },
        { token: FOLLOW_TOKEN_3, subject: { kind: 'session', sessionId: 's-parent' } },
      ])
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      notifier.setActivity({
        running: [
          // Bot main chat in /work/kettu: covered by bot-dev, EXCLUDED from project /work/kettu.
          {
            sessionId: 'bot-main',
            agentId: 'claude-code',
            title: 'Dev main',
            turnStartedAt: now - 20_000,
            body: 'Triaging queue',
            parentId: null,
          },
          // Bot work session in /work/kettu: covered by both bot-dev and project /work/kettu.
          {
            sessionId: 'bot-work',
            agentId: 'codex',
            title: 'Fix auth bug',
            turnStartedAt: now - 10_000,
            project: 'Kettu',
            parentId: null,
          },
          // Scratch session: EXCLUDED from project /work/kettu.
          {
            sessionId: 's-scratch',
            agentId: 'codex',
            title: 'Scratch pad',
            turnStartedAt: now - 5_000,
            parentId: null,
          },
          // Child subagent of s-parent: covered by followed session s-parent AND project /work/kettu.
          {
            sessionId: 's-child',
            agentId: 'claude-code',
            title: 'Run tests',
            turnStartedAt: now - 4_000,
            body: 'Running vitest',
            plan: { done: 1, total: 3, current: 'Run unit tests' },
            parentId: 's-parent',
          },
          // Unrelated other bot session: excluded from bot-dev, project /work/kettu, and s-parent.
          {
            sessionId: 'other-bot-work',
            agentId: 'codex',
            title: 'Other work',
            turnStartedAt: now - 3_000,
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {
            'bot-main': { botId: 'bot-dev', botName: 'Dev', botMain: true },
            'bot-work': { botId: 'bot-dev', botName: 'Dev', projectPath: '/work/kettu' },
            's-scratch': { scratch: true },
            's-child': { parentId: 's-parent', projectPath: '/work/kettu' },
            'other-bot-work': { botId: 'bot-other', botName: 'Other', projectPath: '/work/other' },
          },
          sessions: ['bot-main', 'bot-work', 's-scratch', 's-parent', 's-child', 'other-bot-work'],
          bots: {
            'bot-dev': { name: 'Dev', mainSessionId: 'bot-main' },
            'bot-other': { name: 'Other' },
          },
          projects: { '/work/kettu': { name: 'Kettu' }, '/work/other': { name: 'Other' } },
        },
      })
      vi.advanceTimersByTime(20)

      // 1. Bot covers bot-main + bot-work (count 2, lines for both).
      const botJob = followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)!
      expect(botJob).toMatchObject({
        action: 'update',
        token: FOLLOW_TOKEN_1,
        payload: {
          phase: 'working',
          count: 2,
          line: 'Fix auth bug',
          since: now - 20_000,
        },
      })
      expect(botJob.payload?.lines?.map((l) => l.id)).toEqual(['bot-main', 'bot-work'])

      // 2. Project covers bot-work + s-child (count 2), EXCLUDING bot-main and s-scratch.
      const projJob = followJobsOf(jobs, FOLLOW_TOKEN_2).at(-1)!
      expect(projJob).toMatchObject({
        action: 'update',
        token: FOLLOW_TOKEN_2,
        payload: { phase: 'working', count: 2 },
      })
      expect(projJob.payload?.lines?.map((l) => l.id)).toEqual(['bot-work', 's-child'])

      // 3. Session s-parent covers its running subagent s-child.
      const sessionJob = followJobsOf(jobs, FOLLOW_TOKEN_3).at(-1)!
      expect(sessionJob).toMatchObject({
        action: 'update',
        token: FOLLOW_TOKEN_3,
        payload: {
          phase: 'working',
          count: 1,
          line: 'Run unit tests',
          done: 1,
          total: 3,
        },
      })

      // 4. Task coverage: working -> needsYou (review) -> failed.
      const taskDevice = makeDevice([
        { token: FOLLOW_TOKEN_1, subject: { kind: 'task', taskId: 'task-1' } },
      ])
      const taskJobs: PushJob[] = []
      const taskNotifier = new Notifier({
        devices: () => [taskDevice],
        showing: () => false,
        foreground: () => false,
        send: (job) => taskJobs.push(job),
        mergeMs: 10,
      })
      taskNotifier.setActivity({
        running: [
          {
            sessionId: 'step-1',
            agentId: 'claude-code',
            title: 'Ship v2',
            turnStartedAt: now,
            body: 'Writing code',
            plan: { done: 1, total: 3, current: 'Build' },
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {
            'step-1': {
              taskId: 'task-1',
              projectPath: '/work/kettu',
              steps: ['done', 'running', 'not_reached'],
            },
          },
          tasks: {
            'task-1': {
              title: 'Ship v2',
              projectPath: '/work/kettu',
              status: 'running',
              steps: ['done', 'running', 'not_reached'],
              done: 1,
              total: 3,
              line: 'Build',
              since: now,
              sessionIds: ['step-1', 'task-1'],
            },
          },
        },
      })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(taskJobs).at(-1)).toMatchObject({
        action: 'update',
        payload: {
          phase: 'working',
          count: 1,
          steps: ['done', 'running', 'not_reached'],
          done: 1,
          total: 3,
        },
      })

      // Transition to needsYou (reviewing) flushes immediately.
      taskNotifier.setActivity({
        ...emptySnap({
          bySession: {},
          tasks: {
            'task-1': {
              title: 'Ship v2',
              projectPath: '/work/kettu',
              status: 'running',
              needsYou: true,
              steps: ['done', 'needs_you', 'not_reached'],
              done: 1,
              total: 3,
              line: 'Waiting for review',
              since: now,
              sessionIds: ['step-1', 'task-1'],
            },
          },
        }),
      })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(taskJobs).at(-1)).toMatchObject({
        action: 'update',
        payload: {
          phase: 'needsYou',
          count: 1,
          line: 'Waiting for review',
          steps: ['done', 'needs_you', 'not_reached'],
        },
      })

      notifier.stop()
      taskNotifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('flushes needsYou, done, and failed immediately while coalescing minor working progress independently per card', () => {
    vi.useFakeTimers()
    try {
      const now = 1_762_560_000_000
      vi.setSystemTime(now)
      const device = makeDevice([
        { token: FOLLOW_TOKEN_1, subject: { kind: 'session', sessionId: 's-1' } },
        { token: FOLLOW_TOKEN_2, subject: { kind: 'session', sessionId: 's-2' } },
      ])
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
        runningUpdateMinIntervalMs: 20_000,
      })

      const snapOf = (body1: string, body2: string): HostActivitySnapshot => ({
        running: [
          {
            sessionId: 's-1',
            agentId: 'claude-code',
            title: 'One',
            turnStartedAt: now,
            body: body1,
            parentId: null,
          },
          {
            sessionId: 's-2',
            agentId: 'codex',
            title: 'Two',
            turnStartedAt: now,
            body: body2,
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {},
          sessions: ['s-1', 's-2'],
        },
      })

      // Initial update for both cards.
      notifier.setActivity(snapOf('cmd 1', 'job A'))
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)).toHaveLength(1)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_2)).toHaveLength(1)

      // Unchanged content sends nothing.
      notifier.setActivity(snapOf('cmd 1', 'job A'))
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)).toHaveLength(1)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_2)).toHaveLength(1)

      // Rapid progress churn on card 1 is throttled during its 20s window.
      vi.advanceTimersByTime(5_000)
      notifier.setActivity(snapOf('cmd 2', 'job A'))
      vi.advanceTimersByTime(20)
      vi.advanceTimersByTime(5_000)
      notifier.setActivity(snapOf('cmd 3', 'job A'))
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)).toHaveLength(1)

      // At t = 10s, card 2 becomes needsYou -> flushes IMMEDIATELY without disturbing card 1's throttle!
      notifier.attention({
        kind: 'permission',
        sessionId: 's-2',
        title: 'Two',
        body: 'Wants to run pnpm test',
        requestId: 'req-2',
        inFront: false,
        devices: [],
      })
      notifier.setWaiting({ 's-2': ['req-2'] })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_2).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'needsYou', count: 1, line: 'Wants to run pnpm test' },
      })
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)).toHaveLength(1)

      // Once card 1's 20s cooldown expires, its coalesced latest body (`cmd 3`) flushes once.
      vi.advanceTimersByTime(10_500)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)).toHaveLength(2)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({
        payload: { phase: 'working', line: 'cmd 3' },
      })

      // Card 1 fails 1s later -> flushes immediately despite being inside its new 20s cooldown.
      vi.advanceTimersByTime(1_000)
      notifier.setWaiting({})
      notifier.setActivity({
        running: [],
        error: [
          {
            sessionId: 's-1',
            agentId: 'claude-code',
            title: 'One',
            body: 'Exit code 1',
            endedAt: Date.now(),
          },
        ],
        ended: [
          {
            sessionId: 's-2',
            agentId: 'codex',
            title: 'Two',
            body: 'All green',
            endedAt: Date.now(),
            changedFiles: 2,
          },
        ],
        limit: null,
        waitingMeta: {},
        follow: { bySession: {}, sessions: ['s-1', 's-2'] },
      })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'failed', count: 0, line: 'Exit code 1' },
      })
      expect(followJobsOf(jobs, FOLLOW_TOKEN_2).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'done', count: 0, line: 'All green', files: 2 },
      })

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ends a finished card 10 minutes after done, cancels end on mid-window recovery, and never treats an already-idle follow as done', () => {
    vi.useFakeTimers()
    try {
      const now = 1_762_560_000_000
      vi.setSystemTime(now)
      const device = makeDevice([
        { token: FOLLOW_TOKEN_1, subject: { kind: 'session', sessionId: 's-active' } },
        { token: FOLLOW_TOKEN_2, subject: { kind: 'session', sessionId: 's-idle' } },
      ])
      const jobs: PushJob[] = []
      const persistedEnds = new Map<string, StoredFollowEnd>()
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        setFollowEnd: (_id, entry) => persistedEnds.set(entry.token, entry),
        clearFollowEnd: (_id, token) => persistedEnds.delete(token),
        mergeMs: 10,
      })

      // s-active is working; s-idle is already resting from the start.
      notifier.setActivity({
        running: [
          {
            sessionId: 's-active',
            agentId: 'claude-code',
            title: 'Build',
            turnStartedAt: now,
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: { bySession: {}, sessions: ['s-active', 's-idle'] },
      })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)).toHaveLength(1)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_2)).toHaveLength(0)

      // s-active finishes -> sends `done` and schedules 10-minute end.
      notifier.setActivity({
        running: [],
        error: [],
        ended: [
          {
            sessionId: 's-active',
            agentId: 'claude-code',
            title: 'Build',
            body: 'Done!',
            endedAt: Date.now(),
          },
        ],
        limit: null,
        waitingMeta: {},
        follow: { bySession: {}, sessions: ['s-active', 's-idle'] },
      })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'done', line: 'Done!' },
      })
      expect(persistedEnds.has(FOLLOW_TOKEN_1)).toBe(true)

      // At 5 minutes, s-active starts working again -> cancels scheduled end!
      vi.advanceTimersByTime(5 * 60_000)
      notifier.setActivity({
        running: [
          {
            sessionId: 's-active',
            agentId: 'claude-code',
            title: 'Build',
            turnStartedAt: Date.now(),
            body: 'Round 2',
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: { bySession: {}, sessions: ['s-active', 's-idle'] },
      })
      vi.advanceTimersByTime(20)
      expect(persistedEnds.has(FOLLOW_TOKEN_1)).toBe(false)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'working', line: 'Round 2' },
      })

      // Advancing past the original 10-minute mark must NOT fire end because work resumed.
      vi.advanceTimersByTime(6 * 60_000)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).some((j) => j.action === 'end')).toBe(false)

      // Now s-active finishes for good -> done -> wait 10 minutes -> end!
      notifier.setActivity(emptySnap({ bySession: {}, sessions: ['s-active', 's-idle'] }))
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'done' },
      })
      vi.advanceTimersByTime(FOLLOW_DONE_END_MS - 1_000)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).some((j) => j.action === 'end')).toBe(false)

      vi.advanceTimersByTime(1_100)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({
        action: 'end',
        token: FOLLOW_TOKEN_1,
        endPhase: 'done',
      })
      expect(persistedEnds.has(FOLLOW_TOKEN_1)).toBe(false)

      // s-idle remained idle the whole time: NEVER treated as done and NEVER ended.
      expect(followJobsOf(jobs, FOLLOW_TOKEN_2)).toHaveLength(0)
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-sends background follow updates periodically and ends immediately when followed entities are removed or archived', () => {
    vi.useFakeTimers()
    try {
      const now = 1_762_560_000_000
      vi.setSystemTime(now)
      const device = makeDevice([
        { token: FOLLOW_TOKEN_1, subject: { kind: 'session', sessionId: 's-bg' } },
        { token: FOLLOW_TOKEN_2, subject: { kind: 'bot', botId: 'bot-gone' } },
        { token: FOLLOW_TOKEN_3, subject: { kind: 'project', path: '/work/gone' } },
      ])
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const bgSnap: HostActivitySnapshot = {
        running: [],
        error: [],
        ended: [],
        background: [
          {
            sessionId: 's-bg',
            agentId: 'claude-code',
            title: 'Monitor',
            endedAt: now,
            backgroundTasks: 2,
          },
        ],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {},
          sessions: ['s-bg'],
          bots: { 'bot-gone': { name: 'Gone Bot' } },
          projects: { '/work/gone': { name: 'Gone Project' } },
        },
      }
      notifier.setActivity(bgSnap)
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)).toHaveLength(1)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)[0]).toMatchObject({
        action: 'update',
        payload: { phase: 'background', count: 2 },
      })

      // Advancing 45 minutes refreshes background card periodically so iOS does not mark it stale.
      vi.advanceTimersByTime(45 * 60_000)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).length).toBeGreaterThanOrEqual(3)

      // Deleting/archiving session, bot, and project ends all three immediately without a 10m wait.
      notifier.setActivity(
        emptySnap({
          bySession: {},
          sessions: [],
          bots: {},
          projects: {},
        }),
      )
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({ action: 'end' })
      expect(followJobsOf(jobs, FOLLOW_TOKEN_2).at(-1)).toMatchObject({ action: 'end' })
      expect(followJobsOf(jobs, FOLLOW_TOKEN_3).at(-1)).toMatchObject({ action: 'end' })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores onlyAway and muted for followed cards, suppresses while foregrounded, catches up on backgrounding, and stops using rotated tokens', () => {
    vi.useFakeTimers()
    try {
      const now = 1_762_560_000_000
      vi.setSystemTime(now)
      let inForeground = false
      const subject: FollowSubject = { kind: 'session', sessionId: 's-muted' }
      const device = makeDevice([{ token: FOLLOW_TOKEN_1, subject }], {
        choices: { onlyAway: true, muted: ['s-muted'] },
      })
      const jobs: PushJob[] = []
      const cancelled: { deviceId: string; key: string }[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => inForeground,
        send: (job) => jobs.push(job),
        cancel: (deviceId, key) => cancelled.push({ deviceId, key }),
        mergeMs: 10,
      })
      // User is sitting right at the computer, and session is muted: followed card STILL updates!
      notifier.setPresent(true)
      const running = (body: string): HostActivitySnapshot => ({
        running: [
          {
            sessionId: 's-muted',
            agentId: 'claude-code',
            title: 'Muted work',
            turnStartedAt: now,
            body,
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: { bySession: {}, sessions: ['s-muted'] },
      })

      notifier.setActivity(running('step 1'))
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)).toHaveLength(1)
      expect(jobs.some((j) => j.type === 'alert')).toBe(false)

      // Enter foreground: zero follow pushes while app updates locally.
      inForeground = true
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      notifier.setActivity(running('step 2'))
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)).toHaveLength(1)
      expect(cancelled).toContainEqual({ deviceId: 'phone', key: followUpdateKey(FOLLOW_TOKEN_1) })

      // Leave foreground: sends authoritative catch-up with step 2.
      inForeground = false
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)).toHaveLength(2)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'working', line: 'step 2' },
      })

      // Rotate follow token (FOLLOW_TOKEN_1 -> FOLLOW_TOKEN_2): old token is cancelled and never used again.
      device.push.target!.activity!.follows = [{ token: FOLLOW_TOKEN_2, subject }]
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1)).toHaveLength(2)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_2)).toHaveLength(1)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_2)[0]).toMatchObject({
        token: FOLLOW_TOKEN_2,
        action: 'update',
        payload: { phase: 'working', line: 'step 2' },
      })
      expect(notifier.isJobValid(followJobsOf(jobs, FOLLOW_TOKEN_1)[0]!)).toBe(false)
      expect(notifier.isJobValid(followJobsOf(jobs, FOLLOW_TOKEN_2)[0]!)).toBe(true)

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('attaches grouped Bot and project rows (max 3 + rowCount) to automatic running card only on v4 when nothing is followed', () => {
    vi.useFakeTimers()
    try {
      const now = 1_762_560_000_000
      vi.setSystemTime(now)
      const v4Empty = makeDevice([], { version: LIVE_ACTIVITY_V4, choices: { onlyAway: false } })
      v4Empty.id = 'phone-v4'
      const v4Following = makeDevice(
        [{ token: FOLLOW_TOKEN_1, subject: { kind: 'bot', botId: 'bot-dev' } }],
        { version: LIVE_ACTIVITY_V4, choices: { onlyAway: false } },
      )
      v4Following.id = 'phone-v4-follow'
      const v3Empty = makeDevice([], { version: LIVE_ACTIVITY_V3, choices: { onlyAway: false } })
      v3Empty.id = 'phone-v3'

      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [v4Empty, v4Following, v3Empty],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      notifier.setActivity({
        running: [
          {
            sessionId: 'b1',
            agentId: 'claude-code',
            title: 'Job 1',
            turnStartedAt: now - 5_000,
            parentId: null,
          },
          {
            sessionId: 'b2',
            agentId: 'claude-code',
            title: 'Job 2',
            turnStartedAt: now - 4_000,
            parentId: null,
          },
          {
            sessionId: 'p1',
            agentId: 'codex',
            title: 'Repo A',
            turnStartedAt: now - 3_000,
            project: 'A',
            parentId: null,
          },
          {
            sessionId: 'p2',
            agentId: 'codex',
            title: 'Repo B',
            turnStartedAt: now - 2_000,
            project: 'B',
            parentId: null,
          },
          {
            sessionId: 'p3',
            agentId: 'codex',
            title: 'Repo C',
            turnStartedAt: now - 1_000,
            project: 'C',
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {
            b1: { botId: 'bot-dev', botName: 'Dev', projectPath: '/work/a' },
            b2: { botId: 'bot-dev', botName: 'Dev', projectPath: '/work/a' },
            p1: { projectPath: '/work/a' },
            p2: { projectPath: '/work/b' },
            p3: { projectPath: '/work/c' },
          },
          bots: { 'bot-dev': { name: 'Dev' } },
          projects: {
            '/work/a': { name: 'Alpha' },
            '/work/b': { name: 'Beta' },
            '/work/c': { name: 'Gamma' },
          },
        },
      })
      vi.advanceTimersByTime(20)

      const autoFor = (id: string) =>
        jobs.find((j) => j.deviceId === id && j.type === 'activity' && j.action === 'update')!
      const v4Job = autoFor('phone-v4')
      expect(v4Job).toMatchObject({
        type: 'activity',
        payload: {
          kind: 'running',
          runningCount: 5,
          rowCount: 4,
          rows: [
            { kind: 'bot', id: 'bot-dev', name: 'Dev', count: 2, agentId: 'claude-code' },
            { kind: 'project', id: '/work/c', name: 'Gamma', count: 1, agentId: 'codex' },
            { kind: 'project', id: '/work/b', name: 'Beta', count: 1, agentId: 'codex' },
          ],
        },
      })

      // Following something omits grouped rows on the automatic card.
      const v4FollowJob = autoFor('phone-v4-follow')
      expect(v4FollowJob.type === 'activity' && v4FollowJob.payload?.kind === 'running').toBe(true)
      expect((v4FollowJob as { payload: Record<string, unknown> }).payload).not.toHaveProperty(
        'rows',
      )

      // v3 omits grouped rows completely.
      const v3Job = autoFor('phone-v3')
      expect((v3Job as { payload: Record<string, unknown> }).payload).not.toHaveProperty('rows')
      expect((v3Job as { payload: Record<string, unknown> }).payload).not.toHaveProperty('rowCount')

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('persists seenActive once on start working and handles post-restart idle, failed, still-working, and never-started cards', () => {
    vi.useFakeTimers()
    try {
      const now = 1_762_560_000_000
      vi.setSystemTime(now)
      const tokDone = FOLLOW_TOKEN_1
      const tokFailed = FOLLOW_TOKEN_2
      const tokStillWorking = FOLLOW_TOKEN_3
      const tokNeverStarted = '44'.repeat(32)

      // Phase 1: before restart, observe write frequency while a followed session progresses.
      const devBefore = makeDevice([
        { token: tokDone, subject: { kind: 'session', sessionId: 's-done' } },
      ])
      const activeWrites: { deviceId: string; token: string }[] = []
      const endWrites: { deviceId: string; token: string }[] = []
      const jobs1: PushJob[] = []
      const notifier1 = new Notifier({
        devices: () => [devBefore],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs1.push(job),
        setFollowActive: (deviceId, entry) => activeWrites.push({ deviceId, token: entry.token }),
        setFollowEnd: (deviceId, entry) => endWrites.push({ deviceId, token: entry.token }),
        mergeMs: 10,
      })

      const snapRun = (body: string): HostActivitySnapshot => ({
        running: [
          {
            sessionId: 's-done',
            agentId: 'claude-code',
            title: 'Work',
            turnStartedAt: now,
            body,
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: { bySession: {}, sessions: ['s-done'] },
      })

      notifier1.setActivity(snapRun('step 1'))
      vi.advanceTimersByTime(20)
      notifier1.setActivity(snapRun('step 2'))
      vi.advanceTimersByTime(25_000)
      notifier1.setActivity(snapRun('step 3'))
      vi.advanceTimersByTime(25_000)

      // Persisted active write happens once when starting work, not on subsequent progress updates.
      expect(activeWrites).toEqual([{ deviceId: 'phone', token: tokDone }])
      expect(endWrites).toEqual([])
      notifier1.stop()

      // Phase 2: restart with followActive hydrated on two devices (done, failed, still working, never started).
      const devA = makeDevice([
        { token: tokDone, subject: { kind: 'session', sessionId: 's-done' } },
        { token: tokFailed, subject: { kind: 'session', sessionId: 's-failed' } },
        { token: tokStillWorking, subject: { kind: 'session', sessionId: 's-working' } },
      ])
      devA.id = 'phone-a'
      devA.push.followActive = [
        { token: tokDone, subject: { kind: 'session', sessionId: 's-done' } },
        { token: tokFailed, subject: { kind: 'session', sessionId: 's-failed' } },
        { token: tokStillWorking, subject: { kind: 'session', sessionId: 's-working' } },
      ]
      const devB = makeDevice([
        { token: tokNeverStarted, subject: { kind: 'session', sessionId: 's-idle' } },
      ])
      devB.id = 'phone-b'

      const jobs2: PushJob[] = []
      const activeWrites2: string[] = []
      const endWrites2: { token: string; phase?: string; endAt: number }[] = []
      const notifier2 = new Notifier({
        devices: () => [devA, devB],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs2.push(job),
        setFollowActive: (_deviceId, entry) => activeWrites2.push(entry.token),
        setFollowEnd: (_deviceId, entry) =>
          endWrites2.push({ token: entry.token, phase: entry.phase, endAt: entry.endAt }),
        mergeMs: 10,
      })

      notifier2.setActivity({
        running: [
          {
            sessionId: 's-working',
            agentId: 'codex',
            title: 'Still going',
            turnStartedAt: now,
            body: 'Running',
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {
            's-done': { lastLine: 'All done', files: 2, endedAt: now + 30_000 },
            's-failed': {
              lastLine: 'Interrupted on restart',
              failed: true,
              endedAt: now + 45_000,
            },
          },
          sessions: ['s-done', 's-failed', 's-working', 's-idle'],
        },
      })
      vi.advanceTimersByTime(20)

      // Still-working card does not trigger a redundant followActive write.
      expect(activeWrites2).toEqual([])
      expect(followJobsOf(jobs2, tokDone)).toMatchObject([
        {
          action: 'update',
          payload: { phase: 'done', count: 0, line: 'All done', files: 2 },
        },
      ])
      expect(followJobsOf(jobs2, tokFailed)).toMatchObject([
        {
          action: 'update',
          payload: { phase: 'failed', count: 0, line: 'Interrupted on restart' },
        },
      ])
      expect(followJobsOf(jobs2, tokStillWorking)).toMatchObject([
        {
          action: 'update',
          payload: { phase: 'working', count: 1, line: 'Running' },
        },
      ])
      // Initially idle card never receives done or end.
      expect(followJobsOf(jobs2, tokNeverStarted)).toEqual([])
      expect(endWrites2).toHaveLength(2)

      // After 10 minutes: done and failed cards end; still-working and never-started stay alive.
      vi.advanceTimersByTime(FOLLOW_DONE_END_MS)
      expect(followJobsOf(jobs2, tokDone).at(-1)).toMatchObject({
        action: 'end',
        endPhase: 'done',
      })
      expect(followJobsOf(jobs2, tokFailed).at(-1)).toMatchObject({
        action: 'end',
        endPhase: 'failed',
      })
      expect(followJobsOf(jobs2, tokStillWorking).some((j) => j.action === 'end')).toBe(false)
      expect(followJobsOf(jobs2, tokNeverStarted)).toEqual([])

      notifier2.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('merges follow.running and follow.background without duplicating ids, preserves newest background line, and avoids false gone', () => {
    vi.useFakeTimers()
    try {
      const now = 1_762_560_000_000
      vi.setSystemTime(now)
      const device = makeDevice([
        { token: FOLLOW_TOKEN_1, subject: { kind: 'session', sessionId: 's-overflow-run' } },
        { token: FOLLOW_TOKEN_2, subject: { kind: 'project', path: '/work/kettu' } },
      ])
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      // s-overflow-run is only in follow.running (and absent from follow.sessions); project has
      // one unread background entry in snap.background and one newer read entry in follow.background,
      // plus a duplicate id to verify deduplication.
      notifier.setActivity({
        running: [],
        error: [],
        ended: [],
        background: [
          {
            sessionId: 's-bg-older',
            agentId: 'claude-code',
            title: 'Older unread',
            body: 'Older bg',
            endedAt: now - 10_000,
            backgroundTasks: 1,
          },
        ],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {
            's-bg-older': { projectPath: '/work/kettu' },
            's-bg-newer': { projectPath: '/work/kettu' },
          },
          running: [
            {
              sessionId: 's-overflow-run',
              agentId: 'codex',
              title: 'Overflow run',
              body: 'Compiling',
              turnStartedAt: now - 2_000,
              parentId: null,
            },
          ],
          background: [
            {
              sessionId: 's-bg-older',
              agentId: 'claude-code',
              title: 'Older unread duplicate',
              body: 'Duplicate should be ignored',
              endedAt: now - 10_000,
              backgroundTasks: 99,
            },
            {
              sessionId: 's-bg-newer',
              agentId: 'claude-code',
              title: 'Newer read',
              body: 'Newer read bg',
              endedAt: now - 1_000,
              backgroundTasks: 2,
            },
          ],
          sessions: [],
          projects: { '/work/kettu': { name: 'Kettu' } },
        },
      })
      vi.advanceTimersByTime(20)

      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'working', count: 1, line: 'Compiling' },
      })
      expect(followJobsOf(jobs, FOLLOW_TOKEN_2).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'background', count: 3, line: 'Newer read bg' },
      })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ranks active background work and newer succeeded turns above 15-minute historical failures across all four follow kinds', () => {
    vi.useFakeTimers()
    try {
      const now = 1_762_560_000_000
      vi.setSystemTime(now)
      const tokSession = FOLLOW_TOKEN_1
      const tokBot = FOLLOW_TOKEN_2
      const tokProject = FOLLOW_TOKEN_3
      const tokTask = '44'.repeat(32)
      const device = makeDevice([
        { token: tokSession, subject: { kind: 'session', sessionId: 's-main' } },
        { token: tokBot, subject: { kind: 'bot', botId: 'bot-dev' } },
        { token: tokProject, subject: { kind: 'project', path: '/work/kettu' } },
        { token: tokTask, subject: { kind: 'task', taskId: 'task-1' } },
      ])
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      // Step 1: Observe active work on all four cards so seenActive is true.
      notifier.setActivity({
        running: [
          {
            sessionId: 's-main',
            agentId: 'claude-code',
            title: 'Main work',
            turnStartedAt: now,
            parentId: null,
          },
          {
            sessionId: 'bot-w1',
            agentId: 'codex',
            title: 'Bot job 1',
            turnStartedAt: now,
            parentId: null,
          },
          {
            sessionId: 'proj-s1',
            agentId: 'codex',
            title: 'Project job 1',
            turnStartedAt: now,
            parentId: null,
          },
          {
            sessionId: 'task-step-1',
            agentId: 'claude-code',
            title: 'Ship release',
            turnStartedAt: now,
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {
            's-main': {},
            'bot-w1': { botId: 'bot-dev', botName: 'Dev' },
            'proj-s1': { projectPath: '/work/kettu' },
            'task-step-1': { taskId: 'task-1' },
          },
          sessions: ['s-main', 's-child', 'bot-w1', 'bot-w2', 'proj-s1', 'proj-s2', 'task-step-1'],
          bots: { 'bot-dev': { name: 'Dev' } },
          projects: { '/work/kettu': { name: 'Kettu' } },
          tasks: {
            'task-1': {
              title: 'Ship release',
              status: 'running',
              sessionIds: ['task-step-1', 'task-1'],
            },
          },
        },
      })
      vi.advanceTimersByTime(20)

      // Step 2: Historical failure within 15 minutes + active background task -> MUST stay `background`
      // and NEVER enter `failed` or dismiss after 10 minutes.
      const errAt = now + 60_000
      vi.setSystemTime(errAt + 10_000)
      notifier.setActivity({
        running: [],
        error: [
          {
            sessionId: 's-child',
            agentId: 'claude-code',
            title: 'Subagent failed',
            body: 'Old child failure',
            endedAt: errAt,
          },
          {
            sessionId: 'bot-w1',
            agentId: 'codex',
            title: 'Bot job 1',
            body: 'Old bot failure',
            endedAt: errAt,
          },
          {
            sessionId: 'proj-s1',
            agentId: 'codex',
            title: 'Project job 1',
            body: 'Old project failure',
            endedAt: errAt,
          },
          {
            sessionId: 'task-step-1',
            agentId: 'claude-code',
            title: 'Ship release',
            body: 'Old step failure',
            endedAt: errAt,
          },
        ],
        ended: [],
        background: [
          {
            sessionId: 's-main',
            agentId: 'claude-code',
            title: 'Main work',
            body: 'Running integration suite',
            endedAt: errAt + 5_000,
            backgroundTasks: 1,
          },
          {
            sessionId: 'bot-w2',
            agentId: 'codex',
            title: 'Bot job 2',
            body: 'Waiting on CI',
            endedAt: errAt + 5_000,
            backgroundTasks: 2,
          },
          {
            sessionId: 'proj-s2',
            agentId: 'codex',
            title: 'Project job 2',
            body: 'Watching build',
            endedAt: errAt + 5_000,
            backgroundTasks: 1,
          },
          {
            sessionId: 'task-step-2',
            agentId: 'claude-code',
            title: 'Ship release',
            body: 'Waiting on check',
            endedAt: errAt + 5_000,
            backgroundTasks: 1,
          },
        ],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {
            's-main': {},
            's-child': { parentId: 's-main', failed: true, endedAt: errAt, lastLine: 'Old fail' },
            'bot-w1': { botId: 'bot-dev', failed: true, endedAt: errAt, lastLine: 'Old bot fail' },
            'bot-w2': { botId: 'bot-dev' },
            'proj-s1': {
              projectPath: '/work/kettu',
              failed: true,
              endedAt: errAt,
              lastLine: 'Old proj fail',
            },
            'proj-s2': { projectPath: '/work/kettu' },
            'task-step-1': { taskId: 'task-1', failed: true, endedAt: errAt },
            'task-step-2': { taskId: 'task-1' },
          },
          sessions: [
            's-main',
            's-child',
            'bot-w1',
            'bot-w2',
            'proj-s1',
            'proj-s2',
            'task-step-1',
            'task-step-2',
          ],
          bots: { 'bot-dev': { name: 'Dev' } },
          projects: { '/work/kettu': { name: 'Kettu' } },
          tasks: {
            'task-1': {
              title: 'Ship release',
              status: 'done',
              sessionIds: ['task-step-1', 'task-step-2', 'task-1'],
            },
          },
        },
      })
      vi.advanceTimersByTime(20)

      expect(followJobsOf(jobs, tokSession).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'background', count: 1, line: 'Running integration suite' },
      })
      expect(followJobsOf(jobs, tokBot).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'background', count: 2, line: 'Waiting on CI' },
      })
      expect(followJobsOf(jobs, tokProject).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'background', count: 1, line: 'Watching build' },
      })
      expect(followJobsOf(jobs, tokTask).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'background', count: 1, line: 'Waiting on check' },
      })

      // Advancing past 10 minutes while background tasks remain active must NOT dismiss any card.
      vi.advanceTimersByTime(FOLLOW_DONE_END_MS + 1_000)
      expect(followJobsOf(jobs).some((j) => j.action === 'end')).toBe(false)

      // Step 3: Newer succeeded turns finish AFTER errAt while errAt is still inside the 15-minute
      // error window (note bot-w2 is a read/bot_work completion only in bySession, not snap.ended).
      const okAt = errAt + 2 * 60_000
      vi.setSystemTime(okAt + 5_000)
      notifier.setActivity({
        running: [],
        error: [
          {
            sessionId: 's-child',
            agentId: 'claude-code',
            title: 'Subagent failed',
            body: 'Old child failure',
            endedAt: errAt,
          },
          {
            sessionId: 'bot-w1',
            agentId: 'codex',
            title: 'Bot job 1',
            body: 'Old bot failure',
            endedAt: errAt,
          },
          {
            sessionId: 'proj-s1',
            agentId: 'codex',
            title: 'Project job 1',
            body: 'Old project failure',
            endedAt: errAt,
          },
          {
            sessionId: 'task-step-1',
            agentId: 'claude-code',
            title: 'Ship release',
            body: 'Old step failure',
            endedAt: errAt,
          },
        ],
        ended: [
          {
            sessionId: 's-main',
            agentId: 'claude-code',
            title: 'Main work',
            body: 'Recovered and passed',
            endedAt: okAt,
          },
          {
            sessionId: 'proj-s2',
            agentId: 'codex',
            title: 'Project job 2',
            body: 'Project build green',
            endedAt: okAt,
          },
        ],
        background: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {
            's-main': { lastLine: 'Recovered and passed', endedAt: okAt },
            's-child': { parentId: 's-main', failed: true, endedAt: errAt, lastLine: 'Old fail' },
            'bot-w1': { botId: 'bot-dev', failed: true, endedAt: errAt, lastLine: 'Old bot fail' },
            'bot-w2': {
              botId: 'bot-dev',
              lastLine: 'PR merged cleanly',
              files: 3,
              endedAt: okAt,
            },
            'proj-s1': {
              projectPath: '/work/kettu',
              failed: true,
              endedAt: errAt,
              lastLine: 'Old proj fail',
            },
            'proj-s2': {
              projectPath: '/work/kettu',
              lastLine: 'Project build green',
              endedAt: okAt,
            },
            'task-step-1': { taskId: 'task-1', failed: true, endedAt: errAt },
            'task-step-2': { taskId: 'task-1', lastLine: 'Release published', endedAt: okAt },
          },
          sessions: [
            's-main',
            's-child',
            'bot-w1',
            'bot-w2',
            'proj-s1',
            'proj-s2',
            'task-step-1',
            'task-step-2',
          ],
          bots: { 'bot-dev': { name: 'Dev' } },
          projects: { '/work/kettu': { name: 'Kettu' } },
          tasks: {
            'task-1': {
              title: 'Ship release',
              status: 'done',
              line: 'Release published',
              endedAt: okAt,
              sessionIds: ['task-step-1', 'task-step-2', 'task-1'],
            },
          },
        },
      })
      vi.advanceTimersByTime(20)

      expect(followJobsOf(jobs, tokSession).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'done', line: 'Recovered and passed' },
      })
      expect(followJobsOf(jobs, tokBot).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'done', line: 'PR merged cleanly', files: 3 },
      })
      expect(followJobsOf(jobs, tokProject).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'done' },
      })
      expect(followJobsOf(jobs, tokTask).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'done', line: 'Release published' },
      })

      // Step 4: When a genuinely NEWER failure arrives later, it still reports `failed`.
      const newErrAt = okAt + 60_000
      vi.setSystemTime(newErrAt + 5_000)
      notifier.setActivity({
        running: [],
        error: [
          {
            sessionId: 's-main',
            agentId: 'claude-code',
            title: 'Main work',
            body: 'Final crash',
            endedAt: newErrAt,
          },
        ],
        ended: [],
        background: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {
            's-main': { failed: true, endedAt: newErrAt, lastLine: 'Final crash' },
            'bot-w2': { botId: 'bot-dev', lastLine: 'PR merged cleanly', endedAt: okAt },
            'bot-w1': {
              botId: 'bot-dev',
              failed: true,
              endedAt: newErrAt,
              lastLine: 'Bot read failure',
            },
            'proj-s2': {
              projectPath: '/work/kettu',
              lastLine: 'Project build green',
              endedAt: okAt,
            },
            'proj-s1': {
              projectPath: '/work/kettu',
              failed: true,
              endedAt: newErrAt,
              lastLine: 'Project read failure',
            },
            'task-step-2': { taskId: 'task-1', lastLine: 'Release published', endedAt: okAt },
          },
          sessions: ['s-main', 'bot-w1', 'bot-w2', 'proj-s1', 'proj-s2', 'task-step-2'],
          bots: { 'bot-dev': { name: 'Dev' } },
          projects: { '/work/kettu': { name: 'Kettu' } },
          tasks: {
            'task-1': {
              title: 'Ship release',
              status: 'running',
              error: true,
              line: 'Merge conflict',
              endedAt: newErrAt,
              sessionIds: ['task-step-2', 'task-1'],
            },
          },
        },
      })
      vi.advanceTimersByTime(20)

      expect(followJobsOf(jobs, tokSession).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'failed', line: 'Final crash' },
      })
      expect(followJobsOf(jobs, tokBot).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'failed', line: 'Bot read failure' },
      })
      expect(followJobsOf(jobs, tokProject).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'failed', line: 'Project read failure' },
      })
      expect(followJobsOf(jobs, tokTask).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'failed', line: 'Merge conflict' },
      })

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('includes project workflow task running and read error states on followed project cards without leaking ordinary scratch/botMain sessions', () => {
    vi.useFakeTimers()
    try {
      const now = 1_762_560_000_000
      vi.setSystemTime(now)
      const device = makeDevice([
        { token: FOLLOW_TOKEN_1, subject: { kind: 'project', path: '/work/kettu' } },
      ])
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      // 1. A workflow task in /work/kettu is running, even when its running entry fell back to
      // a scratch/botMain initiator (not covered by ordinary project session rules).
      notifier.setActivity({
        running: [
          {
            sessionId: 's-scratch-origin',
            agentId: 'codex',
            title: 'Deploy workflow',
            turnStartedAt: now - 5_000,
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {
            's-scratch-origin': { scratch: true },
          },
          projects: { '/work/kettu': { name: 'Kettu' } },
          tasks: {
            'task-deploy': {
              title: 'Deploy workflow',
              projectPath: '/work/kettu',
              status: 'running',
              steps: ['done', 'running', 'not_reached'],
              done: 1,
              total: 3,
              line: 'Running checks',
              since: now - 5_000,
              sessionIds: ['task-deploy'],
            },
          },
        },
      })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({
        action: 'update',
        payload: {
          phase: 'working',
          count: 1,
          line: 'Deploy workflow',
          since: now - 5_000,
          lines: [
            {
              id: 'task-deploy',
              title: 'Deploy workflow',
              steps: ['done', 'running', 'not_reached'],
              done: 1,
              total: 3,
              waits: false,
            },
          ],
        },
      })

      // 2. The workflow task fails (merge conflict / stuck) and is read on desktop, so snap.error
      // is empty and only follow.tasks records `error: true`. The project card MUST report `failed`
      // (NOT `done`) and dismiss with `endPhase: 'failed'` after 10 minutes.
      const failAt = now + 30_000
      vi.setSystemTime(failAt)
      notifier.setActivity({
        running: [],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {},
          projects: { '/work/kettu': { name: 'Kettu' } },
          tasks: {
            'task-deploy': {
              title: 'Deploy workflow',
              projectPath: '/work/kettu',
              status: 'running',
              error: true,
              steps: ['done', 'error', 'not_reached'],
              done: 1,
              total: 3,
              line: 'Merge conflict in app.ts',
              since: now - 5_000,
              endedAt: failAt,
              sessionIds: ['task-deploy'],
            },
          },
        },
      })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({
        action: 'update',
        payload: {
          phase: 'failed',
          count: 0,
          line: 'Merge conflict in app.ts',
        },
      })

      vi.advanceTimersByTime(FOLLOW_DONE_END_MS + 100)
      expect(followJobsOf(jobs, FOLLOW_TOKEN_1).at(-1)).toMatchObject({
        action: 'end',
        endPhase: 'failed',
      })

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('deduplicates covered project task sessions, ignores >15m project task errors, and lets newer successes or running tasks supersede old failures', () => {
    vi.useFakeTimers()
    try {
      const now = 1_762_560_000_000
      vi.setSystemTime(now)
      const tokProject = FOLLOW_TOKEN_1
      const tokTask = FOLLOW_TOKEN_2
      const device = makeDevice([
        { token: tokProject, subject: { kind: 'project', path: '/work/kettu' } },
        { token: tokTask, subject: { kind: 'task', taskId: 'task-1' } },
      ])
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      // 1. Step session linked only via `follow.tasks[id].sessionIds` (no `projectPath` on `bySession`)
      // is covered once (count 1, not double-counted), while ordinary scratch/botMain sessions are excluded.
      // Also on `task-1`, an actively running remote/queued task beats a historical <15m error.
      notifier.setActivity({
        running: [
          {
            sessionId: 'step-a',
            agentId: 'claude-code',
            title: 'Build step',
            turnStartedAt: now - 3_000,
            parentId: null,
          },
          {
            sessionId: 'ordinary-scratch',
            agentId: 'codex',
            title: 'Unrelated scratch',
            turnStartedAt: now - 2_000,
            parentId: null,
          },
          {
            sessionId: 'ordinary-bot-main',
            agentId: 'codex',
            title: 'Unrelated bot main',
            turnStartedAt: now - 1_000,
            parentId: null,
          },
        ],
        error: [
          {
            sessionId: 'task-1-old-step',
            agentId: 'claude-code',
            title: 'Old step fail',
            body: 'Flaky retry',
            endedAt: now - 60_000,
          },
        ],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {
            'ordinary-scratch': { scratch: true, projectPath: '/work/kettu' },
            'ordinary-bot-main': { botMain: true, projectPath: '/work/kettu' },
            'task-1-old-step': { taskId: 'task-1' },
          },
          projects: { '/work/kettu': { name: 'Kettu' } },
          tasks: {
            'task-proj': {
              title: 'Project workflow',
              projectPath: '/work/kettu',
              status: 'running',
              since: now - 3_000,
              sessionIds: ['step-a', 'task-proj'],
            },
            'task-1': {
              title: 'Remote workflow',
              status: 'running',
              line: 'Running remote step',
              since: now - 10_000,
              sessionIds: ['task-1-old-step', 'task-1'],
            },
          },
        },
      })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, tokProject).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'working', count: 1, line: 'Build step' },
      })
      expect(followJobsOf(jobs, tokTask).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'working', count: 1, line: 'Running remote step' },
      })

      // 2. Project enters `failed` from a read workflow task failure, then a newer completed task
      // succeeds without an intermediate working snapshot -> MUST flip from `failed` to `done`!
      const failAt = now + 30_000
      vi.setSystemTime(failAt)
      notifier.setActivity({
        running: [],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {},
          projects: { '/work/kettu': { name: 'Kettu' } },
          tasks: {
            'task-proj': {
              title: 'Project workflow',
              projectPath: '/work/kettu',
              status: 'running',
              error: true,
              line: 'Stuck step',
              endedAt: failAt,
              sessionIds: ['step-a', 'task-proj'],
            },
            'task-1': {
              title: 'Remote workflow',
              status: 'done',
              line: 'Remote done',
              endedAt: failAt,
              sessionIds: ['task-1-old-step', 'task-1'],
            },
          },
        },
      })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, tokProject).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'failed', line: 'Stuck step' },
      })

      const newerOkAt = failAt + 30_000
      vi.setSystemTime(newerOkAt)
      notifier.setActivity({
        running: [],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {},
          projects: { '/work/kettu': { name: 'Kettu' } },
          tasks: {
            'task-proj': {
              title: 'Project workflow',
              projectPath: '/work/kettu',
              status: 'running',
              error: true,
              line: 'Stuck step',
              endedAt: failAt,
              sessionIds: ['step-a', 'task-proj'],
            },
            'task-newer': {
              title: 'Follow-up release',
              projectPath: '/work/kettu',
              status: 'done',
              line: 'Release merged',
              endedAt: newerOkAt,
              sessionIds: ['task-newer'],
            },
            'task-1': {
              title: 'Remote workflow',
              status: 'done',
              line: 'Remote done',
              endedAt: failAt,
              sessionIds: ['task-1-old-step', 'task-1'],
            },
          },
        },
      })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(jobs, tokProject).at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'done', line: 'Release merged' },
      })

      // 3. A newly followed idle project with only an old (>15m) failed task stays resting (no push).
      const tokIdleProj = FOLLOW_TOKEN_3
      const idleDevice = makeDevice([
        { token: tokIdleProj, subject: { kind: 'project', path: '/work/old' } },
      ])
      const idleJobs: PushJob[] = []
      const idleNotifier = new Notifier({
        devices: () => [idleDevice],
        showing: () => false,
        foreground: () => false,
        send: (job) => idleJobs.push(job),
        mergeMs: 10,
      })
      idleNotifier.setActivity({
        running: [],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
        follow: {
          bySession: {},
          projects: { '/work/old': { name: 'Old' } },
          tasks: {
            'task-ancient': {
              title: 'Ancient failure',
              projectPath: '/work/old',
              status: 'running',
              error: true,
              line: 'Failed an hour ago',
              endedAt: newerOkAt - 60 * 60_000,
              sessionIds: ['task-ancient'],
            },
          },
        },
      })
      vi.advanceTimersByTime(20)
      expect(followJobsOf(idleJobs, tokIdleProj)).toEqual([])

      notifier.stop()
      idleNotifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

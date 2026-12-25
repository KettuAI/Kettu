import { describe, expect, it, vi } from 'vitest'
import type { HostActivitySnapshot } from '@shared/host-control'
import {
  DEFAULT_CHOICES,
  LIVE_ACTIVITY_V2,
  LIVE_ACTIVITY_V3,
  type DevicePush,
} from '@shared/remote/push'
import { Notifier, type PushJob } from './notifier'

const TOKEN = 'a1'.repeat(32)
const START_TOKEN = 'b2'.repeat(32)
const UPDATE_TOKEN = 'c3'.repeat(32)
const UPDATE_TOKEN_2 = 'd4'.repeat(32)

function makeDevice(
  overrides: Partial<DevicePush> = {},
  id = 'phone',
): { id: string; push: DevicePush } {
  return {
    id,
    push: {
      target: {
        apns: { token: TOKEN, environment: 'sandbox' },
        activity: { start: START_TOKEN, update: UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
      },
      choices: { ...DEFAULT_CHOICES, onlyAway: false },
      ...overrides,
    },
  }
}

describe('Notifier Live Activity 全状态调度', () => {
  it('follows waiting > error > running > limit > turn-ended priority with an update token and ends when idle', async () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice({
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
        },
      })
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const now = Date.now()
      const empty: HostActivitySnapshot = {
        running: [],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
      }
      const runningSnap: HostActivitySnapshot = {
        ...empty,
        running: [
          {
            sessionId: 'sub-1',
            agentId: 'codex',
            title: 'Child job',
            turnStartedAt: now - 10_000,
            parentId: 'main-1',
          },
          {
            sessionId: 'main-1',
            agentId: 'claude-code',
            title: 'Build island',
            turnStartedAt: now - 30_000,
            project: 'Kettu',
            plan: { done: 2, total: 5, current: 'Run tests' },
            parentId: null,
          },
        ],
      }

      // 1. Running without an active update token must NOT issue an orphan remote push-to-start.
      notifier.setActivity(runningSnap)
      vi.advanceTimersByTime(20)
      expect(jobs).toEqual([])

      // 2. Once the foreground app reports an update token, running updates take over smoothly,
      // preferring the top-level session over subagents.
      device.push.target!.activity = {
        start: START_TOKEN,
        update: UPDATE_TOKEN,
        version: LIVE_ACTIVITY_V2,
      }
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)
      expect(jobs[0]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: {
          kind: 'running',
          sessionId: 'main-1',
          agentId: 'claude-code',
          title: 'Build island',
          plan: { done: 2, total: 5, current: 'Run tests' },
        },
      })

      // 3. Higher-priority waiting request overrides running immediately.
      notifier.attention({
        kind: 'permission',
        sessionId: 'main-1',
        title: 'Build island',
        body: 'Wants to run pnpm test',
        requestId: 'req-1',
        actions: { allow: { optionId: 'allow', label: 'Allow' } },
        inFront: false,
        devices: [],
      })
      notifier.setWaiting({ 'main-1': ['req-1'] })
      vi.advanceTimersByTime(20)
      const waitJob = jobs.find(
        (j) => j.type === 'activity' && j.action === 'update' && j.payload?.kind === 'waiting',
      )
      expect(waitJob).toMatchObject({
        type: 'activity',
        action: 'update',
        count: 1,
        payload: {
          kind: 'waiting',
          count: 1,
          sessionId: 'main-1',
          actionKind: 'execute',
          requestId: 'req-1',
        },
      })

      // 4. Waiting clears with no running session, recent error takes over.
      notifier.setWaiting({})
      notifier.setActivity({
        ...empty,
        error: [
          {
            sessionId: 'main-1',
            agentId: 'codex',
            title: 'Sync job',
            body: 'Command exited with code 1',
            endedAt: now - 5_000,
            project: 'kettu-cloud',
          },
        ],
      })
      vi.advanceTimersByTime(20)
      const errJob = jobs.at(-1)
      expect(errJob).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'error', sessionId: 'main-1', body: 'Command exited with code 1' },
      })

      // 5. All work settles -> host sends end automatically.
      notifier.setActivity(empty)
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({ type: 'activity', action: 'end' })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('allows onlyAway to block remote push-to-start while keeping an active phone-owned Live Activity updating (D1)', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice({
        choices: { ...DEFAULT_CHOICES, onlyAway: true },
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, update: UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
        },
      })
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })
      notifier.setPresent(true)
      const now = Date.now()
      const runningSnap: HostActivitySnapshot = {
        running: [
          {
            sessionId: 's-1',
            agentId: 'claude-code',
            title: 'Refactor widgets',
            turnStartedAt: now - 15_000,
            parentId: null,
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
      }
      notifier.setActivity(runningSnap)
      vi.advanceTimersByTime(20)
      // D1: an existing update token keeps following smoothly even while at the desktop.
      expect(jobs).toHaveLength(1)
      expect(jobs[0]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', sessionId: 's-1' },
      })

      // Once the turn finishes and settles, it ends cleanly.
      notifier.setActivity({ running: [], error: [], ended: [], limit: null, waitingMeta: {} })
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(2)
      expect(jobs[1]).toMatchObject({ type: 'activity', action: 'end', count: 0 })

      // Without an update token, `onlyAway` while present still blocks remote push-to-start.
      device.push.target!.activity = { start: START_TOKEN, version: LIVE_ACTIVITY_V2 }
      notifier.attention({
        kind: 'permission',
        sessionId: 's-1',
        title: 'Refactor widgets',
        body: 'Wants to run pnpm test',
        requestId: 'req-1',
        inFront: false,
        devices: [],
      })
      notifier.setWaiting({ 's-1': ['req-1'] })
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(2)

      // Turning off `onlyAway` immediately allows remote push-to-start even while present.
      device.push.choices = { ...device.push.choices, onlyAway: false }
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(3)
      expect(jobs[2]).toMatchObject({
        type: 'activity',
        action: 'start',
        count: 1,
        payload: { kind: 'waiting', sessionId: 's-1', requestId: 'req-1' },
      })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves remaining interactive requests when one of multiple pending requests in the same session resolves', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice()
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      notifier.attention({
        kind: 'permission',
        sessionId: 's-multi',
        title: 'Multi ask',
        body: 'Wants to run pnpm lint',
        requestId: 'req-1',
        actions: { allow: { optionId: 'allow-1', label: 'Allow' } },
        inFront: false,
        devices: [],
      })
      notifier.attention({
        kind: 'permission',
        sessionId: 's-multi',
        title: 'Multi ask',
        body: 'Wants to edit src/a.ts',
        requestId: 'req-2',
        actions: { allow: { optionId: 'allow-2', label: 'Allow' } },
        diffAdded: 12,
        diffRemoved: 3,
        inFront: false,
        devices: [],
      })
      notifier.setWaiting({ 's-multi': ['req-1', 'req-2'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity').at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        count: 2,
        payload: { kind: 'waiting', requestId: 'req-2', diffAdded: 12, diffRemoved: 3 },
      })

      // Answering req-2 must fall back to req-1 with its interactive actions intact.
      notifier.setWaiting({ 's-multi': ['req-1'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity').at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        count: 1,
        payload: {
          kind: 'waiting',
          requestId: 'req-1',
          actions: { allow: { optionId: 'allow-1', label: 'Allow' } },
        },
      })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('prioritizes turn-ended ahead of session-blocking limit and ignores idle limits without paused sessions (D3)', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice()
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const now = Date.now()
      // Idle limit (no pausedSessions) must never surface on the Live Activity.
      notifier.setActivity({
        running: [],
        error: [],
        ended: [],
        limit: { agentId: 'codex', label: 'weekly', resetsAt: now + 7 * 24 * 60 * 60_000 },
        waitingMeta: {},
      })
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({ type: 'activity', action: 'end' })

      // When both turn-ended and a session-blocking limit exist, turn-ended wins first (P4 > P5).
      notifier.setActivity({
        running: [],
        error: [],
        ended: [
          {
            sessionId: 's-done',
            agentId: 'claude-code',
            title: 'Done work',
            body: 'Refactored state machine',
            workedMs: 64_000,
            changedFiles: 3,
            endedAt: now,
          },
        ],
        limit: {
          agentId: 'codex',
          label: '5-hour',
          pausedSessions: 1,
          pausedAt: now,
          resetsAt: now + 2 * 60 * 60_000,
        },
        waitingMeta: {},
      })
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'turn-ended', sessionId: 's-done', workedMs: 64_000, changedFiles: 3 },
      })

      // After 2 minutes turn-ended expires -> transitions to session-blocking limit.
      vi.advanceTimersByTime(2 * 60_000 + 20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'limit', agentId: 'codex', pausedSessions: 1 },
      })

      // After 30 minutes total from pausedAt, limit auto-ends even though resetsAt is 2h away.
      vi.advanceTimersByTime(28 * 60_000 + 20)
      expect(jobs.at(-1)).toMatchObject({ type: 'activity', action: 'end' })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('发出 push-to-start 尚未收到 updateToken 前请求已解决时，立即取消在途 start 并在回传 token 后补发 end', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice({
        choices: { ...DEFAULT_CHOICES, onlyAway: false },
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN },
        },
      })
      const jobs: PushJob[] = []
      const cancelled: { deviceId: string; key: string }[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        cancel: (deviceId, key) => cancelled.push({ deviceId, key }),
        mergeMs: 10,
      })

      notifier.attention({
        kind: 'permission',
        sessionId: 's-fast',
        title: 'Quick confirm',
        body: 'Wants to run ls',
        requestId: 'req-fast',
        inFront: false,
        devices: [],
      })
      notifier.setWaiting({ 's-fast': ['req-fast'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity')).toHaveLength(1)
      expect(jobs.find((j) => j.type === 'activity')).toMatchObject({ action: 'start' })

      // 桌面端立刻选完卡片，但此时 iPhone 尚未上报 updateToken。
      notifier.setWaiting({})
      vi.advanceTimersByTime(20)
      expect(cancelled).toContainEqual({ deviceId: 'phone', key: 'activity' })
      // 尚未收到 updateToken 时发不出 end，也不应丢失 pendingEnd 状态。
      expect(jobs.filter((j) => j.type === 'activity')).toHaveLength(1)
      expect(notifier.isJobValid(jobs.find((j) => j.type === 'activity')!)).toBe(false)

      // 几秒后 iPhone 收到刚才已飞出的 push-to-start 并回传 updateToken，主机立即补发 end 清理孤儿岛。
      device.push.target!.activity = { start: START_TOKEN, update: UPDATE_TOKEN }
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      const activityJobs = jobs.filter((j) => j.type === 'activity')
      expect(activityJobs).toHaveLength(2)
      expect(activityJobs[1]).toMatchObject({ type: 'activity', action: 'end', count: 0 })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('suppresses APNs updates while foregrounded after local token registration, hands over on background, and deduplicates in background', () => {
    vi.useFakeTimers()
    try {
      let inForeground = true
      const device = makeDevice({
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
        },
      })
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => inForeground,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const now = Date.now()
      const empty: HostActivitySnapshot = {
        running: [],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
      }
      const runningStep = (step: number): HostActivitySnapshot => ({
        ...empty,
        running: [
          {
            sessionId: 's-fg',
            agentId: 'claude-code',
            title: 'Foreground task',
            turnStartedAt: now,
            plan: { done: step, total: 4, current: `Step ${step}` },
            parentId: null,
          },
        ],
      })

      // 1. Host starts running while app is foregrounded: must not push-to-start.
      notifier.setActivity(runningStep(1))
      vi.advanceTimersByTime(20)
      expect(jobs).toEqual([])

      // 2. App creates the Live Activity locally and reports its update token while foregrounded:
      // host must not race local updates with an APNs update.
      device.push.target!.activity = {
        start: START_TOKEN,
        update: UPDATE_TOKEN,
        version: LIVE_ACTIVITY_V2,
      }
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toEqual([])

      // 3. Host state evolves while foregrounded: still zero remote APNs updates.
      notifier.setActivity(runningStep(2))
      vi.advanceTimersByTime(20)
      notifier.setActivity(runningStep(3))
      vi.advanceTimersByTime(20)
      expect(jobs).toEqual([])

      // 4. App enters background and notifies deviceChanged(): host sends one handover update
      // carrying the latest authoritative state.
      inForeground = false
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)
      expect(jobs[0]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: {
          kind: 'running',
          sessionId: 's-fg',
          plan: { done: 3, total: 4, current: 'Step 3' },
        },
      })

      // 5. While already in background with unchanged state and token, host deduplicates updates.
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      notifier.setActivity(runningStep(3))
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)

      // 6. A new update token in background (e.g. recreated Live Activity) still gets synced.
      device.push.target!.activity = {
        start: START_TOKEN,
        update: UPDATE_TOKEN_2,
        version: LIVE_ACTIVITY_V2,
      }
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(2)
      expect(jobs[1]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: {
          kind: 'running',
          sessionId: 's-fg',
          plan: { done: 3, total: 4, current: 'Step 3' },
        },
      })

      // 7. In-flight update jobs become invalid if the device returns to foreground before retry.
      inForeground = true
      expect(notifier.isJobValid(jobs[1]!)).toBe(false)
      expect(
        notifier.isJobValid({
          deviceId: device.id,
          subject: 'activity',
          type: 'activity',
          action: 'end',
          count: 0,
          sessionId: null,
          title: null,
        }),
      ).toBe(true)

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends a fresh handover update on backgrounding even when the fingerprint matches pre-foreground state', () => {
    vi.useFakeTimers()
    try {
      let inForeground = false
      const device = makeDevice()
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

      const now = Date.now()
      const empty: HostActivitySnapshot = {
        running: [],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
      }
      const runningSnap: HostActivitySnapshot = {
        ...empty,
        running: [
          {
            sessionId: 's-handover',
            agentId: 'codex',
            title: 'Long refactor',
            turnStartedAt: now,
            parentId: null,
          },
        ],
      }

      // 1. Background update establishes host dedup fingerprint.
      notifier.setActivity(runningSnap)
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)
      expect(jobs[0]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', sessionId: 's-handover' },
      })

      // Repeated background evaluation deduplicates.
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)

      // 2. Device enters foreground: host state transitions to waiting and back to the exact
      // same running snapshot; no remote APNs updates are sent, and cached dedup state clears.
      inForeground = true
      notifier.attention({
        kind: 'permission',
        sessionId: 's-handover',
        title: 'Long refactor',
        body: 'Wants to run pnpm typecheck',
        requestId: 'req-fg',
        inFront: false,
        devices: [],
      })
      notifier.setWaiting({ 's-handover': ['req-fg'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity')).toHaveLength(1)
      expect(cancelled).toContainEqual({ deviceId: 'phone', key: 'activity' })

      notifier.setWaiting({})
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity')).toHaveLength(1)

      // 3. Device backgrounds again with the same fingerprint as step 1: host MUST send a fresh
      // handover update instead of skipping due to stale pre-foreground dedup state.
      inForeground = false
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      const activityJobs = jobs.filter((j) => j.type === 'activity')
      expect(activityJobs).toHaveLength(2)
      expect(activityJobs[1]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', sessionId: 's-handover' },
      })

      // 4. Subsequent unchanged background updates deduplicate again.
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity')).toHaveLength(2)

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('suppresses APNs end while foregrounded so local reuse is safe, and ends on background if a stale token remains', () => {
    vi.useFakeTimers()
    try {
      let inForeground = false
      const device = makeDevice()
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => inForeground,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const now = Date.now()
      const empty: HostActivitySnapshot = {
        running: [],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
      }
      const makeRunning = (sessionId: string): HostActivitySnapshot => ({
        ...empty,
        running: [
          {
            sessionId,
            agentId: 'claude-code',
            title: `Session ${sessionId}`,
            turnStartedAt: now,
            parentId: null,
          },
        ],
      })

      // Active in background first.
      notifier.setActivity(makeRunning('s-1'))
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)
      expect(jobs[0]).toMatchObject({ action: 'update', payload: { sessionId: 's-1' } })

      // Enter foreground and finish s-1: must NOT send remote end while foregrounded.
      inForeground = true
      notifier.setActivity(empty)
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)

      // Next session s-2 starts in foreground and reuses the same local activity token.
      notifier.setActivity(makeRunning('s-2'))
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)

      // Backgrounding hands over s-2 cleanly over the intact update token.
      inForeground = false
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(2)
      expect(jobs[1]).toMatchObject({ action: 'update', payload: { sessionId: 's-2' } })

      // Foreground again, work clears, and user backgrounds before the app clears the token:
      // host immediately sends end to clean up the orphaned Live Activity.
      inForeground = true
      notifier.setActivity(empty)
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(2)

      inForeground = false
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(3)
      expect(jobs[2]).toMatchObject({ type: 'activity', action: 'end', count: 0 })

      // If the app already cleared the update token locally before backgrounding, no end is sent.
      device.push.target!.activity = { start: START_TOKEN, version: LIVE_ACTIVITY_V2 }
      inForeground = true
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      inForeground = false
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(3)

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves awaitingToken and pendingEnd invariants across foreground and background transitions', () => {
    vi.useFakeTimers()
    try {
      let inForeground = false
      const device = makeDevice({
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
        },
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

      // Case A: unsent waiting start cancelled when entering foreground clears awaitingToken via callback.
      notifier.setWaiting({ 's-await': ['req-1'] })
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)
      expect(jobs[0]).toMatchObject({
        type: 'activity',
        action: 'start',
        payload: { kind: 'waiting', sessionId: 's-await' },
      })

      inForeground = true
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(cancelled).toContainEqual({ deviceId: 'phone', key: 'activity' })
      // Simulate PushSender confirming the queued start was never sent to APNs.
      notifier.activityStartNotSent(jobs[0]!)

      // Backgrounding can now cleanly issue a fresh start.
      inForeground = false
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(2)
      expect(jobs[1]).toMatchObject({ type: 'activity', action: 'start' })

      // Case B: already-sent start (no activityStartNotSent) enters foreground while active,
      // then backgrounds and finally reports its update token -> invalidated fingerprint ensures
      // an authoritative handover update is sent even for the same waiting state.
      inForeground = true
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(2)

      inForeground = false
      device.push.target!.activity = {
        start: START_TOKEN,
        update: UPDATE_TOKEN,
        version: LIVE_ACTIVITY_V2,
      }
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(3)
      expect(jobs[2]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'waiting', sessionId: 's-await' },
      })

      // Case C: already-sent start clears while foregrounded before token arrives -> pendingEnd
      // survives returning to background and fires end once the late token arrives.
      notifier.setWaiting({})
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(4)
      expect(jobs[3]).toMatchObject({ type: 'activity', action: 'end' })

      device.push.target!.activity = { start: START_TOKEN, version: LIVE_ACTIVITY_V2 }
      notifier.setWaiting({ 's-await': ['req-2'] })
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(5)
      expect(jobs[4]).toMatchObject({ type: 'activity', action: 'start' })

      // Foregrounded and waiting clears before update token arrives (start already in flight).
      inForeground = true
      notifier.setWaiting({})
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(5)

      // Backgrounds before late token arrives, then token arrives -> immediate end cleanup.
      inForeground = false
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(5)

      device.push.target!.activity = {
        start: START_TOKEN,
        update: UPDATE_TOKEN_2,
        version: LIVE_ACTIVITY_V2,
      }
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(6)
      expect(jobs[5]).toMatchObject({ type: 'activity', action: 'end', count: 0 })

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('throttles minor running body/phase churn while flushing urgent transitions immediately', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice()
      const devices = vi.fn(() => [device])
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices,
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
        runningUpdateMinIntervalMs: 20_000,
      })

      const started = Date.now()
      const empty: HostActivitySnapshot = {
        running: [],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
      }
      const running = (
        overrides: Partial<HostActivitySnapshot['running'][number]> = {},
      ): HostActivitySnapshot => ({
        ...empty,
        running: [
          {
            sessionId: 's-1',
            agentId: 'claude-code',
            title: 'Refactor push pipeline',
            turnStartedAt: started,
            phase: 'execute',
            activityKind: 'execute',
            body: 'step 1',
            plan: { done: 1, total: 4, current: 'Inspect logs' },
            parentId: null,
            ...overrides,
          },
        ],
      })

      // 1. Initial running handover sends immediately.
      notifier.setActivity(running({ body: 'cmd 1', phase: 'execute' }))
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(1)
      expect(jobs[0]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', body: 'cmd 1' },
      })

      // 2. Rapid body/phase/activityKind churn every 2s stays throttled during the 20s cooldown.
      for (let i = 2; i <= 8; i++) {
        vi.advanceTimersByTime(2_000)
        notifier.setActivity(
          running({
            body: `cmd ${i}`,
            phase: i % 2 === 0 ? 'read' : 'execute',
            activityKind: i % 2 === 0 ? 'read' : 'execute',
          }),
        )
        vi.advanceTimersByTime(20)
      }
      expect(jobs).toHaveLength(1)

      // 3. Once the 20s cooldown completes, the trailing-edge timer flushes the latest body once.
      vi.advanceTimersByTime(7_000)
      expect(jobs).toHaveLength(2)
      expect(jobs[1]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', body: 'cmd 8' },
      })

      // 4. Plan step transition bypasses cooldown and flushes immediately.
      vi.advanceTimersByTime(1_000)
      notifier.setActivity(
        running({
          body: 'cmd 9',
          plan: { done: 2, total: 4, current: 'Apply fix', lastCompleted: 'Inspect logs' },
        }),
      )
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(3)
      expect(jobs[2]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', plan: { done: 2, total: 4, current: 'Apply fix' } },
      })

      // 5. Minor body churn followed by a waiting request breaks the throttle and sends waiting immediately.
      vi.advanceTimersByTime(1_000)
      notifier.setActivity(
        running({
          body: 'cmd 10',
          plan: { done: 2, total: 4, current: 'Apply fix', lastCompleted: 'Inspect logs' },
        }),
      )
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(3)

      notifier.setWaiting({ 's-1': ['req-1'] })
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(4)
      expect(jobs[3]).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'waiting', count: 1, sessionId: 's-1' },
      })

      // 6. Clearing everything sends end immediately with no dangling throttle timers.
      notifier.setWaiting({})
      notifier.setActivity(empty)
      vi.advanceTimersByTime(20)
      expect(jobs).toHaveLength(5)
      expect(jobs[4]).toMatchObject({ type: 'activity', action: 'end' })

      const reads = devices.mock.calls.length
      vi.advanceTimersByTime(3 * 60 * 60_000)
      expect(jobs).toHaveLength(5)
      expect(devices).toHaveBeenCalledTimes(reads)
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('follows the device focused session plan progress instead of always picking the first running session', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice()
      const jobs: PushJob[] = []
      let focused: string[] = ['s-second']
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        focusedSessions: () => focused,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const now = Date.now()
      const snap: HostActivitySnapshot = {
        running: [
          {
            sessionId: 's-first',
            agentId: 'claude-code',
            title: 'First top-level task',
            turnStartedAt: now - 5_000,
            plan: { done: 1, total: 5, current: 'Step 1 of first' },
            parentId: null,
          },
          {
            sessionId: 's-second',
            agentId: 'codex',
            title: 'Second task user left from',
            turnStartedAt: now - 30_000,
            plan: { done: 2, total: 3, current: 'Step 3 of second' },
            parentId: null,
          },
          {
            sessionId: 's-child',
            agentId: 'codex',
            title: 'Subagent under parent',
            turnStartedAt: now - 10_000,
            plan: { done: 1, total: 2, current: 'Run subagent checks' },
            parentId: 's-parent-idle',
          },
        ],
        error: [],
        ended: [],
        limit: null,
        waitingMeta: {},
      }

      // 1. Focused on the older second session: island displays s-second's plan progress, not s-first.
      notifier.setActivity(snap)
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: {
          kind: 'running',
          sessionId: 's-second',
          runningCount: 3,
          plan: { done: 2, total: 3, current: 'Step 3 of second' },
        },
      })

      // 2. Focused directly on a subagent session: subagent wins over top-level sessions.
      focused = ['s-child']
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: {
          kind: 'running',
          sessionId: 's-child',
          plan: { done: 1, total: 2, current: 'Run subagent checks' },
        },
      })

      // 3. Focused on an idle parent session whose child is running: prefers that running child.
      focused = ['s-parent-idle']
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', sessionId: 's-child' },
      })

      // 4. Focused on an unrelated idle session (or no focus): falls back to the first top-level session.
      focused = ['s-idle-unrelated']
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', sessionId: 's-first' },
      })

      // 5. Muting the focused session respects mute and falls back to the default running session.
      focused = ['s-second']
      device.push.choices = { ...device.push.choices, muted: ['s-second'] }
      notifier.deviceChanged()
      vi.advanceTimersByTime(20)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'running', sessionId: 's-first', runningCount: 2 },
      })

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('prefers the focused session within waiting, error, and turn-ended tiers', () => {
    vi.useFakeTimers()
    try {
      const device = makeDevice()
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        focusedSessions: () => ['s-old'],
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })
      const now = Date.now()

      // Waiting tier: s-old is focused even though s-new started waiting more recently.
      notifier.attention({
        kind: 'permission',
        sessionId: 's-old',
        title: 'Old focused session',
        body: 'Wants to run pnpm test',
        requestId: 'req-old',
        inFront: false,
        devices: [],
      })
      notifier.attention({
        kind: 'permission',
        sessionId: 's-new',
        title: 'Newer session',
        body: 'Wants to run pnpm build',
        requestId: 'req-new',
        inFront: false,
        devices: [],
      })
      notifier.setWaiting({ 's-old': ['req-old'], 's-new': ['req-new'] })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity').at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        count: 2,
        payload: { kind: 'waiting', sessionId: 's-old', requestId: 'req-old' },
      })

      // Error tier: prefers focused s-old over newer s-new.
      notifier.setWaiting({})
      notifier.setActivity({
        running: [],
        error: [
          { sessionId: 's-new', agentId: 'codex', title: 'Newer failure', endedAt: now - 1_000 },
          { sessionId: 's-old', agentId: 'codex', title: 'Focused failure', endedAt: now - 60_000 },
        ],
        ended: [],
        limit: null,
        waitingMeta: {},
      })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity').at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'error', sessionId: 's-old' },
      })

      // Turn-ended tier: prefers focused s-old over newer s-new.
      notifier.setActivity({
        running: [],
        error: [],
        ended: [
          { sessionId: 's-new', agentId: 'codex', title: 'Newer done', endedAt: now - 1_000 },
          { sessionId: 's-old', agentId: 'codex', title: 'Focused done', endedAt: now - 30_000 },
        ],
        limit: null,
        waitingMeta: {},
      })
      vi.advanceTimersByTime(20)
      expect(jobs.filter((j) => j.type === 'activity').at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: { kind: 'turn-ended', sessionId: 's-old' },
      })

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  describe('background tasks after a reply (#10487)', () => {
    const empty: HostActivitySnapshot = {
      running: [],
      error: [],
      ended: [],
      limit: null,
      waitingMeta: {},
    }
    const reply = { sessionId: 's-1', agentId: 'claude-code', title: 'Build it' }

    function follow(version: number, choices: Partial<DevicePush['choices']> = {}) {
      const device = makeDevice({
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, update: UPDATE_TOKEN, version },
        },
        choices: { ...DEFAULT_CHOICES, onlyAway: false, ...choices },
      })
      const devices = vi.fn(() => [device])
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices,
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })
      const show = (activity: HostActivitySnapshot): PushJob | undefined => {
        notifier.setActivity(activity)
        vi.advanceTimersByTime(20)
        return jobs.at(-1)
      }
      return { devices, jobs, notifier, show }
    }

    const withFakeTimers = (run: () => void) => () => {
      vi.useFakeTimers()
      try {
        run()
      } finally {
        vi.useRealTimers()
      }
    }

    it(
      'keeps the card while the tasks run, then says done, or running once woken',
      withFakeTimers(() => {
        const { devices, jobs, notifier, show } = follow(LIVE_ACTIVITY_V3)
        const replied = { ...empty, background: [{ ...reply, endedAt: 0, backgroundTasks: 2 }] }
        const waits = { kind: 'turn-ended', waitsOnBackground: true, backgroundTasks: 2 }
        expect(show(replied)).toMatchObject({ action: 'update', payload: waits })
        // Hours later it is still up: sent again before the phone would call it out of date.
        vi.advanceTimersByTime(3 * 60 * 60_000)
        expect(jobs.length).toBeGreaterThan(6)
        expect(jobs.every((job) => job.type === 'activity' && job.action === 'update')).toBe(true)
        expect(jobs.at(-1)).toMatchObject({ payload: waits })

        const running = { ...empty, running: [{ ...reply, turnStartedAt: Date.now() }] }
        expect(show(running)).toMatchObject({ payload: { kind: 'running', runningCount: 1 } })
        const done = show({ ...empty, ended: [{ ...reply, endedAt: Date.now() }] })
        expect(done).toMatchObject({ payload: { kind: 'turn-ended' } })
        expect(done).not.toHaveProperty('payload.waitsOnBackground')
        vi.advanceTimersByTime(2 * 60_000 + 20)
        expect(jobs.at(-1)).toMatchObject({ action: 'end' })
        expect(jobs.some((job) => job.type === 'alert')).toBe(false)
        const count = jobs.length
        const reads = devices.mock.calls.length
        vi.advanceTimersByTime(3 * 60 * 60_000)
        expect(jobs).toHaveLength(count)
        expect(devices).toHaveBeenCalledTimes(reads)
        notifier.stop()
      }),
    )

    it(
      'does not count a turn held open for its tasks as running',
      withFakeTimers(() => {
        const held: HostActivitySnapshot = {
          ...empty,
          running: [{ ...reply, turnStartedAt: 0, waitsOnBackground: true }],
          background: [{ ...reply, endedAt: 0, backgroundTasks: 1, turnOpen: true }],
        }
        const other = { sessionId: 's-2', agentId: 'codex', title: 'Other', turnStartedAt: 0 }
        const newer = follow(LIVE_ACTIVITY_V3, { turnEnded: false })
        expect(newer.show(held)).toMatchObject({
          payload: { kind: 'turn-ended', waitsOnBackground: true, backgroundTasks: 1 },
        })
        expect(newer.show({ ...held, running: [...held.running, other] })).toMatchObject({
          payload: { kind: 'running', sessionId: 's-2', runningCount: 1 },
        })
        newer.notifier.stop()
        const older = follow(LIVE_ACTIVITY_V2)
        expect(older.show(held)).toMatchObject({
          payload: { kind: 'running', sessionId: 's-1', runningCount: 1 },
        })
        older.notifier.stop()
      }),
    )

    it(
      'keeps what a phone app that does not know the state shows',
      withFakeTimers(() => {
        const { notifier, show } = follow(LIVE_ACTIVITY_V2)
        expect(
          show({
            ...empty,
            background: [{ ...reply, endedAt: Date.now(), backgroundTasks: 2 }],
          }),
        ).toMatchObject({ action: 'end' })
        notifier.stop()
      }),
    )

    it(
      'puts a plan limit before tasks whose reply is older than two minutes',
      withFakeTimers(() => {
        const { jobs, notifier, show } = follow(LIVE_ACTIVITY_V3)
        const now = Date.now()
        show({
          ...empty,
          background: [{ ...reply, endedAt: now, backgroundTasks: 2 }],
          limit: { agentId: 'codex', label: '5-hour', pausedSessions: 1, pausedAt: now },
        })
        expect(jobs.at(-1)).toMatchObject({ payload: { waitsOnBackground: true } })
        vi.advanceTimersByTime(2 * 60_000 + 20)
        expect(jobs.at(-1)).toMatchObject({ payload: { kind: 'limit' } })
        vi.advanceTimersByTime(30 * 60_000)
        expect(jobs.at(-1)).toMatchObject({ payload: { waitsOnBackground: true } })
        notifier.stop()
      }),
    )
  })
})

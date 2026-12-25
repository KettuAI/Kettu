import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostActivitySnapshot } from '@shared/host-control'
import {
  DEFAULT_CHOICES,
  LIVE_ACTIVITY_V1,
  LIVE_ACTIVITY_V2,
  type DevicePush,
} from '@shared/remote/push'
import { parseAttention } from './notifications'
import { AWAY_CATCHUP_MAX_AGE_MS, Notifier, STALE_TURN_ALERT_MS, type PushJob } from './notifier'

const TOKEN = 'a1'.repeat(32)
const START_TOKEN = 'b2'.repeat(32)
const UPDATE_TOKEN = 'c3'.repeat(32)

const EMPTY_ACTIVITY: HostActivitySnapshot = {
  running: [],
  error: [],
  ended: [],
  limit: null,
  waitingMeta: {},
}

function makeDevice(
  overrides: Partial<DevicePush> = {},
  id = 'phone',
): { id: string; push: DevicePush } {
  return {
    id,
    push: {
      target: {
        apns: { token: TOKEN, environment: 'sandbox' },
        activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V2 },
      },
      choices: { ...DEFAULT_CHOICES, onlyAway: false },
      ...overrides,
    },
  }
}

describe('Notifier reminders', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('follows the switch of requests, waits while the user is away long, and goes once handled', () => {
    vi.useFakeTimers()
    const base = { ...DEFAULT_CHOICES, turnEnded: false, onlyAway: false }
    const on = makeDevice({ choices: { ...base, permission: true } }, 'on')
    const off = makeDevice({ choices: { ...base, permission: false, turnEnded: true } }, 'off')
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [on, off],
      showing: () => false,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })
    notifier.attention(
      parseAttention({
        kind: 'turn-ended',
        sessionId: 's1',
        reminder: { id: 'r1' },
        title: 'Time to look',
        body: '',
        front: { any: true, local: true, devices: [] },
      })!,
    )
    vi.advanceTimersByTime(20)
    expect(jobs).toMatchObject([{ deviceId: 'on', subject: 'reminder:s1', type: 'alert' }])
    vi.advanceTimersByTime(STALE_TURN_ALERT_MS + 1)
    expect(notifier.isJobValid(jobs[0]!)).toBe(true)
    notifier.seen('s1')
    expect(jobs.at(-1)).toMatchObject({ event: { kind: 'withdraw', sessionId: 's1' } })
    expect(notifier.isJobValid(jobs[0]!)).toBe(false)
  })
})

describe('Notifier Live Activity push guards and expiry cleanup', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('suppresses remote push-to-start while a device is in the foreground and resumes once backgrounded', () => {
    vi.useFakeTimers()
    let inForeground = true
    const device = makeDevice()
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [device],
      showing: () => false,
      foreground: (id) => id === device.id && inForeground,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    const now = Date.now()
    notifier.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-run',
          agentId: 'claude-code',
          title: 'Build feature',
          turnStartedAt: now,
          parentId: null,
        },
      ],
    })
    vi.advanceTimersByTime(20)
    expect(jobs.filter((j) => j.type === 'activity')).toEqual([])

    // Waiting permission requests also must not push-to-start while the device is foregrounded.
    notifier.attention({
      kind: 'permission',
      sessionId: 's-run',
      title: 'Build feature',
      body: 'Wants to run pnpm test',
      requestId: 'req-1',
      inFront: false,
      devices: [],
    })
    notifier.setWaiting({ 's-run': ['req-1'] })
    vi.advanceTimersByTime(20)
    expect(jobs.filter((j) => j.type === 'activity')).toEqual([])

    // Once backgrounded, re-evaluating the device resumes with a single remote start.
    inForeground = false
    notifier.deviceChanged()
    vi.advanceTimersByTime(20)
    const activityJobs = jobs.filter((j) => j.type === 'activity')
    expect(activityJobs).toHaveLength(1)
    expect(activityJobs[0]).toMatchObject({
      type: 'activity',
      action: 'start',
      count: 1,
      payload: { kind: 'waiting', count: 1, sessionId: 's-run' },
    })

    notifier.stop()
  })

  it('suppresses remote updates and end while foregrounded and hands over once backgrounded', () => {
    vi.useFakeTimers()
    let inForeground = true
    const device = makeDevice({
      target: {
        apns: { token: TOKEN, environment: 'sandbox' },
        activity: { start: START_TOKEN, update: UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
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
    notifier.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-run',
          agentId: 'codex',
          title: 'Investigate test',
          turnStartedAt: now,
          parentId: null,
        },
      ],
    })
    vi.advanceTimersByTime(20)
    expect(jobs).toEqual([])

    // Backgrounding sends a fresh handover update with the current host state.
    inForeground = false
    notifier.deviceChanged()
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({
      type: 'activity',
      action: 'update',
      payload: { kind: 'running', sessionId: 's-run' },
    })

    // While foregrounded again, clearing work does not push a remote end that could race local UI.
    inForeground = true
    expect(notifier.isJobValid(jobs[0]!)).toBe(false)
    notifier.setActivity(EMPTY_ACTIVITY)
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(1)

    // Once backgrounded with the stale update token still present, the host sends end cleanup.
    inForeground = false
    notifier.deviceChanged()
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(2)
    expect(jobs[1]).toMatchObject({ type: 'activity', action: 'end', count: 0 })

    notifier.stop()
  })

  it('never push-to-starts a new Live Activity for settled states (turn-ended, error, limit)', () => {
    vi.useFakeTimers()
    const device = makeDevice()
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [device],
      showing: () => false,
      foreground: () => false,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    const now = Date.now()
    notifier.setActivity({
      ...EMPTY_ACTIVITY,
      ended: [
        {
          sessionId: 's-done',
          agentId: 'claude-code',
          title: 'Finished task',
          endedAt: now - 5_000,
        },
      ],
    })
    vi.advanceTimersByTime(20)
    expect(jobs).toEqual([])

    notifier.setActivity({
      ...EMPTY_ACTIVITY,
      error: [
        {
          sessionId: 's-err',
          agentId: 'codex',
          title: 'Failed task',
          body: 'Exited with code 1',
          endedAt: now - 5_000,
        },
      ],
    })
    vi.advanceTimersByTime(20)
    expect(jobs).toEqual([])

    notifier.setActivity({
      ...EMPTY_ACTIVITY,
      limit: {
        agentId: 'claude-code',
        label: '5-hour',
        resetsAt: now + 30 * 60_000,
      },
    })
    vi.advanceTimersByTime(20)
    expect(jobs).toEqual([])

    notifier.stop()
  })

  it('updates an already-active Live Activity to turn-ended and auto-ends it after 2 minutes', () => {
    vi.useFakeTimers()
    const device = makeDevice({
      target: {
        apns: { token: TOKEN, environment: 'sandbox' },
        activity: { start: START_TOKEN, update: UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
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
    notifier.setActivity({
      ...EMPTY_ACTIVITY,
      ended: [
        {
          sessionId: 's-done',
          agentId: 'claude-code',
          title: 'Finished task',
          endedAt: now,
        },
      ],
    })
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({
      type: 'activity',
      action: 'update',
      payload: { kind: 'turn-ended', sessionId: 's-done' },
    })

    // Still active just before the 2-minute window elapses.
    vi.advanceTimersByTime(2 * 60_000 - 30)
    expect(jobs).toHaveLength(1)

    // Without any further host event, the expiry timer triggers an automatic end push.
    vi.advanceTimersByTime(30)
    expect(jobs).toHaveLength(2)
    expect(jobs[1]).toMatchObject({
      type: 'activity',
      action: 'end',
      count: 0,
      sessionId: null,
      title: null,
    })

    notifier.stop()
  })

  it('auto-ends an active error Live Activity after 15 minutes with no further events', () => {
    vi.useFakeTimers()
    const device = makeDevice({
      target: {
        apns: { token: TOKEN, environment: 'sandbox' },
        activity: { start: START_TOKEN, update: UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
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
    notifier.setActivity({
      ...EMPTY_ACTIVITY,
      error: [
        {
          sessionId: 's-err',
          agentId: 'codex',
          title: 'Sync job',
          body: 'Command failed',
          endedAt: now,
        },
      ],
    })
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({
      type: 'activity',
      action: 'update',
      payload: { kind: 'error', sessionId: 's-err' },
    })

    vi.advanceTimersByTime(15 * 60_000 - 30)
    expect(jobs).toHaveLength(1)

    vi.advanceTimersByTime(30)
    expect(jobs).toHaveLength(2)
    expect(jobs[1]).toMatchObject({ type: 'activity', action: 'end', count: 0 })

    notifier.stop()
  })

  it('chains staggered expiry windows and auto-ends reached limit states at resetsAt', () => {
    vi.useFakeTimers()
    const device = makeDevice({
      target: {
        apns: { token: TOKEN, environment: 'sandbox' },
        activity: { start: START_TOKEN, update: UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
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
    // Error expires in 10 seconds, exposing the reached limit which resets in 30 seconds.
    notifier.setActivity({
      ...EMPTY_ACTIVITY,
      error: [
        {
          sessionId: 's-err',
          agentId: 'codex',
          title: 'Older error',
          endedAt: now - (15 * 60_000 - 10_000),
        },
      ],
      limit: {
        agentId: 'codex',
        label: '5-hour',
        pausedSessions: 1,
        pausedAt: now,
        resetsAt: now + 30_000,
      },
    })
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({
      type: 'activity',
      action: 'update',
      payload: { kind: 'error', sessionId: 's-err' },
    })

    // At +10s (+mergeMs), the error expires and transitions to limit.
    vi.advanceTimersByTime(10_000)
    expect(jobs).toHaveLength(2)
    expect(jobs[1]).toMatchObject({
      type: 'activity',
      action: 'update',
      payload: { kind: 'limit', agentId: 'codex', label: '5-hour' },
    })

    // At +30s (+mergeMs), the limit resets and sends end automatically.
    vi.advanceTimersByTime(20_000)
    expect(jobs).toHaveLength(3)
    expect(jobs[2]).toMatchObject({ type: 'activity', action: 'end', count: 0 })

    notifier.stop()
  })

  it('clears expiry timers cleanly on stop() with no dangling timers left behind', () => {
    vi.useFakeTimers()
    const device = makeDevice({
      target: {
        apns: { token: TOKEN, environment: 'sandbox' },
        activity: { start: START_TOKEN, update: UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
      },
    })
    const devices = vi.fn(() => [device])
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices,
      showing: () => false,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })
    const activeJobs: PushJob[] = []
    const activeNotifier = new Notifier({
      devices: () => [device],
      showing: () => false,
      send: (job) => activeJobs.push(job),
      mergeMs: 10,
    })

    const now = Date.now()
    const endedActivity = {
      ...EMPTY_ACTIVITY,
      ended: [
        {
          sessionId: 's-done',
          agentId: 'claude-code',
          title: 'Finished task',
          endedAt: now,
        },
      ],
    }
    notifier.setActivity(endedActivity)
    activeNotifier.setActivity(endedActivity)
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(1)
    expect(activeJobs).toHaveLength(1)

    notifier.stop()
    const readsAfterStop = devices.mock.calls.length

    vi.advanceTimersByTime(20 * 60_000)
    // Without stop(), the expiry timer fires and sends end; stop() cancelled it cleanly.
    expect(activeJobs).toHaveLength(2)
    expect(activeJobs[1]).toMatchObject({ type: 'activity', action: 'end' })
    expect(jobs).toHaveLength(1)
    expect(devices).toHaveBeenCalledTimes(readsAfterStop)
    activeNotifier.stop()
  })

  it('keeps an active phone-owned Live Activity updating when returning to desktop under onlyAway, and ends once idle (D1)', () => {
    vi.useFakeTimers()
    let inForeground = false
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
      foreground: () => inForeground,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    // While away, the background phone receives running Live Activity updates.
    notifier.setPresent(false)
    notifier.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-1',
          agentId: 'codex',
          title: 'Run checks',
          turnStartedAt: Date.now(),
          parentId: null,
        },
      ],
    })
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ type: 'activity', action: 'update' })

    // Returning to the desktop while the phone is foregrounded does not disrupt the local island.
    inForeground = true
    notifier.setPresent(true)
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(1)

    // Backgrounding the phone while the session still runs continues updating instead of force-killing.
    inForeground = false
    notifier.deviceChanged()
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(2)
    expect(jobs[1]).toMatchObject({
      type: 'activity',
      action: 'update',
      payload: { kind: 'running', sessionId: 's-1' },
    })

    // Once the session finishes and nothing remains, the host sends end cleanly.
    notifier.setActivity(EMPTY_ACTIVITY)
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(3)
    expect(jobs[2]).toMatchObject({ type: 'activity', action: 'end', count: 0 })

    notifier.stop()
  })

  it('sends only waiting and end Live Activity pushes to legacy devices without v2 capability', () => {
    vi.useFakeTimers()
    const legacy = makeDevice({
      target: {
        apns: { token: TOKEN, environment: 'sandbox' },
        activity: { start: START_TOKEN },
      },
    })
    const legacyV1 = makeDevice(
      {
        target: {
          apns: { token: TOKEN, environment: 'sandbox' },
          activity: { start: START_TOKEN, version: LIVE_ACTIVITY_V1 },
        },
        choices: { ...DEFAULT_CHOICES, onlyAway: false, liveActivityProgress: true },
      },
      'phone-v1',
    )
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [legacy, legacyV1],
      showing: () => false,
      foreground: () => false,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    const now = Date.now()
    // Running, error, limit and turn-ended states must send zero activity pushes to legacy devices.
    notifier.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-run',
          agentId: 'claude-code',
          title: 'Running task',
          turnStartedAt: now,
          parentId: null,
        },
      ],
      error: [
        {
          sessionId: 's-err',
          agentId: 'codex',
          title: 'Errored task',
          endedAt: now,
        },
      ],
      ended: [
        {
          sessionId: 's-done',
          agentId: 'claude-code',
          title: 'Done task',
          endedAt: now,
        },
      ],
      limit: {
        agentId: 'claude-code',
        label: '5-hour',
        resetsAt: now + 60_000,
      },
    })
    vi.advanceTimersByTime(20)
    expect(jobs.filter((j) => j.type === 'activity')).toEqual([])

    // Waiting permission request triggers a legacy-compatible waiting start with count > 0.
    notifier.attention({
      kind: 'permission',
      sessionId: 's-run',
      title: 'Running task',
      body: 'Wants to run pnpm test',
      requestId: 'req-1',
      inFront: false,
      devices: [],
    })
    notifier.setWaiting({ 's-run': ['req-1'] })
    vi.advanceTimersByTime(20)
    const startJobs = jobs.filter((j) => j.type === 'activity')
    expect(startJobs).toHaveLength(2)
    for (const startJob of startJobs) {
      expect(startJob).toMatchObject({
        type: 'activity',
        action: 'start',
        count: 1,
        payload: { kind: 'waiting', count: 1, sessionId: 's-run' },
      })
    }

    // Once the device reports an update token and waiting clears, legacy devices get `end`
    // even while the session is still running (never a v2 `running` update).
    legacy.push.target!.activity = { start: START_TOKEN, update: UPDATE_TOKEN }
    legacyV1.push.target!.activity = {
      start: START_TOKEN,
      update: UPDATE_TOKEN,
      version: LIVE_ACTIVITY_V1,
    }
    notifier.setWaiting({})
    vi.advanceTimersByTime(20)
    const endJobs = jobs.filter((j) => j.type === 'activity' && j.action === 'end')
    expect(endJobs).toHaveLength(2)
    for (const endJob of endJobs) {
      expect(endJob).toMatchObject({ type: 'activity', action: 'end', count: 0 })
    }

    // Re-validating a non-waiting job against a legacy device returns false.
    expect(
      notifier.isJobValid({
        deviceId: legacy.id,
        subject: 'activity',
        type: 'activity',
        action: 'start',
        count: 0,
        sessionId: 's-run',
        title: 'Running task',
        payload: { kind: 'running', sessionId: 's-run', title: 'Running task' },
      }),
    ).toBe(false)

    notifier.stop()
  })

  it('respects liveActivityProgress opt-out on v2 devices and resumes when re-enabled', () => {
    vi.useFakeTimers()
    const device = makeDevice({
      target: {
        apns: { token: TOKEN, environment: 'sandbox' },
        activity: { start: START_TOKEN, update: UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
      },
      choices: { ...DEFAULT_CHOICES, onlyAway: false, liveActivityProgress: false },
    })
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [device],
      showing: () => false,
      foreground: () => false,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    notifier.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-run',
          agentId: 'claude-code',
          title: 'Opted-out running task',
          turnStartedAt: Date.now(),
          parentId: null,
        },
      ],
    })
    vi.advanceTimersByTime(20)
    // Opted out of progress: an existing active update token ends rather than receiving running updates.
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ type: 'activity', action: 'end', count: 0 })

    // Re-enabling progress resumes running updates once the device reports an active update token.
    device.push.choices = { ...device.push.choices, liveActivityProgress: true }
    notifier.deviceChanged()
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(2)
    expect(jobs[1]).toMatchObject({
      type: 'activity',
      action: 'update',
      payload: { kind: 'running', sessionId: 's-run' },
    })

    notifier.stop()
  })

  it('does not spam push-to-start while awaiting update token, and recovers if start was not sent', () => {
    vi.useFakeTimers()
    const device = makeDevice()
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [device],
      showing: () => false,
      foreground: () => false,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    notifier.setWaiting({ 's-1': ['req-1'] })
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({
      type: 'activity',
      action: 'start',
      payload: { kind: 'waiting', count: 1, sessionId: 's-1' },
    })

    // Subsequent waiting updates while still awaiting the update token must not fire extra push-to-start bursts.
    for (let step = 2; step <= 4; step++) {
      notifier.setWaiting({ 's-1': Array.from({ length: step }, (_, idx) => `req-${idx + 1}`) })
      vi.advanceTimersByTime(20)
    }
    expect(jobs).toHaveLength(1)

    // When PushSender confirms the start was never sent to APNs, awaitingToken clears so a new start works.
    notifier.activityStartNotSent(jobs[0]!)
    notifier.deviceChanged()
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(2)
    expect(jobs[1]).toMatchObject({ type: 'activity', action: 'start' })

    // A stale callback for the earlier start job must not clear the newer start's awaitingToken.
    notifier.activityStartNotSent(jobs[0]!)
    notifier.deviceChanged()
    vi.advanceTimersByTime(20)
    expect(jobs).toHaveLength(2)

    notifier.stop()
  })
})

describe('Notifier away catch-up window and stale alert guards', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('replays recent unseen turn-ended notices within the 5-minute handoff window with original occurredAt', () => {
    vi.useFakeTimers()
    const start = 1_762_560_000_000
    vi.setSystemTime(start)
    const device = makeDevice({ choices: { ...DEFAULT_CHOICES, onlyAway: true } })
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [device],
      showing: () => false,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    notifier.setPresent(true)
    notifier.attention({
      kind: 'turn-ended',
      sessionId: 's-recent',
      title: 'Recent session',
      body: 'Finished cleanly',
      inFront: false,
      devices: [],
    })
    vi.advanceTimersByTime(20)
    expect(jobs).toEqual([])

    // Stepping away 3 minutes later still catches up with the original occurredAt timestamp.
    vi.advanceTimersByTime(3 * 60_000)
    notifier.setPresent(false)
    vi.advanceTimersByTime(20)

    const alerts = jobs.filter((job) => job.type === 'alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({
      type: 'alert',
      subject: 's-recent',
      event: { kind: 'turn-ended', sessionId: 's-recent' },
      occurredAt: start,
    })
    notifier.stop()
  })

  it('does not replay hours-old unseen turn-ended/error/routine-ended notices when leaving, while still replaying waiting permissions', () => {
    vi.useFakeTimers()
    const start = 1_762_560_000_000
    vi.setSystemTime(start)
    const device = makeDevice({
      choices: { ...DEFAULT_CHOICES, onlyAway: true, routines: true },
    })
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [device],
      showing: () => false,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    notifier.setPresent(true)
    notifier.attention({
      kind: 'turn-ended',
      sessionId: 's-old-turn',
      title: 'Old finished session',
      body: 'Done hours ago',
      inFront: false,
      devices: [],
    })
    notifier.attention({
      kind: 'error',
      sessionId: 's-old-err',
      title: 'Old errored session',
      body: 'Failed hours ago',
      inFront: false,
      devices: [],
    })
    notifier.attention({
      kind: 'routine-ended',
      sessionId: 's-old-routine',
      title: 'Old routine',
      body: 'Routine done hours ago',
      inFront: false,
      devices: [],
    })
    notifier.attention({
      kind: 'permission',
      sessionId: 's-waiting',
      title: 'Still waiting',
      body: 'Wants to run pnpm test',
      requestId: 'req-wait',
      inFront: false,
      devices: [],
    })
    notifier.setWaiting({ 's-waiting': ['req-wait'] })
    vi.advanceTimersByTime(20)
    expect(jobs).toEqual([])

    // Two hours later the user leaves the desktop: only the still-waiting permission replays.
    vi.advanceTimersByTime(2 * 60 * 60_000)
    notifier.setPresent(false)
    vi.advanceTimersByTime(20)

    const alerts = jobs.filter((job) => job.type === 'alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({
      type: 'alert',
      subject: 's-waiting',
      event: { kind: 'permission', sessionId: 's-waiting', requestId: 'req-wait' },
      occurredAt: start,
    })
    notifier.stop()
  })

  it('drops stale turn-ended and routine-ended jobs in isJobValid after STALE_TURN_ALERT_MS', () => {
    vi.useFakeTimers()
    const start = 1_762_560_000_000
    vi.setSystemTime(start)
    const device = makeDevice({ choices: { ...DEFAULT_CHOICES, onlyAway: false } })
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [device],
      showing: () => false,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    notifier.attention({
      kind: 'turn-ended',
      sessionId: 's-1',
      title: 'Build',
      body: 'Done',
      inFront: false,
      devices: [],
    })
    vi.advanceTimersByTime(20)
    const alertJob = jobs.find((job) => job.type === 'alert')!
    expect(notifier.isJobValid(alertJob)).toBe(true)

    // Still valid inside the away catch-up window.
    vi.advanceTimersByTime(AWAY_CATCHUP_MAX_AGE_MS)
    expect(notifier.isJobValid(alertJob)).toBe(true)

    // Dropped once older than STALE_TURN_ALERT_MS.
    vi.advanceTimersByTime(STALE_TURN_ALERT_MS)
    expect(notifier.isJobValid(alertJob)).toBe(false)

    // Marking the session seen clears open state and withdraws previously sent notices.
    notifier.seen('s-1')
    expect(jobs.some((job) => job.type === 'background' && job.subject === 's-1')).toBe(true)
    notifier.stop()
  })
})

describe('Notifier foreground and background suppression', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('pushes approval alerts to a backgrounded device even when stale attention.devices still lists it', () => {
    vi.useFakeTimers()
    let inForeground = true
    const shown = new Set(['s-1'])
    const device = makeDevice()
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [device],
      showing: (id, sessionId) => id === device.id && inForeground && shown.has(sessionId),
      foreground: (id) => id === device.id && inForeground,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    // While foregrounded on `s-1`, the device sees the approval inline and gets no push alert.
    notifier.attention({
      kind: 'permission',
      sessionId: 's-1',
      title: 'Deploy server',
      body: 'Wants to run whoami',
      requestId: 'req-fg-before-bg',
      inFront: true,
      devices: [device.id],
    })
    notifier.setWaiting({ 's-1': ['req-fg-before-bg'] })
    vi.advanceTimersByTime(20)
    expect(jobs.filter((job) => job.type === 'alert')).toEqual([])

    // Simulates iOS entering background with `pace`: `foreground` and `showing` become false,
    // while `shown` stays retained for Live Activity and agent-host still reports stale `devices`.
    inForeground = false
    notifier.attention({
      kind: 'permission',
      sessionId: 's-1',
      title: 'Deploy server',
      body: 'Wants to run ssh prod',
      requestId: 'req-bg-1',
      inFront: true,
      devices: [device.id],
    })
    notifier.setWaiting({ 's-1': ['req-fg-before-bg', 'req-bg-1'] })
    vi.advanceTimersByTime(20)

    const alerts = jobs.filter((job) => job.type === 'alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({
      deviceId: device.id,
      subject: 's-1',
      type: 'alert',
      title: 'Deploy server',
      body: 'Wants to run ssh prod',
      event: { kind: 'permission', sessionId: 's-1', requestId: 'req-bg-1' },
    })

    // Also verifies away catch-up delivers to a backgrounded device with stale attention.devices.
    const awayDevice = makeDevice({ choices: { ...DEFAULT_CHOICES, onlyAway: true } }, 'phone-away')
    const awayJobs: PushJob[] = []
    const awayNotifier = new Notifier({
      devices: () => [awayDevice],
      showing: () => false,
      foreground: () => false,
      send: (job) => awayJobs.push(job),
      mergeMs: 10,
    })
    awayNotifier.setPresent(true)
    awayNotifier.attention({
      kind: 'permission',
      sessionId: 's-2',
      title: 'Run migration',
      body: 'Wants to run pnpm migrate',
      requestId: 'req-bg-2',
      inFront: true,
      devices: [awayDevice.id],
    })
    awayNotifier.setWaiting({ 's-2': ['req-bg-2'] })
    vi.advanceTimersByTime(20)
    expect(awayJobs.filter((job) => job.type === 'alert')).toEqual([])

    awayNotifier.setPresent(false)
    vi.advanceTimersByTime(20)
    expect(awayJobs.filter((job) => job.type === 'alert')).toMatchObject([
      {
        deviceId: awayDevice.id,
        subject: 's-2',
        type: 'alert',
        event: { kind: 'permission', sessionId: 's-2', requestId: 'req-bg-2' },
      },
    ])

    notifier.stop()
    awayNotifier.stop()
  })

  it('suppresses approval alerts while a device is foregrounded and viewing the session', () => {
    vi.useFakeTimers()
    const inForeground = true
    const shown = new Set(['s-1'])
    const phone = makeDevice({}, 'phone')
    const tablet = makeDevice({}, 'tablet')
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [phone, tablet],
      showing: (id, sessionId) => id === phone.id && inForeground && shown.has(sessionId),
      foreground: (id) => (id === phone.id || id === tablet.id) && inForeground,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    // `phone` is foregrounded and showing `s-1` (both `showing()` and `attention.devices` match);
    // `tablet` is foregrounded and present in `attention.devices` (e.g. viewing via `bots.show`).
    notifier.attention({
      kind: 'permission',
      sessionId: 's-1',
      title: 'Deploy server',
      body: 'Wants to run ssh prod',
      requestId: 'req-fg-1',
      inFront: true,
      devices: [phone.id, tablet.id],
    })
    notifier.setWaiting({ 's-1': ['req-fg-1'] })
    vi.advanceTimersByTime(20)
    expect(jobs.filter((job) => job.type === 'alert')).toEqual([])

    // Live `showing()` also suppresses even when `attention.devices` has not caught up yet.
    notifier.attention({
      kind: 'permission',
      sessionId: 's-1',
      title: 'Deploy server',
      body: 'Wants to run ls',
      requestId: 'req-fg-2',
      inFront: false,
      devices: [],
    })
    notifier.setWaiting({ 's-1': ['req-fg-1', 'req-fg-2'] })
    vi.advanceTimersByTime(20)
    expect(jobs.filter((job) => job.type === 'alert')).toMatchObject([
      {
        deviceId: tablet.id,
        subject: 's-1',
        type: 'alert',
        event: { kind: 'permission', sessionId: 's-1', requestId: 'req-fg-2' },
      },
    ])

    notifier.stop()
  })

  it('pushes turn-ended alerts to a backgrounded device even when stale attention.inFront/devices are true (#5024)', () => {
    vi.useFakeTimers()
    let inForeground = true
    const shown = new Set(['s-1'])
    const phone = makeDevice({}, 'phone')
    const jobs: PushJob[] = []
    const notifier = new Notifier({
      devices: () => [phone],
      showing: (id, sessionId) => id === phone.id && inForeground && shown.has(sessionId),
      foreground: (id) => id === phone.id && inForeground,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    // While foregrounded on `s-1`, turn-ended is seen inline and suppressed.
    notifier.attention({
      kind: 'turn-ended',
      sessionId: 's-1',
      title: 'Fix auth bug',
      body: 'Done',
      inFront: true,
      localInFront: false,
      devices: [phone.id],
    })
    vi.advanceTimersByTime(20)
    expect(jobs.filter((job) => job.type === 'alert')).toEqual([])

    // iOS backgrounds/locks and sends `pace`: `foreground`/`showing` become false, while
    // `agent-host` keeps the port open so `front` still reports `any: true, local: false, devices: [phone]`.
    inForeground = false
    notifier.attention({
      kind: 'turn-ended',
      sessionId: 's-1',
      title: 'Fix auth bug',
      body: 'Turn completed while locked',
      inFront: true,
      localInFront: false,
      devices: [phone.id],
    })
    vi.advanceTimersByTime(20)
    expect(jobs.filter((job) => job.type === 'alert')).toMatchObject([
      {
        deviceId: phone.id,
        subject: 's-1',
        type: 'alert',
        title: 'Fix auth bug',
        body: 'Turn completed while locked',
        event: { kind: 'turn-ended', sessionId: 's-1' },
      },
    ])

    // Legacy `front` without explicit `localInFront` also delivers when only backgrounded devices are listed.
    notifier.attention({
      kind: 'turn-ended',
      sessionId: 's-2',
      title: 'Legacy front payload',
      body: 'Done',
      inFront: true,
      devices: [phone.id],
    })
    vi.advanceTimersByTime(20)
    expect(jobs.filter((job) => job.type === 'alert' && job.subject === 's-2')).toMatchObject([
      {
        deviceId: phone.id,
        subject: 's-2',
        type: 'alert',
        event: { kind: 'turn-ended', sessionId: 's-2' },
      },
    ])

    // Away catch-up also works for `onlyAway` devices when a turn ends while backgrounded.
    const awayPhone = makeDevice({ choices: { ...DEFAULT_CHOICES, onlyAway: true } }, 'phone-away')
    const awayJobs: PushJob[] = []
    const awayNotifier = new Notifier({
      devices: () => [awayPhone],
      showing: () => false,
      foreground: () => false,
      send: (job) => awayJobs.push(job),
      mergeMs: 10,
    })
    awayNotifier.setPresent(true)
    awayNotifier.attention({
      kind: 'turn-ended',
      sessionId: 's-3',
      title: 'Refactor',
      body: 'Completed',
      inFront: true,
      localInFront: false,
      devices: [awayPhone.id],
    })
    vi.advanceTimersByTime(20)
    expect(awayJobs.filter((job) => job.type === 'alert')).toEqual([])

    awayNotifier.setPresent(false)
    vi.advanceTimersByTime(20)
    expect(awayJobs.filter((job) => job.type === 'alert')).toMatchObject([
      {
        deviceId: awayPhone.id,
        subject: 's-3',
        type: 'alert',
        event: { kind: 'turn-ended', sessionId: 's-3' },
      },
    ])

    notifier.stop()
    awayNotifier.stop()
  })

  it('suppresses turn-ended alerts when a local window or another foreground device is viewing the session (#5024)', () => {
    vi.useFakeTimers()
    const phone = makeDevice({}, 'phone')
    const tablet = makeDevice({}, 'tablet')
    const jobs: PushJob[] = []
    let tabletForeground = false
    let tabletShowing = false
    const notifier = new Notifier({
      devices: () => [phone, tablet],
      showing: (id, sessionId) => id === tablet.id && tabletShowing && sessionId === 's-1',
      foreground: (id) => id === tablet.id && tabletForeground,
      send: (job) => jobs.push(job),
      mergeMs: 10,
    })

    // 1. Local desktop window is viewing the session (even if a backgrounded phone is also in `devices`).
    notifier.attention({
      kind: 'turn-ended',
      sessionId: 's-1',
      title: 'Local window active',
      body: 'Done',
      inFront: true,
      localInFront: true,
      devices: [phone.id],
    })
    // 2. Legacy local-only payload (`inFront: true`, no `localInFront`, empty `devices`).
    notifier.attention({
      kind: 'turn-ended',
      sessionId: 's-2',
      title: 'Legacy local window',
      body: 'Done',
      inFront: true,
      devices: [],
    })
    // 3. Another device (`tablet`) is actively foregrounded and listed in `attention.devices`.
    tabletForeground = true
    notifier.attention({
      kind: 'turn-ended',
      sessionId: 's-3',
      title: 'Tablet active',
      body: 'Done',
      inFront: true,
      localInFront: false,
      devices: [phone.id, tablet.id],
    })
    // 4. Another device (`tablet`) is live-showing `s-1` even before `attention.devices` catches up.
    tabletShowing = true
    notifier.attention({
      kind: 'turn-ended',
      sessionId: 's-1',
      title: 'Tablet live showing',
      body: 'Done',
      inFront: false,
      localInFront: false,
      devices: [],
    })
    vi.advanceTimersByTime(20)
    expect(jobs.filter((job) => job.type === 'alert')).toEqual([])

    notifier.stop()
  })

  it('says a turn that left background tasks has replied, not that it is done (#9931)', () => {
    const ended = { kind: 'turn-ended', sessionId: 's-1', title: 'Build', body: 'Started it.' }
    expect(parseAttention({ ...ended, backgroundTasks: 2 })?.body).toBe(
      'Replied, 2 background tasks still running \u00b7 Started it.',
    )
    expect(parseAttention(ended)?.body).toBe('Started it.')
  })

  it('takes what a text is made of only as it knows it, and only for its own kind', () => {
    const parsed = (kind: string, parts: unknown) =>
      parseAttention({ kind, sessionId: 's-1', title: 'Build', body: 'Text', parts })?.parts
    const run = { kind: 'run', command: 'ls', moreLines: 2 }
    const ended = {
      kind: 'turn-ended',
      session: 'Build',
      done: true,
      reply: 'Started it.',
      changedFiles: 3,
      backgroundTasks: 1,
    }
    expect(parsed('permission', run)).toEqual(run)
    expect(parsed('turn-ended', ended)).toEqual(ended)
    expect(parsed('turn-ended', { ...ended, reply: undefined, reason: 'refusal' })).toMatchObject({
      reason: 'refusal',
    })
    expect(parsed('permission', ended)).toBeUndefined()
    expect(parsed('turn-ended', run)).toBeUndefined()
    expect(parsed('error', run)).toBeUndefined()
    expect(parsed('permission', { ...run, moreLines: -1, extra: 'x' })).toEqual({
      kind: 'run',
      command: 'ls',
    })
    expect(parsed('permission', { kind: 'run', command: 'x'.repeat(401) })).toEqual({ kind: 'run' })
    for (const bad of [null, 'run', [], { kind: 'other' }, { kind: 'use' }, { kind: 'ask' }]) {
      expect(parsed('permission', bad)).toBeUndefined()
    }
    expect(parsed('turn-ended', { kind: 'turn-ended', reason: 'toString' })).toBeUndefined()
  })

  it('parses front.local into Attention.localInFront (#5024)', () => {
    const withLocalFalse = parseAttention({
      kind: 'turn-ended',
      sessionId: 's-1',
      title: 'Done',
      body: 'Finished',
      front: { any: true, local: false, devices: ['phone'] },
    })
    expect(withLocalFalse).toMatchObject({
      kind: 'turn-ended',
      sessionId: 's-1',
      inFront: true,
      localInFront: false,
      devices: ['phone'],
    })

    const withLocalTrue = parseAttention({
      kind: 'turn-ended',
      sessionId: 's-1',
      title: 'Done',
      body: 'Finished',
      front: { any: true, local: true, devices: [] },
    })
    expect(withLocalTrue).toMatchObject({
      inFront: true,
      localInFront: true,
      devices: [],
    })

    const legacy = parseAttention({
      kind: 'turn-ended',
      sessionId: 's-1',
      title: 'Done',
      body: 'Finished',
      front: { any: true, devices: ['phone'] },
    })
    expect(legacy).toMatchObject({ inFront: true, devices: ['phone'] })
    expect(legacy?.localInFront).toBeUndefined()
  })
})

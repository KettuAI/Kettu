import http from 'node:http'
import https from 'node:https'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostActivitySnapshot } from '@shared/host-control'
import {
  DEFAULT_CHOICES,
  LIVE_ACTIVITY_V4,
  type DevicePush,
  type PushFollowTarget,
} from '@shared/remote/push'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { hostSettings } from '../../main/settings-schema'
import { FollowTracker, type FollowPushJob } from '../../remote-host/follow-activity'
import { AgentHost } from '../host'

interface HostStartupInternals {
  projects: {
    load(): Promise<void>
    activeNamed(): { path: string; name: string }[]
  }
  sessions: {
    load(): Promise<void>
    unarchivedSessionIds(): string[]
  }
  bots: {
    load(): Promise<void>
    activityBots(): { id: string; name: string; mainSessionId: string | null; paused: boolean }[]
  }
  tasks: {
    load(opts?: { deferRemote?: boolean }): Promise<void>
    activeTaskIds(): string[]
  }
  scheduleActivity(): void
}

const makeDevice = (id: string, follows: PushFollowTarget[]): { id: string; push: DevicePush } => ({
  id,
  push: {
    target: {
      apns: { token: 'aa'.repeat(32), environment: 'production' },
      activity: { version: LIVE_ACTIVITY_V4, follows },
    },
    choices: { ...DEFAULT_CHOICES, onlyAway: false },
  },
})

describe('AgentHost startup live-activity gating (#9844)', () => {
  let dir: string
  let host: AgentHost | null = null

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-live-activity-startup-'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 503 })),
    )
    vi.spyOn(http, 'request').mockImplementation((() => {
      throw new Error('Outbound http.request blocked in test')
    }) as typeof http.request)
    vi.spyOn(https, 'request').mockImplementation((() => {
      throw new Error('Outbound https.request blocked in test')
    }) as typeof https.request)
  })

  afterEach(async () => {
    if (host) {
      await host.shutdown()
      host = null
    }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('never emits partial startup snapshots that dismiss followed entities, and ends genuinely absent ones once startup completes', async () => {
    const tokBot = '11'.repeat(32)
    const tokTask = '22'.repeat(32)
    const tokProj = '33'.repeat(32)
    const tokSess = '44'.repeat(32)
    const tokGoneBot = '55'.repeat(32)
    const tokGoneTask = '66'.repeat(32)
    const tokGoneProj = '77'.repeat(32)
    const tokGoneSess = '88'.repeat(32)

    const devices = [
      makeDevice('dev-present-1', [
        { token: tokBot, subject: { kind: 'bot', botId: 'bot-live' } },
        { token: tokTask, subject: { kind: 'task', taskId: 'task-live' } },
        { token: tokProj, subject: { kind: 'project', path: '/work/kettu' } },
      ]),
      makeDevice('dev-present-2', [
        { token: tokSess, subject: { kind: 'session', sessionId: 'sess-live' } },
      ]),
      makeDevice('dev-absent-1', [
        { token: tokGoneBot, subject: { kind: 'bot', botId: 'bot-deleted' } },
        { token: tokGoneTask, subject: { kind: 'task', taskId: 'task-deleted' } },
        { token: tokGoneProj, subject: { kind: 'project', path: '/work/deleted' } },
      ]),
      makeDevice('dev-absent-2', [
        { token: tokGoneSess, subject: { kind: 'session', sessionId: 'sess-deleted' } },
      ]),
    ]

    const jobs: FollowPushJob[] = []
    const tracker = new FollowTracker({
      devices: () => devices,
      foreground: () => false,
      send: (job) => jobs.push(job),
      waiting: () => new Map(),
      waitingAttention: () => undefined,
      mergeMs: 10,
      runningUpdateMinIntervalMs: 20_000,
      now: () => Date.now(),
    })

    let ready = false
    const beforeReadySnapshots: HostActivitySnapshot[] = []
    const afterReadySnapshots: HostActivitySnapshot[] = []

    const feedSnapshot = (activity: HostActivitySnapshot): void => {
      if (ready) afterReadySnapshots.push(activity)
      else beforeReadySnapshots.push(activity)
      tracker.setActivity(activity)
      for (const device of devices) tracker.updateDevice(device.id)
    }

    let projectsLoaded = false
    let sessionsLoaded = false
    let botsLoaded = false
    let tasksLoaded = false

    host = await AgentHost.start({
      userDataPath: dir,
      homeDir: dir,
      appVersion: '0.1.109',
      platform: process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      fakeAgentPath: null,
      settings: hostSettings(DEFAULT_SETTINGS, 'en'),
      baseEnv: { PATH: '', HOME: dir, USERPROFILE: dir },
      onCreated: (created) => {
        const internal = created as unknown as HostStartupInternals

        const origProjectsLoad = internal.projects.load.bind(internal.projects)
        vi.spyOn(internal.projects, 'load').mockImplementation(async () => {
          // Simulate activity signals firing before projects/sessions/bots/tasks finish loading.
          internal.scheduleActivity()
          created.setLiveActivityEnabled(false)
          created.setLiveActivityEnabled(true)
          await new Promise((resolve) => setTimeout(resolve, 280))
          await origProjectsLoad()
          projectsLoaded = true
        })

        const origSessionsLoad = internal.sessions.load.bind(internal.sessions)
        vi.spyOn(internal.sessions, 'load').mockImplementation(async () => {
          await origSessionsLoad()
          sessionsLoaded = true
        })

        const origBotsLoad = internal.bots.load.bind(internal.bots)
        vi.spyOn(internal.bots, 'load').mockImplementation(async () => {
          // Sessions & projects are loaded, but bots & tasks are still empty — exact startup race.
          internal.scheduleActivity()
          created.setLiveActivityEnabled(false)
          created.setLiveActivityEnabled(true)
          await new Promise((resolve) => setTimeout(resolve, 280))
          await origBotsLoad()
          botsLoaded = true
        })

        const origTasksLoad = internal.tasks.load.bind(internal.tasks)
        vi.spyOn(internal.tasks, 'load').mockImplementation(async (opts) => {
          await origTasksLoad(opts)
          tasksLoaded = true
        })

        vi.spyOn(internal.projects, 'activeNamed').mockImplementation(() =>
          projectsLoaded ? [{ path: '/work/kettu', name: 'Kettu' }] : [],
        )
        vi.spyOn(internal.sessions, 'unarchivedSessionIds').mockImplementation(() =>
          sessionsLoaded ? ['sess-live'] : [],
        )
        vi.spyOn(internal.bots, 'activityBots').mockImplementation(() =>
          botsLoaded
            ? [{ id: 'bot-live', name: 'Dev Bot', mainSessionId: null, paused: false }]
            : [],
        )
        vi.spyOn(internal.tasks, 'activeTaskIds').mockImplementation(() =>
          tasksLoaded ? ['task-live'] : [],
        )
      },
      send: (message) => {
        if (message.type === 'host:ready') {
          ready = true
          return
        }
        if (message.type === 'host:live-activity') {
          feedSnapshot(message.activity)
        }
      },
    })

    // Zero snapshots may escape before `host:ready` finishes loading every catalog.
    expect(beforeReadySnapshots).toEqual([])

    // Wait past the 250ms debounce for the post-startup snapshot triggered at the end of `start()`.
    await expect
      .poll(() => afterReadySnapshots.length, { timeout: 2_000 })
      .toBeGreaterThanOrEqual(1)

    const endedTokens = jobs.filter((job) => job.action === 'end').map((job) => job.token)
    // Present Bot, task, project, and session must NEVER be dismissed.
    expect(endedTokens).not.toContain(tokBot)
    expect(endedTokens).not.toContain(tokTask)
    expect(endedTokens).not.toContain(tokProj)
    expect(endedTokens).not.toContain(tokSess)

    // Genuinely missing Bot, task, project, and session MUST be dismissed once startup completes.
    expect(endedTokens).toContain(tokGoneBot)
    expect(endedTokens).toContain(tokGoneTask)
    expect(endedTokens).toContain(tokGoneProj)
    expect(endedTokens).toContain(tokGoneSess)

    tracker.stop()
  })
})

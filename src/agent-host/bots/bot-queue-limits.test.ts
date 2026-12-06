// A Bot's line and its limits: at most 20 requests wait, more are turned down with a reason the
// source can show; a request expires after a day in line; the owner moves one to the front; a
// folder without a worktree takes one change at a time; only the latest triggered sessions stay.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { BOT_KEPT_TRIGGERED_SESSIONS, BOT_QUEUE_MAX, type BotRequest } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { BotManager, type BotManagerDeps, type BotSessionBridge } from './manager'
import { BotStorage } from './storage'

function makeSettings(): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    proxy: { mode: 'environment' },
    git: { ...DEFAULT_SETTINGS.git },
    mcp: { kettu: { off: [] } },
    marketplace: { mcp: [], skills: [] },
    startModes: {},
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    bots: { maxConcurrent: 6, allowAgentHandoff: true },
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: 'claude-code',
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

function fakeAgent(): AgentStatus {
  return {
    id: 'claude-code',
    name: 'Claude Code',
    harnessId: 'claude-code',
    harnessName: 'Claude Code',
    isDefault: true,
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: 'claude',
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: false,
      forkAtMessage: false,
      steering: true,
      reports: false,
      context: false,
      liveContext: false,
      account: false,
      mcpHttp: true,
      prompt: null,
    },
  }
}

const APP = '/Users/dev/app'
const SITE = '/Users/dev/site'

describe('BotManager line and limits', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-queue-'))
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function harness(
    options: {
      /** Folders whose sessions get a worktree, as a Git repository does. */
      repos?: string[]
      /** Holds each session's start until released, to start two at once. */
      slowStart?: boolean
      overrides?: Partial<BotManagerDeps>
    } = {},
  ) {
    let seq = 1
    const created: { sessionId: string; projectPath: string; level: string }[] = []
    const deleted: string[] = []
    const notices: { title: string; body: string }[] = []
    const starts: (() => void)[] = []
    const bridge: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
      createWorkSession: vi.fn(async ({ projectPath, level }) => {
        const sessionId = `work-${seq++}`
        if (options.slowStart) await new Promise<void>((resolve) => starts.push(resolve))
        created.push({ sessionId, projectPath, level })
        const repo = options.repos?.includes(projectPath)
        return { sessionId, branch: repo && level !== 'read' ? `kettu/${sessionId}` : null }
      }),
      sendMessage: vi.fn(async () => {}),
      readLatestReply: vi.fn(async () => 'Done'),
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async (sessionId: string) => {
        deleted.push(sessionId)
      }),
      stopSession: vi.fn(async () => {}),
      countBotWorkSessions: () => 0,
      countBotMainSessions: () => 1,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      isSessionInFront: () => false,
      markRead: vi.fn(),
      upsertReceiptJob: vi.fn(),
      addHandoffEntry: vi.fn(() => `handoff-${seq++}`),
      updateHandoffEntry: vi.fn(),
    }
    const make = () => {
      const manager = new BotManager({
        userDataPath: tmpDir,
        platform: 'darwin',
        hostName: () => 'MacBook Pro',
        settings: () => makeSettings(),
        projects: () => [
          { path: APP, name: 'app', missing: false, lastOpenedAt: 1 },
          { path: SITE, name: 'site', missing: false, lastOpenedAt: 1 },
        ],
        agents: () => [fakeAgent()],
        sessions: bridge,
        emit: () => {},
        notify: ({ title, body }) => notices.push({ title, body }),
        reportDebounceMs: 10,
        log: () => {},
        ...options.overrides,
      })
      managers.push(manager)
      return manager
    }
    const h = {
      manager: make(),
      created,
      deleted,
      notices,
      starts,
      async restart() {
        await h.manager.dispose()
        h.manager = make()
        await h.manager.load()
      },
      async setup(maxConcurrent = 3) {
        await h.manager.load()
        const bot = await h.manager.create({
          name: 'Dev',
          handle: 'dev',
          agentId: 'claude-code',
          grants: [
            { kind: 'project', hostId: null, path: APP, level: 'commands' },
            { kind: 'project', hostId: null, path: SITE, level: 'commands' },
          ],
          limits: { maxConcurrent, maxDaily: 200 },
        })
        await h.manager.sendMain({ botId: bot.id, text: 'Start' })
        return bot
      },
      dispatch(
        botId: string,
        title: string,
        more: {
          projectPath?: string
          level?: 'read' | 'write' | 'commands'
          after?: string
          source?: BotRequest['source']
        } = {},
      ): Promise<BotRequest> {
        return h.manager.dispatch({
          botId,
          targetHostId: null,
          projectPath: more.projectPath ?? APP,
          title,
          prompt: title,
          ...(more.level ? { level: more.level } : {}),
          ...(more.after ? { after: more.after } : {}),
          ...(more.source ? { source: more.source } : {}),
        })
      },
      async statusOf(botId: string, requestId: string) {
        return (await h.manager.workOf(botId)).find((r) => r.id === requestId)
      },
      async finish(sessionId: string) {
        await h.manager.onLocalSessionUpdate({ sessionId, status: 'ready', permissionCount: 0 })
      },
    }
    return h
  }

  describe('the line cap', () => {
    it('takes at most 20 requests in line and turns the next down with a reason', async () => {
      const h = harness()
      const bot = await h.setup(1)
      const running = await h.dispatch(bot.id, 'Running', { level: 'read' })
      expect(running.status).toBe('running')
      for (let i = 0; i < BOT_QUEUE_MAX; i++) {
        const queued = await h.dispatch(bot.id, `Queued ${i}`, { level: 'read' })
        expect(queued.status).toBe('queued')
      }
      const refused = h.dispatch(bot.id, 'One too many', { level: 'read' })
      await expect(refused).rejects.toMatchObject({
        code: 'conflict',
        data: { reason: 'queue_full' },
        message: expect.stringContaining('Dev'),
      })
      // Nothing is recorded for work that was not taken.
      const work = await h.manager.workOf(bot.id)
      expect(work).toHaveLength(BOT_QUEUE_MAX + 1)
      expect(work.some((r) => r.title === 'One too many')).toBe(false)
    })

    it('still starts work that needs no place in line while the line is full', async () => {
      const h = harness()
      const bot = await h.setup(2)
      const first = await h.dispatch(bot.id, 'First', { level: 'read' })
      await h.dispatch(bot.id, 'Second', { level: 'read' })
      for (let i = 0; i < BOT_QUEUE_MAX; i++) await h.dispatch(bot.id, `Q${i}`, { level: 'read' })
      await expect(h.dispatch(bot.id, 'Refused', { level: 'read' })).rejects.toMatchObject({
        data: { reason: 'queue_full' },
      })
      // A slot opening lets the first in line start, which makes room for one more.
      await h.finish(first.sessionId!)
      await vi.waitFor(async () => {
        const queued = (await h.manager.workOf(bot.id)).filter((r) => r.status === 'queued')
        expect(queued).toHaveLength(BOT_QUEUE_MAX - 1)
      })
      expect((await h.dispatch(bot.id, 'Taken', { level: 'read' })).status).toBe('queued')
    })

    it('turns a hand-off down once the receiving Bot has a full line', async () => {
      const h = harness()
      const bot = await h.setup(1)
      await h.dispatch(bot.id, 'Running', { level: 'read' })
      for (let i = 0; i < BOT_QUEUE_MAX; i++) await h.dispatch(bot.id, `Q${i}`, { level: 'read' })
      await expect(
        h.manager.handoff({ botId: bot.id, sessionId: 'user-session', text: 'Review this' }),
      ).rejects.toMatchObject({ data: { reason: 'queue_full' } })
    })
  })

  describe('a day in line', () => {
    it('expires work that waited a day without its turn and says so once', async () => {
      const h = harness({ overrides: { queueExpireMs: 60 } })
      const bot = await h.setup(1)
      await h.dispatch(bot.id, 'Running', { level: 'read' })
      const waiting = await h.dispatch(bot.id, 'Waiting', { level: 'read' })
      const after = await h.dispatch(bot.id, 'After it', { level: 'read', after: waiting.id })
      expect(waiting.status).toBe('queued')
      expect(waiting.queuedSince).toBeTypeOf('number')

      await vi.waitFor(async () => {
        expect((await h.statusOf(bot.id, waiting.id))?.status).toBe('expired')
      })
      const expired = (await h.statusOf(bot.id, waiting.id))!
      expect(expired.error).toContain('24 hours')
      expect(expired.sessionId).toBeNull()
      expect(h.notices).toContainEqual({
        title: 'Dev’s work expired',
        body: expect.stringContaining('“Waiting”'),
      })
      // Work that waited for it was not done either.
      await vi.waitFor(async () => {
        expect((await h.statusOf(bot.id, after.id))?.status).not.toBe('queued')
      })
      expect(['expired', 'failed']).toContain((await h.statusOf(bot.id, after.id))?.status)
      expect(h.created).toHaveLength(1)
    })

    it('counts the day from when work joined the line, kept across a restart', async () => {
      const h = harness()
      const bot = await h.setup(1)
      await h.dispatch(bot.id, 'Running', { level: 'read' })
      const waiting = await h.dispatch(bot.id, 'Waiting', { level: 'read' })
      expect(waiting.queuedSince).toBeTypeOf('number')
      const stored = await new BotStorage(tmpDir, () => {}).loadRequests()
      expect(stored.find((r) => r.id === waiting.id)?.queuedSince).toBe(waiting.queuedSince)
    })

    it('expires work stored in line before the day was kept, once a day passed since', async () => {
      const h = harness()
      const bot = await h.setup(1)
      const storage = new BotStorage(tmpDir, () => {})
      const old = Date.now() - 25 * 60 * 60_000
      const base = (await h.dispatch(bot.id, 'Template', { level: 'read' }))!
      await h.manager.dispose()
      const legacy: BotRequest = {
        ...base,
        id: 'req_legacy',
        title: 'Old queued',
        status: 'queued',
        sessionId: null,
        startedAt: null,
        createdAt: old,
        updatedAt: old,
      }
      delete legacy.queuedSince
      await storage.saveRequests([{ ...base, status: 'delivered', endedAt: old }, legacy])
      await h.restart()
      await vi.waitFor(async () => {
        expect((await h.statusOf(bot.id, 'req_legacy'))?.status).toBe('expired')
      })
    })
  })

  describe('moving to the front', () => {
    it('lets the owner move queued work to the front, which then starts first', async () => {
      const h = harness()
      const bot = await h.setup(1)
      const running = await h.dispatch(bot.id, 'Running', { level: 'read' })
      const a = await h.dispatch(bot.id, 'A', { level: 'read' })
      await h.dispatch(bot.id, 'B', { level: 'read' })
      const c = await h.dispatch(bot.id, 'C', { level: 'read' })

      const moved = await h.manager.moveToFront(c.id)
      expect(moved.queueAt).toBeLessThan(a.createdAt)
      const stored = await new BotStorage(tmpDir, () => {}).loadRequests()
      expect(stored.find((r) => r.id === c.id)?.queueAt).toBe(moved.queueAt)

      await h.finish(running.sessionId!)
      await vi.waitFor(async () => {
        expect((await h.statusOf(bot.id, c.id))?.status).toBe('running')
      })
      expect((await h.statusOf(bot.id, a.id))?.status).toBe('queued')
    })

    it('refuses to move work that is not waiting in line', async () => {
      const h = harness()
      const bot = await h.setup(1)
      const running = await h.dispatch(bot.id, 'Running', { level: 'read' })
      await expect(h.manager.moveToFront(running.id)).rejects.toMatchObject({ code: 'conflict' })
      await expect(h.manager.moveToFront('req_missing')).rejects.toMatchObject({
        code: 'not_found',
      })
    })

    it('lets the owner cancel queued work, which never starts', async () => {
      const h = harness()
      const bot = await h.setup(1)
      const running = await h.dispatch(bot.id, 'Running', { level: 'read' })
      const queued = await h.dispatch(bot.id, 'Queued', { level: 'read' })
      expect((await h.manager.cancelRequest(queued.id)).status).toBe('cancelled')
      await h.finish(running.sessionId!)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(h.created).toHaveLength(1)
    })

    it('leaves work cancelled in line out of the daily limit and today count', async () => {
      const h = harness()
      const bot = await h.setup(1)
      await h.manager.update(bot.id, { limits: { maxDaily: 2 } })
      const routineSource = { kind: 'routine' as const, routineId: 'r-1' }
      const running = await h.dispatch(bot.id, 'Running', { level: 'read', source: routineSource })
      const queued = await h.dispatch(bot.id, 'Queued', { level: 'read', source: routineSource })
      expect((await h.manager.get(bot.id)).todayCount).toBe(2)
      // 无人值守来源触及可选每日上限时拦截，用户当面主对话派活永不拦截。
      await expect(
        h.dispatch(bot.id, 'Over', { level: 'read', source: routineSource }),
      ).rejects.toMatchObject({
        code: 'conflict',
      })
      const ownerDirect = await h.dispatch(bot.id, 'Owner direct', { level: 'read' })
      expect(ownerDirect.status).toBe('queued')
      await h.manager.cancelRequest(ownerDirect.id)

      await h.manager.cancelRequest(queued.id)
      expect((await h.manager.get(bot.id)).todayCount).toBe(1)
      // Work that ran and was cancelled still counts.
      await h.manager.cancelRequest(running.id)
      expect((await h.manager.get(bot.id)).todayCount).toBe(1)
      expect(
        (await h.dispatch(bot.id, 'Now taken', { level: 'read', source: routineSource })).status,
      ).toBe('running')
      expect((await h.manager.get(bot.id)).todayCount).toBe(2)
    })

    it('defaults all Bot limits to unlimited and drains queued work when concurrency cap is cleared', async () => {
      const h = harness()
      await h.manager.load()
      const unlimitedBot = await h.manager.create({
        name: 'Free',
        handle: 'free',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: APP, level: 'commands' }],
      })
      expect(unlimitedBot.limits).toEqual({
        maxConcurrent: null,
        maxDaily: null,
        timeLimitMinutes: null,
        maxUnattendedRounds: null,
      })

      // 显式设并发 1 时后续任务排队；将 maxConcurrent 清空为 null 后立即放行排队任务。
      await h.manager.update(unlimitedBot.id, { limits: { maxConcurrent: 1 } })
      const first = await h.dispatch(unlimitedBot.id, 'First', { level: 'read' })
      const second = await h.dispatch(unlimitedBot.id, 'Second', { level: 'read' })
      expect(first.status).toBe('running')
      expect(second.status).toBe('queued')

      await h.manager.update(unlimitedBot.id, { limits: { maxConcurrent: null } })
      await vi.waitFor(async () => {
        expect((await h.statusOf(unlimitedBot.id, second.id))?.status).toBe('running')
      })
    })
  })

  describe('one change at a time in a folder without a worktree', () => {
    it('queues a second change behind the one under way, and starts it once that ends', async () => {
      const h = harness()
      const bot = await h.setup(3)
      const first = await h.dispatch(bot.id, 'Change one')
      expect(first.status).toBe('running')
      expect(first.inPlace).toBe(true)

      const second = await h.dispatch(bot.id, 'Change two')
      expect(second.status).toBe('queued')
      expect(second).toMatchObject({ waitsFor: first.id, waitsForWriter: true })
      // Reading the folder needs no wait.
      expect((await h.dispatch(bot.id, 'Read it', { level: 'read' })).status).toBe('running')
      // Another folder is not held.
      expect((await h.dispatch(bot.id, 'Site change', { projectPath: SITE })).status).toBe(
        'running',
      )

      // The change under way ending, even without being done, lets the next one start.
      await h.manager.cancelRequest(first.id)
      await vi.waitFor(async () => {
        expect((await h.statusOf(bot.id, second.id))?.status).toBe('running')
      })
      const started = (await h.statusOf(bot.id, second.id))!
      expect(started.waitsFor).toBeUndefined()
      expect(started.waitsForWriter).toBeUndefined()
    })

    it('runs changes side by side where each gets a worktree', async () => {
      const h = harness({ repos: [APP] })
      const bot = await h.setup(3)
      const first = await h.dispatch(bot.id, 'Change one')
      const second = await h.dispatch(bot.id, 'Change two')
      expect(first.status).toBe('running')
      expect(first.inPlace).toBeUndefined()
      expect(second.status).toBe('running')
    })

    it('holds a change started while another one starts, until that one has a worktree', async () => {
      const h = harness({ repos: [APP], slowStart: true })
      const bot = await h.setup(3)
      const first = h.dispatch(bot.id, 'Change one')
      await vi.waitFor(() => expect(h.starts).toHaveLength(1))
      const second = await h.dispatch(bot.id, 'Change two')
      expect(second.status).toBe('queued')
      expect(second.waitsForWriter).toBe(true)

      h.starts.shift()!()
      expect((await first).status).toBe('running')
      await vi.waitFor(() => expect(h.starts).toHaveLength(1))
      h.starts.shift()!()
      await vi.waitFor(async () => {
        expect((await h.statusOf(bot.id, second.id))?.status).toBe('running')
      })
    })

    it('keeps the change under way and the wait in the stored ledger', async () => {
      const h = harness()
      const bot = await h.setup(3)
      const first = await h.dispatch(bot.id, 'Change one')
      const second = await h.dispatch(bot.id, 'Change two')
      await h.restart()
      const stored = await new BotStorage(tmpDir, () => {}).loadRequests()
      expect(stored.find((r) => r.id === first.id)?.inPlace).toBe(true)
      expect(stored.find((r) => r.id === second.id)).toMatchObject({
        status: 'queued',
        waitsFor: first.id,
        waitsForWriter: true,
      })
      // Still held after the restart, then started once the first is done.
      expect((await h.statusOf(bot.id, second.id))?.status).toBe('queued')
      await h.finish(first.sessionId!)
      await vi.waitFor(async () => {
        expect((await h.statusOf(bot.id, second.id))?.status).toBe('running')
      })
    })
  })

  describe('kept sessions of triggered work', () => {
    it('removes the sessions of triggered work beyond the latest 100, keeping their rows', async () => {
      const h = harness()
      const bot = await h.setup(3)
      const template = await h.dispatch(bot.id, 'Template', { level: 'read' })
      await h.manager.dispose()
      const now = Date.now()
      const triggered = (i: number, more: Partial<BotRequest> = {}): BotRequest => ({
        ...template,
        id: `req_hook_${i}`,
        title: `Hook ${i}`,
        source: { kind: 'webhook', webhookId: 'hook' },
        status: 'delivered',
        sessionId: `hook-session-${i}`,
        createdAt: now - (200 - i) * 1000,
        updatedAt: now - (200 - i) * 1000,
        endedAt: now - (200 - i) * 1000,
        ...more,
      })
      const seeded: BotRequest[] = [
        // The oldest: one with a worktree still holding its change, one from the user in person.
        triggered(0, { worktree: true, branch: 'kettu/hook-0' }),
        { ...triggered(1), id: 'req_owner', source: { kind: 'main' }, sessionId: 'owner-session' },
        ...Array.from({ length: BOT_KEPT_TRIGGERED_SESSIONS }, (_, i) => triggered(i + 2)),
        triggered(150, { status: 'running', endedAt: null, sessionId: 'hook-live' }),
      ]
      await new BotStorage(tmpDir, () => {}).saveRequests(seeded)
      await h.restart()

      await h.finish('hook-live')
      await vi.waitFor(() => expect(h.deleted).toEqual(['hook-session-2']))
      const work = await h.manager.workOf(bot.id)
      expect(work.find((r) => r.id === 'req_hook_2')).toMatchObject({ sessionId: null })
      expect(work.find((r) => r.id === 'req_hook_0')?.sessionId).toBe('hook-session-0')
      expect(work.find((r) => r.id === 'req_owner')?.sessionId).toBe('owner-session')
    })
  })

  describe('legacy limits migration', () => {
    it('migrates pre-v2 bot.json hard caps to unlimited once and preserves explicit user caps afterwards', async () => {
      const h = harness()
      const bot = await h.setup(3)
      await h.manager.dispose()

      // 模拟旧版强制设限时期写入的 bot.json（不含 limitsVersion，且含 60 / 3 / 30 硬限额）。
      const file = path.join(tmpDir, 'bots', bot.id, 'bot.json')
      const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
      delete raw.limitsVersion
      raw.limits = { maxConcurrent: 3, maxDaily: 60, timeLimitMinutes: 30, maxUnattendedRounds: 10 }
      await writeFile(file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')

      await h.restart()
      const migrated = await h.manager.get(bot.id)
      expect(migrated.limits).toEqual({
        maxConcurrent: null,
        maxDaily: null,
        timeLimitMinutes: null,
        maxUnattendedRounds: null,
      })

      // 磁盘已回写 limitsVersion: 2，后续用户主动开启防跑飞限额重启后应保持不变。
      const persisted = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
      expect(persisted.limitsVersion).toBe(2)

      await h.manager.update(bot.id, { limits: { maxDaily: 25, maxConcurrent: 2 } })
      await h.restart()
      const reloaded = await h.manager.get(bot.id)
      expect(reloaded.limits).toEqual({
        maxConcurrent: 2,
        maxDaily: 25,
        timeLimitMinutes: null,
        maxUnattendedRounds: null,
      })
    })
  })
})

// Bot work that waits for earlier work of the same Bot: it takes no slot while it waits, starts
// once that work is done, fails when that work is not, and keeps its wait in the stored ledger.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { BotRequest } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { BotReceiptJob } from '@shared/thread'
import { BotManager, type BotSessionBridge } from './manager'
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

describe('BotManager work that waits for earlier work', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-waits-'))
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function harness() {
    let seq = 1
    const created: string[] = []
    const receipts: BotReceiptJob[] = []
    const bridge: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
      // The project is a Git repository, so each change gets a worktree and runs beside others.
      createWorkSession: vi.fn(async ({ level }) => {
        const sessionId = `work-${seq++}`
        created.push(sessionId)
        return { sessionId, branch: level === 'read' ? null : `kettu/${sessionId}` }
      }),
      sendMessage: vi.fn(async () => {}),
      readLatestReply: vi.fn(async () => 'Done'),
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      stopSession: vi.fn(async () => {}),
      countBotWorkSessions: () => 0,
      countBotMainSessions: () => 1,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      isSessionInFront: () => false,
      markRead: vi.fn(),
      upsertReceiptJob: vi.fn((_sessionId: string, _botId: string, job: BotReceiptJob) => {
        receipts.push(job)
      }),
      addHandoffEntry: vi.fn(() => `handoff-${seq++}`),
      updateHandoffEntry: vi.fn(),
    }
    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent()],
      sessions: bridge,
      emit: () => {},
      reportDebounceMs: 10,
      log: () => {},
    })
    managers.push(manager)

    async function setup(maxConcurrent = 3) {
      await manager.load()
      const bot = await manager.create({
        name: 'Dev',
        handle: 'dev',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
        limits: { maxConcurrent },
      })
      await manager.sendMain({ botId: bot.id, text: 'Start' })
      return bot
    }

    function dispatch(botId: string, title: string, after?: string): Promise<BotRequest> {
      return manager.dispatch({
        botId,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title,
        prompt: title,
        ...(after ? { after } : {}),
      })
    }

    async function statusOf(botId: string, requestId: string) {
      return (await manager.workOf(botId)).find((r) => r.id === requestId)
    }

    async function finish(sessionId: string): Promise<void> {
      await manager.onLocalSessionUpdate({ sessionId, status: 'ready', permissionCount: 0 })
    }

    return { manager, created, receipts, setup, dispatch, statusOf, finish }
  }

  it('waits without a slot and starts once the work it waits for is done', async () => {
    const h = harness()
    const bot = await h.setup()
    const fix = await h.dispatch(bot.id, 'Fix login retry')
    const review = await h.dispatch(bot.id, 'Review the fix', fix.id)
    expect(review.status).toBe('queued')
    expect(review.waitsFor).toBe(fix.id)
    expect(h.created).toEqual([fix.sessionId])
    expect(h.receipts.at(-1)).toMatchObject({ requestId: review.id, waitsFor: fix.id })

    // A slot is free, but other work still starts beside it while it waits.
    const notes = await h.dispatch(bot.id, 'Write notes')
    expect(notes.status).toBe('running')
    expect((await h.statusOf(bot.id, review.id))?.status).toBe('queued')

    await h.finish(fix.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, review.id))?.status).toBe('running')
    })
    const started = (await h.statusOf(bot.id, review.id))!
    expect(started.waitsFor).toBeUndefined()
    expect(h.created).toHaveLength(3)
    await vi.waitFor(() => {
      const latest = h.receipts.filter((job) => job.requestId === review.id).at(-1)
      expect(latest).toMatchObject({ status: 'running' })
      expect(latest?.waitsFor).toBeUndefined()
    })
  })

  it('waits for a slot like other queued work once its wait is over', async () => {
    const h = harness()
    const bot = await h.setup(1)
    const fix = await h.dispatch(bot.id, 'Fix login retry')
    const review = await h.dispatch(bot.id, 'Review the fix', fix.id)
    const other = await h.dispatch(bot.id, 'Write notes')
    expect(other.status).toBe('queued')
    expect(other.waitsFor).toBeUndefined()

    await h.finish(fix.sessionId!)
    // The review came in first, so it takes the slot the fix gave up.
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, review.id))?.status).toBe('running')
    })
    expect((await h.statusOf(bot.id, other.id))?.status).toBe('queued')
  })

  it('fails when the work it waits for is not done, without starting a session', async () => {
    const h = harness()
    const bot = await h.setup()
    const fix = await h.dispatch(bot.id, 'Fix login retry')
    const review = await h.dispatch(bot.id, 'Review the fix', fix.id)
    const second = await h.dispatch(bot.id, 'Second review', review.id)
    expect(second.waitsFor).toBe(review.id)

    await h.manager.cancelRequest(fix.id)
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, second.id))?.status).toBe('failed')
    })
    const failed = (await h.statusOf(bot.id, review.id))!
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('Fix login retry')
    expect(failed.sessionId).toBeNull()
    expect(failed.waitsFor).toBeUndefined()
    expect(h.created).toEqual([fix.sessionId])
  })

  it('waits for the attempt that redid the work it names', async () => {
    const h = harness()
    const bot = await h.setup()
    const fix = await h.dispatch(bot.id, 'Fix login retry')
    await h.manager.cancelRequest(fix.id)
    const redo = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix login retry',
      prompt: 'Fix login retry',
      retryOf: fix.id,
    })
    // The first attempt was not done, but its task's latest attempt still runs.
    const review = await h.dispatch(bot.id, 'Review the fix', fix.id)
    expect(review.status).toBe('queued')
    expect(review.waitsFor).toBe(redo.id)

    await h.finish(redo.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, review.id))?.status).toBe('running')
    })
  })

  it('refuses to wait for unknown work or work that was not done, and skips done work', async () => {
    const h = harness()
    const bot = await h.setup()
    await expect(h.dispatch(bot.id, 'Review', 'req_unknown')).rejects.toMatchObject({
      code: 'invalid_params',
    })

    const stopped = await h.dispatch(bot.id, 'Fix login retry')
    await h.manager.cancelRequest(stopped.id)
    await expect(h.dispatch(bot.id, 'Review', stopped.id)).rejects.toMatchObject({
      code: 'conflict',
    })

    const done = await h.dispatch(bot.id, 'Fix logout')
    await h.finish(done.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.statusOf(bot.id, done.id))?.status).toBe('delivered')
    })
    const review = await h.dispatch(bot.id, 'Review the logout fix', done.id)
    expect(review.status).toBe('running')
    expect(review.waitsFor).toBeUndefined()
  })

  it('does not start work that still waits when it is retried by hand', async () => {
    const h = harness()
    const bot = await h.setup()
    const fix = await h.dispatch(bot.id, 'Fix login retry')
    const review = await h.dispatch(bot.id, 'Review the fix', fix.id)
    const again = await h.manager.retryPending(review.id)
    expect(again.status).toBe('queued')
    expect(again.waitsFor).toBe(fix.id)
    expect(h.created).toEqual([fix.sessionId])
  })

  it('keeps the work it waits for in the stored ledger', async () => {
    const h = harness()
    const bot = await h.setup()
    const fix = await h.dispatch(bot.id, 'Fix login retry')
    const review = await h.dispatch(bot.id, 'Review the fix', fix.id)
    const stored = await new BotStorage(tmpDir, () => {}).loadRequests()
    expect(stored.find((r) => r.id === review.id)).toMatchObject({
      status: 'queued',
      waitsFor: fix.id,
    })
    expect(stored.find((r) => r.id === fix.id)?.waitsFor).toBeUndefined()
  })
})

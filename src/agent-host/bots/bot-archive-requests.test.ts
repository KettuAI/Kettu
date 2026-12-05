// Dismissing and restoring Bot work requests from the Tasks panel without deleting work history.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { BotDelivery } from '@shared/bot-delivery'
import type { BotRequest } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { createValidators } from '../validate'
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

function makeRequest(botId: string, overrides: Partial<BotRequest> = {}): BotRequest {
  return {
    id: 'req-1',
    botId,
    title: 'Sync downloads',
    prompt: 'Sync downloads',
    source: { kind: 'main' },
    targetHostId: null,
    targetHostName: 'Studio Mac',
    targetPlatform: 'darwin',
    projectPath: '/tmp/app',
    projectName: 'app',
    agentId: 'claude-code',
    model: null,
    scope: { level: 'commands', web: true },
    worktree: false,
    branch: null,
    sessionId: 'work-1',
    status: 'failed',
    summary: null,
    error: "You've hit your usage limit.",
    dedupKey: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    startedAt: 1_100,
    endedAt: 2_000,
    archivedAt: null,
    ...overrides,
  }
}

describe('BotManager archiveRequests & unarchiveRequests', () => {
  let root: string
  let clock: number
  let archiveSession: ReturnType<typeof vi.fn<(sessionId: string) => Promise<void>>>
  const managers: BotManager[] = []

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'kettu-bot-archive-req-'))
    clock = 1_700_000_000_000
    archiveSession = vi.fn<(sessionId: string) => Promise<void>>(async () => {})
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(root, { recursive: true, force: true })
  })

  function makeManager(): BotManager {
    const sessions: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: 'main-1' })),
      createWorkSession: vi.fn(async () => ({ sessionId: 'work-new', branch: null })),
      sendMessage: vi.fn(async () => {}),
      readLatestReply: vi.fn(async () => 'Done'),
      archiveSession,
      deleteSession: vi.fn(async () => {}),
      stopSession: vi.fn(async () => {}),
      countBotWorkSessions: () => 0,
      countBotMainSessions: () => 1,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      isSessionInFront: () => false,
      markRead: vi.fn(),
      upsertReceiptJob: vi.fn(),
      addHandoffEntry: vi.fn(() => 'handoff-1'),
      updateHandoffEntry: vi.fn(),
    }
    const deps: BotManagerDeps = {
      userDataPath: root,
      platform: 'darwin',
      hostName: () => 'Studio Mac',
      settings: () => makeSettings(),
      projects: () => [{ path: '/tmp/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent()],
      sessions,
      emit: () => {},
      notify: () => {},
      reportDebounceMs: 10,
      log: () => {},
      now: () => clock,
    }
    const manager = new BotManager(deps)
    managers.push(manager)
    return manager
  }

  it('archives finished and approval-timed-out requests, skips active and awaiting-delivery ones, and restores them on undo', async () => {
    const first = makeManager()
    const bot = await first.create({ name: 'Dev', handle: 'dev', agentId: 'claude-code' })
    const awaitingDelivery: BotDelivery = {
      summary: 'Ready',
      checks: [],
      checksMs: null,
      rule: null,
      steps: [],
      base: 'dev',
      added: 4,
      removed: 1,
      files: 1,
      reportedAt: clock,
    }
    const storage = new BotStorage(root, () => {})
    await storage.saveRequests([
      makeRequest(bot.id, { id: 'req-failed', status: 'failed' }),
      makeRequest(bot.id, { id: 'req-timeout', status: 'approval_timeout', endedAt: null }),
      makeRequest(bot.id, { id: 'req-done', status: 'delivered', error: null }),
      makeRequest(bot.id, {
        id: 'req-delivery-wait',
        status: 'delivered',
        error: null,
        delivery: awaitingDelivery,
      }),
      makeRequest(bot.id, { id: 'req-running', status: 'running', endedAt: null, error: null }),
    ])
    await first.dispose()
    const manager = makeManager()

    const archived = await manager.archiveRequests([
      'req-failed',
      'req-timeout',
      'req-done',
      'req-delivery-wait',
      'req-running',
      'req-failed',
      'req-missing',
    ])
    expect(archived.requests.map((r) => r.id)).toEqual(['req-failed', 'req-timeout', 'req-done'])
    expect(archived.requests.every((r) => r.archivedAt === clock)).toBe(true)
    // Underlying read-only work sessions remain intact for work record inspection and lossless undo.
    expect(archiveSession).not.toHaveBeenCalled()

    const listAfterArchive = await manager.list()
    const byId = new Map(listAfterArchive.requests.map((r) => [r.id, r]))
    expect(byId.get('req-failed')?.archivedAt).toBe(clock)
    expect(byId.get('req-timeout')?.archivedAt).toBe(clock)
    expect(byId.get('req-done')?.archivedAt).toBe(clock)
    expect(byId.get('req-delivery-wait')?.archivedAt).toBeNull()
    expect(byId.get('req-running')?.archivedAt).toBeNull()

    clock += 5_000
    const restored = await manager.unarchiveRequests(['req-failed', 'req-timeout', 'req-running'])
    expect(restored.requests.map((r) => r.id)).toEqual(['req-failed', 'req-timeout'])
    expect(restored.requests.every((r) => r.archivedAt === null)).toBe(true)

    const listAfterUndo = await manager.list()
    const afterUndoById = new Map(listAfterUndo.requests.map((r) => [r.id, r]))
    expect(afterUndoById.get('req-failed')?.archivedAt).toBeNull()
    expect(afterUndoById.get('req-timeout')?.archivedAt).toBeNull()
    expect(afterUndoById.get('req-done')?.archivedAt).toBe(clock - 5_000)
  })

  it('validates bots.archiveRequests and bots.unarchiveRequests params', () => {
    const validators = createValidators('darwin')
    expect(validators['bots.archiveRequests']({ requestIds: [' req-1 ', 'req-2'] })).toEqual({
      requestIds: ['req-1', 'req-2'],
    })
    expect(validators['bots.unarchiveRequests']({ requestIds: ['req-1'] })).toEqual({
      requestIds: ['req-1'],
    })
    expect(validators['bots.cleanupRequests']({ requestIds: [' req-1 ', 'req-2'] })).toEqual({
      requestIds: ['req-1', 'req-2'],
    })
    expect(() => validators['bots.archiveRequests']({ requestIds: [''] })).toThrow()
    expect(() => validators['bots.unarchiveRequests']({ requestIds: 'bad' })).toThrow()
    expect(() => validators['bots.cleanupRequests']({ requestIds: [''] })).toThrow()
    expect(() => validators['bots.cleanupRequests']({ requestIds: 'bad' })).toThrow()
  })

  it('一站式清理活动/失败/待交付任务：停会话、删未交付工作树、归档并释放并发槽位，但保护已合并成果', async () => {
    const stopSession = vi.fn(async () => {})
    const removeBotWorktree = vi.fn<
      (sessionId: string, why: 'merged' | 'discarded') => Promise<'removed' | 'kept' | 'gone'>
    >(async () => 'removed')
    const remoteCalls: unknown[] = []
    const createWorkSession = vi.fn(async () => ({
      sessionId: 'work-queued-started',
      branch: null,
    }))

    function makeFullManager(): BotManager {
      const sessions: BotSessionBridge = {
        createMainSession: vi.fn(async () => ({ sessionId: 'main-1' })),
        createWorkSession,
        sendMessage: vi.fn(async () => {}),
        readLatestReply: vi.fn(async () => 'Done'),
        archiveSession,
        deleteSession: vi.fn(async () => {}),
        stopSession,
        removeBotWorktree,
        countBotWorkSessions: () => 0,
        countBotMainSessions: () => 1,
        isBotMainNonEmpty: () => true,
        isSessionRunning: () => false,
        isSessionInFront: () => false,
        markRead: vi.fn(),
        upsertReceiptJob: vi.fn(),
        addHandoffEntry: vi.fn(() => 'handoff-1'),
        updateHandoffEntry: vi.fn(),
      }
      const deps: BotManagerDeps = {
        userDataPath: root,
        platform: 'darwin',
        hostName: () => 'Studio Mac',
        settings: () => makeSettings(),
        projects: () => [{ path: '/tmp/app', name: 'app', missing: false, lastOpenedAt: 1 }],
        agents: () => [fakeAgent()],
        sessions,
        remote: async (call) => {
          remoteCalls.push(call)
          if (call.kind === 'work_delivery') return { ok: true, data: { result: 'removed' } }
          return { ok: true, data: null }
        },
        emit: () => {},
        notify: () => {},
        reportDebounceMs: 10,
        log: () => {},
        now: () => clock,
      }
      const manager = new BotManager(deps)
      managers.push(manager)
      return manager
    }

    const setup = makeFullManager()
    const bot = await setup.create({
      name: 'Dev',
      handle: 'dev-clean',
      agentId: 'claude-code',
      limits: { maxConcurrent: 1 },
    })

    const awaitingDelivery: BotDelivery = {
      summary: 'Ready',
      checks: [],
      checksMs: null,
      rule: null,
      steps: [],
      base: 'dev',
      added: 4,
      removed: 1,
      files: 1,
      reportedAt: clock,
    }
    const mergedDelivery: BotDelivery = {
      ...awaitingDelivery,
      rule: 'Merge into dev',
      steps: [
        { kind: 'pr', state: 'done', pr: 99 },
        { kind: 'merge', state: 'done' },
      ],
    }

    const storage = new BotStorage(root, () => {})
    await storage.saveRequests([
      makeRequest(bot.id, {
        id: 'req-run-wt',
        status: 'running',
        worktree: true,
        branch: 'bot/run-wt',
        sessionId: 'work-run-wt',
        endedAt: null,
        error: null,
      }),
      makeRequest(bot.id, {
        id: 'req-queued-next',
        status: 'queued',
        sessionId: null,
        createdAt: clock - 5_000,
        updatedAt: clock - 5_000,
        startedAt: null,
        endedAt: null,
        error: null,
      }),
      makeRequest(bot.id, {
        id: 'req-fail-wt',
        status: 'failed',
        worktree: true,
        branch: 'bot/fail-wt',
        sessionId: 'work-fail-wt',
      }),
      makeRequest(bot.id, {
        id: 'req-choose',
        status: 'delivered',
        worktree: true,
        branch: 'bot/choose-wt',
        sessionId: 'work-choose',
        error: null,
        delivery: awaitingDelivery,
      }),
      makeRequest(bot.id, {
        id: 'req-merged',
        status: 'delivered',
        worktree: true,
        branch: 'bot/merged-wt',
        sessionId: 'work-merged',
        error: null,
        delivery: mergedDelivery,
      }),
      makeRequest(bot.id, {
        id: 'req-remote',
        status: 'running',
        targetHostId: 'remote-1',
        targetHostName: 'Linux Box',
        worktree: true,
        branch: 'bot/remote-wt',
        sessionId: 'work-remote',
        endedAt: null,
        error: null,
      }),
    ])
    await setup.dispose()

    const manager = makeFullManager()
    const res = await manager.cleanupRequests([
      'req-run-wt',
      'req-fail-wt',
      'req-choose',
      'req-merged',
      'req-remote',
    ])

    const byId = new Map(res.requests.map((r) => [r.id, r]))
    // 1. 活动任务：停止会话 + 强制 discarded 删工作树 + 归档会话 + 置 cancelled & archivedAt
    expect(byId.get('req-run-wt')?.status).toBe('cancelled')
    expect(byId.get('req-run-wt')?.archivedAt).toBe(clock)
    expect(stopSession).toHaveBeenCalledWith('work-run-wt')
    expect(removeBotWorktree).toHaveBeenCalledWith('work-run-wt', 'discarded')
    expect(archiveSession).toHaveBeenCalledWith('work-run-wt')

    // 2. 失败残留工作树任务：保留 failed 状态，但强制 discarded 删工作树并归档会话
    expect(byId.get('req-fail-wt')?.status).toBe('failed')
    expect(byId.get('req-fail-wt')?.archivedAt).toBe(clock)
    expect(removeBotWorktree).toHaveBeenCalledWith('work-fail-wt', 'discarded')
    expect(archiveSession).toHaveBeenCalledWith('work-fail-wt')

    // 3. 待交付决策任务：强制 discarded 删工作树、同步交付选择为 discard 并写 cleanedAt
    expect(byId.get('req-choose')?.delivery?.choice).toBe('discard')
    expect(byId.get('req-choose')?.delivery?.cleanedAt).toBe(clock)
    expect(removeBotWorktree).toHaveBeenCalledWith('work-choose', 'discarded')
    expect(archiveSession).toHaveBeenCalledWith('work-choose')

    // 4. 已合并任务：仅归档移出，绝不误删工作树、不改 status、不归档会话
    expect(byId.get('req-merged')?.status).toBe('delivered')
    expect(byId.get('req-merged')?.archivedAt).toBe(clock)
    expect(removeBotWorktree).not.toHaveBeenCalledWith('work-merged', expect.anything())
    expect(archiveSession).not.toHaveBeenCalledWith('work-merged')

    // 5. 远端任务：远端 stop_session + work_delivery(clean/discarded) + archive_session
    expect(byId.get('req-remote')?.status).toBe('cancelled')
    expect(byId.get('req-remote')?.archivedAt).toBe(clock)
    expect(remoteCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'stop_session',
          hostId: 'remote-1',
          sessionId: 'work-remote',
        }),
        expect.objectContaining({
          kind: 'work_delivery',
          hostId: 'remote-1',
          sessionId: 'work-remote',
          op: 'clean',
          why: 'discarded',
        }),
        expect.objectContaining({
          kind: 'archive_session',
          hostId: 'remote-1',
          sessionId: 'work-remote',
        }),
      ]),
    )

    // 6. 释放并发槽位后，队列中的下一条任务应自动拉起执行
    await vi.waitFor(() => {
      expect(createWorkSession).toHaveBeenCalled()
    })
  })
})

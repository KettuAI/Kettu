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
    expect(() => validators['bots.archiveRequests']({ requestIds: [''] })).toThrow()
    expect(() => validators['bots.unarchiveRequests']({ requestIds: 'bad' })).toThrow()
  })
})

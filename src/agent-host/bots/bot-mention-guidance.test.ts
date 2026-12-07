// BotManager.mentionTargetsForSession 单元测试：验证真实 Bot 匹配、私密隔离、暂停态与去重保序。

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { BotManager, type BotSessionBridge } from './manager'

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

function makeBridge(): BotSessionBridge {
  return {
    createMainSession: vi.fn(async () => ({ sessionId: 'main-1' })),
    createWorkSession: vi.fn(async () => ({ sessionId: 'work-1', branch: null })),
    sendMessage: vi.fn(async () => {}),
    deliverReport: vi.fn(async () => {}),
    readLatestReply: vi.fn(async () => null),
    workState: () => null,
    starterRank: () => null,
    archiveSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    stopSession: vi.fn(async () => {}),
    countBotWorkSessions: () => 0,
    countBotMainSessions: () => 0,
    isBotMainNonEmpty: () => false,
    isSessionRunning: () => false,
    isSessionInFront: () => false,
    markRead: vi.fn(),
    upsertReceiptJob: vi.fn(),
    addHandoffEntry: vi.fn(() => 'handoff-1'),
    updateHandoffEntry: vi.fn(),
  }
}

describe('BotManager.mentionTargetsForSession', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-mention-targets-'))
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('resolves visible Bots in order, preserves paused flag, skips unknown and private Bots', async () => {
    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeSettings(),
      projects: () => [],
      agents: () => [fakeAgent()],
      sessions: makeBridge(),
      emit: () => {},
      log: () => {},
    })
    managers.push(manager)

    const auditor = await manager.create({
      name: '审查专家',
      handle: 'auditor',
      agentId: 'claude-code',
      grants: [],
    })
    const ops = await manager.create({
      name: '运维值守',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [],
    })
    const life = await manager.create({
      name: '生活私密助手',
      handle: 'life',
      agentId: 'claude-code',
      grants: [],
    })
    await manager.setPaused(ops.id, true)
    await manager.update(life.id, { collab: { private: true, exceptions: [] } })

    expect(await manager.mentionTargetsForSession('user-sess-1', [])).toEqual([])
    expect(await manager.mentionTargetsForSession('user-sess-1', ['unknown', 'life'])).toEqual([])
    expect(
      await manager.mentionTargetsForSession('user-sess-1', [
        'Auditor',
        'unknown',
        'life',
        'OPS',
        'auditor',
      ]),
    ).toEqual([
      { id: auditor.id, name: '审查专家', handle: 'auditor' },
      { id: ops.id, name: '运维值守', handle: 'ops', paused: true },
    ])
  })
})

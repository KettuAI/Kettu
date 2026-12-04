// Regression tests for BotManager mainSessionId reconciliation: prevents dangling, deleted,
// archived, or detached main sessions from leaving Bots pointing at missing sessions.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { BotManager, type BotSessionBridge } from './manager'

function makeHostSettings(): HostSettings {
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

describe('BotManager mainSessionId reconciliation', () => {
  let tmpDir: string
  let events: HostEvent[]
  let activeMain: Map<string, string>
  let createdMainCount: number
  let shownChanges: string[]
  let retired: string[]

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-main-reconcile-'))
    events = []
    activeMain = new Map()
    createdMainCount = 0
    shownChanges = []
    retired = []
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  function makeManager(): BotManager {
    const sessions: BotSessionBridge = {
      createMainSession: async ({ bot }) => {
        const sessionId = `main-${++createdMainCount}`
        activeMain.set(sessionId, bot.id)
        return { sessionId }
      },
      createWorkSession: async () => ({ sessionId: 'work-1', branch: null }),
      sendMessage: async () => {},
      readLatestReply: async () => null,
      archiveSession: async (sessionId) => {
        retired.push(sessionId)
        activeMain.delete(sessionId)
      },
      deleteSession: async (sessionId) => {
        retired.push(sessionId)
        activeMain.delete(sessionId)
      },
      countBotWorkSessions: () => 0,
      isBotMainNonEmpty: () => true,
      hasActiveMainSession: (sessionId, botId) => activeMain.get(sessionId) === botId,
      isSessionRunning: () => false,
      shownChanged: (sessionId) => {
        shownChanges.push(sessionId)
      },
      upsertDispatchEntry: () => {},
      addHandoffEntry: () => null,
      updateHandoffEntry: () => {},
    }
    return new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [],
      sessions,
      emit: (event) => {
        events.push(event)
      },
      log: () => {},
    })
  }

  it('clears dangling mainSessionId on load and persists bot.json while keeping live ones intact', async () => {
    const first = makeManager()
    const botA = await first.create({ name: 'Alpha', agentId: 'claude-code' })
    const botB = await first.create({ name: 'Beta', agentId: 'claude-code' })
    const mainA = await first.ensureMainSession(botA.id)
    const mainB = await first.ensureMainSession(botB.id)
    await first.dispose()

    // Simulate Alpha's main session disappearing from sessions.json while Beta's remains active.
    activeMain.delete(mainA)

    const second = makeManager()
    await second.load()
    const listed = await second.list()
    const reloadedA = listed.bots.find((b) => b.id === botA.id)
    const reloadedB = listed.bots.find((b) => b.id === botB.id)
    expect(reloadedA?.mainSessionId).toBeNull()
    expect(reloadedB?.mainSessionId).toBe(mainB)

    // Persisted bot.json for Alpha was also cleaned up on disk.
    const rawA = JSON.parse(
      await readFile(path.join(tmpDir, 'bots', botA.id, 'bot.json'), 'utf8'),
    ) as { mainSessionId: string | null }
    expect(rawA.mainSessionId).toBeNull()
    await second.dispose()
  })

  it('self-heals ensureMainSession when the stored mainSessionId is no longer active', async () => {
    const manager = makeManager()
    const bot = await manager.create({ name: 'Healer', agentId: 'claude-code' })
    const firstMain = await manager.ensureMainSession(bot.id)
    expect(firstMain).toBe('main-1')

    // Session vanishes behind BotManager's back.
    activeMain.delete(firstMain)

    const recreated = await manager.ensureMainSession(bot.id)
    expect(recreated).toBe('main-2')
    const listed = await manager.list()
    expect(listed.bots.find((b) => b.id === bot.id)?.mainSessionId).toBe('main-2')
    await manager.dispose()
  })

  it('clears mainSessionId on external deletion, archival, or detachment, and avoids duplicate work on resetMain', async () => {
    const manager = makeManager()
    const bot = await manager.create({ name: 'Watcher', agentId: 'claude-code' })

    // 1. External session deletion clears mainSessionId and emits bot.changed.
    const main1 = await manager.ensureMainSession(bot.id)
    events = []
    activeMain.delete(main1)
    await manager.onMainSessionRemoved(main1)
    expect((await manager.list()).bots.find((b) => b.id === bot.id)?.mainSessionId).toBeNull()
    expect(shownChanges).toContain(main1)
    expect(
      events.some(
        (e) => e.type === 'bot.changed' && e.bot.id === bot.id && e.bot.mainSessionId === null,
      ),
    ).toBe(true)

    // 2. External archive via session summary update clears mainSessionId.
    const main2 = await manager.ensureMainSession(bot.id)
    events = []
    activeMain.delete(main2)
    await manager.onLocalSessionUpdate({
      sessionId: main2,
      status: 'ready',
      permissionCount: 0,
      archivedAt: Date.now(),
      origin: 'bot_main',
    })
    expect((await manager.list()).bots.find((b) => b.id === bot.id)?.mainSessionId).toBeNull()
    expect(
      events.some(
        (e) => e.type === 'bot.changed' && e.bot.id === bot.id && e.bot.mainSessionId === null,
      ),
    ).toBe(true)

    // 3. External detach (origin changed to 'user') clears mainSessionId.
    const main3 = await manager.ensureMainSession(bot.id)
    events = []
    activeMain.delete(main3)
    await manager.onLocalSessionUpdate({
      sessionId: main3,
      status: 'ready',
      permissionCount: 0,
      archivedAt: null,
      origin: 'user',
    })
    expect((await manager.list()).bots.find((b) => b.id === bot.id)?.mainSessionId).toBeNull()

    // 4. BotManager.resetMain emits bot.changed once; the conversation stays a chat to carry on.
    const main4 = await manager.ensureMainSession(bot.id)
    events = []
    const reset = await manager.resetMain(bot.id)
    expect(reset.mainSessionId).toBeNull()
    expect(retired).not.toContain(main4)
    expect(reset.chats?.find((chat) => chat.sessionId === main4)).toMatchObject({
      kind: 'user',
      archived: false,
    })
    const changedAfterReset = events.filter((e) => e.type === 'bot.changed' && e.bot.id === bot.id)
    expect(changedAfterReset).toHaveLength(1)

    await manager.dispose()
  })
})

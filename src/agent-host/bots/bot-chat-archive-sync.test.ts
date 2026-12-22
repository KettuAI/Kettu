// End-to-end integration tests wiring real SessionManager, BotManager, and SessionTools to verify
// that archiving/unarchiving a `bot_main` session via `archive_session`, `archiveFromTool`,
// `sessions.archive`, UI `bots.archiveChat`, or `sessions.unarchive` keeps `bot.chats[].archived`,
// `shownChats`, default chat succession, persistence, and `bot.changed` events in sync (#7860).

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, HostEvent, SessionSummary } from '@shared/agent-host'
import { botChats, botDefaultChat } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps } from '../session-tools/types'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { BotManager } from './manager'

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

function fakeAgent(id: AgentStatus['id'], name: string): AgentStatus {
  return {
    id,
    name,
    harnessId: id as AgentStatus['harnessId'],
    harnessName: name,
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
    launchCommand: id,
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

function makeClaudeConfig(): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'plan', name: 'Plan' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    },
  ]
}

describe('Bot chat archive synchronization with SessionManager and SessionTools (#7860)', () => {
  let tmpDir: string
  let projectDir: string
  const sessionManagers: SessionManager[] = []
  const botManagers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-chat-arch-sync-'))
    projectDir = path.join(tmpDir, 'project-app')
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const botManager of botManagers.splice(0)) {
      await botManager.dispose()
    }
    for (const sessions of sessionManagers.splice(0)) {
      sessions.shutdown()
      await sessions.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function setupStack() {
    let acpSeq = 1
    const targets = new Map<string, SessionTarget>()
    const configs = new Map<string, ConfigOption[]>()
    const pendingPrompts = new Map<string, (reason?: StopReason) => void>()
    const botEvents: HostEvent[] = []
    const botManagerRef: { current: BotManager | null } = { current: null }

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (acpId: string, target: SessionTarget) => {
        targets.set(acpId, target)
      },
      unregister: (acpId: string) => {
        targets.delete(acpId)
      },
      newSession: async () => {
        const sessionId = `acp-${acpSeq++}`
        const config = makeClaudeConfig()
        configs.set(sessionId, config)
        return { sessionId, config: structuredClone(config), commands: [] }
      },
      loadSession: async (sessionId: string) => ({
        config: structuredClone(configs.get(sessionId) ?? makeClaudeConfig()),
        commands: [],
      }),
      setConfigOption: async (acpSessionId: string, optionId: string, value: string | boolean) => {
        const next = (configs.get(acpSessionId) ?? makeClaudeConfig()).map((opt) =>
          opt.id === optionId ? ({ ...opt, value } as ConfigOption) : opt,
        )
        configs.set(acpSessionId, next)
        return structuredClone(next)
      },
      prompt: (acpSessionId: string) =>
        new Promise<{ stopReason: StopReason; tokens: null; models: [] }>((resolve) => {
          pendingPrompts.set(acpSessionId, (reason: StopReason = 'end_turn') => {
            pendingPrompts.delete(acpSessionId)
            resolve({ stopReason: reason, tokens: null, models: [] })
          })
        }),
      cancel: async (acpSessionId: string) => {
        pendingPrompts.get(acpSessionId)?.('cancelled')
      },
      closeSession: async () => {},
    }

    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          forkSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }

    const events = new Proxy(
      {
        summary: (summary: SessionSummary, portIds?: readonly string[]) => {
          if (portIds) return
          void botManagerRef.current?.onLocalSessionUpdate({
            sessionId: summary.id,
            status: summary.status,
            permissionCount: summary.permissionCount,
            error: summary.lastTurn?.error ?? null,
            branch: summary.branch,
            archivedAt: summary.archivedAt,
            origin: summary.origin,
            workPending: summary.workPending === true,
            lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
            lastTurnReason: summary.lastTurn?.reason ?? null,
            interrupted: summary.interrupted ?? null,
          })
        },
        removed: (sessionId: string, portIds?: readonly string[]) => {
          if (portIds) return
          void botManagerRef.current?.onMainSessionRemoved(sessionId)
          void botManagerRef.current?.onLocalSessionRemoved(sessionId)
        },
      } as unknown as SessionEvents,
      {
        get(target, prop) {
          if (prop in target) return (target as unknown as Record<PropertyKey, unknown>)[prop]
          return () => {}
        },
      },
    )

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Claude Code',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [{ path: projectDir, name: 'project-app', missing: false, lastOpenedAt: 1 }],
        find: (folder: string) =>
          folder === projectDir
            ? { path: projectDir, name: 'project-app', missing: false, lastOpenedAt: 1 }
            : undefined,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmpDir, () => {}),
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      settings: () => ({ startModes: {} }) as never,
      restoreBotChat: (sessionId) =>
        botManagerRef.current?.restoreChatBySession(sessionId) ?? Promise.resolve(false),
      onBotChatArchived: (sessionId) =>
        botManagerRef.current?.syncChatArchivedFromSession(sessionId) ?? Promise.resolve(false),
      showingPorts: (sessionId) =>
        botManagerRef.current?.showingPortsForMainSession(sessionId) ?? [],
    })
    sessionManagers.push(sessions)
    await sessions.load()

    const botManager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      settings: makeSettings,
      projects: () => [{ path: projectDir, name: 'project-app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: {
        createMainSession: (params) => sessions.createBotMainSession(params),
        holdOpening: (sid) => sessions.holdBotMainOpening(sid),
        releaseOpeningHold: (sid) => sessions.releaseBotMainOpening(sid),
        botMainSessions: (botId) => sessions.botMainSessions(botId),
        chatSessionState: (sid, botId) => sessions.botChatState(sid, botId),
        restoreBotChat: (sid) => sessions.restoreBotChat(sid),
        setBotChatLevel: (sid, level) => sessions.setBotChatLevel(sid, level),
        sessionTitle: (sid) => (sessions.has(sid) ? sessions.summary(sid).title : null),
        isBotMainNonEmpty: (sid) => sessions.isBotMainNonEmpty(sid),
        hasActiveMainSession: (sid, botId) => sessions.botChatState(sid, botId) === 'active',
        createWorkSession: (params) => sessions.createBotWorkSession(params),
        sendMessage: async (sid, content) => {
          await sessions.queue(sid, content)
        },
        readLatestReply: (sid) => sessions.lastReply(sid),
        archiveSession: (sid) => sessions.archive(sid, true),
        deleteSession: (sid) => sessions.delete(sid),
        botRefOf: (sid) => sessions.botRefOf(sid),
        countBotWorkSessions: () => 0,
        isSessionRunning: (sid) => sessions.has(sid) && sessions.summary(sid).status === 'running',
        shownChanged: (sid) => sessions.syncShown(sid),
        upsertReceiptJob: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
      },
      emit: (event) => {
        botEvents.push(event)
      },
      log: () => {},
    })
    botManagers.push(botManager)
    botManagerRef.current = botManager

    const tools = new SessionTools({
      info: (sid: string) => sessions.sessionInfo(sid),
      list: (projectPath: string) => sessions.toolSessions(projectPath),
      listAll: () => sessions.allToolSessions(),
      agentName: () => 'Claude Code',
      work: (sid: string) => sessions.runningWork([sid]),
      archiveAfterTurn: (sid: string, byAgent: string) => sessions.archiveWhenIdle(sid, byAgent),
      archiveNow: (sid: string, byAgent: string) => sessions.archiveStarted(sid, byAgent),
      unarchive: (sid: string) => sessions.unarchive(sid),
      autoArchiveSettings: () => ({ finishedSessions: true, finishedBotWork: true }),
      botIdOfSession: (sid: string) => botManager.botIdOfChat(sid),
      isOwnerDirectBot: () => true,
      botUserSessionLevel: () => 'commands',
      limits: () => DEFAULT_SETTINGS.startedSessions,
    } as unknown as SessionToolsDeps)

    const releaseTurn = async (sessionId: string, reason: StopReason = 'end_turn') => {
      const acpId = sessions.summary(sessionId).acpSessionId
      expect(acpId).toBeTruthy()
      await vi.waitFor(() => {
        expect(pendingPrompts.has(acpId!)).toBe(true)
      })
      pendingPrompts.get(acpId!)!(reason)
    }

    return { sessions, botManager, tools, botEvents, releaseTurn }
  }

  it('syncs Bot chats immediately on deferred post-turn self-archive, immediate idle self-archive, archiveFromTool, and unarchive symmetry (#7860)', async () => {
    const { sessions, botManager, tools, botEvents, releaseTurn } = await setupStack()
    const bot = await botManager.create({
      name: 'Ops',
      handle: 'ops',
      agentId: 'claude-code',
    })

    // Open two personal chats: 'main' (default) and secondId.
    const first = await botManager.sendMain({ botId: bot.id, text: 'First chat' })
    await releaseTurn(first.sessionId)
    await vi.waitFor(() => {
      expect(sessions.summary(first.sessionId).status).toBe('ready')
    })

    const { chatId: secondId } = await botManager.newChat(bot.id)
    const second = await botManager.sendChat({
      botId: bot.id,
      chatId: secondId,
      text: 'Second chat',
    })
    await releaseTurn(second.sessionId)
    await vi.waitFor(() => {
      expect(sessions.summary(second.sessionId).status).toBe('ready')
    })

    await botManager.show(bot.id, 'port-1', first.sessionId)
    expect(botManager.showingPortsForMainSession(first.sessionId)).toEqual(['port-1'])

    // 1. Deferred post-turn self-archive: start a new turn in default chat 'main', call archive_session mid-turn.
    await botManager.sendMain({ botId: bot.id, text: 'Archive yourself when done' })
    await vi.waitFor(() => {
      expect(sessions.summary(first.sessionId).status).toBe('running')
    })

    const workspace = sessions.summary(first.sessionId).projectPath
    const deferredRes = await tools.call(
      { sessionId: first.sessionId, project: workspace },
      'archive_session',
      {},
    )
    expect(deferredRes.isError).toBeUndefined()
    expect(deferredRes.structuredContent).toEqual({
      id: first.sessionId,
      archived: 'after_turn',
    })
    // Still open while turn is running.
    expect(botChats(await botManager.get(bot.id)).find((c) => c.id === 'main')?.archived).toBe(
      false,
    )

    botEvents.length = 0
    await releaseTurn(first.sessionId)

    // Once the turn ends, deferred archiveByAgent -> archive runs and BotManager persists + emits bot.changed immediately without restart.
    await vi.waitFor(() => {
      expect(
        botEvents.some(
          (e) =>
            e.type === 'bot.changed' &&
            e.bot.id === bot.id &&
            botChats(e.bot).find((c) => c.id === 'main')?.archived === true,
        ),
      ).toBe(true)
    })
    expect(sessions.summary(first.sessionId).archivedAt).not.toBeNull()
    const afterDeferred = await botManager.get(bot.id)
    expect(afterDeferred.defaultChatId).toBe(secondId)
    expect(afterDeferred.mainSessionId).toBe(second.sessionId)
    expect(botDefaultChat(afterDeferred)?.id).toBe(secondId)
    expect(botChats(afterDeferred).find((c) => c.id === 'main')).toMatchObject({
      kind: 'user',
      archived: true,
    })
    expect(botManager.showingPortsForMainSession(first.sessionId)).toEqual([])
    expect(botManager.showingPortsForMainSession(second.sessionId)).toEqual(['port-1'])

    // Verify persisted bot.json already holds archived=true and successor defaultChatId/mainSessionId.
    const savedAfterDeferred = JSON.parse(
      await readFile(path.join(tmpDir, 'bots', bot.id, 'bot.json'), 'utf8'),
    ) as {
      mainSessionId: string | null
      defaultChatId?: string
      chats: Array<{ id: string; archived: boolean }>
    }
    expect(savedAfterDeferred.mainSessionId).toBe(second.sessionId)
    expect(savedAfterDeferred.defaultChatId).toBe(secondId)
    expect(savedAfterDeferred.chats.find((c) => c.id === 'main')?.archived).toBe(true)

    // 2. Immediate idle self-archive on the remaining default chat (secondId).
    botEvents.length = 0
    const idleRes = await tools.call(
      { sessionId: second.sessionId, project: workspace },
      'archive_session',
      { id: second.sessionId },
    )
    expect(idleRes.isError).toBeUndefined()
    await vi.waitFor(() => {
      expect(
        botEvents.some(
          (e) =>
            e.type === 'bot.changed' &&
            e.bot.id === bot.id &&
            botChats(e.bot).find((c) => c.id === secondId)?.archived === true,
        ),
      ).toBe(true)
    })
    const afterIdleArchive = await botManager.get(bot.id)
    expect(afterIdleArchive.mainSessionId).toBeNull()
    expect(botChats(afterIdleArchive).filter((c) => !c.archived)).toHaveLength(1)
    expect(botChats(afterIdleArchive).filter((c) => !c.archived)[0]?.sessionId).toBeNull()
    expect(botManager.showingPortsForMainSession(second.sessionId)).toEqual([])

    // 3. Unarchive symmetry via SessionManager.unarchive(): restores both record.archivedAt and chat.archived.
    botEvents.length = 0
    await sessions.unarchive(first.sessionId)
    expect(sessions.summary(first.sessionId).archivedAt).toBeNull()
    const afterUnarchive = await botManager.get(bot.id)
    expect(botChats(afterUnarchive).find((c) => c.id === 'main')?.archived).toBe(false)
    expect(afterUnarchive.defaultChatId).toBe('main')
    expect(afterUnarchive.mainSessionId).toBe(first.sessionId)
    expect(botEvents.some((e) => e.type === 'bot.changed')).toBe(true)

    // 4. Direct archiveFromTool on a non-default chat awaits BotManager synchronization before resolving.
    await sessions.unarchive(second.sessionId)
    await botManager.show(bot.id, 'port-1', second.sessionId)
    expect(botManager.showingPortsForMainSession(second.sessionId)).toEqual(['port-1'])

    botEvents.length = 0
    await sessions.archiveFromTool(second.sessionId, true)
    expect(sessions.summary(second.sessionId).archivedAt).not.toBeNull()
    const afterToolArchive = await botManager.get(bot.id)
    expect(botChats(afterToolArchive).find((c) => c.id === secondId)?.archived).toBe(true)
    expect(afterToolArchive.defaultChatId).toBe('main')
    expect(afterToolArchive.mainSessionId).toBe(first.sessionId)
    expect(botManager.showingPortsForMainSession(second.sessionId)).toEqual([])
    expect(botManager.showingPortsForMainSession(first.sessionId)).toEqual(['port-1'])
    expect(botEvents.filter((e) => e.type === 'bot.changed')).toHaveLength(1)
  })

  it('keeps UI bots.archiveChat free of recursion and duplicate bot.changed emits with real SessionManager (#7860)', async () => {
    const { sessions, botManager, botEvents, releaseTurn } = await setupStack()
    const bot = await botManager.create({
      name: 'UiBot',
      handle: 'ui-bot',
      agentId: 'claude-code',
    })
    const first = await botManager.sendMain({ botId: bot.id, text: 'Alpha' })
    await releaseTurn(first.sessionId)
    await vi.waitFor(() => {
      expect(sessions.summary(first.sessionId).status).toBe('ready')
    })

    const { chatId: secondId } = await botManager.newChat(bot.id)
    const second = await botManager.sendChat({ botId: bot.id, chatId: secondId, text: 'Beta' })
    await releaseTurn(second.sessionId)
    await vi.waitFor(() => {
      expect(sessions.summary(second.sessionId).status).toBe('ready')
    })

    const archiveSpy = vi.spyOn(sessions, 'archive')
    const syncSpy = vi.spyOn(botManager, 'syncChatArchivedFromSession')
    botEvents.length = 0

    const view = await botManager.archiveChat(bot.id, 'main')
    expect(archiveSpy).toHaveBeenCalledTimes(1)
    expect(sessions.summary(first.sessionId).archivedAt).not.toBeNull()
    expect(view.defaultChatId).toBe(secondId)
    expect(view.mainSessionId).toBe(second.sessionId)
    expect(botChats(view).find((c) => c.id === 'main')?.archived).toBe(true)
    // onBotChatArchived returned false early due to retiringMainSessions, causing zero duplicate bot.changed emits.
    expect(botEvents.filter((e) => e.type === 'bot.changed')).toHaveLength(1)
    expect(syncSpy).toHaveBeenCalledWith(first.sessionId)
    expect(await syncSpy.mock.results[0]?.value).toBe(false)
  })
})

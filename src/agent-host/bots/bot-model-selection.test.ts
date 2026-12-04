// Verifies Bot model & effort resolution across direct Bot main sessions, local/remote Bot work
// sessions, legacy bare modelId fallback, ambiguous modelId refusal, non-`thought_level` effort
// option ids (e.g. DeepSeek Harness `effort` and Cline `thinking`), `replaced` protection, and
// live idle main session syncing on `BotManager.update()`.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '@shared/bots'
import type { ConfigOption, StopReason } from '@shared/thread'
import { AgentOptionsStore, type AgentOptionsFile } from '../agent-options'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile, type JsonFile } from '../storage'
import { BotManager } from './manager'

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-35870001',
    name: 'DeepSeek Ops',
    handle: 'dsops',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'deepseek',
    model: 'magpie/Responses/deepseek-v4.1-flash-1017',
    effort: null,
    grants: [{ kind: 'computer', hostId: null, level: 'write' }],
    limits: {
      maxConcurrent: 3,
      maxDaily: 50,
      timeLimitMinutes: 60,
      maxUnattendedRounds: 10,
    },
    paused: false,
    mainSessionId: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

function makeDshConfig(currentModel = 'gpt-6.2-astra', currentEffort = 'high'): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'workspace-write',
      choices: [
        { value: 'plan', name: 'Plan' },
        { value: 'read-only', name: 'Read-only' },
        { value: 'workspace-write', name: 'Workspace write' },
        { value: 'danger-full-access', name: 'Full access' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: currentModel,
      choices: [
        { value: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', modelId: 'gpt-6.2-astra' },
        {
          value: 'magpie/Responses/deepseek-v4.1-flash-1017',
          name: 'DeepSeek V4.1 Flash',
          modelId: 'Responses/deepseek-v4.1-flash-1017',
        },
        {
          value: 'magpie/deepseek-r1',
          name: 'DeepSeek R1 (Magpie)',
          modelId: 'deepseek-r1',
        },
        {
          value: 'openrouter/deepseek-r1',
          name: 'DeepSeek R1 (OpenRouter)',
          modelId: 'deepseek-r1',
        },
      ],
      idleOnly: true,
    },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: currentEffort,
      choices: [
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
      idleOnly: true,
    },
  ]
}

describe('Bot model and effort selection (#3587)', () => {
  let tmpDir: string
  let workspaceDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-model-'))
    workspaceDir = path.join(tmpDir, 'bots', 'bot-35870001', 'workspace')
    projectDir = path.join(tmpDir, 'repo')
    await mkdir(workspaceDir, { recursive: true })
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      m.shutdown()
      await m.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness(params?: {
    agentId?: 'deepseek' | 'cline'
    initialConfig?: () => ConfigOption[]
    optionsStore?: AgentOptionsStore
  }) {
    const agentId = params?.agentId ?? 'deepseek'
    const buildConfig = params?.initialConfig ?? (() => makeDshConfig())
    const setCalls: { sessionId: string; optionId: string; value: string | boolean }[] = []
    const promptCalls: string[] = []
    const sessionConfigs = new Map<string, ConfigOption[]>()
    let nextAcp = 1

    const optionsStore =
      params?.optionsStore ??
      new AgentOptionsStore({
        file: {
          load: async () => ({ version: 1, agents: {} }),
          save: () => {},
          flush: async () => {},
        } as unknown as JsonFile<AgentOptionsFile>,
        changed: () => {},
        now: () => 1000,
      })

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      newSession: async () => {
        const sessionId = `acp-${nextAcp++}`
        const config = structuredClone(buildConfig())
        sessionConfigs.set(sessionId, config)
        return { sessionId, config: structuredClone(config), commands: [] }
      },
      loadSession: async (acpSessionId: string) => ({
        config: structuredClone(sessionConfigs.get(acpSessionId) ?? buildConfig()),
        commands: [],
      }),
      setConfigOption: async (acpSessionId: string, optionId: string, value: string | boolean) => {
        setCalls.push({ sessionId: acpSessionId, optionId, value })
        const config = sessionConfigs.get(acpSessionId) ?? buildConfig()
        const next = config.map((opt) => (opt.id === optionId ? { ...opt, value } : opt))
        sessionConfigs.set(acpSessionId, next)
        return structuredClone(next)
      },
      prompt: async (acpSessionId: string) => {
        promptCalls.push(acpSessionId)
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
    }

    const runtime = {
      agentId,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }

    const diagnostics = new Diagnostics()
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_id: string, config: unknown[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_id: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => (agentId === 'cline' ? 'Cline' : 'DeepSeek Harness'),
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmpDir, () => {}),
      returned: returnedFile(tmpDir, () => {}),
      options: optionsStore,
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics,
      git: () => null,
      events: new Proxy({} as SessionEvents, {
        get: () => () => {},
      }),
      settings: () => ({ startModes: {} }) as never,
    })
    managers.push(sessions)
    return { sessions, optionsStore, setCalls, promptCalls, diagnostics }
  }

  it('applies third-party route choice.value and non-thought_level effort option id (effort) on Bot main sessions', async () => {
    const { sessions, optionsStore, setCalls } = createHarness()
    await sessions.load()

    // Seed global remembered options with different model and effort to verify Bot overrides win
    // without clobbering the user's global remembered defaults.
    const initial = makeDshConfig()
    optionsStore.started('deepseek', initial, workspaceDir)
    optionsStore.chose('deepseek', initial[1]!, 'gpt-6.2-astra', initial)
    optionsStore.chose('deepseek', initial[2]!, 'max', initial)

    const bot = makeBot({
      model: 'magpie/Responses/deepseek-v4.1-flash-1017',
      effort: 'low',
    })
    const { sessionId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: false,
      title: bot.name,
    })

    expect(setCalls).toEqual([
      {
        sessionId: 'acp-1',
        optionId: 'model',
        value: 'magpie/Responses/deepseek-v4.1-flash-1017',
      },
      {
        sessionId: 'acp-1',
        optionId: 'effort',
        value: 'low',
      },
    ])
    const opened = await sessions.open(sessionId)
    expect(opened.session.config.find((o) => o.id === 'model')?.value).toBe(
      'magpie/Responses/deepseek-v4.1-flash-1017',
    )
    expect(opened.session.config.find((o) => o.id === 'effort')?.value).toBe('low')
    expect(optionsStore.rememberedOf('deepseek')).toEqual({
      model: 'gpt-6.2-astra',
      effort: 'max',
    })
  })

  it('resolves non-thought_level effort option id during cold start when option cache is empty (e.g. Cline thinking)', async () => {
    const clineConfig = (): ConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'default-model',
        choices: [
          { value: 'default-model', name: 'Default', modelId: 'default-model' },
          { value: 'deepseek-reasoner', name: 'DeepSeek Reasoner', modelId: 'deepseek-reasoner' },
        ],
      },
      {
        id: 'thinking',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        value: 'off',
        choices: [
          { value: 'off', name: 'Off' },
          { value: 'on', name: 'On' },
        ],
      },
    ]
    const { sessions, setCalls } = createHarness({
      agentId: 'cline',
      initialConfig: clineConfig,
    })
    await sessions.load()

    const bot = makeBot({
      agentId: 'cline',
      model: 'deepseek-reasoner',
      effort: 'on',
    })
    const { sessionId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: false,
      title: bot.name,
    })

    expect(setCalls).toEqual([
      { sessionId: 'acp-1', optionId: 'model', value: 'deepseek-reasoner' },
      { sessionId: 'acp-1', optionId: 'thinking', value: 'on' },
    ])
    const opened = await sessions.open(sessionId)
    expect(opened.session.config.find((o) => o.id === 'thinking')?.value).toBe('on')
  })

  it('auto-maps a legacy bare modelId to its unique choice.value in Bot main, local work, and remote work sessions without holding the first prompt', async () => {
    const { sessions, setCalls, promptCalls } = createHarness()
    await sessions.load()

    // 1. Direct Bot main session with legacy bare modelId.
    const legacyBot = makeBot({ model: 'Responses/deepseek-v4.1-flash-1017' })
    const main = await sessions.createBotMainSession({
      bot: legacyBot,
      workspaceDir,
      workspaceScoped: true,
      title: legacyBot.name,
    })
    const mainSnap = await sessions.open(main.sessionId)
    expect(mainSnap.session.config.find((o) => o.id === 'model')?.value).toBe(
      'magpie/Responses/deepseek-v4.1-flash-1017',
    )

    // 2. Local plugin-triggered Bot work session with legacy bare modelId.
    const localWork = await sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'deepseek',
      model: 'Responses/deepseek-v4.1-flash-1017',
      prompt: 'Investigate webhook payload',
      title: 'Plugin task',
      level: 'write',
      worktree: false,
      bot: {
        botId: legacyBot.id,
        role: 'work',
        requestId: 'req-local-1',
        homeHostId: null,
        botName: legacyBot.name,
        botHandle: legacyBot.handle,
        sourceKind: 'channel',
      },
    })
    const localWorkSnap = await sessions.open(localWork.sessionId)
    expect(localWorkSnap.session.config.find((o) => o.id === 'model')?.value).toBe(
      'magpie/Responses/deepseek-v4.1-flash-1017',
    )
    expect(localWorkSnap.session.queuePaused).toBe(false)
    expect(promptCalls).toContain('acp-2')

    // 3. Remote Bot work session created via sessions.create with legacy bare modelId.
    const remoteWork = await sessions.create({
      agentId: 'deepseek',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Run checks on remote host' }],
      title: 'Remote plugin task',
      scope: { level: 'edit', web: true },
      options: { model: 'Responses/deepseek-v4.1-flash-1017' },
      bot: {
        botId: legacyBot.id,
        role: 'work',
        requestId: 'req-remote-1',
        homeHostId: 'host-home',
        botName: legacyBot.name,
        botHandle: legacyBot.handle,
        sourceKind: 'channel',
      },
    })
    const remoteWorkSnap = await sessions.open(remoteWork.id)
    expect(remoteWorkSnap.session.config.find((o) => o.id === 'model')?.value).toBe(
      'magpie/Responses/deepseek-v4.1-flash-1017',
    )
    expect(remoteWorkSnap.session.queuePaused).toBe(false)
    expect(promptCalls).toContain('acp-3')
    expect(setCalls.filter((call) => call.optionId === 'model').map((call) => call.value)).toEqual([
      'magpie/Responses/deepseek-v4.1-flash-1017',
      'magpie/Responses/deepseek-v4.1-flash-1017',
      'magpie/Responses/deepseek-v4.1-flash-1017',
    ])
  })

  it('refuses to guess when a legacy bare modelId matches multiple routes', async () => {
    const { sessions, setCalls } = createHarness()
    await sessions.load()

    const ambiguousBot = makeBot({ model: 'deepseek-r1' })
    const { sessionId } = await sessions.createBotMainSession({
      bot: ambiguousBot,
      workspaceDir,
      workspaceScoped: false,
      title: ambiguousBot.name,
    })

    expect(setCalls.filter((c) => c.optionId === 'model')).toEqual([])
    const opened = await sessions.open(sessionId)
    expect(opened.session.config.find((o) => o.id === 'model')?.value).toBe('gpt-6.2-astra')
  })

  it('protects explicit Bot model and effort from being stripped by external folder default changes (replaced)', async () => {
    let defaultModel = 'gpt-6.2-astra'
    let defaultEffort = 'low'
    const { sessions, optionsStore, setCalls } = createHarness({
      initialConfig: () => makeDshConfig(defaultModel, defaultEffort),
    })
    await sessions.load()

    // Record previous folder defaults and matching remembered values, then change the external
    // folder defaults so `options.started()` emits `replaced` entries for both model and effort.
    const previous = makeDshConfig(defaultModel, defaultEffort)
    optionsStore.started('deepseek', previous, workspaceDir)
    optionsStore.started('deepseek', previous, projectDir)
    optionsStore.chose(
      'deepseek',
      previous[1]!,
      'magpie/Responses/deepseek-v4.1-flash-1017',
      previous,
    )
    optionsStore.chose('deepseek', previous[2]!, 'max', previous)

    defaultModel = 'magpie/deepseek-r1'
    defaultEffort = 'high'

    const bot = makeBot({
      model: 'magpie/Responses/deepseek-v4.1-flash-1017',
      effort: 'max',
    })
    const main = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: false,
      title: bot.name,
    })
    const mainSnap = await sessions.open(main.sessionId)
    expect(mainSnap.session.config.find((o) => o.id === 'model')?.value).toBe(
      'magpie/Responses/deepseek-v4.1-flash-1017',
    )
    expect(mainSnap.session.config.find((o) => o.id === 'effort')?.value).toBe('max')

    // Re-seed remembered model and change folder default again for bot_work protection check.
    optionsStore.chose(
      'deepseek',
      previous[1]!,
      'magpie/Responses/deepseek-v4.1-flash-1017',
      previous,
    )
    defaultModel = 'openrouter/deepseek-r1'

    const work = await sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'deepseek',
      model: 'magpie/Responses/deepseek-v4.1-flash-1017',
      prompt: 'Check build',
      title: 'Check build',
      level: 'write',
      worktree: false,
      bot: {
        botId: bot.id,
        role: 'work',
        requestId: 'req-replaced-1',
        homeHostId: null,
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'channel',
      },
    })
    const workSnap = await sessions.open(work.sessionId)
    expect(workSnap.session.config.find((o) => o.id === 'model')?.value).toBe(
      'magpie/Responses/deepseek-v4.1-flash-1017',
    )
    expect(setCalls.filter((c) => c.optionId === 'model').map((c) => c.value)).toEqual([
      'magpie/Responses/deepseek-v4.1-flash-1017',
      'magpie/Responses/deepseek-v4.1-flash-1017',
    ])
  })

  it('keeps an open chat on its own model when the Bot defaults change, and starts new chats on them', async () => {
    const { sessions, optionsStore, setCalls } = createHarness()
    await sessions.load()

    const botManager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Test Mac',
      settings: () => ({ agents: {}, disabledAgents: [], mcp: { kettu: { off: [] } } }) as never,
      projects: () => [],
      agents: () => [
        {
          id: 'deepseek',
          name: 'DeepSeek Harness',
          disabled: false,
          uninstalled: false,
          state: 'ready',
          capabilities: { mcpHttp: true },
          kettuServer: { runs: true },
        } as never,
      ],
      sessions: {
        createMainSession: (params) => sessions.createBotMainSession(params),
        createWorkSession: (params) => sessions.createBotWorkSession(params),
        sendMessage: vi.fn(async () => {}),
        readLatestReply: vi.fn(async () => null),
        archiveSession: vi.fn(async () => {}),
        deleteSession: vi.fn(async () => {}),
        countBotWorkSessions: () => 0,
        isSessionRunning: () => false,
        upsertDispatchEntry: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
        syncBotModelOptions: (sessionId, changes) =>
          sessions.syncBotModelOptions(sessionId, changes),
      },
      emit: () => {},
      log: () => {},
    })

    try {
      const created = await botManager.create({
        name: 'DeepSeek Ops',
        handle: 'dsops',
        agentId: 'deepseek',
        model: 'gpt-6.2-astra',
      })
      const mainSessionId = await botManager.ensureMainSession(created.id)
      expect(setCalls).toEqual([])

      await botManager.update(created.id, {
        model: 'magpie/Responses/deepseek-v4.1-flash-1017',
        effort: 'low',
      })

      // The defaults are what new chats start on; the open main chat keeps its own choice.
      expect(setCalls).toEqual([])
      const opened = await sessions.open(mainSessionId)
      expect(opened.session.config.find((o) => o.id === 'model')?.value).toBe('gpt-6.2-astra')

      const { chatId } = await botManager.newChat(created.id)
      const chat = await botManager.sendChat({ botId: created.id, chatId, text: 'Hello' })
      const openedChat = await sessions.open(chat.sessionId)
      expect(openedChat.session.config.find((o) => o.id === 'model')?.value).toBe(
        'magpie/Responses/deepseek-v4.1-flash-1017',
      )
      expect(openedChat.session.config.find((o) => o.id === 'effort')?.value).toBe('low')
      expect(optionsStore.rememberedOf('deepseek')).toEqual({})
    } finally {
      await botManager.dispose()
    }
  })
})

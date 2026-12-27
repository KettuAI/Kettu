// Regression tests for #12356: optional `serviceTier` on `BotChatStart` (types, parser,
// host validation, start-option resolution, BotManager forwarding, and SessionManager startup).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseBotChatStart, type Bot } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ConfigOption, StopReason } from '@shared/thread'
import { resolveStartOption } from '../agent-options'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { botChatStart } from '../validate/bots'
import { BotManager } from './manager'
import type { BotSessionBridge } from './manager-deps'

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-12356aabbcc',
    name: 'Fast Bot',
    handle: 'fastbot',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'codex',
    model: 'gpt-5.4',
    effort: null,
    grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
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

describe('BotChatStart.serviceTier parsing, validation, and option resolution (#12356)', () => {
  it('parses and preserves optional serviceTier in parseBotChatStart', () => {
    expect(
      parseBotChatStart({
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        serviceTier: 'fast',
      }),
    ).toEqual({
      agentId: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      serviceTier: 'fast',
    })
    expect(parseBotChatStart({ agentId: 'codex', model: 'gpt-5.4' })).toEqual({
      agentId: 'codex',
      model: 'gpt-5.4',
      effort: null,
    })
    expect(parseBotChatStart({ agentId: 'codex', serviceTier: '   ' })).toEqual({
      agentId: 'codex',
      model: null,
      effort: null,
    })
  })

  it('validates serviceTier in botChatStart RPC validator', () => {
    expect(
      botChatStart({
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'medium',
        serviceTier: 'fast',
        mode: 'auto',
      }),
    ).toEqual({
      agentId: 'codex',
      model: 'gpt-5.4',
      effort: 'medium',
      serviceTier: 'fast',
      mode: 'auto',
    })
    expect(botChatStart({ serviceTier: null })).toEqual({ serviceTier: null })
    expect(() => botChatStart({ serviceTier: '' })).toThrow()
    expect(() => botChatStart({ serviceTier: 42 })).toThrow()
  })

  it('resolves generic service-tier start options onto Claude boolean fast and ACP service_tier', () => {
    const claudeConfig: ConfigOption[] = [
      { id: 'fast', name: 'Fast mode', category: 'model_config', type: 'boolean', value: false },
    ]
    expect(resolveStartOption(claudeConfig, 'service-tier', 'fast')).toEqual({
      option: claudeConfig[0],
      value: true,
      mapped: true,
    })
    expect(resolveStartOption(claudeConfig, 'service-tier', 'default')).toEqual({
      option: claudeConfig[0],
      value: false,
      mapped: true,
    })

    const acpConfig: ConfigOption[] = [
      {
        id: 'service_tier',
        name: 'Speed',
        category: 'model_config',
        type: 'select',
        value: 'standard',
        choices: [
          { value: 'standard', name: 'Standard' },
          { value: 'priority', name: 'Fast' },
        ],
      },
    ]
    expect(resolveStartOption(acpConfig, 'service-tier', 'fast')).toEqual({
      option: acpConfig[0],
      value: 'priority',
      mapped: true,
    })
  })
})

describe('BotManager and SessionManager forward serviceTier on new Bot chat startup (#12356)', () => {
  let tmpDir: string
  let workspaceDir: string
  const sessionManagers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-fast-'))
    workspaceDir = path.join(tmpDir, 'bots', 'bot-12356aabbcc', 'workspace')
    await mkdir(workspaceDir, { recursive: true })
  })

  afterEach(async () => {
    for (const m of sessionManagers.splice(0)) {
      m.shutdown()
      await m.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('forwards start.serviceTier from BotManager.prepareChat, sendMain, and sendChat', async () => {
    let seq = 0
    const createdParams: unknown[] = []
    const preparedParams: unknown[] = []
    const bridge = {
      createMainSession: vi.fn(async (params: unknown) => {
        createdParams.push(params)
        return { sessionId: `main-${++seq}` }
      }),
      prepareMainSession: vi.fn(async (params: { bot: Bot; workspaceDir: string }) => {
        preparedParams.push(params)
        return {
          id: `prep-${seq + 1}`,
          agentId: params.bot.agentId,
          projectPath: params.workspaceDir,
          title: null,
          status: 'ready',
          origin: 'bot_main',
          parentId: null,
          createdAt: 1,
          updatedAt: 1,
          prepared: { commands: [] },
        } as never
      }),
      createWorkSession: vi.fn(async () => ({ sessionId: 'work-1', branch: null })),
      sendMessage: vi.fn(async () => {}),
      isSessionRunning: () => false,
      deleteSession: vi.fn(async () => {}),
    } as unknown as BotSessionBridge

    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      sessions: bridge,
      agents: () => [
        {
          id: 'codex',
          harnessId: 'codex',
          name: 'Codex',
          state: 'ready',
          disabled: false,
          capabilities: {},
        } as never,
      ],
      projects: () => [],
      settings: () => DEFAULT_SETTINGS as unknown as HostSettings,
      emit: () => {},
      log: () => {},
    })
    try {
      const bot = await manager.create({
        name: 'Fast Bot',
        handle: 'fastbot',
        agentId: 'codex',
        model: 'gpt-5.4',
        grants: [],
      })

      await manager.prepareChat(
        { botId: bot.id, start: { agentId: 'codex', model: 'gpt-5.4', serviceTier: 'fast' } },
        'port-1',
      )
      expect(preparedParams).toHaveLength(1)
      expect(preparedParams[0]).toMatchObject({ serviceTier: 'fast' })

      await manager.sendMain({
        botId: bot.id,
        text: 'Hello fast main',
        start: { agentId: 'codex', model: 'gpt-5.4', serviceTier: 'fast' },
      })
      expect(createdParams).toHaveLength(1)
      expect(createdParams[0]).toMatchObject({ serviceTier: 'fast' })

      const { chatId } = await manager.newChat(bot.id)
      await manager.sendChat({
        botId: bot.id,
        chatId,
        text: 'Hello fast sibling chat',
        start: { agentId: 'codex', model: 'gpt-5.4', serviceTier: 'default' },
      })
      expect(createdParams).toHaveLength(2)
      expect(createdParams[1]).toMatchObject({ serviceTier: 'default' })
    } finally {
      await manager.dispose()
    }
  })

  it('applies serviceTier to SessionManager.createBotMainSession before turn 1 (fast ON and explicit default OFF)', async () => {
    const initialConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-5.4',
        choices: [{ value: 'gpt-5.4', name: 'GPT-5.4' }],
      },
      {
        id: 'fast-mode',
        name: 'Fast mode',
        category: 'model_config',
        type: 'boolean',
        value: false,
      },
    ]
    const setConfigCalls: { optionId: string; value: string | boolean }[] = []
    let currentConfig = structuredClone(initialConfig)
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => {
        currentConfig = structuredClone(initialConfig)
        return {
          sessionId: `acp-${setConfigCalls.length + 1}`,
          config: structuredClone(currentConfig),
          commands: [],
        }
      },
      loadSession: async () => ({ config: structuredClone(currentConfig), commands: [] }),
      setConfigOption: async (_acpId: string, optionId: string, value: string | boolean) => {
        setConfigCalls.push({ optionId, value })
        currentConfig = currentConfig.map((opt) =>
          opt.id === optionId ? ({ ...opt, value } as ConfigOption) : opt,
        )
        return structuredClone(currentConfig)
      },
      setMode: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      agentId: 'codex' as const,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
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
        name: () => 'Codex',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      options: {
        get: () => ({
          agentId: 'codex',
          config: structuredClone(initialConfig),
          levels: {},
          remembered: { 'fast-mode': true },
        }),
        rememberedForStart: () => ({ 'fast-mode': true }),
        seen: () => {},
        opened: () => {},
        started: () => [],
        remembered: () => {},
        flush: async () => {},
      } as never,
      projects: {
        list: () => [],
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
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => ({ startModes: {}, strictPermissions: false }) as never,
    })
    sessionManagers.push(sessions)
    await sessions.load()

    const bot = makeBot()
    await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: 'Fast chat',
      serviceTier: 'fast',
    })
    expect(setConfigCalls).toContainEqual({ optionId: 'fast-mode', value: true })

    // Explicit `serviceTier: 'default'` overrides remembered `fast-mode: true` back to false.
    setConfigCalls.length = 0
    initialConfig[1] = {
      id: 'fast-mode',
      name: 'Fast mode',
      category: 'model_config',
      type: 'boolean',
      value: true,
    }
    await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: 'Standard chat',
      serviceTier: 'default',
    })
    expect(setConfigCalls).toContainEqual({ optionId: 'fast-mode', value: false })
  })
})

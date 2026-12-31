import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotRequestSourceKind } from '@shared/bots'
import type { StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { SessionOptions } from '../connection'
import { Diagnostics } from '../diagnostics'
import { indexText } from '../memory/index-text'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { botMemoryOnFinish } from './bot-sessions'
import type { SessionEvents, SessionMemoryDeps } from './deps'
import { returnedFile, sessionsFile } from '../storage'

describe('botMemoryOnFinish', () => {
  it('routes project-specific facts to layer project and cross-project Bot habits to layer bot when bound to a project', () => {
    const text = botMemoryOnFinish(false, true)
    expect(text).toContain('layer "project"')
    expect(text).toContain('layer "bot"')
    expect(text).toContain('architecture')
    expect(text).toContain('build/test paths')
    expect(text).toContain('code conventions')
    expect(text).toContain('cross-project collaboration preferences')
    expect(text).toContain("this Bot's responsibilities and workflows")
    expect(text).toContain("user's communication habits")
    expect(text).toContain('never save secrets or the details of this one job')
    expect(text).toContain(
      'The write is saved at once; the user sees it in the thread and can undo it.',
    )
    expect(text).not.toContain('This work came from outside')
  })

  it('distinguishes external confirmation for layer bot from immediate project writes when bound to a project', () => {
    const text = botMemoryOnFinish(true, true)
    expect(text).toContain('layer "project"')
    expect(text).toContain('layer "bot"')
    expect(text).toContain(
      'while it may only read, each write to layer "bot" is shown to the user as a card and saved only once they accept',
    )
    expect(text).toContain(
      'to layer "project", writes are saved at once and can be undone from the thread.',
    )
  })

  it('keeps the layer bot guidance for project-less work sessions', () => {
    const internal = botMemoryOnFinish(false, false)
    expect(internal).toContain('with `remember` at layer bot')
    expect(internal).not.toContain('layer "project"')
    expect(internal).toContain(
      'The write is saved at once; the user sees it in the thread and can undo it.',
    )

    const external = botMemoryOnFinish(true, false)
    expect(external).toContain('with `remember` at layer bot')
    expect(external).not.toContain('layer "project"')
    expect(external).toContain(
      'while it may only read, each write is shown to the user as a card and saved only once they accept',
    )
  })
})

describe('SessionManager bot_work memory prompt assembly (#4951)', () => {
  let tmpDir: string
  let registeredProject: string
  let extraFolder: string
  let scratchDir: string
  let botFolder: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-work-memory-'))
    registeredProject = path.join(tmpDir, 'project-alpha')
    extraFolder = path.join(tmpDir, 'extra-notes')
    scratchDir = path.join(tmpDir, 'scratch-job')
    botFolder = path.join(tmpDir, 'bot-workspace')
    await Promise.all([
      mkdir(registeredProject, { recursive: true }),
      mkdir(extraFolder, { recursive: true }),
      mkdir(scratchDir, { recursive: true }),
      mkdir(botFolder, { recursive: true }),
    ])
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      m.shutdown()
      await m.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness(
    options: {
      ownInstructions?: boolean
      memoryEnabled?: boolean
      botMemoryEnabled?: boolean
    } = {},
  ) {
    const ownInstructions = options.ownInstructions ?? true
    const memoryEnabled = options.memoryEnabled ?? true
    const botMemoryEnabled = options.botMemoryEnabled ?? memoryEnabled
    const registered = new Map<string, { path: string; name: string }>([
      [registeredProject, { path: registeredProject, name: 'project-alpha' }],
    ])
    const attachCalls: SessionOptions[] = []
    const promptCalls: string[] = []
    let nextAcp = 1

    const connection = {
      isClosed: false,
      ownInstructions,
      systemPromptAppend: ownInstructions,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      newSession: vi.fn(async (_cwd: string, sessionOptions: SessionOptions) => {
        attachCalls.push(sessionOptions)
        return { sessionId: `acp-bot-mem-${nextAcp++}`, config: [], commands: [] }
      }),
      loadSession: vi.fn(async () => ({ config: [], commands: [] })),
      prompt: vi.fn(async (_sid: string, content: Array<{ type: string; text?: string }>) => {
        promptCalls.push(
          content
            .filter((part) => part.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('\n'),
        )
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      }),
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      kettu: true,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          mcpHttp: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const memory: SessionMemoryDeps = {
      enabled: memoryEnabled,
      botEnabled: botMemoryEnabled,
      index: async (project, tools, botMemory, botSession) =>
        indexText({
          project: project ? { name: path.basename(project), entries: [] } : null,
          global: [],
          tools,
          botMemory,
          botSession,
        }),
      botIndex: async () => '- [prefer-concise] Keep updates concise',
      save: async () => {
        throw new Error('unexpected save')
      },
      remove: async () => {
        throw new Error('unexpected remove')
      },
      undo: async () => 'gone',
    }

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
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
        list: () => [...registered.values()],
        find: (value: string) => registered.get(value),
        resolveDirectory: async (folder: string) => folder,
        add: async (folder: string) => {
          const item = { path: folder, name: path.basename(folder) }
          registered.set(folder, item)
          return item
        },
      } as unknown as Projects,
      scratch: {
        contains: (folder: string) => folder === scratchDir,
        create: async () => scratchDir,
      } as unknown as ScratchFolders,
      memory,
      mcp: {
        servers: () => [{ type: 'http', name: 'kettu', url: 'http://127.0.0.1:1/mcp' }],
        library: () => [],
        detached: () => {},
        turnEnded: () => {},
        guide: () => 'Kettu guide.',
      } as never,
      file: sessionsFile(tmpDir, () => {}),
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => ({ startModes: {} }) as never,
    })
    managers.push(sessions)
    return { sessions, attachCalls, promptCalls }
  }

  it('assembles project/bot split guidance for a local bot_work session bound to a registered project', async () => {
    const { sessions, attachCalls } = createHarness()
    await sessions.load()

    await sessions.createBotWorkSession({
      projectPath: registeredProject,
      agentId: 'claude-code',
      model: null,
      prompt: 'Inspect project tests',
      title: 'Inspect tests',
      level: 'read',
      bot: {
        botId: 'bot-orch',
        role: 'work',
        homeHostId: null,
        botName: 'Orchestrator',
        botHandle: 'orch',
        sourceKind: 'main',
      },
    })

    expect(attachCalls).toHaveLength(1)
    const memoryText = attachCalls[0]!.memory?.text ?? ''
    expect(memoryText).toContain('<kettu-bot-memory bot="Orchestrator">')
    expect(memoryText).toContain(botMemoryOnFinish(false, true))
    expect(memoryText).toContain('Project memory (project-alpha):')
    expect(attachCalls[0]!.systemPromptAppend).toContain(botMemoryOnFinish(false, true))
  })

  it.each<BotRequestSourceKind>(['channel', 'routine', 'webhook'])(
    'keeps external confirmation semantics when a registered-project bot_work session is triggered by %s',
    async (sourceKind) => {
      const { sessions, attachCalls } = createHarness()
      await sessions.load()

      const { sessionId } = await sessions.createBotWorkSession({
        projectPath: registeredProject,
        agentId: 'claude-code',
        model: null,
        prompt: 'Handle external trigger',
        title: `External ${sourceKind}`,
        level: 'read',
        bot: {
          botId: 'bot-orch',
          role: 'work',
          homeHostId: null,
          botName: 'Orchestrator',
          botHandle: 'orch',
          sourceKind,
        },
      })

      expect(sessions.isExternalBotSession(sessionId)).toBe(true)
      expect(attachCalls).toHaveLength(1)
      const memoryText = attachCalls[0]!.memory?.text ?? ''
      expect(memoryText).toContain(botMemoryOnFinish(true, true))
      expect(memoryText).not.toContain(botMemoryOnFinish(false, true))
    },
  )

  it('keeps layer bot guidance for project-less bot_work sessions (extra folders and scratch dirs)', async () => {
    const { sessions, attachCalls } = createHarness()
    await sessions.load()

    await sessions.createBotWorkSession({
      projectPath: extraFolder,
      registerProject: false,
      agentId: 'claude-code',
      model: null,
      prompt: 'Summarize notes',
      title: 'Extra folder job',
      level: 'read',
      bot: {
        botId: 'bot-orch',
        role: 'work',
        homeHostId: null,
        botName: 'Orchestrator',
        botHandle: 'orch',
        sourceKind: 'main',
      },
    })

    await sessions.createBotWorkSession({
      projectPath: scratchDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Process webhook event',
      title: 'Scratch webhook job',
      level: 'read',
      bot: {
        botId: 'bot-orch',
        role: 'work',
        homeHostId: null,
        botName: 'Orchestrator',
        botHandle: 'orch',
        sourceKind: 'webhook',
      },
    })

    expect(attachCalls).toHaveLength(2)
    const extraMem = attachCalls[0]!.memory?.text ?? ''
    expect(extraMem).toContain(botMemoryOnFinish(false, false))
    expect(extraMem).toContain('This session has no project, so it has only global memory.')
    expect(extraMem).not.toContain('layer "project"')

    const scratchMem = attachCalls[1]!.memory?.text ?? ''
    expect(scratchMem).toContain(botMemoryOnFinish(true, false))
    expect(scratchMem).toContain('This session has no project, so it has only global memory.')
    expect(scratchMem).not.toContain('layer "project"')
  })

  it('applies the same project and external routing for remote bot_work sessions via sessions.create', async () => {
    const { sessions, attachCalls } = createHarness()
    await sessions.load()

    await sessions.create({
      agentId: 'claude-code',
      projectPath: registeredProject,
      prompt: [{ type: 'text', text: 'Remote project task' }],
      bot: {
        botId: 'bot-remote',
        role: 'work',
        homeHostId: 'host-home',
        botName: 'RemoteBot',
        botHandle: 'remote',
        sourceKind: 'channel',
      },
    })

    await sessions.create({
      agentId: 'claude-code',
      projectPath: null,
      prompt: [{ type: 'text', text: 'Remote scratch task' }],
      bot: {
        botId: 'bot-remote',
        role: 'work',
        homeHostId: 'host-home',
        botName: 'RemoteBot',
        botHandle: 'remote',
        sourceKind: 'main',
      },
    })

    expect(attachCalls).toHaveLength(2)
    expect(attachCalls[0]!.memory?.text).toContain(botMemoryOnFinish(true, true))
    expect(attachCalls[1]!.memory?.text).toContain(botMemoryOnFinish(false, false))
  })

  it('injects the routed guidance through aheadText for harnesses without ownInstructions', async () => {
    const { sessions, promptCalls } = createHarness({ ownInstructions: false })
    await sessions.load()

    await sessions.createBotWorkSession({
      projectPath: registeredProject,
      agentId: 'claude-code',
      model: null,
      prompt: 'Check build scripts',
      title: 'Ahead text check',
      level: 'read',
      bot: {
        botId: 'bot-orch',
        role: 'work',
        homeHostId: null,
        botName: 'Orchestrator',
        botHandle: 'orch',
        sourceKind: 'main',
      },
    })

    await vi.waitFor(() => expect(promptCalls).toHaveLength(1))
    expect(promptCalls[0]).toContain('<kettu-bot-memory bot="Orchestrator">')
    expect(promptCalls[0]).toContain(botMemoryOnFinish(false, true))
  })

  it('does not inject <kettu-bot-memory> or botMemoryOnFinish into bot_main sessions', async () => {
    const { sessions, attachCalls } = createHarness()
    await sessions.load()

    await sessions.createBotMainSession({
      workspaceDir: botFolder,
      workspaceScoped: false,
      title: 'Orchestrator',
      bot: {
        id: 'bot-orch',
        name: 'Orchestrator',
        handle: 'orch',
        description: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        grants: [],
        limits: {
          maxConcurrent: 3,
          maxDaily: 50,
          timeLimitMinutes: 60,
          maxUnattendedRounds: 10,
        },
        paused: false,
        mainSessionId: null,
        createdAt: 1,
        updatedAt: 1,
      },
    })

    expect(attachCalls).toHaveLength(1)
    const memoryText = attachCalls[0]!.memory?.text ?? ''
    expect(memoryText).not.toContain('<kettu-bot-memory')
    expect(memoryText).not.toContain('When this work is done, in the same last turn')
  })

  it('keeps Bot memory active for bot_main and bot_work while leaving regular sessions untouched when memory.enabled is off and botEnabled is on (#6496)', async () => {
    const { sessions, attachCalls } = createHarness({
      memoryEnabled: false,
      botMemoryEnabled: true,
    })
    await sessions.load()

    // 1. Regular project session receives NO Kettu memory so native CLI memory stays untouched.
    await sessions.create({
      agentId: 'claude-code',
      projectPath: registeredProject,
      prompt: [{ type: 'text', text: 'Regular project prompt' }],
    })
    expect(attachCalls).toHaveLength(1)
    expect(attachCalls[0]!.memory).toBeUndefined()

    // 2. bot_main session receives bot-only <kettu-memory> guidance without global/project entries.
    await sessions.createBotMainSession({
      workspaceDir: botFolder,
      workspaceScoped: false,
      title: 'Orchestrator',
      bot: {
        id: 'bot-orch',
        name: 'Orchestrator',
        handle: 'orch',
        description: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        grants: [],
        limits: {
          maxConcurrent: 3,
          maxDaily: 50,
          timeLimitMinutes: 60,
          maxUnattendedRounds: 10,
        },
        paused: false,
        mainSessionId: null,
        createdAt: 1,
        updatedAt: 1,
      },
    })
    expect(attachCalls).toHaveLength(2)
    const mainMemory = attachCalls[1]!.memory?.text ?? ''
    expect(mainMemory).toContain('<kettu-memory>')
    expect(mainMemory).toContain('global and project memory are turned off')
    expect(mainMemory).toContain('Only layer "bot" is enabled in this session.')
    expect(mainMemory).not.toContain('Project memory')
    expect(mainMemory).not.toContain('Global memory')
    expect(mainMemory).not.toContain('<kettu-bot-memory')

    // 3. bot_work session bound to a registered project receives <kettu-bot-memory> routed strictly to layer bot.
    await sessions.createBotWorkSession({
      projectPath: registeredProject,
      agentId: 'claude-code',
      model: null,
      prompt: 'Inspect project tests',
      title: 'Inspect tests',
      level: 'read',
      bot: {
        botId: 'bot-orch',
        role: 'work',
        homeHostId: null,
        botName: 'Orchestrator',
        botHandle: 'orch',
        sourceKind: 'main',
      },
    })
    expect(attachCalls).toHaveLength(3)
    const workMemory = attachCalls[2]!.memory?.text ?? ''
    expect(workMemory).toContain('<kettu-bot-memory bot="Orchestrator">')
    expect(workMemory).toContain('- [prefer-concise] Keep updates concise')
    expect(workMemory).toContain(botMemoryOnFinish(false, false))
    expect(workMemory).not.toContain('layer "project"')
    expect(workMemory).not.toContain('Project memory (project-alpha):')
    expect(workMemory).not.toContain('Global memory (')
  })

  it('omits <kettu-bot-memory> and botMemoryOnFinish when memory.enabled is on and botEnabled is off (#6496)', async () => {
    const { sessions, attachCalls } = createHarness({
      memoryEnabled: true,
      botMemoryEnabled: false,
    })
    await sessions.load()

    await sessions.createBotWorkSession({
      projectPath: registeredProject,
      agentId: 'claude-code',
      model: null,
      prompt: 'Inspect project tests',
      title: 'Inspect tests',
      level: 'read',
      bot: {
        botId: 'bot-orch',
        role: 'work',
        homeHostId: null,
        botName: 'Orchestrator',
        botHandle: 'orch',
        sourceKind: 'main',
      },
    })
    expect(attachCalls).toHaveLength(1)
    const workMemory = attachCalls[0]!.memory?.text ?? ''
    expect(workMemory).toContain('Project memory (project-alpha):')
    expect(workMemory).toContain("ROLE.md, the owner's requests, and project files")
    expect(workMemory).toContain('Global memory (about the owner):')
    expect(workMemory).not.toContain('<kettu-bot-memory')
    expect(workMemory).not.toContain('When this work is done, in the same last turn')
  })

  it('omits memory from all sessions when both memory.enabled and botEnabled are off (#6496)', async () => {
    const { sessions, attachCalls } = createHarness({
      memoryEnabled: false,
      botMemoryEnabled: false,
    })
    await sessions.load()

    await sessions.createBotWorkSession({
      projectPath: registeredProject,
      agentId: 'claude-code',
      model: null,
      prompt: 'Inspect project tests',
      title: 'Inspect tests',
      level: 'read',
      bot: {
        botId: 'bot-orch',
        role: 'work',
        homeHostId: null,
        botName: 'Orchestrator',
        botHandle: 'orch',
        sourceKind: 'main',
      },
    })
    expect(attachCalls).toHaveLength(1)
    expect(attachCalls[0]!.memory).toBeUndefined()
  })
})

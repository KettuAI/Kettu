import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { botChats, type BotRequest } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentManager } from '../agents'
import { BotManager } from '../bots/manager'
import type { BotSessionBridge } from '../bots/manager-deps'
import type { AgentConnection, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { renameSessionByAgentWithSync, renameSessionWithSync } from '../host/session-changes'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { sendsFile } from '../sends'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps, ToolSession } from '../session-tools/types'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents } from './deps'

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

const tempDirs: string[] = []
const sessionManagers: SessionManager[] = []
const botManagers: BotManager[] = []

afterEach(async () => {
  for (const mgr of botManagers.splice(0)) {
    await mgr.dispose()
  }
  for (const mgr of sessionManagers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createSessionHarness(options?: {
  onStepRenamed?: (sessionId: string, title: string | null) => void
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-rename-sync-'))
  tempDirs.push(dir)
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const makeConfig = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
  ]

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async () => ({ sessionId: `acp-${++seq}`, config: makeConfig() }),
    resumeSession: async () => ({ config: makeConfig() }),
    closeSession: async () => {},
    prompt: async () =>
      ({ stopReason: 'end_turn', tokens: null, models: [] }) satisfies PromptResult,
    cancel: async () => {},
    register: (acpId, target) => targets.set(acpId, target),
    unregister: (acpId) => targets.delete(acpId),
    reopen: () => {},
  }

  const runtime = {
    agentId: 'claude-code' as AgentId,
    init: {
      capabilities: {
        loadSession: false,
        resumeSession: true,
        closeSession: true,
        deleteSession: false,
        forkSession: false,
        listSessions: false,
        prompt: { image: false },
      },
    },
    connection: connection as AgentConnection,
  }

  const agents = {
    has: (id: AgentId) => id === 'claude-code',
    name: () => 'Claude Code',
    isDisabled: () => false,
    assertEnabled: () => {},
    offersFullAccess: () => false,
    runtime: (id: AgentId) => (id === 'claude-code' ? runtime : null),
    ensureReady: async () => runtime,
    whileOpening: (_id: AgentId, p: Promise<unknown>) => p,
    runningConfig: () => null,
    restoreConfig: (_id: AgentId, config: ConfigOption[]) => config,
    sessionsChanged: () => {},
    sessionActivityChanged: () => {},
    signedIn: () => {},
    authRequired: () => {},
    status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
    statuses: () => [],
  } as unknown as AgentManager

  const projects = {
    resolveDirectory: async (p: string) => p,
    resolve: () => repoDir,
    add: async () => {},
    touch: async () => {},
    find: () => null,
    contains: () => true,
    has: () => true,
    list: () => [],
    isArchived: () => false,
  } as unknown as Projects

  const scratch = {
    has: () => false,
    contains: () => false,
    create: async () => dir,
    remove: async () => {},
    pathOf: () => path.join(dir, 'scratch'),
  } as unknown as ScratchFolders

  const events = new Proxy(
    {
      frontDevices: () => [],
      hostFront: () => false,
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target]
        return () => {}
      },
    },
  ) as unknown as SessionEvents

  const taskHooks = {
    current: options?.onStepRenamed
      ? {
          stepRenamed: options.onStepRenamed,
        }
      : undefined,
  }

  const sessions = new SessionManager({
    agents,
    projects,
    scratch,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    sends: sendsFile(dir, () => {}),
    portOpen: () => true,
    reportsDir: path.join(dir, 'reports'),
    git: () => null,
    threads: null,
    diagnostics: new Diagnostics(),
    events,
    platform: 'darwin',
    task: taskHooks as never,
    settings: () =>
      ({
        startModes: {},
        sessionTitles: false,
        promptSuggestions: false,
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
  })
  sessionManagers.push(sessions)
  await sessions.load()
  return { dir, repoDir, sessions }
}

async function createBotHarness(dir: string, sessions: SessionManager, repoDir: string) {
  let chatSeq = 0
  let workSeq = 0
  const emittedRequests: BotRequest[] = []
  const receiptUpserts: { chatSessionId: string; requestId: string; title: string }[] = []
  const botRefs = new Map<string, { botId: string; requestId?: string; role?: 'main' | 'work' }>()
  const sessionTitles = new Map<string, string>()

  const bridge: BotSessionBridge = {
    createMainSession: vi.fn(async ({ bot, title }) => {
      const created = await sessions.create({
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: `Main ${++chatSeq}` }],
      })
      botRefs.set(created.id, { botId: bot.id, role: 'main' })
      sessionTitles.set(created.id, title)
      return { sessionId: created.id }
    }),
    createWorkSession: vi.fn(async ({ bot, title }) => {
      const created = await sessions.create({
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: `Work ${++workSeq}` }],
      })
      sessions.renameByAgent(created.id, title)
      botRefs.set(created.id, { botId: bot.botId, requestId: bot.requestId, role: 'work' })
      sessionTitles.set(created.id, title)
      return { sessionId: created.id, branch: null, worktree: false }
    }),
    sendMessage: vi.fn(async () => {}),
    readLatestReply: vi.fn(async () => 'Done.'),
    upsertReceiptJob: vi.fn((chatSessionId, _botId, job) => {
      receiptUpserts.push({ chatSessionId, requestId: job.requestId, title: job.title })
    }),
    upsertRequestCard: vi.fn(async () => {}),
    stopSession: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    countBotWorkSessions: () => 0,
    isBotMainNonEmpty: () => true,
    hasActiveMainSession: (sessionId, botId) => botRefs.get(sessionId)?.botId === botId,
    isSessionRunning: () => false,
    addHandoffEntry: () => null,
    updateHandoffEntry: () => {},
    renameSession: vi.fn((sessionId, title) => {
      sessions.rename(sessionId, title)
    }),
    sessionTitle: vi.fn(
      (sessionId) => sessions.sessionTitle(sessionId) ?? sessionTitles.get(sessionId) ?? null,
    ),
    botRefOf: vi.fn((sessionId) => {
      const ref = botRefs.get(sessionId)
      return ref
        ? {
            botId: ref.botId,
            botName: 'IssueBot',
            requestId: ref.requestId,
            role: ref.role ?? 'work',
          }
        : null
    }),
  }

  const makeManager = () => {
    const manager = new BotManager({
      userDataPath: dir,
      platform: 'darwin',
      hostName: () => 'Test Mac',
      settings: makeHostSettings,
      projects: () => [{ path: repoDir, name: 'repo', missing: false, lastOpenedAt: 1 }],
      agents: () => [
        {
          id: 'claude-code',
          name: 'Claude Code',
          state: 'ready',
          kettuServer: { runs: true },
          capabilities: { mcpHttp: true },
        } as never,
      ],
      sessions: bridge,
      remote: vi.fn(async (call) => {
        if (call.kind === 'list_targets') {
          return {
            ok: true as const,
            data: [
              {
                hostId: 'peer-1',
                name: 'Peer Mac',
                platform: 'darwin',
                online: true,
                projects: [{ path: '/remote/repo', name: 'remote-repo' }],
                agents: [
                  {
                    id: 'claude-code',
                    name: 'Claude Code',
                    ready: true,
                    mcp: true,
                  },
                ],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ],
          }
        }
        return {
          ok: true as const,
          data: { sessionId: 'remote-sess-1', branch: null, worktree: false },
        }
      }),
      emit: (event) => {
        if (event.type === 'bot.request') emittedRequests.push(event.request)
      },
      log: () => {},
    })
    botManagers.push(manager)
    return manager
  }

  const bots = makeManager()
  return { bots, makeManager, emittedRequests, receiptUpserts }
}

describe('session rename propagation across Bot requests, Bot chats, and workflow steps (#12882)', () => {
  it('syncs rename_session, sessions.toolRename, and sessions.rename into BotRequest.title, BotChat.title, and dispatch cards', async () => {
    const { dir, repoDir, sessions } = await createSessionHarness()
    const { bots, makeManager, emittedRequests, receiptUpserts } = await createBotHarness(
      dir,
      sessions,
      repoDir,
    )

    const bot = await bots.create({
      name: 'IssueBot',
      handle: 'issue-bot',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: repoDir, level: 'commands' },
        { kind: 'project', hostId: 'peer-1', path: '/remote/repo', level: 'commands' },
      ],
    })
    const main = await bots.sendMain({ botId: bot.id, text: 'Start' })
    const work = await bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repoDir,
      title: 'Original work title',
      prompt: 'Do the task',
      source: { kind: 'main', sessionId: main.sessionId, hostId: null },
    })
    expect(work.sessionId).toBeTruthy()
    const workSessionId = work.sessionId!

    const findRequest = async (mgr: BotManager, id: string) =>
      (await mgr.list()).requests.find((req) => req.id === id)

    // 1. rename_session targeting own work session updates SessionSummary.title, BotRequest.title, and receipt card.
    emittedRequests.length = 0
    receiptUpserts.length = 0
    await renameSessionByAgentWithSync(sessions, bots, workSessionId, 'Renamed by self tool', {
      ownSession: true,
    })
    expect(sessions.summary(workSessionId).title).toBe('Renamed by self tool')
    expect((await findRequest(bots, work.id))?.title).toBe('Renamed by self tool')
    expect(emittedRequests.at(-1)).toMatchObject({ id: work.id, title: 'Renamed by self tool' })
    expect(receiptUpserts.at(-1)).toMatchObject({
      chatSessionId: main.sessionId,
      requestId: work.id,
      title: 'Renamed by self tool',
    })

    // 2. rename_session from another session must NOT overwrite customTitle OR BotRequest.title.
    await renameSessionByAgentWithSync(sessions, bots, workSessionId, 'Other agent attempt')
    expect(sessions.summary(workSessionId).title).toBe('Renamed by self tool')
    expect((await findRequest(bots, work.id))?.title).toBe('Renamed by self tool')

    // 3. sessions.toolRename / sessions.rename propagates into BotRequest.title and BotChat.title.
    await renameSessionWithSync(sessions, bots, workSessionId, 'Renamed via toolRename')
    expect(sessions.summary(workSessionId).title).toBe('Renamed via toolRename')
    expect((await findRequest(bots, work.id))?.title).toBe('Renamed via toolRename')

    await renameSessionWithSync(sessions, bots, main.sessionId, 'Renamed main chat')
    expect(sessions.summary(main.sessionId).title).toBe('Renamed main chat')
    expect(
      botChats(await bots.get(bot.id)).find((c) => c.sessionId === main.sessionId)?.title,
    ).toBe('Renamed main chat')

    // 4. Clearing customTitle (null) restores BotRequest.title from the session title rather than blanking it.
    await renameSessionWithSync(sessions, bots, workSessionId, null)
    expect((await findRequest(bots, work.id))?.title).toBe('Original work title')

    // 5. Remote BotRequest title syncs when targetHostId is supplied.
    const remoteWork = await bots.dispatch({
      botId: bot.id,
      targetHostId: 'peer-1',
      projectPath: '/remote/repo',
      title: 'Remote original',
      prompt: 'Run remotely',
      source: { kind: 'main', sessionId: main.sessionId, hostId: null },
    })
    expect(remoteWork.sessionId).toBe('remote-sess-1')
    await bots.syncChatRenamedFromSession('remote-sess-1', 'Remote renamed', 'peer-1')
    expect((await findRequest(bots, remoteWork.id))?.title).toBe('Remote renamed')

    // 6. Persisted changes survive BotManager reload.
    await renameSessionWithSync(sessions, bots, workSessionId, 'Persisted work title')
    const reloaded = makeManager()
    expect((await findRequest(reloaded, work.id))?.title).toBe('Persisted work title')
    expect((await findRequest(reloaded, remoteWork.id))?.title).toBe('Remote renamed')
    expect(
      botChats(await reloaded.get(bot.id)).find((c) => c.sessionId === main.sessionId)?.title,
    ).toBe('Renamed main chat')
  })

  it('propagates rename_session (own and other session) and sessions.rename into workflow step titles', async () => {
    const stepRenames: { sessionId: string; title: string | null }[] = []
    const { repoDir, sessions } = await createSessionHarness({
      onStepRenamed: (sessionId, title) => stepRenames.push({ sessionId, title }),
    })

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Run step' }],
    })
    const internal = sessions as unknown as {
      records: Map<string, { origin: string; task?: Record<string, unknown>; title: string | null }>
      live: Map<
        string,
        { record: { origin: string; task?: Record<string, unknown>; title: string | null } }
      >
    }
    const taskMeta = {
      taskId: 'task-1',
      taskTitle: 'Ship feature',
      workflowName: 'Ship',
      stepId: 'research',
      stepName: 'Research',
      stepPrefix: '01 Research',
      round: 1,
      generatedTitle: 'Initial step',
    }
    const liveRec = internal.live.get(created.id)?.record
    if (liveRec) {
      liveRec.origin = 'task'
      liveRec.task = { ...taskMeta }
    }
    const storedRec = internal.records.get(created.id)
    if (storedRec) {
      storedRec.origin = 'task'
      storedRec.task = { ...taskMeta }
    }

    // Another agent renames the step session via rename_session (`ownSession: false`).
    expect(sessions.renameByAgent(created.id, 'Deep dive findings')).toBe(true)
    expect(sessions.summary(created.id).task?.generatedTitle).toBe('Deep dive findings')
    expect(sessions.summary(created.id).task?.titleLocked).toBe(true)
    expect(stepRenames.at(-1)).toEqual({ sessionId: created.id, title: 'Deep dive findings' })

    // Locked task title rejects another non-ownSession agent rename, while ownSession rename updates it.
    expect(sessions.renameByAgent(created.id, 'Should not overwrite')).toBe(false)
    expect(sessions.renameByAgent(created.id, 'Self updated step', { ownSession: true })).toBe(true)
    expect(sessions.summary(created.id).title).toBe('Self updated step')
    expect(sessions.summary(created.id).task?.generatedTitle).toBe('Self updated step')
    expect(stepRenames.at(-1)).toEqual({ sessionId: created.id, title: 'Self updated step' })
  })

  it('awaits local rename and invokes onRemoteRenamed after remote rename_session', async () => {
    const order: string[] = []
    const remoteRenamed: { hostId: string; sessionId: string; title: string }[] = []
    const callerSession: ToolSession = {
      id: 'sess-1',
      acpSessionId: 'acp-1',
      agentId: 'claude-code',
      projectPath: '/repo',
      title: 'Old Title',
      status: 'ready',
      parentId: null,
      origin: 'bot_work',
      archived: false,
      createdAt: 1,
      updatedAt: 1,
      startedBy: null,
    }

    const deps = {
      info: (id: string) => (id === 'sess-1' ? callerSession : null),
      list: () => [callerSession],
      lastReply: async () => null,
      history: async () => ({ turns: [], total: 0 }),
      rename: async (_id: string, title: string) => {
        await Promise.resolve()
        callerSession.title = title
        order.push(`local:${title}`)
      },
      onRemoteRenamed: async (hostId: string, sessionId: string, title: string) => {
        remoteRenamed.push({ hostId, sessionId, title })
      },
      work: () => [],
      archiveAfterTurn: () => {},
      archiveNow: async () => {},
      unarchive: async () => {},
      markRead: () => ({ id: 'sess-1', alreadyRead: true, deferred: false }),
      start: async () => 'sess-2',
      carried: () => ({}),
      agentOptions: () => null,
      readOptions: async () => {},
      choices: async () => ({ model: null, effort: null }),
      held: () => false,
      send: async () => ({ state: 'sent' as const }),
      stop: async () => ({ stopped: [], skipped: [] }),
      started: () => [],
      limits: () => ({ working: null, reports: null, unarchived: null }),
      agentName: () => 'Claude Code',
      agents: () => [],
      dispatcher: {
        resolveHost: async () => ({ hostId: 'peer-1', name: 'Peer Mac', online: true }),
        renameRemoteSession: async () => {},
        inspectRemoteSession: async () => ({
          summary: {
            id: 'remote-1',
            agentId: 'claude-code',
            projectPath: '/remote/repo',
            title: 'Remote New',
            status: 'ready',
            parentId: null,
            origin: 'bot_work',
            archivedAt: null,
            createdAt: 1,
            updatedAt: 2,
          },
          runningWork: [],
        }),
        isRemoteStartedBy: () => false,
      },
    } as unknown as SessionToolsDeps

    const tools = new SessionTools(deps)
    const localResult = await tools.call(
      { sessionId: 'sess-1', project: '/repo' },
      'rename_session',
      { title: 'New Local Title' },
    )
    expect(localResult.isError).not.toBe(true)
    expect(order).toEqual(['local:New Local Title'])
    expect(callerSession.title).toBe('New Local Title')

    const remoteResult = await tools.call(
      { sessionId: 'sess-1', project: '/repo' },
      'rename_session',
      { host: 'peer-1', id: 'remote-1', title: 'Remote New' },
    )
    expect(remoteResult.isError).not.toBe(true)
    expect(remoteRenamed).toEqual([
      { hostId: 'peer-1', sessionId: 'remote-1', title: 'Remote New' },
    ])
  })
})

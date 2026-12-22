import { access, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, HostEvent, Project } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import { DEFAULT_BOT_LIMITS, type Bot, type BotRemoteAnswer, type BotView } from '@shared/bots'
import { botWorktreeForLevel, removeBotMcpToolGrant } from '@shared/bot-grants'
import { KETTU_ALLOW_BOT_MCP_OPTION_ID } from '@shared/permission-modes'
import type { Routine } from '@shared/routines'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { PermissionOption, StopReason, ToolEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { PermissionRequest, PromptBlock, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { SESSION_TIMINGS, type SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { QuietBotManager } from '../testing/bot-manager'
import { tempFolder } from '../testing/temp'
import type { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import {
  BotTools,
  REGISTER_PROJECT,
  REQUEST_BOT_TARGET_ACCESS,
  UNREGISTER_PROJECT,
  UPDATE_BOT,
  botToolsForRole,
  isBotToolAllowedForRole,
  type BotAnswer,
  type BotTargetAccessAnswer,
  type BotTargetAccessAsk,
} from './tools'

const ALLOW_AND_DENY: PermissionOption[] = [
  { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
]

function makeHostSettings(overrides: Partial<HostSettings> = {}): HostSettings {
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
    strictPermissions: false,
    lightModel: { mode: 'small' },
    defaultAgent: 'claude-code',
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
    ...overrides,
  }
}

function fakeAgentStatus(id: AgentId, name: string): AgentStatus {
  return {
    id,
    name,
    harnessId: id as AgentStatus['harnessId'],
    harnessName: name,
    isDefault: id === 'claude-code',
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

function makeMcpPermissionRequest(params: {
  id: string
  server: string
  tool: string
  rawInput?: Record<string, unknown>
  elicitation?: PermissionRequest['elicitation']
  options?: PermissionOption[]
}): PermissionRequest {
  const entry: ToolEntry = {
    kind: 'tool',
    id: params.id,
    title: `mcp__${params.server}__${params.tool}`,
    toolKind: 'other',
    status: 'pending',
    content: [],
    locations: [],
    ...(params.rawInput ? { rawInput: JSON.stringify(params.rawInput) } : {}),
    permission: null,
    permissionResult: null,
  }
  return {
    toolCallId: `call-${params.id}`,
    toolEntryId: params.id,
    options: params.options ?? ALLOW_AND_DENY,
    mcpTool: {
      server: params.server,
      tool: params.tool,
      ...(params.rawInput ? { rawInput: params.rawInput } : {}),
    },
    ...(params.elicitation ? { elicitation: params.elicitation } : {}),
    output: {
      patches: [{ op: 'entry.add', entry }],
      effects: [],
    },
  }
}

function makeSessionBridge(): BotSessionBridge {
  let seq = 1
  return {
    createMainSession: async () => ({ sessionId: `bot-main-${seq++}` }),
    botMainSessions: () => [],
    chatSessionState: () => 'missing',
    sendMessage: async () => {},
    createWorkSession: async () => ({ sessionId: `bot-work-${seq++}`, branch: null }),
    stopSession: async () => {},
    deleteBotSessions: async () => [],
    markBotContextDirty: () => {},
    upsertReceiptJob: () => {},
    addHandoffEntry: () => `handoff-${seq++}`,
    updateHandoffEntry: () => {},
    countBotWorkSessions: () => 0,
    isSessionRunning: () => false,
    readLatestReply: async () => null,
    archiveSession: async () => {},
    deleteSession: async () => {},
  }
}

describe('Bot MCP tool grants (#4605), register_project (#4405), and compaction context (#4580)', () => {
  let tmpDir: string
  let fakeHome: string
  const sessionManagers: SessionManager[] = []
  const botManagers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await tempFolder('kettu-bot-mcp-')
    fakeHome = path.join(tmpDir, 'home')
    await mkdir(fakeHome, { recursive: true })
  })

  afterEach(async () => {
    // The Bot managers first: until disposed, they still open and change sessions, which a
    // session manager already flushed would write again as the folder goes.
    for (const bm of botManagers.splice(0)) {
      await bm.dispose()
    }
    for (const sm of sessionManagers.splice(0)) {
      sm.shutdown()
      await sm.flush()
    }
  })

  async function createBotManager(options?: {
    projects?: Project[]
    addProject?: (folderPath: string) => Promise<Project>
    removeProject?: (projectPath: string) => Promise<boolean>
    remoteTargets?: Array<{
      hostId: string
      name: string
      platform: 'darwin' | 'linux' | 'win32'
      online: boolean
      projects: Array<{ path: string; name: string }>
    }>
    markBotContextDirty?: (sessionId: string) => void
  }) {
    const projectList = options?.projects ?? []
    const events: HostEvent[] = []
    const addProject =
      options?.addProject ??
      vi.fn(async (folderPath: string): Promise<Project> => {
        const added: Project = {
          path: folderPath,
          name: path.basename(folderPath),
          missing: false,
          lastOpenedAt: Date.now(),
        }
        projectList.push(added)
        return added
      })
    const removeProject =
      options?.removeProject ??
      vi.fn(async (projectPath: string): Promise<boolean> => {
        const idx = projectList.findIndex((item) => item.path === projectPath)
        if (idx === -1) return false
        projectList.splice(idx, 1)
        return true
      })
    const sessionBridge = makeSessionBridge()
    if (options?.markBotContextDirty) {
      sessionBridge.markBotContextDirty = options.markBotContextDirty
    }
    const deps: BotManagerDeps = {
      userDataPath: path.join(tmpDir, 'user-data'),
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      homeDir: fakeHome,
      hostName: () => 'My Mac',
      locale: () => 'en',
      settings: () => makeHostSettings(),
      projects: () => [...projectList],
      addProject,
      removeProject,
      agents: () => [
        fakeAgentStatus('claude-code', 'Claude Code'),
        fakeAgentStatus('codex', 'Codex'),
      ],
      sessions: sessionBridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        if (call.kind === 'list_targets') return { ok: true, data: options?.remoteTargets ?? [] }
        return { ok: true, data: null }
      },
      emit: (event) => {
        events.push(event)
      },
      log: () => {},
    }
    const manager = new QuietBotManager(deps)
    await manager.load()
    botManagers.push(manager)
    return { manager, projectList, addProject, removeProject, events }
  }

  async function createSessionHarness(options: {
    botManager?: BotManager
    ownInstructions?: boolean
    botMainContext?: (botId: string, sessionId: string) => Promise<string | null>
    promptHandler?: (
      agentId: AgentId,
      acpSessionId: string,
      blocks: PromptBlock[],
      target: SessionTarget,
    ) => Promise<{ stopReason: StopReason; tokens: null; models: [] }>
    strictPermissions?: boolean
  }) {
    const targetsByAcp = new Map<string, SessionTarget>()
    const prompts: Array<{ agentId: AgentId; acpSessionId: string; text: string }> = []
    let acpSeq = 1

    const makeRuntime = (agentId: AgentId) => {
      const connection = {
        isClosed: false,
        ownInstructions: options.ownInstructions ?? false,
        closed: new Promise<void>(() => {}),
        register: (acpId: string, t: SessionTarget) => {
          targetsByAcp.set(acpId, t)
        },
        unregister: (acpId: string) => {
          targetsByAcp.delete(acpId)
        },
        reopen: () => {},
        newSession: async () => ({
          sessionId: `acp-${agentId}-${acpSeq++}`,
          config: [],
          commands: [{ name: 'compact', description: 'Compact context' }],
        }),
        loadSession: async () => ({
          config: [],
          commands: [{ name: 'compact', description: 'Compact context' }],
        }),
        setConfigOption: async () => [],
        setMode: async () => {},
        prompt: async (acpSessionId: string, blocks: PromptBlock[]) => {
          const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
          prompts.push({ agentId, acpSessionId, text })
          const target = targetsByAcp.get(acpSessionId)
          if (options.promptHandler && target) {
            return options.promptHandler(agentId, acpSessionId, blocks, target)
          }
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        },
        cancel: async () => {},
        closeSession: async () => {},
      }
      return {
        agentId,
        init: {
          version: '1.0.0',
          capabilities: {
            loadSession: true,
            closeSession: true,
            steering: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection,
      }
    }

    const runtimes = new Map<AgentId, ReturnType<typeof makeRuntime>>()
    const runtimeOf = (agentId: AgentId) => {
      let rt = runtimes.get(agentId)
      if (!rt) {
        rt = makeRuntime(agentId)
        runtimes.set(agentId, rt)
      }
      return rt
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
        status: (agentId: AgentId) => ({
          capabilities: runtimeOf(agentId).init.capabilities,
          limits: [],
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: (agentId: AgentId) => runtimeOf(agentId),
        ensureReady: async (agentId: AgentId) => runtimeOf(agentId),
        name: (agentId: AgentId) => (agentId === 'codex' ? 'Codex' : 'Claude Code'),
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
      file: sessionsFile(path.join(tmpDir, 'sessions'), () => {}),
      returned: returnedFile(path.join(tmpDir, 'sessions'), () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () =>
        makeHostSettings(
          options.strictPermissions !== undefined
            ? { strictPermissions: options.strictPermissions }
            : {},
        ),
      timings: { ...SESSION_TIMINGS, checkpointMs: 60_000 },
      botHasMcpToolGrant: options.botManager
        ? (botId, server, tool) => options.botManager!.hasMcpToolGrant(botId, server, tool)
        : undefined,
      grantBotMcpTool: options.botManager
        ? (botId, server, tool) => options.botManager!.grantMcpTool(botId, server, tool)
        : undefined,
      botMainContext: options.botMainContext,
    })
    await sessions.load()
    sessionManagers.push(sessions)
    return { sessions, targetsByAcp, prompts }
  }

  async function findToolEntry(
    sessions: SessionManager,
    sessionId: string,
    id: string,
  ): Promise<ToolEntry> {
    const snap = await sessions.snapshot(sessionId)
    const entry = snap.entries.find((e) => e.id === id)
    if (!entry || entry.kind !== 'tool') throw new Error(`Tool entry ${id} not found`)
    return entry
  }

  it('persists Bot-level MCP tool grant on approval, auto-approves across sessions/agents, isolates per Bot & tool, and revokes immediately (#4605)', async () => {
    const { manager } = await createBotManager()
    const botA = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [],
    })
    const botB = await manager.create({
      name: 'Other Bot',
      handle: 'other',
      agentId: 'claude-code',
      grants: [],
    })

    const { sessions, targetsByAcp } = await createSessionHarness({
      botManager: manager,
      strictPermissions: true,
    })
    const workspaceA = path.join(tmpDir, 'ws-a')
    const workspaceB = path.join(tmpDir, 'ws-b')
    await mkdir(workspaceA, { recursive: true })
    await mkdir(workspaceB, { recursive: true })

    const makeBotRecord = (view: BotView, agentId: AgentId): Bot => ({
      id: view.id,
      name: view.name,
      handle: view.handle,
      description: '',
      avatar: view.avatar,
      agentId,
      model: null,
      effort: null,
      grants: [],
      limits: view.limits,
      paused: false,
      mainSessionId: null,
      createdAt: view.createdAt,
      updatedAt: view.updatedAt,
    })

    // Session 1 for Bot A on Claude Code.
    const { sessionId: s1 } = await sessions.createBotMainSession({
      bot: makeBotRecord(botA, 'claude-code'),
      workspaceDir: workspaceA,
      workspaceScoped: true,
      title: botA.name,
    })
    const target1 = [...targetsByAcp.values()][0]!

    // 1. First call to Magpie routed query tool prompts and offers KETTU_ALLOW_BOT_MCP_OPTION_ID.
    const req1 = makeMcpPermissionRequest({
      id: 'tool:1',
      server: 'magpie',
      tool: 'call_tool',
      rawInput: { name: 'yunxiao__get_current_user', arguments: {} },
    })
    const answer1Promise = target1.requestPermission(req1, new AbortController().signal)
    const entry1 = await findToolEntry(sessions, s1, 'tool:1')
    expect(entry1.permission).not.toBeNull()
    expect(entry1.permission!.options.some((o) => o.id === KETTU_ALLOW_BOT_MCP_OPTION_ID)).toBe(
      true,
    )

    // User clicks "Always allow for this Bot" -> underlying harness receives allow-once AND grant persists on Bot A.
    await sessions.respond(s1, entry1.permission!.requestId, {
      optionId: KETTU_ALLOW_BOT_MCP_OPTION_ID,
    })
    await expect(answer1Promise).resolves.toEqual({ optionId: 'allow-once' })
    expect(manager.hasMcpToolGrant(botA.id, 'magpie', 'yunxiao__get_current_user')).toBe(true)
    expect(manager.hasMcpToolGrant(botB.id, 'magpie', 'yunxiao__get_current_user')).toBe(false)

    // 2. Bot A calling the SAME query tool in a NEW session AND after switching agent (codex) auto-approves immediately!
    const { sessionId: s2 } = await sessions.createBotMainSession({
      bot: makeBotRecord(botA, 'codex'),
      workspaceDir: workspaceA,
      workspaceScoped: true,
      title: botA.name,
    })
    const target2 = [...targetsByAcp.values()].at(-1)!
    const req2 = makeMcpPermissionRequest({
      id: 'tool:2',
      server: 'magpie',
      tool: 'call_tool',
      rawInput: { name: 'yunxiao__get_current_user', arguments: {} },
    })
    const answer2 = await target2.requestPermission(req2, new AbortController().signal)
    expect(answer2).toEqual({ optionId: 'allow-once' })
    const entry2 = await findToolEntry(sessions, s2, 'tool:2')
    expect(entry2.permission).toBeNull()
    expect(entry2.permissionResult).toMatchObject({ kind: 'allow_once', by: 'bot' })

    // 3. Bot A calling a WRITE tool via the same Magpie call_tool still prompts!
    const reqWrite = makeMcpPermissionRequest({
      id: 'tool:write',
      server: 'magpie',
      tool: 'call_tool',
      rawInput: { name: 'yunxiao__create_workitem', arguments: { title: 'Prod bug' } },
    })
    const writePromise = target2.requestPermission(reqWrite, new AbortController().signal)
    const entryWrite = await findToolEntry(sessions, s2, 'tool:write')
    expect(entryWrite.permission).not.toBeNull()
    expect(entryWrite.permission!.options.some((o) => o.id === KETTU_ALLOW_BOT_MCP_OPTION_ID)).toBe(
      true,
    )
    await sessions.respond(s2, entryWrite.permission!.requestId, { optionId: 'reject-once' })
    await expect(writePromise).resolves.toEqual({ optionId: 'reject-once' })

    // 4. Bot B calling the same query tool still prompts!
    const { sessionId: sB } = await sessions.createBotMainSession({
      bot: makeBotRecord(botB, 'claude-code'),
      workspaceDir: workspaceB,
      workspaceScoped: true,
      title: botB.name,
    })
    const targetB = [...targetsByAcp.values()].at(-1)!
    const reqB = makeMcpPermissionRequest({
      id: 'tool:b1',
      server: 'magpie',
      tool: 'call_tool',
      rawInput: { name: 'yunxiao__get_current_user', arguments: {} },
    })
    const bPromise = targetB.requestPermission(reqB, new AbortController().signal)
    const entryB = await findToolEntry(sessions, sB, 'tool:b1')
    expect(entryB.permission).not.toBeNull()
    await sessions.respond(sB, entryB.permission!.requestId, { optionId: 'reject-once' })
    await expect(bPromise).resolves.toEqual({ optionId: 'reject-once' })

    // 5. Revoking the grant on Bot A takes effect IMMEDIATELY in already-open session s2!
    await manager.revokeMcpToolGrant(botA.id, 'magpie', 'yunxiao__get_current_user')
    expect(manager.hasMcpToolGrant(botA.id, 'magpie', 'yunxiao__get_current_user')).toBe(false)
    const reqAfterRevoke = makeMcpPermissionRequest({
      id: 'tool:after-revoke',
      server: 'magpie',
      tool: 'call_tool',
      rawInput: { name: 'yunxiao__get_current_user', arguments: {} },
    })
    const afterRevokePromise = target2.requestPermission(
      reqAfterRevoke,
      new AbortController().signal,
    )
    const entryAfterRevoke = await findToolEntry(sessions, s2, 'tool:after-revoke')
    expect(entryAfterRevoke.permission).not.toBeNull()
    await sessions.respond(s2, entryAfterRevoke.permission!.requestId, { optionId: 'reject-once' })
    await expect(afterRevokePromise).resolves.toEqual({ optionId: 'reject-once' })

    // 6. Safety boundaries: run_code and elicitation NEVER auto-approve and NEVER offer KETTU_ALLOW_BOT_MCP_OPTION_ID.
    await manager.grantMcpTool(botA.id, 'magpie', 'run_code')
    const reqRunCode = makeMcpPermissionRequest({
      id: 'tool:run-code',
      server: 'magpie',
      tool: 'run_code',
      rawInput: { code: 'return 1' },
    })
    const runCodePromise = target2.requestPermission(reqRunCode, new AbortController().signal)
    const entryRunCode = await findToolEntry(sessions, s2, 'tool:run-code')
    expect(entryRunCode.permission).not.toBeNull()
    expect(
      entryRunCode.permission!.options.some((o) => o.id === KETTU_ALLOW_BOT_MCP_OPTION_ID),
    ).toBe(false)
    await sessions.respond(s2, entryRunCode.permission!.requestId, { optionId: 'reject-once' })
    await expect(runCodePromise).resolves.toEqual({ optionId: 'reject-once' })

    await manager.grantMcpTool(botA.id, 'github', 'login')
    const reqElicit = makeMcpPermissionRequest({
      id: 'tool:elicit',
      server: 'github',
      tool: 'login',
      elicitation: {
        kind: 'url',
        server: 'github',
        message: 'Sign in to GitHub',
        url: 'https://github.com/login',
      },
    })
    const elicitPromise = target2.requestPermission(reqElicit, new AbortController().signal)
    const entryElicit = await findToolEntry(sessions, s2, 'tool:elicit')
    expect(entryElicit.permission).not.toBeNull()
    expect(
      entryElicit.permission!.options.some((o) => o.id === KETTU_ALLOW_BOT_MCP_OPTION_ID),
    ).toBe(false)
    await sessions.respond(s2, entryElicit.permission!.requestId, { optionId: 'reject-once' })
    await expect(elicitPromise).resolves.toEqual({ optionId: 'reject-once' })
  })

  it('requires explicit user confirmation for register_project even in Full access, blocks unsafe paths, and cleanly promotes folders (#4405)', async () => {
    const newRepoDir = path.join(fakeHome, 'workspace', 'cloned-repo')
    const newRepoLinkDir = path.join(fakeHome, 'workspace', 'cloned-repo-link')
    const existingProjDir = path.join(fakeHome, 'workspace', 'existing-proj')
    const regularFile = path.join(fakeHome, 'workspace', 'readme.txt')
    await mkdir(newRepoDir, { recursive: true })
    await symlink(newRepoDir, newRepoLinkDir, process.platform === 'win32' ? 'junction' : 'dir')
    await mkdir(existingProjDir, { recursive: true })
    await writeFile(regularFile, 'hello')

    const { manager, projectList, addProject } = await createBotManager({
      projects: [{ path: existingProjDir, name: 'existing-proj', missing: false, lastOpenedAt: 1 }],
    })
    // Full access computer grant — register_project MUST STILL require explicit user confirmation!
    const fullBot = await manager.create({
      name: 'Full Bot',
      handle: 'fullbot',
      agentId: 'claude-code',
      grants: [
        { kind: 'computer', hostId: null, level: 'full' },
        { kind: 'folder', hostId: null, path: newRepoDir, level: 'read' },
        { kind: 'folder', hostId: null, path: newRepoLinkDir, level: 'read' },
      ],
    })
    const limitedBot = await manager.create({
      name: 'Scoped Bot',
      handle: 'scopedbot',
      agentId: 'claude-code',
      grants: [],
    })

    // Role visibility: register_project is exposed in bot_main and bot_work, not user/subagent/routine.
    expect(
      botToolsForRole({ origin: 'bot_main', isDerived: false }).some(
        (t) => t.name === REGISTER_PROJECT,
      ),
    ).toBe(true)
    expect(
      botToolsForRole({ origin: 'bot_work', isDerived: false }).some(
        (t) => t.name === REGISTER_PROJECT,
      ),
    ).toBe(true)
    expect(isBotToolAllowedForRole(REGISTER_PROJECT, { origin: 'user', isDerived: false })).toBe(
      false,
    )
    expect(isBotToolAllowedForRole(REGISTER_PROJECT, { origin: 'routine', isDerived: false })).toBe(
      false,
    )

    // Unsafe paths are strictly rejected before showing any confirmation card.
    for (const badPath of [
      '/',
      '/etc',
      fakeHome,
      path.join(tmpDir, 'user-data'),
      'relative/path',
      path.join(fakeHome, 'workspace', '..', 'escape'),
      path.join(fakeHome, 'workspace', 'does-not-exist'),
      regularFile,
    ]) {
      const inspected = await manager.inspectRegisterProject({
        botId: fullBot.id,
        path: badPath,
        reason: 'test',
      })
      expect(inspected.kind).toBe('denied')
    }

    // Already-registered project returns already_registered without asking.
    const already = await manager.inspectRegisterProject({
      botId: fullBot.id,
      path: existingProjDir,
      reason: 'already there',
    })
    expect(already.kind).toBe('already_registered')

    // Verify SessionManager.answerBotTargetAccess enforces registerProjectOnly & promotedProject cleanly.
    const { sessions } = await createSessionHarness({ botManager: manager })
    const wsDir = path.join(tmpDir, 'ws-reg')
    await mkdir(wsDir, { recursive: true })
    const { sessionId: regSessionId } = await sessions.createBotMainSession({
      bot: {
        id: fullBot.id,
        name: fullBot.name,
        handle: fullBot.handle,
        description: '',
        avatar: fullBot.avatar,
        agentId: 'claude-code',
        model: null,
        effort: null,
        grants: fullBot.grants,
        limits: fullBot.limits,
        paused: false,
        mainSessionId: null,
        createdAt: fullBot.createdAt,
        updatedAt: fullBot.updatedAt,
      },
      workspaceDir: wsDir,
      workspaceScoped: true,
      title: fullBot.name,
    })
    const cardCheck = await manager.inspectRegisterProject({
      botId: fullBot.id,
      path: newRepoDir,
      reason: 'Check SessionManager enforcement',
    })
    expect(cardCheck.kind).toBe('ask')
    if (cardCheck.kind !== 'ask') throw new Error('expected ask')
    const askedOnSession = sessions.botTargetAccessAsked(regSessionId, cardCheck.card, 60_000)
    expect(askedOnSession).not.toBeNull()
    expect(sessions.pendingBotTargetAsks(fullBot.id)).toEqual([
      expect.objectContaining({ entryId: askedOnSession!.entryId, registerProjectOnly: true }),
    ])
    // Reject allow_once and reject allow_permanent without registerProject: true on registerProjectOnly cards!
    expect(() =>
      sessions.answerBotTargetAccess(
        regSessionId,
        askedOnSession!.entryId,
        'allow_once',
        'selected_projects',
        [cardCheck.card.requestedProjectPath!],
      ),
    ).toThrow(/project/i)
    expect(() =>
      sessions.answerBotTargetAccess(
        regSessionId,
        askedOnSession!.entryId,
        'allow_permanent',
        'selected_projects',
        [cardCheck.card.requestedProjectPath!],
      ),
    ).toThrow(/project/i)
    // Accept allow_permanent with registerProject: true -> resolves with promotedProject: true!
    sessions.answerBotTargetAccess(
      regSessionId,
      askedOnSession!.entryId,
      'allow_permanent',
      'selected_projects',
      [cardCheck.card.requestedProjectPath!],
      undefined,
      'full',
      true,
    )
    await expect(askedOnSession!.answer).resolves.toMatchObject({
      decision: 'allow_permanent',
      promotedProject: true,
    })

    // Wire BotTools to test full confirmation card flow (decline + confirm + folder promotion).
    let pendingAnswer: ((answer: BotTargetAccessAnswer) => void) | null = null
    const asks: BotTargetAccessAsk[] = []
    const tools = new BotTools({
      list: () => manager.list(),
      get: (id) => manager.get(id),
      findByHandle: async (h) => {
        const found = manager.findByHandle(h)
        return found ? manager.get(found.id) : null
      },
      create: (d) => manager.create(d),
      update: (id, c) => manager.update(id, c),
      delete: (id) => manager.delete(id),
      inspectTargetAccess: (p) => manager.inspectTargetAccess(p),
      inspectRegisterProject: (p) => manager.inspectRegisterProject(p),
      applyTargetAccessGrant: (p) => manager.applyTargetAccessGrant(p),
      workOf: (id) => manager.workOf(id),
      handoff: vi.fn(),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: (sid) => (sid === 's-full' ? fullBot.id : limitedBot.id),
      sessionAgent: () => 'claude-code',
      agents: () => [fakeAgentStatus('claude-code', 'Claude Code')],
      ask: () => ({ entryId: 'c1', answer: new Promise<BotAnswer>(() => {}) }),
      settle: () => {},
      askTargetAccess: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: `ta-${asks.length}`,
          answer: new Promise<BotTargetAccessAnswer>((resolve) => {
            pendingAnswer = resolve
          }),
        }
      },
    })

    // 1. Even with Full access computer grant, register_project MUST ask and wait for user!
    const declinedCall = tools.call({ sessionId: 's-full', project: tmpDir }, REGISTER_PROJECT, {
      path: newRepoDir,
      reason: 'Newly cloned repository for upcoming PRs',
    })
    await vi.waitFor(() => expect(asks).toHaveLength(1))
    expect(asks[0]).toMatchObject({
      botId: fullBot.id,
      hostId: null,
      requestedFolder: true,
      registerProjectOnly: true,
    })
    // User declines -> projects.add is NOT called and grants remain untouched.
    pendingAnswer!({ decision: 'decline' })
    const declinedRes = await declinedCall
    expect(declinedRes.structuredContent).toMatchObject({
      outcome: 'decline',
      promotedProject: false,
    })
    expect(addProject).not.toHaveBeenCalled()
    expect(projectList.some((p) => p.path === newRepoDir)).toBe(false)

    // 2. User confirms -> registers project, inherits Full computer grant, and drops stale folder grant!
    const approvedCall = tools.call({ sessionId: 's-full', project: tmpDir }, REGISTER_PROJECT, {
      path: newRepoDir,
      reason: 'Newly cloned repository for upcoming PRs',
    })
    await vi.waitFor(() => expect(asks).toHaveLength(2))
    pendingAnswer!({
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: [asks[1]!.requestedProjectPath!],
      level: 'full',
      promotedProject: true,
    })
    const approvedRes = await approvedCall
    expect(approvedRes.structuredContent).toMatchObject({
      outcome: 'allow_permanent',
      promotedProject: true,
      level: 'full',
    })
    expect(addProject).toHaveBeenCalledTimes(1)
    const updatedFullBot = await manager.get(fullBot.id)
    expect(updatedFullBot.grants).toEqual([{ kind: 'computer', hostId: null, level: 'full' }])

    // 3. Scoped Bot without a computer grant using request_bot_target_access with "Add as project & allow":
    const anotherDir = path.join(fakeHome, 'workspace', 'another-repo')
    await mkdir(anotherDir, { recursive: true })
    const promoteCall = tools.call(
      { sessionId: 's-limited', project: tmpDir },
      REQUEST_BOT_TARGET_ACCESS,
      {
        hostId: null,
        projectPath: anotherDir,
        level: 'commands',
        reason: 'Need worktree access to build this repo',
      },
    )
    await vi.waitFor(() => expect(asks).toHaveLength(3))
    expect(asks[2]).toMatchObject({
      botId: limitedBot.id,
      hostId: null,
      requestedFolder: true,
    })
    expect(asks[2]!.registerProjectOnly).toBeUndefined()
    pendingAnswer!({
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: [asks[2]!.requestedProjectPath!],
      level: 'write',
      promotedProject: true,
    })
    const promoteRes = await promoteCall
    expect(promoteRes.structuredContent).toMatchObject({
      outcome: 'allow_permanent',
      promotedProject: true,
      level: 'write',
    })
    expect(addProject).toHaveBeenCalledTimes(2)
    const updatedLimitedBot = await manager.get(limitedBot.id)
    expect(updatedLimitedBot.grants).toEqual([
      expect.objectContaining({
        kind: 'project',
        hostId: null,
        level: 'full',
      }),
    ])

    // 4. update_bot refuses agent-proposed mcp_tool grants and preserves existing user-approved ones.
    await manager.grantMcpTool(limitedBot.id, 'magpie', 'yunxiao__get_current_user')
    const refusedMcpProposal = await tools.call(
      { sessionId: 's-limited', project: tmpDir },
      UPDATE_BOT,
      {
        bot: limitedBot.id,
        grants: [{ kind: 'mcp_tool', server: 'magpie', tool: 'yunxiao__delete_issue' }],
      },
    )
    expect(refusedMcpProposal.isError).toBe(true)

    let changeResolve: ((a: BotAnswer) => void) | null = null
    const updateTools = new BotTools({
      list: () => manager.list(),
      get: (id) => manager.get(id),
      findByHandle: async () => null,
      create: (d) => manager.create(d),
      update: (id, c) => manager.update(id, c),
      delete: (id) => manager.delete(id),
      workOf: async () => [],
      handoff: vi.fn(),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: () => limitedBot.id,
      sessionAgent: () => 'claude-code',
      agents: () => [fakeAgentStatus('claude-code', 'Claude Code')],
      ask: () => ({
        entryId: 'upd-1',
        answer: new Promise<BotAnswer>((resolve) => {
          changeResolve = resolve
        }),
      }),
      settle: () => {},
    })
    const updCall = updateTools.call({ sessionId: 's-limited', project: tmpDir }, UPDATE_BOT, {
      bot: limitedBot.id,
      grants: [{ kind: 'computer', hostId: null, level: 'read' }],
    })
    await vi.waitFor(() => expect(changeResolve).not.toBeNull())
    changeResolve!({ decision: 'confirm' })
    await updCall
    expect(manager.hasMcpToolGrant(limitedBot.id, 'magpie', 'yunxiao__get_current_user')).toBe(true)
  })

  it('re-injects refreshed Bot context on the next turn after bot_main compaction and keeps /compact pure (#4580)', async () => {
    let contextSeq = 0
    const workspaceDir = path.join(tmpDir, 'bot-compact-ws')
    await mkdir(workspaceDir, { recursive: true })

    let triggerCompactionOnPrompt = false
    const { sessions, prompts } = await createSessionHarness({
      ownInstructions: true,
      botMainContext: async () =>
        `<kettu-bot-context version="${++contextSeq}">Role + Memory dir + Active work</kettu-bot-context>`,
      promptHandler: async (_agentId, _acpSessionId, _blocks, target) => {
        if (triggerCompactionOnPrompt) {
          triggerCompactionOnPrompt = false
          target.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'compaction',
                  id: `compact:${prompts.length}`,
                  status: 'completed',
                  summary: 'Compacted earlier conversation',
                },
              },
            ],
            effects: [],
          })
        }
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const bot: Bot = {
      id: 'bot-compact-1',
      name: 'Memory Bot',
      handle: 'membot',
      description: '',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: 'claude-code',
      model: null,
      effort: null,
      grants: [],
      limits: { ...DEFAULT_BOT_LIMITS },
      paused: false,
      mainSessionId: null,
      createdAt: 1000,
      updatedAt: 1000,
    }
    const { sessionId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
    })

    // Turn 1: regular message (ownInstructions=true means harness owns initial instructions).
    await sessions.prompt(sessionId, [{ type: 'text', text: 'First question' }])
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    expect(prompts[0]!.text).toBe('First question')

    // Turn 2: manual /compact — must go as pure `/compact` with no suffix or prefix, and mark bot context dirty!
    const contextCallsBeforeCompact = contextSeq
    triggerCompactionOnPrompt = true
    await sessions.prompt(sessionId, [{ type: 'text', text: '/compact' }])
    await vi.waitFor(() => expect(prompts).toHaveLength(2))
    expect(prompts[1]!.text).toBe('/compact')

    // Turn 3: next user turn after compaction MUST re-inject freshly-fetched `<kettu-bot-context>`!
    await sessions.prompt(sessionId, [{ type: 'text', text: 'Continue after compact' }])
    await vi.waitFor(() => expect(prompts).toHaveLength(3))
    expect(prompts[2]!.text).toContain(
      `<kettu-bot-context version="${contextCallsBeforeCompact + 1}">`,
    )
    expect(prompts[2]!.text).toContain('Continue after compact')

    // Turn 4: subsequent turn does NOT redundantly re-inject bot context!
    await sessions.prompt(sessionId, [{ type: 'text', text: 'Normal follow-up' }])
    await vi.waitFor(() => expect(prompts).toHaveLength(4))
    expect(prompts[3]!.text).toBe('Normal follow-up')
  })

  it('auto-approves non-opaque third-party MCP tools in owner-direct bot_main when Strict permissions is off, while keeping run_code, elicitation, and external chats gated', async () => {
    const { manager } = await createBotManager()
    const bot = await manager.create({
      name: 'Relaxed Bot',
      handle: 'relaxed',
      agentId: 'claude-code',
      grants: [],
    })
    const workspaceDir = path.join(tmpDir, 'ws-relaxed')
    await mkdir(workspaceDir, { recursive: true })
    const { sessions, targetsByAcp } = await createSessionHarness({
      botManager: manager,
      strictPermissions: false,
    })

    const botRecord: Bot = {
      id: bot.id,
      name: bot.name,
      handle: bot.handle,
      description: '',
      avatar: bot.avatar,
      agentId: 'claude-code',
      model: null,
      effort: null,
      grants: [],
      limits: bot.limits,
      paused: false,
      mainSessionId: null,
      createdAt: bot.createdAt,
      updatedAt: bot.updatedAt,
    }

    const { sessionId: ownerMain } = await sessions.createBotMainSession({
      bot: botRecord,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
    })
    const ownerTarget = [...targetsByAcp.values()][0]!

    // 1. Non-opaque third-party MCP tool auto-approves immediately in owner-direct bot_main.
    const allowed = await ownerTarget.requestPermission(
      makeMcpPermissionRequest({
        id: 'tool:relaxed-1',
        server: 'magpie',
        tool: 'call_tool',
        rawInput: { name: 'yunxiao__get_current_user', arguments: {} },
      }),
      new AbortController().signal,
    )
    expect(allowed).toEqual({ optionId: 'allow-once' })

    // 2. Opaque meta-tool (run_code) STILL prompts even when Strict permissions is off.
    const runCodeReq = makeMcpPermissionRequest({
      id: 'tool:relaxed-run-code',
      server: 'magpie',
      tool: 'run_code',
      rawInput: { code: 'return 1' },
    })
    const runCodePromise = ownerTarget.requestPermission(runCodeReq, new AbortController().signal)
    const runCodeEntry = await findToolEntry(sessions, ownerMain, 'tool:relaxed-run-code')
    expect(runCodeEntry.permission).not.toBeNull()
    await sessions.respond(ownerMain, runCodeEntry.permission!.requestId, {
      optionId: 'reject-once',
    })
    await expect(runCodePromise).resolves.toEqual({ optionId: 'reject-once' })

    // 3. External-channel Bot chat STILL prompts for third-party MCP even when Strict permissions is off.
    const { sessionId: channelMain } = await sessions.createBotMainSession({
      bot: botRecord,
      workspaceDir,
      workspaceScoped: true,
      title: 'External Group',
      outside: true,
    })
    const channelTarget = [...targetsByAcp.values()].at(-1)!
    const channelPromise = channelTarget.requestPermission(
      makeMcpPermissionRequest({
        id: 'tool:channel-1',
        server: 'magpie',
        tool: 'call_tool',
        rawInput: { name: 'yunxiao__get_current_user', arguments: {} },
      }),
      new AbortController().signal,
    )
    const channelEntry = await findToolEntry(sessions, channelMain, 'tool:channel-1')
    expect(channelEntry.permission).not.toBeNull()
    await sessions.respond(channelMain, channelEntry.permission!.requestId, {
      optionId: 'reject-once',
    })
    await expect(channelPromise).resolves.toEqual({ optionId: 'reject-once' })
  })

  it('reconciles matching local folder grants to project grants across all Bots when projects are registered (#5513)', async () => {
    const workspaceDir = path.join(fakeHome, 'workspace')
    const demoRepoDir = path.join(workspaceDir, 'demo-repo')
    const demoRepoLink = path.join(workspaceDir, 'demo-repo-link')
    const otherRepoDir = path.join(workspaceDir, 'other-repo')
    await mkdir(demoRepoDir, { recursive: true })
    await mkdir(otherRepoDir, { recursive: true })
    await symlink(demoRepoDir, demoRepoLink, process.platform === 'win32' ? 'junction' : 'dir')

    const { manager, projectList, events } = await createBotManager({
      projects: [],
      remoteTargets: [
        {
          hostId: 'remote-1',
          name: 'Build Box',
          platform: 'linux',
          online: true,
          projects: [{ path: '/srv/demo-repo', name: 'demo-repo' }],
        },
      ],
    })

    // Bot A: exact folder grant (commands) + unrelated folder grant.
    const botA = await manager.create({
      name: 'Bot A',
      handle: 'bota',
      agentId: 'claude-code',
      grants: [
        { kind: 'folder', hostId: null, hostName: 'My Mac', path: demoRepoDir, level: 'commands' },
        { kind: 'folder', hostId: null, hostName: 'My Mac', path: otherRepoDir, level: 'read' },
      ],
    })
    // Bot B: symlink folder grant pointing at demoRepoDir (write) + parent folder grant (read).
    const botB = await manager.create({
      name: 'Bot B',
      handle: 'botb',
      agentId: 'claude-code',
      grants: [
        { kind: 'folder', hostId: null, hostName: 'My Mac', path: demoRepoLink, level: 'write' },
        { kind: 'folder', hostId: null, hostName: 'My Mac', path: workspaceDir, level: 'read' },
      ],
    })
    // Bot C: equal/higher computer grant (full) + stale folder grant (commands) -> drops folder.
    const botC = await manager.create({
      name: 'Bot C',
      handle: 'botc',
      agentId: 'claude-code',
      grants: [
        { kind: 'computer', hostId: null, hostName: 'My Mac', level: 'full' },
        { kind: 'folder', hostId: null, hostName: 'My Mac', path: demoRepoDir, level: 'commands' },
      ],
    })
    // Bot D: lower computer grant (read) + higher folder grant (commands) -> upgrades to project (commands).
    const botD = await manager.create({
      name: 'Bot D',
      handle: 'botd',
      agentId: 'claude-code',
      grants: [
        { kind: 'computer', hostId: null, hostName: 'My Mac', level: 'read' },
        { kind: 'folder', hostId: null, hostName: 'My Mac', path: demoRepoDir, level: 'commands' },
      ],
    })

    // 1. Registering demoRepoDir (e.g. via projects.add / sidebar) reconciles all Bots cleanly.
    const registered: Project = {
      path: demoRepoDir,
      name: 'demo-repo',
      missing: false,
      lastOpenedAt: Date.now(),
    }
    projectList.push(registered)
    events.length = 0
    await manager.reconcileRegisteredProjects(projectList)

    expect((await manager.get(botA.id)).grants).toEqual([
      { kind: 'folder', hostId: null, hostName: 'My Mac', path: otherRepoDir, level: 'read' },
      {
        kind: 'project',
        hostId: null,
        hostName: 'My Mac',
        path: demoRepoDir,
        name: 'demo-repo',
        level: 'full',
      },
    ])
    // Symlink matched demoRepoDir via realpath and upgraded at exact level; parent folder untouched!
    expect((await manager.get(botB.id)).grants).toEqual([
      { kind: 'folder', hostId: null, hostName: 'My Mac', path: workspaceDir, level: 'read' },
      {
        kind: 'project',
        hostId: null,
        hostName: 'My Mac',
        path: demoRepoDir,
        name: 'demo-repo',
        level: 'full',
      },
    ])
    // Covered by higher computer grant -> stale folder grant dropped without adding duplicate project.
    expect((await manager.get(botC.id)).grants).toEqual([
      { kind: 'computer', hostId: null, hostName: 'My Mac', level: 'full' },
    ])
    // Higher folder grant over lower computer grant -> upgraded to project at commands (no downgrade).
    expect((await manager.get(botD.id)).grants).toEqual([
      { kind: 'computer', hostId: null, hostName: 'My Mac', level: 'read' },
      {
        kind: 'project',
        hostId: null,
        hostName: 'My Mac',
        path: demoRepoDir,
        name: 'demo-repo',
        level: 'full',
      },
    ])
    expect(events.filter((e) => e.type === 'bot.changed')).toHaveLength(4)

    // Reverse safety boundary: removing a project NEVER downgrades project grants back to folder.
    projectList.splice(0, projectList.length)
    await manager.reconcileRegisteredProjects(projectList)
    expect((await manager.get(botA.id)).grants.some((g) => g.kind === 'project')).toBe(true)

    // 2. Promoting otherRepoDir via Bot C's register_project ALSO upgrades peer Bot A's folder grant!
    await manager.applyTargetAccessGrant({
      botId: botC.id,
      sessionId: 's-promote',
      hostId: null,
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: [otherRepoDir],
      folder: { path: otherRepoDir, name: 'other-repo' },
      level: 'full',
      registerProject: true,
    })
    expect((await manager.get(botA.id)).grants).toEqual([
      {
        kind: 'project',
        hostId: null,
        hostName: 'My Mac',
        path: demoRepoDir,
        name: 'demo-repo',
        level: 'full',
      },
      expect.objectContaining({
        kind: 'project',
        hostId: null,
        name: 'other-repo',
        level: 'read',
      }),
    ])

    // 3. Approving a remote paired-host project access grant removes any same-path stale folder grant
    // and preserves the highest level (no duplicate folder + project entries).
    const remoteBot = await manager.create({
      name: 'Remote Bot',
      handle: 'remotebot',
      agentId: 'claude-code',
      grants: [
        {
          kind: 'folder',
          hostId: 'remote-1',
          hostName: 'Build Box',
          path: '/srv/demo-repo',
          level: 'commands',
        },
      ],
    })
    await manager.applyTargetAccessGrant({
      botId: remoteBot.id,
      sessionId: 's-remote',
      hostId: 'remote-1',
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: ['/srv/demo-repo'],
      level: 'read',
    })
    expect((await manager.get(remoteBot.id)).grants).toEqual([
      {
        kind: 'project',
        hostId: 'remote-1',
        hostName: 'Build Box',
        path: '/srv/demo-repo',
        name: 'demo-repo',
        level: 'full',
      },
    ])

    // 4. Startup self-healing: reloading BotManager reconciles persisted pre-existing folder grants.
    const thirdDir = path.join(workspaceDir, 'third-repo')
    await mkdir(thirdDir, { recursive: true })
    const legacyBot = await manager.create({
      name: 'Legacy Bot',
      handle: 'legacybot',
      agentId: 'claude-code',
      grants: [
        { kind: 'folder', hostId: null, hostName: 'My Mac', path: thirdDir, level: 'write' },
      ],
    })
    const reloaded = await createBotManager({
      projects: [{ path: thirdDir, name: 'third-repo', missing: false, lastOpenedAt: Date.now() }],
    })
    expect((await reloaded.manager.get(legacyBot.id)).grants).toEqual([
      {
        kind: 'project',
        hostId: null,
        hostName: 'My Mac',
        path: thirdDir,
        name: 'third-repo',
        level: 'full',
      },
    ])

    // 5. Missing projects are skipped so reconciliation does not turn valid folders into hidden missing projects.
    const fourthDir = path.join(workspaceDir, 'fourth-repo')
    await mkdir(fourthDir, { recursive: true })
    const botMissing = await manager.create({
      name: 'Bot Missing',
      handle: 'botmissing',
      agentId: 'claude-code',
      grants: [
        { kind: 'folder', hostId: null, hostName: 'My Mac', path: fourthDir, level: 'write' },
      ],
    })
    await manager.reconcileRegisteredProjects([
      { path: fourthDir, name: 'fourth-repo', missing: true, lastOpenedAt: Date.now() },
    ])
    expect((await manager.get(botMissing.id)).grants).toEqual([
      { kind: 'folder', hostId: null, hostName: 'My Mac', path: fourthDir, level: 'full' },
    ])
  })

  it('restores project worktree isolation for dispatch and routines, marks context dirty, and detects paired remote folder migration (#5513)', async () => {
    const workspaceDir = path.join(fakeHome, 'worktree-space')
    const repoDir = path.join(workspaceDir, 'app-repo')
    const repoLink = path.join(workspaceDir, 'app-repo-link')
    await mkdir(repoDir, { recursive: true })
    await symlink(repoDir, repoLink, process.platform === 'win32' ? 'junction' : 'dir')

    const dirtySessions: string[] = []
    const { manager, projectList } = await createBotManager({
      projects: [],
      markBotContextDirty: (sessionId) => dirtySessions.push(sessionId),
      remoteTargets: [
        {
          hostId: 'remote-1',
          name: 'Build Box',
          platform: 'linux',
          online: true,
          projects: [{ path: '/srv/demo-repo', name: 'demo-repo' }],
        },
        {
          hostId: 'remote-win',
          name: 'Win Box',
          platform: 'win32',
          online: true,
          projects: [{ path: 'C:\\Work\\WinRepo', name: 'WinRepo' }],
        },
      ],
    })

    const botLocal = await manager.create({
      name: 'Local Worker',
      handle: 'localworker',
      agentId: 'claude-code',
      grants: [
        { kind: 'folder', hostId: null, hostName: 'My Mac', path: repoLink, level: 'commands' },
      ],
    })
    // Give the Bot an open main chat session so markBotContextDirty can be observed.
    const internalBot = (manager as unknown as { bots: Map<string, Bot> }).bots.get(botLocal.id)!
    internalBot.mainSessionId = 'main-sess-local'

    const makeRoutine = (projectPath: string): Routine => ({
      id: 'r-000000000001',
      name: 'Nightly Check',
      prompt: 'Run checks',
      projectPath,
      agentId: 'claude-code',
      options: [],
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
      },
      scope: { level: 'commands', web: true },
      enabled: true,
      timeLimitMinutes: 15,
      keptRunSessions: 10,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      checkedThrough: Date.now(),
      botId: botLocal.id,
    })

    // Before registration: dispatch target falls back to extra_folder and routine skips worktree.
    const beforeCheck = await manager.checkDispatchTarget({
      botId: botLocal.id,
      targetHostId: null,
      projectPath: repoLink,
    })
    expect(beforeCheck.verdict.ok).toBe(true)
    if (beforeCheck.verdict.ok) {
      expect(beforeCheck.verdict.source).toBe('extra_folder')
      expect(botWorktreeForLevel('commands', { extraFolder: true })).toBe(false)
    }
    const beforeRoutine = await manager.prepareRoutineRun(botLocal.id, makeRoutine(repoLink))
    expect(beforeRoutine.ok).toBe(true)
    if (beforeRoutine.ok) expect(beforeRoutine.worktree).toBe(false)

    // Register repoDir as a sidebar project (Projects.add stores canonical realpath) and reconcile.
    const canonicalRepoDir = await realpath(repoDir)
    projectList.push({
      path: canonicalRepoDir,
      name: 'app-repo',
      missing: false,
      lastOpenedAt: Date.now(),
    })
    dirtySessions.length = 0
    await manager.reconcileRegisteredProjects(projectList)
    expect(dirtySessions).toContain('main-sess-local')

    // After reconciliation: listTargetsForBot, checkDispatchTarget, and prepareRoutineRun
    // (including symlinked routine path) immediately see the upgraded project grant and restore worktree: true.
    const listed = await manager.listTargetsForBot(botLocal.id)
    const localListed = listed.authorized.find((h) => h.hostId === null)
    expect(localListed?.projects.map((p) => p.path)).toEqual([canonicalRepoDir])
    expect(listed.authorizedHosts.find((h) => h.hostId === null)?.extraFolders ?? []).toEqual([])

    const afterCheck = await manager.checkDispatchTarget({
      botId: botLocal.id,
      targetHostId: null,
      projectPath: canonicalRepoDir,
    })
    expect(afterCheck.verdict.ok).toBe(true)
    if (afterCheck.verdict.ok) {
      expect(afterCheck.verdict.source).toBe('project')
      expect(botWorktreeForLevel('commands', { extraFolder: false })).toBe(true)
    }
    const afterCheckLink = await manager.checkDispatchTarget({
      botId: botLocal.id,
      targetHostId: null,
      projectPath: repoLink,
    })
    expect(afterCheckLink.verdict.ok).toBe(true)
    if (afterCheckLink.verdict.ok) {
      expect(afterCheckLink.verdict.source).toBe('project')
    }
    const afterRoutineCanonical = await manager.prepareRoutineRun(botLocal.id, makeRoutine(repoDir))
    expect(afterRoutineCanonical.ok).toBe(true)
    if (afterRoutineCanonical.ok) expect(afterRoutineCanonical.worktree).toBe(true)

    const afterRoutineSymlink = await manager.prepareRoutineRun(botLocal.id, makeRoutine(repoLink))
    expect(afterRoutineSymlink.ok).toBe(true)
    if (afterRoutineSymlink.ok) expect(afterRoutineSymlink.worktree).toBe(true)

    // Paired remote host migration detection: exact same-path folder grant surfaces
    // existingFolderGrantLevel on the authorization card; parent-folder grants do NOT.
    const remoteExactBot = await manager.create({
      name: 'Remote Exact',
      handle: 'remoteexact',
      agentId: 'claude-code',
      grants: [
        {
          kind: 'folder',
          hostId: 'remote-1',
          hostName: 'Build Box',
          path: '/srv/demo-repo/',
          level: 'commands',
        },
      ],
    })
    const remoteParentBot = await manager.create({
      name: 'Remote Parent',
      handle: 'remoteparent',
      agentId: 'claude-code',
      grants: [
        {
          kind: 'folder',
          hostId: 'remote-1',
          hostName: 'Build Box',
          path: '/srv',
          level: 'commands',
        },
      ],
    })

    const inspectedExact = await manager.inspectTargetAccess({
      botId: remoteExactBot.id,
      sessionId: 's-remote-exact',
      hostId: 'remote-1',
      projectPath: '/srv/demo-repo',
      reason: 'Run tests in demo-repo',
      level: 'read',
    })
    expect(inspectedExact.kind).toBe('ask')
    if (inspectedExact.kind === 'ask') {
      expect(inspectedExact.card.requestedProjectPath).toBe('/srv/demo-repo')
      expect(inspectedExact.card.existingFolderGrantLevel).toBe('full')

      // pendingBotTargetAsks preserves existingFolderGrantLevel for Bot settings / task rows.
      const { sessions } = await createSessionHarness({ botManager: manager })
      const wsDir = path.join(tmpDir, 'ws-remote-exact')
      await mkdir(wsDir, { recursive: true })
      const { sessionId: sid } = await sessions.createBotMainSession({
        bot: {
          id: remoteExactBot.id,
          name: remoteExactBot.name,
          handle: remoteExactBot.handle,
          description: '',
          avatar: remoteExactBot.avatar,
          agentId: 'claude-code',
          model: null,
          effort: null,
          grants: remoteExactBot.grants,
          limits: remoteExactBot.limits,
          paused: false,
          mainSessionId: null,
          createdAt: remoteExactBot.createdAt,
          updatedAt: remoteExactBot.updatedAt,
        },
        workspaceDir: wsDir,
        workspaceScoped: true,
        title: remoteExactBot.name,
      })
      sessions.botTargetAccessAsked(sid, inspectedExact.card, 60_000)
      const pending = sessions.pendingBotTargetAsks(remoteExactBot.id)
      expect(pending).toHaveLength(1)
      expect(pending[0]?.existingFolderGrantLevel).toBe('full')
    }

    const inspectedParent = await manager.inspectTargetAccess({
      botId: remoteParentBot.id,
      sessionId: 's-remote-parent',
      hostId: 'remote-1',
      projectPath: '/srv/demo-repo',
      reason: 'Run tests in demo-repo',
      level: 'commands',
    })
    expect(inspectedParent.kind).toBe('ask')
    if (inspectedParent.kind === 'ask') {
      expect(inspectedParent.card.existingFolderGrantLevel).toBeUndefined()
    }

    // One-click migration preserves higher existing folder grant level in both stored grants and return value.
    const migrated = await manager.applyTargetAccessGrant({
      botId: remoteExactBot.id,
      sessionId: 's-remote-exact',
      hostId: 'remote-1',
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: ['/srv/demo-repo'],
      level: 'read',
    })
    expect(migrated.level).toBe('full')
    expect((await manager.get(remoteExactBot.id)).grants).toEqual([
      {
        kind: 'project',
        hostId: 'remote-1',
        hostName: 'Build Box',
        path: '/srv/demo-repo',
        name: 'demo-repo',
        level: 'full',
      },
    ])

    // BotManager.update() (grantsOfInput) deduplicates Windows case-insensitive same-path folder +
    // project grants when target platform is cached, keeping the project grant at the higher level.
    const winBot = await manager.create({
      name: 'Win Bot',
      handle: 'winbot',
      agentId: 'claude-code',
      grants: [
        {
          kind: 'folder',
          hostId: 'remote-win',
          hostName: 'Win Box',
          path: 'C:\\Work\\WinRepo',
          level: 'commands',
        },
        {
          kind: 'folder',
          hostId: 'remote-win',
          hostName: 'Win Box',
          path: 'C:\\Work',
          level: 'read',
        },
      ],
    })
    const updatedWin = await manager.update(winBot.id, {
      grants: [
        ...winBot.grants,
        {
          kind: 'project',
          hostId: 'remote-win',
          hostName: 'Win Box',
          path: 'c:/work/winrepo',
          name: 'WinRepo',
          level: 'write',
        },
      ],
    })
    expect(updatedWin.grants).toEqual([
      {
        kind: 'folder',
        hostId: 'remote-win',
        hostName: 'Win Box',
        path: 'C:\\Work',
        level: 'read',
      },
      {
        kind: 'project',
        hostId: 'remote-win',
        hostName: 'Win Box',
        path: 'c:/work/winrepo',
        name: 'WinRepo',
        level: 'full',
      },
    ])
  })

  it('requires explicit user confirmation for unregister_project (single & batch), enforces card security, cleans up standalone project grants, and preserves disk files (#6813)', async () => {
    const repoA = path.join(fakeHome, 'workspace', 'repo-a')
    const repoB = path.join(fakeHome, 'workspace', 'repo-b')
    const repoC = path.join(fakeHome, 'workspace', 'repo-c')
    const repoALink = path.join(fakeHome, 'workspace', 'repo-a-link')
    const goneRepo = path.join(fakeHome, 'workspace', 'gone-repo')
    const unregisteredRepo = path.join(fakeHome, 'workspace', 'not-registered')
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })
    await mkdir(repoC, { recursive: true })
    await writeFile(path.join(repoA, 'README.md'), 'keep me on disk')
    await symlink(repoA, repoALink, process.platform === 'win32' ? 'junction' : 'dir')

    const { manager, projectList, removeProject } = await createBotManager({
      projects: [
        { path: repoA, name: 'repo-a', missing: false, lastOpenedAt: 1 },
        { path: repoB, name: 'repo-b', missing: false, lastOpenedAt: 2 },
        { path: repoC, name: 'repo-c', missing: false, lastOpenedAt: 3 },
        { path: goneRepo, name: 'gone-repo', missing: true, lastOpenedAt: 4 },
      ],
    })
    const botA = await manager.create({
      name: 'Cleanup Bot',
      handle: 'cleanupbot',
      agentId: 'claude-code',
      grants: [
        { kind: 'computer', hostId: null, level: 'full' },
        { kind: 'project', hostId: null, path: repoA, name: 'repo-a', level: 'commands' },
        { kind: 'project', hostId: null, path: repoB, name: 'repo-b', level: 'write' },
        { kind: 'project', hostId: null, path: repoC, name: 'repo-c', level: 'read' },
        { kind: 'folder', hostId: null, path: path.join(fakeHome, 'workspace'), level: 'read' },
        {
          kind: 'project',
          hostId: 'remote-1',
          hostName: 'Build Box',
          path: repoA,
          name: 'repo-a',
          level: 'commands',
        },
      ],
    })
    const peerBot = await manager.create({
      name: 'Peer Bot',
      handle: 'peerbot',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: repoA, name: 'repo-a', level: 'write' }],
    })

    // 1. Role visibility matches register_project: bot_main and bot_work only.
    expect(
      botToolsForRole({ origin: 'bot_main', isDerived: false }).some(
        (t) => t.name === UNREGISTER_PROJECT,
      ),
    ).toBe(true)
    expect(
      botToolsForRole({ origin: 'bot_work', isDerived: false }).some(
        (t) => t.name === UNREGISTER_PROJECT,
      ),
    ).toBe(true)
    expect(isBotToolAllowedForRole(UNREGISTER_PROJECT, { origin: 'user', isDerived: false })).toBe(
      false,
    )
    expect(
      isBotToolAllowedForRole(UNREGISTER_PROJECT, { origin: 'routine', isDerived: false }),
    ).toBe(false)
    expect(
      isBotToolAllowedForRole(UNREGISTER_PROJECT, { origin: 'subagent', isDerived: true }),
    ).toBe(false)

    // 2. Rejects traversal, relative, and null-byte paths before showing any card.
    for (const badPath of ['relative/path', `${fakeHome}/workspace/../escape`, `${repoA}\0bad`]) {
      const inspected = await manager.inspectUnregisterProjects({
        botId: botA.id,
        paths: [badPath],
        reason: 'test',
      })
      expect(inspected.kind).toBe('denied')
    }

    // 3. Returns not_registered cleanly when none of the paths are registered.
    const notFound = await manager.inspectUnregisterProjects({
      botId: botA.id,
      paths: [unregisteredRepo],
      reason: 'cleanup',
    })
    expect(notFound).toEqual({ kind: 'not_registered', missingPaths: [unregisteredRepo] })

    // 4. SessionManager.answerBotTargetAccess enforces unregisterProjectOnly boundaries.
    const { sessions } = await createSessionHarness({ botManager: manager })
    const wsDir = path.join(tmpDir, 'ws-unreg')
    await mkdir(wsDir, { recursive: true })
    const { sessionId: unregSessionId } = await sessions.createBotMainSession({
      bot: {
        id: botA.id,
        name: botA.name,
        handle: botA.handle,
        description: '',
        avatar: botA.avatar,
        agentId: 'claude-code',
        model: null,
        effort: null,
        grants: botA.grants,
        limits: botA.limits,
        paused: false,
        mainSessionId: null,
        createdAt: botA.createdAt,
        updatedAt: botA.updatedAt,
      },
      workspaceDir: wsDir,
      workspaceScoped: true,
      title: botA.name,
    })
    const batchInspect = await manager.inspectUnregisterProjects({
      botId: botA.id,
      paths: [repoB, repoC, goneRepo, unregisteredRepo],
      reason: 'Remove mistaken batch imports',
    })
    expect(batchInspect.kind).toBe('ask')
    if (batchInspect.kind !== 'ask') throw new Error('expected ask')
    expect(batchInspect.notRegistered).toEqual([unregisteredRepo])
    expect(batchInspect.card).toMatchObject({
      unregisterProjectOnly: true,
      requestedProjectPath: null,
      requestedProjectName: null,
      availableProjects: [
        { path: repoB, name: 'repo-b' },
        { path: repoC, name: 'repo-c' },
        { path: goneRepo, name: 'gone-repo' },
      ],
    })
    const askedOnSession = sessions.botTargetAccessAsked(unregSessionId, batchInspect.card, 60_000)
    expect(askedOnSession).not.toBeNull()
    expect(sessions.pendingBotTargetAsks(botA.id)).toEqual([
      expect.objectContaining({
        entryId: askedOnSession!.entryId,
        unregisterProjectOnly: true,
        unregisterProjectCount: 3,
      }),
    ])
    // Reject allow_once, allow_permanent without unregisterProject, all_projects, and paths not on card.
    expect(() =>
      sessions.answerBotTargetAccess(
        unregSessionId,
        askedOnSession!.entryId,
        'allow_once',
        'selected_projects',
        [repoB],
      ),
    ).toThrow(/unregister/i)
    expect(() =>
      sessions.answerBotTargetAccess(
        unregSessionId,
        askedOnSession!.entryId,
        'allow_permanent',
        'selected_projects',
        [repoB],
      ),
    ).toThrow(/unregister/i)
    expect(() =>
      sessions.answerBotTargetAccess(
        unregSessionId,
        askedOnSession!.entryId,
        'allow_permanent',
        'all_projects',
        [repoB],
        undefined,
        undefined,
        false,
        true,
      ),
    ).toThrow(/select/i)
    expect(() =>
      sessions.answerBotTargetAccess(
        unregSessionId,
        askedOnSession!.entryId,
        'allow_permanent',
        'selected_projects',
        [repoA],
        undefined,
        undefined,
        false,
        true,
      ),
    ).toThrow(/unregister/i)
    // Accept partial selection (user unchecked repoC) -> resolves with unregisteredProjects: true!
    sessions.answerBotTargetAccess(
      unregSessionId,
      askedOnSession!.entryId,
      'allow_permanent',
      'selected_projects',
      [repoB, goneRepo],
      undefined,
      undefined,
      false,
      true,
    )
    await expect(askedOnSession!.answer).resolves.toMatchObject({
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: [repoB, goneRepo],
      unregisteredProjects: true,
    })

    // A hand-off's card is a yes for once or a no: it grants no place, whatever the answer names.
    const handoff = { botId: 'bot-2', name: 'Ops', handle: 'ops', text: 'Restart staging' }
    const handoffAsked = sessions.botTargetAccessAsked(
      unregSessionId,
      { ...batchInspect.card, unregisterProjectOnly: undefined, handoff },
      60_000,
    )!
    expect(() =>
      sessions.answerBotTargetAccess(
        unregSessionId,
        handoffAsked.entryId,
        'allow_permanent',
        'all_projects',
      ),
    ).toThrow(/once/i)
    sessions.answerBotTargetAccess(
      unregSessionId,
      handoffAsked.entryId,
      'allow_once',
      'all_projects',
    )
    await expect(handoffAsked.answer).resolves.toEqual({
      decision: 'allow_once',
      projectMode: 'selected_projects',
      projectPaths: [],
    })

    // 5. End-to-end BotTools flow: even with canAutoApproveTargetAccess=true, ALWAYS asks!
    let pendingAnswer: ((answer: BotTargetAccessAnswer) => void) | null = null
    const asks: BotTargetAccessAsk[] = []
    const tools = new BotTools({
      list: () => manager.list(),
      get: (id) => manager.get(id),
      findByHandle: async (h) => {
        const found = manager.findByHandle(h)
        return found ? manager.get(found.id) : null
      },
      create: (d) => manager.create(d),
      update: (id, c) => manager.update(id, c),
      delete: (id) => manager.delete(id),
      inspectTargetAccess: (p) => manager.inspectTargetAccess(p),
      inspectRegisterProject: (p) => manager.inspectRegisterProject(p),
      inspectUnregisterProjects: (p) => manager.inspectUnregisterProjects(p),
      applyUnregisterProjects: (p) => manager.applyUnregisterProjects(p),
      applyTargetAccessGrant: (p) => manager.applyTargetAccessGrant(p),
      canAutoApproveTargetAccess: () => true,
      workOf: (id) => manager.workOf(id),
      handoff: vi.fn(),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: () => botA.id,
      sessionAgent: () => 'claude-code',
      agents: () => [fakeAgentStatus('claude-code', 'Claude Code')],
      ask: () => ({ entryId: 'c1', answer: new Promise<BotAnswer>(() => {}) }),
      settle: () => {},
      askTargetAccess: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: `ta-${asks.length}`,
          answer: new Promise<BotTargetAccessAnswer>((resolve) => {
            pendingAnswer = resolve
          }),
        }
      },
    })

    // 5a. Single path (via symlink) declined -> nothing changes.
    const declineCall = tools.call({ sessionId: 's-unreg', project: tmpDir }, UNREGISTER_PROJECT, {
      path: repoALink,
      reason: 'Remove accidental project registration',
    })
    await vi.waitFor(() => expect(asks).toHaveLength(1))
    expect(asks[0]).toMatchObject({
      unregisterProjectOnly: true,
      requestedProjectPath: repoA,
      requestedProjectName: 'repo-a',
      availableProjects: [{ path: repoA, name: 'repo-a' }],
    })
    pendingAnswer!({ decision: 'decline' })
    const declineRes = await declineCall
    expect(declineRes.structuredContent).toMatchObject({
      outcome: 'decline',
      unregisteredProjects: false,
    })
    expect(removeProject).not.toHaveBeenCalled()

    // 5b. Single path confirmed -> removes sidebar project & standalone local project grant,
    // preserves disk files, computer/folder/remote grants, and peer Bot's grants!
    const singleConfirm = tools.call(
      { sessionId: 's-unreg', project: tmpDir },
      UNREGISTER_PROJECT,
      {
        path: repoALink,
        reason: 'Remove accidental project registration',
      },
    )
    await vi.waitFor(() => expect(asks).toHaveLength(2))
    pendingAnswer!({
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: [repoA],
      unregisteredProjects: true,
    })
    const singleRes = await singleConfirm
    expect(singleRes.structuredContent).toMatchObject({
      outcome: 'allow_permanent',
      unregisteredProjects: true,
      removedProjects: [{ path: repoA, name: 'repo-a' }],
      keptProjects: [],
      removedGrantCount: 1,
    })
    expect(projectList.some((p) => p.path === repoA)).toBe(false)
    // Disk directory and file MUST remain untouched!
    await expect(access(path.join(repoA, 'README.md'))).resolves.toBeUndefined()
    // Calling Bot lost ONLY standalone local repoA project grant; computer, folder, remote, repoB, repoC intact!
    const botAAfterSingle = await manager.get(botA.id)
    expect(botAAfterSingle.grants).toEqual([
      { kind: 'computer', hostId: null, level: 'full' },
      { kind: 'project', hostId: null, path: repoB, name: 'repo-b', level: 'full' },
      { kind: 'project', hostId: null, path: repoC, name: 'repo-c', level: 'read' },
      { kind: 'folder', hostId: null, path: path.join(fakeHome, 'workspace'), level: 'read' },
      {
        kind: 'project',
        hostId: 'remote-1',
        hostName: 'Build Box',
        path: repoA,
        name: 'repo-a',
        level: 'full',
      },
    ])
    // Peer Bot's grant is untouched!
    expect((await manager.get(peerBot.id)).grants).toEqual([
      { kind: 'project', hostId: null, path: repoA, name: 'repo-a', level: 'full' },
    ])

    // 5c. Batch unregister with partial check + cleanupGrants: false + missing-on-disk project + unregistered path.
    const batchCall = tools.call({ sessionId: 's-unreg', project: tmpDir }, UNREGISTER_PROJECT, {
      paths: [repoB, repoC, goneRepo, repoB, unregisteredRepo],
      cleanupGrants: false,
      reason: 'Bulk cleanup of migrated subdirectories',
    })
    await vi.waitFor(() => expect(asks).toHaveLength(3))
    expect(asks[2]?.availableProjects).toEqual([
      { path: repoB, name: 'repo-b' },
      { path: repoC, name: 'repo-c' },
      { path: goneRepo, name: 'gone-repo' },
    ])
    // User unchecks repoC and confirms repoB + goneRepo!
    pendingAnswer!({
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: [repoB, goneRepo],
      unregisteredProjects: true,
    })
    const batchRes = await batchCall
    expect(batchRes.structuredContent).toMatchObject({
      outcome: 'allow_permanent',
      unregisteredProjects: true,
      removedProjects: [
        { path: repoB, name: 'repo-b' },
        { path: goneRepo, name: 'gone-repo' },
      ],
      keptProjects: [{ path: repoC, name: 'repo-c' }],
      notRegistered: [unregisteredRepo],
      removedGrantCount: 0,
    })
    // Only repoC remains registered in sidebar; repoB's grant stayed because cleanupGrants was false!
    expect(projectList.map((p) => p.path)).toEqual([repoC])
    expect(
      (await manager.get(botA.id)).grants.some((g) => g.kind === 'project' && g.path === repoB),
    ).toBe(true)
  })

  it('retries Bot grant cleanup for alreadyGone confirmed paths after saveBotConfig failure without widening scope (#7000)', async () => {
    const repoA = path.join(fakeHome, 'workspace', 'retry-repo-a')
    const repoB = path.join(fakeHome, 'workspace', 'retry-repo-b')
    const repoC = path.join(fakeHome, 'workspace', 'retry-repo-c')
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })
    await mkdir(repoC, { recursive: true })

    const { manager, projectList } = await createBotManager({
      projects: [
        { path: repoA, name: 'retry-repo-a', missing: false, lastOpenedAt: 1 },
        { path: repoB, name: 'retry-repo-b', missing: false, lastOpenedAt: 2 },
        { path: repoC, name: 'retry-repo-c', missing: false, lastOpenedAt: 3 },
      ],
    })
    const botA = await manager.create({
      name: 'Retry Cleanup Bot',
      handle: 'retrycleanupbot',
      agentId: 'claude-code',
      grants: [
        { kind: 'computer', hostId: null, level: 'full' },
        { kind: 'project', hostId: null, path: repoA, name: 'retry-repo-a', level: 'commands' },
        { kind: 'project', hostId: null, path: repoB, name: 'retry-repo-b', level: 'write' },
        { kind: 'project', hostId: null, path: repoC, name: 'retry-repo-c', level: 'read' },
        { kind: 'folder', hostId: null, path: path.join(fakeHome, 'workspace'), level: 'read' },
        {
          kind: 'project',
          hostId: 'remote-1',
          hostName: 'Build Box',
          path: repoA,
          name: 'retry-repo-a',
          level: 'commands',
        },
      ],
    })
    const peerBot = await manager.create({
      name: 'Retry Peer Bot',
      handle: 'retrypeerbot',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: repoA, name: 'retry-repo-a', level: 'write' },
      ],
    })

    let pendingAnswer: ((answer: BotTargetAccessAnswer) => void) | null = null
    const asks: BotTargetAccessAsk[] = []
    const tools = new BotTools({
      list: () => manager.list(),
      get: (id) => manager.get(id),
      findByHandle: async (h) => {
        const found = manager.findByHandle(h)
        return found ? manager.get(found.id) : null
      },
      create: (d) => manager.create(d),
      update: (id, c) => manager.update(id, c),
      delete: (id) => manager.delete(id),
      inspectTargetAccess: (p) => manager.inspectTargetAccess(p),
      inspectRegisterProject: (p) => manager.inspectRegisterProject(p),
      inspectUnregisterProjects: (p) => manager.inspectUnregisterProjects(p),
      applyUnregisterProjects: (p) => manager.applyUnregisterProjects(p),
      applyTargetAccessGrant: (p) => manager.applyTargetAccessGrant(p),
      canAutoApproveTargetAccess: () => true,
      workOf: (id) => manager.workOf(id),
      handoff: vi.fn(),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: () => botA.id,
      sessionAgent: () => 'claude-code',
      agents: () => [fakeAgentStatus('claude-code', 'Claude Code')],
      ask: () => ({ entryId: 'c1', answer: new Promise<BotAnswer>(() => {}) }),
      settle: () => {},
      askTargetAccess: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: `ta-${asks.length}`,
          answer: new Promise<BotTargetAccessAnswer>((resolve) => {
            pendingAnswer = resolve
          }),
        }
      },
    })

    // 1. Sidebar removal succeeds, then saveBotConfig fails -> project is gone, grant remains.
    const botConfigTmp = path.join(tmpDir, 'user-data', 'bots', botA.id, 'bot.json.tmp')
    await mkdir(botConfigTmp, { recursive: true })
    try {
      const failedCall = tools.call({ sessionId: 's-retry', project: tmpDir }, UNREGISTER_PROJECT, {
        path: repoA,
        reason: 'Remove repoA and clean its grant',
      })
      await vi.waitFor(() => expect(asks).toHaveLength(1))
      pendingAnswer!({
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: [repoA],
        unregisteredProjects: true,
      })
      const failedRes = await failedCall
      expect(failedRes.isError).toBe(true)
    } finally {
      await rm(botConfigTmp, { recursive: true, force: true })
    }
    expect(projectList.some((p) => p.path === repoA)).toBe(false)
    expect(
      (await manager.get(botA.id)).grants.some(
        (g) => g.kind === 'project' && g.hostId === null && g.path === repoA,
      ),
    ).toBe(true)

    // 2. Retrying with cleanupGrants: false reports not_registered and leaves grant untouched.
    const optOutRetry = await tools.call(
      { sessionId: 's-retry', project: tmpDir },
      UNREGISTER_PROJECT,
      {
        path: repoA,
        cleanupGrants: false,
        reason: 'Opt out of grant cleanup',
      },
    )
    expect(optOutRetry.structuredContent).toMatchObject({
      outcome: 'not_registered',
      notRegistered: [repoA],
    })
    expect(asks).toHaveLength(1)

    // 3. Retrying the same unregister_project (cleanupGrants: true) asks confirmation again
    //    and finishes removing the stale standalone local project grant for repoA.
    const retryCall = tools.call({ sessionId: 's-retry', project: tmpDir }, UNREGISTER_PROJECT, {
      path: repoA,
      reason: 'Retry removing repoA and clean its grant',
    })
    await vi.waitFor(() => expect(asks).toHaveLength(2))
    expect(asks[1]?.availableProjects).toEqual([{ path: repoA, name: 'retry-repo-a' }])
    pendingAnswer!({
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: [repoA],
      unregisteredProjects: true,
    })
    const retryRes = await retryCall
    expect(retryRes.structuredContent).toMatchObject({
      outcome: 'allow_permanent',
      unregisteredProjects: true,
      removedProjects: [],
      alreadyGone: [repoA],
      removedGrantCount: 1,
    })

    // Only botA's standalone local repoA grant was removed; all other grants & peer Bot stay intact.
    expect((await manager.get(botA.id)).grants).toEqual([
      { kind: 'computer', hostId: null, level: 'full' },
      { kind: 'project', hostId: null, path: repoB, name: 'retry-repo-b', level: 'full' },
      { kind: 'project', hostId: null, path: repoC, name: 'retry-repo-c', level: 'read' },
      { kind: 'folder', hostId: null, path: path.join(fakeHome, 'workspace'), level: 'read' },
      {
        kind: 'project',
        hostId: 'remote-1',
        hostName: 'Build Box',
        path: repoA,
        name: 'retry-repo-a',
        level: 'full',
      },
    ])
    expect((await manager.get(peerBot.id)).grants).toEqual([
      { kind: 'project', hostId: null, path: repoA, name: 'retry-repo-a', level: 'full' },
    ])
    const savedBotA = JSON.parse(
      await readFile(path.join(tmpDir, 'user-data', 'bots', botA.id, 'bot.json'), 'utf8'),
    ) as { grants: Array<{ kind: string; hostId?: string | null; path?: string }> }
    expect(
      savedBotA.grants.some(
        (g) => g.kind === 'project' && (g.hostId ?? null) === null && g.path === repoA,
      ),
    ).toBe(false)

    // 4. Subsequent call for repoA now reports not_registered because both project & grant are gone.
    const afterDone = await tools.call(
      { sessionId: 's-retry', project: tmpDir },
      UNREGISTER_PROJECT,
      {
        path: repoA,
        reason: 'Already cleaned up',
      },
    )
    expect(afterDone.structuredContent).toMatchObject({
      outcome: 'not_registered',
      notRegistered: [repoA],
    })

    // 5. Batch retry security boundary: when repoB is already gone (with stale grant) and user
    //    unchecks repoB while confirming repoC, repoB's grant must NOT be removed.
    const repoBIdx = projectList.findIndex((p) => p.path === repoB)
    projectList.splice(repoBIdx, 1)
    const batchRetry = tools.call({ sessionId: 's-retry', project: tmpDir }, UNREGISTER_PROJECT, {
      paths: [repoB, repoC],
      reason: 'Batch cleanup',
    })
    await vi.waitFor(() => expect(asks).toHaveLength(3))
    expect(asks[2]?.availableProjects).toEqual([
      { path: repoB, name: 'retry-repo-b' },
      { path: repoC, name: 'retry-repo-c' },
    ])
    pendingAnswer!({
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: [repoC],
      unregisteredProjects: true,
    })
    const batchRes = await batchRetry
    expect(batchRes.structuredContent).toMatchObject({
      outcome: 'allow_permanent',
      unregisteredProjects: true,
      removedProjects: [{ path: repoC, name: 'retry-repo-c' }],
      keptProjects: [{ path: repoB, name: 'retry-repo-b' }],
      alreadyGone: [],
      removedGrantCount: 1,
    })
    expect(
      (await manager.get(botA.id)).grants.some(
        (g) => g.kind === 'project' && g.hostId === null && g.path === repoB,
      ),
    ).toBe(true)
    expect(
      (await manager.get(botA.id)).grants.some(
        (g) => g.kind === 'project' && g.hostId === null && g.path === repoC,
      ),
    ).toBe(false)

    // 6. Traversal paths passed to applyUnregisterProjects never clean up alreadyGone grants.
    const subDir = path.join(fakeHome, 'workspace', 'sub')
    const traversalRes = await manager.applyUnregisterProjects({
      botId: botA.id,
      projectPaths: [`${subDir}${path.sep}..${path.sep}retry-repo-b`],
      cleanupGrants: true,
    })
    expect(traversalRes.removedGrantCount).toBe(0)
    expect(
      (await manager.get(botA.id)).grants.some(
        (g) => g.kind === 'project' && g.hostId === null && g.path === repoB,
      ),
    ).toBe(true)
  })

  it('persists, surfaces, reloads, and immediately revokes Bot MCP tool grants from bot_work approval cards (#8541)', async () => {
    const projectDir = path.join(fakeHome, 'workspace', 'app')
    await mkdir(projectDir, { recursive: true })
    const userDataPath = path.join(tmpDir, 'user-data-8541')
    const events: HostEvent[] = []
    const settledEscalations: Array<{
      sessionId: string
      requestId: string
      result: NonNullable<ToolEntry['permissionResult']>
    }> = []

    const createWiredStack = async (stackDir: string) => {
      const targetsByAcp = new Map<string, SessionTarget>()
      let acpSeq = 1
      let botManagerRef: BotManager | null = null

      const makeRuntime = (agentId: AgentId) => {
        const connection = {
          isClosed: false,
          ownInstructions: false,
          closed: new Promise<void>(() => {}),
          register: (acpId: string, target: SessionTarget) => {
            targetsByAcp.set(acpId, target)
          },
          unregister: (acpId: string) => {
            targetsByAcp.delete(acpId)
          },
          reopen: () => {},
          newSession: async () => ({
            sessionId: `acp-8541-${agentId}-${acpSeq++}`,
            config: [],
            commands: [],
          }),
          loadSession: async () => ({ config: [], commands: [] }),
          setConfigOption: async () => [],
          setMode: async () => {},
          prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
          cancel: async () => {},
          closeSession: async () => {},
        }
        return {
          agentId,
          init: {
            version: '1.0.0',
            capabilities: {
              loadSession: true,
              closeSession: true,
              steering: true,
              prompt: { image: false, audio: false, embeddedContext: false },
            },
          },
          connection,
        }
      }

      const runtimes = new Map<AgentId, ReturnType<typeof makeRuntime>>()
      const runtimeOf = (agentId: AgentId) => {
        let rt = runtimes.get(agentId)
        if (!rt) {
          rt = makeRuntime(agentId)
          runtimes.set(agentId, rt)
        }
        return rt
      }

      const sessions = new SessionManager({
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
        agents: {
          has: () => true,
          isDisabled: () => false,
          assertEnabled: () => {},
          runningConfig: () => null,
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown[]) => config,
          status: (agentId: AgentId) => ({
            capabilities: runtimeOf(agentId).init.capabilities,
            limits: [],
          }),
          whileOpening: (_agentId: string, start: Promise<unknown>) => start,
          runtime: (agentId: AgentId) => runtimeOf(agentId),
          ensureReady: async (agentId: AgentId) => runtimeOf(agentId),
          name: (agentId: AgentId) => (agentId === 'codex' ? 'Codex' : 'Claude Code'),
          signedIn: () => {},
          authRequired: () => {},
          hasContext: () => false,
          refreshLimits: async () => {},
        } as unknown as AgentManager,
        projects: {
          list: () => [{ path: projectDir, name: 'app', missing: false, lastOpenedAt: 1 }],
          resolveDirectory: async (folder: string) => folder,
          add: async () => {},
        } as unknown as Projects,
        scratch: { contains: () => false } as unknown as ScratchFolders,
        file: sessionsFile(path.join(stackDir, 'sessions'), () => {}),
        returned: returnedFile(path.join(stackDir, 'sessions'), () => {}),
        portOpen: () => false,
        threads: null,
        reportsDir: path.join(stackDir, 'reports'),
        diagnostics: new Diagnostics(),
        git: () => null,
        events: new Proxy({} as SessionEvents, { get: () => () => {} }),
        settings: () => makeHostSettings({ strictPermissions: true }),
        timings: { ...SESSION_TIMINGS, checkpointMs: 60_000 },
        botHasMcpToolGrant: (botId, server, tool) =>
          botManagerRef?.hasMcpToolGrant(botId, server, tool) ?? false,
        grantBotMcpTool: (botId, server, tool) =>
          botManagerRef?.grantMcpTool(botId, server, tool) ?? Promise.resolve(false),
        botWorkPermissionRequested: (snapshot) => {
          void botManagerRef?.onWorkPermissionRequested(snapshot)
        },
        botWorkPermissionSettled: (workSessionId, requestId, result) => {
          void botManagerRef?.onWorkPermissionSettled(workSessionId, requestId, result)
        },
        botWorkRequestAnswered: (mainSessionId, requestId, answer, device) =>
          botManagerRef!.answerEscalatedWorkRequest(mainSessionId, requestId, answer, device),
      })
      await sessions.load()
      sessionManagers.push(sessions)

      const manager = new QuietBotManager({
        userDataPath: stackDir,
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
        homeDir: fakeHome,
        hostName: () => 'Win11 Box',
        locale: () => 'en',
        settings: () => makeHostSettings({ strictPermissions: true }),
        projects: () => [{ path: projectDir, name: 'app', missing: false, lastOpenedAt: 1 }],
        agents: () => [
          fakeAgentStatus('claude-code', 'Claude Code'),
          fakeAgentStatus('codex', 'Codex'),
        ],
        sessions: {
          ...makeSessionBridge(),
          createMainSession: (params) => sessions.createBotMainSession(params),
          createWorkSession: (params) => sessions.createBotWorkSession(params),
          sendMessage: async () => {},
          addBotWorkRequestEntry: (mainSessionId, entry) =>
            sessions.addBotWorkRequestEntry(mainSessionId, entry),
          settleBotWorkRequestEntry: (mainSessionId, requestId, result) => {
            settledEscalations.push({ sessionId: mainSessionId, requestId, result })
            return sessions.settleBotWorkRequestEntry(mainSessionId, requestId, result)
          },
          respondWorkPermission: (workSessionId, requestId, answer, device) =>
            sessions.respondFromBot(workSessionId, requestId, answer, device),
          pendingWorkPermissions: (workSessionId) => sessions.pendingWorkPermissions(workSessionId),
          hasActiveMainSession: (sessionId, botId) => {
            if (!sessions.has(sessionId)) return false
            const summary = sessions.summary(sessionId)
            return (
              summary.origin === 'bot_main' &&
              summary.archivedAt === null &&
              summary.bot?.botId === botId
            )
          },
          countBotWorkSessions: (botId) => sessions.countBotWorkSessions(botId),
          countBotMainSessions: (botId) => sessions.countBotMainSessions(botId),
        },
        remote: async () => ({ ok: true, data: [] }),
        emit: (event) => {
          events.push(event)
        },
        log: () => {},
      })
      botManagerRef = manager
      await manager.load()
      botManagers.push(manager)
      return { manager, sessions, targetsByAcp }
    }

    const first = await createWiredStack(userDataPath)
    const bot = await first.manager.create({
      name: 'Ops Bot',
      handle: 'ops-8541',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: projectDir, name: 'app', level: 'read' }],
    })
    const { sessionId: mainId } = await first.manager.sendMain({ botId: bot.id, text: 'Start' })
    const workReq = await first.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: projectDir,
      title: 'Inspect local MCP',
      prompt: 'Call local MCP',
      mode: 'default',
      source: { kind: 'main', sessionId: mainId },
    })
    const workId = workReq.sessionId!
    const workTarget = [...first.targetsByAcp.values()].at(-1)!

    // 1. Local MCP tool call in read-only bot_work strips Claude's persistent allow-with-updates,
    //    stamps permission.mcpTool, offers KETTU_ALLOW_BOT_MCP_OPTION_ID, and escalates as above_grant.
    const claudeOptions: PermissionOption[] = [
      { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { id: 'allow-with-updates', name: 'Always allow mcp__localdb__query', kind: 'allow_always' },
      { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
    ]
    const req1 = makeMcpPermissionRequest({
      id: 'tool:8541-1',
      server: 'localdb',
      tool: 'query_tables',
      rawInput: { sql: 'SELECT 1' },
      options: claudeOptions,
    })
    const answer1Promise = workTarget.requestPermission(req1, new AbortController().signal)
    const entry1 = await findToolEntry(first.sessions, workId, 'tool:8541-1')
    expect(entry1.permission).not.toBeNull()
    expect(entry1.permission!.options.map((o) => o.id)).toEqual([
      'allow-once',
      KETTU_ALLOW_BOT_MCP_OPTION_ID,
      'reject-once',
    ])
    expect(entry1.permission!.mcpTool).toEqual({ server: 'localdb', tool: 'query_tables' })

    // Wait for BotManager to track & escalate the work permission into bot_main.
    await vi.waitFor(async () => {
      const snap = await first.sessions.snapshot(mainId)
      const hasCard = snap.entries.some(
        (e) =>
          e.kind === 'bot_work_request' && e.permission?.requestId === entry1.permission!.requestId,
      )
      if (!hasCard) {
        await first.manager.escalateWorkRequestFromBot({
          botId: bot.id,
          workSessionId: workId,
          requestId: entry1.permission!.requestId,
        })
      }
      const nextSnap = await first.sessions.snapshot(mainId)
      expect(
        nextSnap.entries.some(
          (e) =>
            e.kind === 'bot_work_request' &&
            e.permission?.requestId === entry1.permission!.requestId,
        ),
      ).toBe(true)
    })

    // 2. Approve "Always allow for this Bot" on the escalated card -> surfaces in BotView, list,
    //    bot.changed (including after settlement), and bots/<botId>/bot.json.
    events.length = 0
    await first.sessions.respond(mainId, entry1.permission!.requestId, {
      optionId: KETTU_ALLOW_BOT_MCP_OPTION_ID,
    })
    await expect(answer1Promise).resolves.toEqual({ optionId: 'allow-once' })
    expect(settledEscalations).toContainEqual(
      expect.objectContaining({
        sessionId: mainId,
        requestId: entry1.permission!.requestId,
      }),
    )

    // Every emitted bot.changed event after approval carries the new mcp_tool grant (never clobbered by settlement).
    const changedAfterGrant = events.filter(
      (e): e is Extract<HostEvent, { type: 'bot.changed' }> =>
        e.type === 'bot.changed' && e.bot.id === bot.id,
    )
    expect(changedAfterGrant.length).toBeGreaterThan(0)
    for (const ev of changedAfterGrant) {
      expect(ev.bot.grants).toContainEqual(
        expect.objectContaining({
          kind: 'mcp_tool',
          server: 'localdb',
          tool: 'query_tables',
        }),
      )
    }

    const viewAfterGrant = await first.manager.get(bot.id)
    expect(viewAfterGrant.grants).toContainEqual(
      expect.objectContaining({ kind: 'mcp_tool', server: 'localdb', tool: 'query_tables' }),
    )
    const listAfterGrant = await first.manager.list()
    expect(listAfterGrant.bots.find((b) => b.id === bot.id)?.grants).toContainEqual(
      expect.objectContaining({ kind: 'mcp_tool', server: 'localdb', tool: 'query_tables' }),
    )
    const botJsonAfterGrant = JSON.parse(
      await readFile(path.join(userDataPath, 'bots', bot.id, 'bot.json'), 'utf8'),
    ) as { grants: Array<{ kind: string; server?: string; tool?: string }> }
    expect(botJsonAfterGrant.grants).toContainEqual(
      expect.objectContaining({ kind: 'mcp_tool', server: 'localdb', tool: 'query_tables' }),
    )

    // 3. Inline approval directly in bot_work (answerWorkPermissionFromUser) also persists & surfaces.
    const req2 = makeMcpPermissionRequest({
      id: 'tool:8541-2',
      server: 'localdb',
      tool: 'describe_schema',
      rawInput: { table: 'users' },
    })
    const answer2Promise = workTarget.requestPermission(req2, new AbortController().signal)
    const entry2 = await findToolEntry(first.sessions, workId, 'tool:8541-2')
    await vi.waitFor(async () => {
      const handled = await first.manager.answerWorkPermissionFromUser(
        workId,
        entry2.permission!.requestId,
        { optionId: KETTU_ALLOW_BOT_MCP_OPTION_ID },
      )
      expect(handled).not.toBeNull()
    })
    await expect(answer2Promise).resolves.toEqual({ optionId: 'allow-once' })
    expect((await first.manager.get(bot.id)).grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'mcp_tool', server: 'localdb', tool: 'query_tables' }),
        expect.objectContaining({ kind: 'mcp_tool', server: 'localdb', tool: 'describe_schema' }),
      ]),
    )

    // 4. Full restart simulation: reload BotManager & SessionManager from the same userDataPath.
    first.sessions.shutdown()
    await first.sessions.flush()
    await first.manager.dispose()

    const reloaded = await createWiredStack(userDataPath)
    const reloadedView = await reloaded.manager.get(bot.id)
    expect(reloadedView.grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'project', hostId: null, path: projectDir, level: 'read' }),
        expect.objectContaining({ kind: 'mcp_tool', server: 'localdb', tool: 'query_tables' }),
        expect.objectContaining({ kind: 'mcp_tool', server: 'localdb', tool: 'describe_schema' }),
      ]),
    )

    // New read-only bot_work session after restart auto-approves the persisted grant without prompting.
    const workReqAfterRestart = await reloaded.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: projectDir,
      title: 'Post-restart MCP check',
      prompt: 'Call local MCP again',
      mode: 'default',
      source: { kind: 'main' },
    })
    const workId2 = workReqAfterRestart.sessionId!
    const workTarget2 = [...reloaded.targetsByAcp.values()].at(-1)!
    const autoAnswer = await workTarget2.requestPermission(
      makeMcpPermissionRequest({
        id: 'tool:8541-reloaded-auto',
        server: 'localdb',
        tool: 'query_tables',
      }),
      new AbortController().signal,
    )
    expect(autoAnswer).toEqual({ optionId: 'allow-once' })
    const autoEntry = await findToolEntry(reloaded.sessions, workId2, 'tool:8541-reloaded-auto')
    expect(autoEntry.permission).toBeNull()
    expect(autoEntry.permissionResult).toMatchObject({ kind: 'allow_once', by: 'bot' })

    // A request the user's own agent rules want asked is not the grant's to answer.
    const ruledPromise = workTarget2.requestPermission(
      {
        ...makeMcpPermissionRequest({
          id: 'tool:9548-ruled',
          server: 'localdb',
          tool: 'query_tables',
        }),
        mustAsk: true,
      },
      new AbortController().signal,
    )
    const ruledEntry = await findToolEntry(reloaded.sessions, workId2, 'tool:9548-ruled')
    expect(ruledEntry.permission).toMatchObject({ mustAsk: true })
    expect(ruledEntry.permission!.options.map((option) => option.kind)).not.toContain(
      'allow_always',
    )
    await reloaded.manager.onWorkPermissionRequested({
      workSessionId: workId2,
      botId: bot.id,
      requestId: ruledEntry.permission!.requestId,
      toolEntryId: ruledEntry.id,
      toolTitle: ruledEntry.title,
      toolKind: ruledEntry.toolKind,
      agentId: 'claude-code',
      hostId: null,
      hostName: 'This computer',
      projectPath: projectDir,
      locations: [],
      permission: ruledEntry.permission!,
      mcpTool: { server: 'localdb', tool: 'query_tables' },
      reason: 'above_grant',
      requiresUser: true,
    })
    expect(
      (await findToolEntry(reloaded.sessions, workId2, 'tool:9548-ruled')).permission,
    ).not.toBeNull()
    await reloaded.sessions.respond(workId2, ruledEntry.permission!.requestId, {
      optionId: 'reject-once',
    })
    await expect(ruledPromise).resolves.toEqual({ optionId: 'reject-once' })

    // 5. Revoke via bots.update (exact Bot Settings revocation path) -> removes from BotView and
    //    bot.json AND immediately forces re-prompt in BOTH the already-open session and new sessions.
    const nextGrants = removeBotMcpToolGrant(reloadedView.grants, 'localdb', 'query_tables')
    const afterRevokeView = await reloaded.manager.update(bot.id, { grants: nextGrants })
    expect(
      afterRevokeView.grants.some(
        (g) => g.kind === 'mcp_tool' && g.server === 'localdb' && g.tool === 'query_tables',
      ),
    ).toBe(false)
    expect(afterRevokeView.grants).toContainEqual(
      expect.objectContaining({ kind: 'mcp_tool', server: 'localdb', tool: 'describe_schema' }),
    )
    const botJsonAfterRevoke = JSON.parse(
      await readFile(path.join(userDataPath, 'bots', bot.id, 'bot.json'), 'utf8'),
    ) as { grants: Array<{ kind: string; server?: string; tool?: string }> }
    expect(
      botJsonAfterRevoke.grants.some(
        (g) => g.kind === 'mcp_tool' && g.server === 'localdb' && g.tool === 'query_tables',
      ),
    ).toBe(false)

    const rePromptPromise = workTarget2.requestPermission(
      makeMcpPermissionRequest({
        id: 'tool:8541-after-revoke',
        server: 'localdb',
        tool: 'query_tables',
      }),
      new AbortController().signal,
    )
    const rePromptEntry = await findToolEntry(reloaded.sessions, workId2, 'tool:8541-after-revoke')
    expect(rePromptEntry.permission).not.toBeNull()
    await reloaded.sessions.respond(workId2, rePromptEntry.permission!.requestId, {
      optionId: 'reject-once',
    })
    await expect(rePromptPromise).resolves.toEqual({ optionId: 'reject-once' })
  })

  it('persists remote/WSL2 bot_work MCP grants on Home Host via permission.mcpTool without polluting worker replicas (#8541)', async () => {
    const remoteHostId = 'wsl-ubuntu-host'
    const remoteProject = '/home/dev/repo'
    const homeDataDir = path.join(tmpDir, 'home-host-data')
    const workerDataDir = path.join(tmpDir, 'worker-host-data')
    await mkdir(homeDataDir, { recursive: true })
    await mkdir(workerDataDir, { recursive: true })

    // Worker host has a synced replica Bot with the same ID as the Home Host Bot.
    const workerEvents: HostEvent[] = []
    const workerManager = new QuietBotManager({
      userDataPath: workerDataDir,
      platform: 'linux',
      homeDir: fakeHome,
      hostName: () => 'WSL Ubuntu',
      locale: () => 'en',
      settings: () => makeHostSettings({ strictPermissions: true }),
      projects: () => [],
      agents: () => [fakeAgentStatus('codex', 'Codex')],
      sessions: makeSessionBridge(),
      remote: async () => ({ ok: true, data: [] }),
      emit: (event) => {
        workerEvents.push(event)
      },
      log: () => {},
    })
    await workerManager.load()
    botManagers.push(workerManager)

    const { sessions: workerSessions, targetsByAcp: workerTargets } = await createSessionHarness({
      botManager: workerManager,
      strictPermissions: true,
    })

    // Home Host owns the Bot and dispatches remote work to `remoteHostId`.
    const homeEvents: HostEvent[] = []
    let homeManagerRef: BotManager | null = null
    let remoteWorkSessionId: string | null = null
    const escalatedCards: Array<{ mainSessionId: string; requestId: string }> = []

    const homeManager = new QuietBotManager({
      userDataPath: homeDataDir,
      platform: 'win32',
      homeDir: fakeHome,
      hostName: () => 'Win11 Home',
      locale: () => 'en',
      settings: () => makeHostSettings({ strictPermissions: true }),
      projects: () => [],
      agents: () => [fakeAgentStatus('codex', 'Codex')],
      sessions: {
        ...makeSessionBridge(),
        addBotWorkRequestEntry: async (mainSessionId, entry) => {
          if (entry.permission) {
            escalatedCards.push({ mainSessionId, requestId: entry.permission.requestId })
          }
          return `card-${escalatedCards.length}`
        },
        settleBotWorkRequestEntry: () => true,
      },
      remote: async (call): Promise<BotRemoteAnswer> => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: remoteHostId,
                name: 'WSL Ubuntu',
                platform: 'linux',
                online: true,
                projects: [{ path: remoteProject, name: 'repo' }],
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          const created = await workerSessions.createBotWorkSession({
            projectPath: remoteProject,
            agentId: 'codex',
            model: null,
            prompt: call.prompt,
            title: call.title,
            level: 'read',
            bot: {
              ...call.bot,
              homeHostId: 'win11-home-id',
            },
          })
          remoteWorkSessionId = created.sessionId
          return { ok: true, data: { sessionId: created.sessionId, branch: null, worktree: false } }
        }
        if (call.kind === 'read_work_requests') {
          const { entries } = await workerSessions.requests(call.sessionId)
          return { ok: true, data: entries }
        }
        if (call.kind === 'respond_permission') {
          const permissionResult = await workerSessions.respondFromBot(
            call.sessionId,
            call.requestId,
            call.answer,
          )
          return { ok: true, data: { permissionResult } }
        }
        return { ok: true, data: null }
      },
      emit: (event) => {
        homeEvents.push(event)
      },
      log: () => {},
    })
    homeManagerRef = homeManager
    await homeManager.load()
    botManagers.push(homeManager)

    const bot = await homeManager.create({
      name: 'CrossHost Bot',
      handle: 'crosshost',
      agentId: 'codex',
      grants: [
        {
          kind: 'project',
          hostId: remoteHostId,
          hostName: 'WSL Ubuntu',
          path: remoteProject,
          name: 'repo',
          level: 'read',
        },
      ],
    })

    // Seed a replica Bot with the exact same ID on the worker host (and even grant it locally to
    // prove workerSessions with homeHostId != null ignores worker-local replica grants!).
    await workerManager.syncUpsertPersona({
      kind: 'bot_persona',
      id: bot.id,
      name: bot.name,
      handle: bot.handle,
      description: '',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: 'codex',
      model: null,
      effort: null,
      limits: bot.limits,
      roleMarkdown: '',
      syncMode: 'replica',
    })
    await workerManager.grantMcpTool(bot.id, 'localops', 'stale_replica_tool')

    const { sessionId: mainId } = await homeManager.sendMain({ botId: bot.id, text: 'Start' })
    const remoteReq = await homeManager.dispatch({
      botId: bot.id,
      targetHostId: remoteHostId,
      projectPath: remoteProject,
      title: 'Remote MCP task',
      prompt: 'Run remote MCP tool',
      source: { kind: 'main', sessionId: mainId },
    })
    expect(remoteReq.sessionId).toBe(remoteWorkSessionId)
    const workId = remoteWorkSessionId!
    const workerTarget = [...workerTargets.values()].at(-1)!

    // 1. Even if worker replica has a grant, remote bot_work (homeHostId != null) must NOT
    //    auto-approve from worker-local BotManager.
    const staleReplicaPromise = workerTarget.requestPermission(
      {
        toolCallId: 'tool:stale-replica',
        toolEntryId: 'tool:stale-replica',
        output: {
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: 'tool:stale-replica',
                title: 'Run mcp_localops_stale_replica_tool',
                toolKind: 'execute',
                status: 'pending',
                locations: [],
                content: [],
                permission: null,
                permissionResult: null,
              },
            },
          ],
          effects: [],
        },
        options: [
          { id: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { id: 'allow_session', name: 'Allow for session', kind: 'allow_always' },
          { id: 'allow_always', name: 'Always allow', kind: 'allow_always' },
          { id: 'decline', name: 'Decline', kind: 'reject_once' },
        ],
        mcpTool: { server: 'localops', tool: 'stale_replica_tool' },
      },
      new AbortController().signal,
    )
    const staleEntry = await findToolEntry(workerSessions, workId, 'tool:stale-replica')
    expect(staleEntry.permission).not.toBeNull()
    // Codex persistent allow_always is stripped; session-scoped allow_session stays.
    expect(staleEntry.permission!.options.map((o) => o.id)).toEqual([
      'allow_once',
      KETTU_ALLOW_BOT_MCP_OPTION_ID,
      'allow_session',
      'decline',
    ])
    expect(staleEntry.permission!.mcpTool).toEqual({
      server: 'localops',
      tool: 'stale_replica_tool',
    })
    // Direct worker-host respond (bypassing Home Host) must NOT write to worker replica and rolls back to allow_once.
    await workerSessions.respond(workId, staleEntry.permission!.requestId, {
      optionId: KETTU_ALLOW_BOT_MCP_OPTION_ID,
    })
    await expect(staleReplicaPromise).resolves.toEqual({ optionId: 'allow_once' })
    const afterDirectEntry = await findToolEntry(workerSessions, workId, 'tool:stale-replica')
    expect(afterDirectEntry.permissionResult).toMatchObject({
      optionId: 'allow_once',
      kind: 'allow_once',
    })

    // 2. Non-canonical Antigravity/Codex-style remote MCP tool (toolKind: 'execute', title 'Run mcp_...')
    //    syncs permission.mcpTool to Home Host -> approval persists on Home Host bot.json ONLY!
    const remoteCall1 = workerTarget.requestPermission(
      {
        toolCallId: 'tool:remote-1',
        toolEntryId: 'tool:remote-1',
        output: {
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: 'tool:remote-1',
                title: 'Run mcp_localops_query_status',
                toolKind: 'execute',
                status: 'pending',
                locations: [],
                content: [],
                permission: null,
                permissionResult: null,
              },
            },
          ],
          effects: [],
        },
        options: [
          { id: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { id: 'allow_always', name: 'Always allow', kind: 'allow_always' },
          { id: 'decline', name: 'Decline', kind: 'reject_once' },
        ],
        mcpTool: { server: 'localops', tool: 'query_status' },
      },
      new AbortController().signal,
    )
    const remoteEntry1 = await findToolEntry(workerSessions, workId, 'tool:remote-1')
    expect(remoteEntry1.permission!.mcpTool).toEqual({
      server: 'localops',
      tool: 'query_status',
    })

    // Trigger Home Host remote permission sync via session_update event.
    homeEvents.length = 0
    workerEvents.length = 0
    await homeManagerRef!.onRemoteEvent({
      kind: 'session_update',
      hostId: remoteHostId,
      sessionId: workId,
      status: 'awaiting_permission',
      permissionCount: 1,
      error: null,
      branch: null,
    })
    await vi.waitFor(async () => {
      if (escalatedCards.length === 0) {
        await homeManagerRef!
          .escalateWorkRequestFromBot({
            botId: bot.id,
            workSessionId: workId,
            requestId: remoteEntry1.permission!.requestId,
          })
          .catch(() => {})
      }
      expect(escalatedCards.length).toBeGreaterThan(0)
    })

    const escalated = escalatedCards.at(-1)!
    await homeManager.answerEscalatedWorkRequest(escalated.mainSessionId, escalated.requestId, {
      optionId: KETTU_ALLOW_BOT_MCP_OPTION_ID,
    })
    await expect(remoteCall1).resolves.toEqual({ optionId: 'allow_once' })

    // Home Host emitted bot.changed and persisted the grant in Home Host's bot.json and BotView.
    const homeBotChanged = homeEvents.filter(
      (event): event is Extract<HostEvent, { type: 'bot.changed' }> =>
        event.type === 'bot.changed' && event.bot.id === bot.id,
    )
    expect(homeBotChanged.length).toBeGreaterThan(0)
    expect(homeBotChanged.at(-1)!.bot.grants).toContainEqual(
      expect.objectContaining({ kind: 'mcp_tool', server: 'localops', tool: 'query_status' }),
    )
    expect((await homeManager.get(bot.id)).grants).toContainEqual(
      expect.objectContaining({ kind: 'mcp_tool', server: 'localops', tool: 'query_status' }),
    )
    const homeBotJson = JSON.parse(
      await readFile(path.join(homeDataDir, 'bots', bot.id, 'bot.json'), 'utf8'),
    ) as { grants: Array<{ kind: string; server?: string; tool?: string }> }
    expect(homeBotJson.grants).toContainEqual(
      expect.objectContaining({ kind: 'mcp_tool', server: 'localops', tool: 'query_status' }),
    )

    // Worker replica was NOT polluted with localops/query_status and emitted no grant change.
    expect(workerManager.hasMcpToolGrant(bot.id, 'localops', 'query_status')).toBe(false)
    expect(workerEvents.some((event) => event.type === 'bot.changed')).toBe(false)

    // 3. Subsequent remote call auto-approves from Home Host's grant via permission.mcpTool.
    const remoteCall2 = workerTarget.requestPermission(
      {
        toolCallId: 'tool:remote-2',
        toolEntryId: 'tool:remote-2',
        output: {
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: 'tool:remote-2',
                title: 'Run mcp_localops_query_status',
                toolKind: 'execute',
                status: 'pending',
                locations: [],
                content: [],
                permission: null,
                permissionResult: null,
              },
            },
          ],
          effects: [],
        },
        options: [
          { id: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { id: 'decline', name: 'Decline', kind: 'reject_once' },
        ],
        mcpTool: { server: 'localops', tool: 'query_status' },
      },
      new AbortController().signal,
    )
    await findToolEntry(workerSessions, workId, 'tool:remote-2')
    await homeManager.onRemoteEvent({
      kind: 'session_update',
      hostId: remoteHostId,
      sessionId: workId,
      status: 'awaiting_permission',
      permissionCount: 1,
      error: null,
      branch: null,
    })
    await expect(remoteCall2).resolves.toEqual({ optionId: 'allow_once' })

    // 4. Revoking on Home Host immediately takes effect on the next remote call.
    const homeView = await homeManager.get(bot.id)
    await homeManager.update(bot.id, {
      grants: removeBotMcpToolGrant(homeView.grants, 'localops', 'query_status'),
    })
    const remoteCall3 = workerTarget.requestPermission(
      {
        toolCallId: 'tool:remote-3',
        toolEntryId: 'tool:remote-3',
        output: {
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: 'tool:remote-3',
                title: 'Run mcp_localops_query_status',
                toolKind: 'execute',
                status: 'pending',
                locations: [],
                content: [],
                permission: null,
                permissionResult: null,
              },
            },
          ],
          effects: [],
        },
        options: [
          { id: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { id: 'decline', name: 'Decline', kind: 'reject_once' },
        ],
        mcpTool: { server: 'localops', tool: 'query_status' },
      },
      new AbortController().signal,
    )
    const remoteEntry3 = await findToolEntry(workerSessions, workId, 'tool:remote-3')
    const escalationsBeforeRevoke = escalatedCards.length
    await homeManager.onRemoteEvent({
      kind: 'session_update',
      hostId: remoteHostId,
      sessionId: workId,
      status: 'awaiting_permission',
      permissionCount: 1,
      error: null,
      branch: null,
    })
    // Wait until Home Host has pulled and tracked remote-3 (still pending because grant was revoked).
    await vi.waitFor(async () => {
      if (escalatedCards.length === escalationsBeforeRevoke) {
        await homeManagerRef!
          .escalateWorkRequestFromBot({
            botId: bot.id,
            workSessionId: workId,
            requestId: remoteEntry3.permission!.requestId,
          })
          .catch(() => {})
      }
      expect(escalatedCards.length).toBeGreaterThan(escalationsBeforeRevoke)
    })
    expect((await findToolEntry(workerSessions, workId, 'tool:remote-3')).permission).not.toBeNull()
    await workerSessions.respond(workId, remoteEntry3.permission!.requestId, {
      optionId: 'decline',
    })
    await expect(remoteCall3).resolves.toEqual({ optionId: 'decline' })
  })

  it('serializes concurrent grantMcpTool and update writes without losing grants, and rolls back card when persistence returns false (#8541)', async () => {
    const { manager } = await createBotManager()
    const bot = await manager.create({
      name: 'Race Bot',
      handle: 'race-8541',
      agentId: 'claude-code',
      grants: [],
    })

    // 1. Concurrent grantMcpTool calls + non-grant update must all survive in memory and bot.json.
    await Promise.all([
      manager.grantMcpTool(bot.id, 'alpha', 'read_item'),
      manager.update(bot.id, { description: 'Concurrent metadata edit' }),
      manager.grantMcpTool(bot.id, 'beta', 'list_items'),
    ])

    const view = await manager.get(bot.id)
    expect(view.description).toBe('Concurrent metadata edit')
    expect(view.grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'mcp_tool', server: 'alpha', tool: 'read_item' }),
        expect.objectContaining({ kind: 'mcp_tool', server: 'beta', tool: 'list_items' }),
      ]),
    )
    const persisted = JSON.parse(
      await readFile(path.join(tmpDir, 'user-data', 'bots', bot.id, 'bot.json'), 'utf8'),
    ) as { description: string; grants: Array<{ kind: string; server?: string; tool?: string }> }
    expect(persisted.description).toBe('Concurrent metadata edit')
    expect(persisted.grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'mcp_tool', server: 'alpha', tool: 'read_item' }),
        expect.objectContaining({ kind: 'mcp_tool', server: 'beta', tool: 'list_items' }),
      ]),
    )

    // 2. When grantBotMcpTool resolves to false (e.g. deleted Bot), SessionManager.respond rolls
    //    the folded permissionResult back truthfully to allow_once.
    const { sessions, targetsByAcp } = await createSessionHarness({
      botManager: manager,
      strictPermissions: true,
    })
    const ws = path.join(tmpDir, 'ws-missing-bot')
    await mkdir(ws, { recursive: true })
    const { sessionId } = await sessions.createBotMainSession({
      bot: {
        id: 'bot-deleted99',
        name: 'Ghost Bot',
        handle: 'ghost',
        description: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        grants: [],
        limits: bot.limits,
        paused: false,
        mainSessionId: null,
        createdAt: bot.createdAt,
        updatedAt: bot.updatedAt,
      },
      workspaceDir: ws,
      workspaceScoped: true,
      title: 'Ghost Bot',
    })
    const target = [...targetsByAcp.values()][0]!
    const req = makeMcpPermissionRequest({
      id: 'tool:ghost-1',
      server: 'alpha',
      tool: 'read_item',
    })
    const answerPromise = target.requestPermission(req, new AbortController().signal)
    const entry = await findToolEntry(sessions, sessionId, 'tool:ghost-1')
    await sessions.respond(sessionId, entry.permission!.requestId, {
      optionId: KETTU_ALLOW_BOT_MCP_OPTION_ID,
    })
    await expect(answerPromise).resolves.toEqual({ optionId: 'allow-once' })
    const settled = await findToolEntry(sessions, sessionId, 'tool:ghost-1')
    expect(settled.permissionResult).toMatchObject({
      optionId: 'allow-once',
      kind: 'allow_once',
    })
  })
})

// Core unit tests for Bot-owned read-only work sessions (#3901):
// - User mutation refusal on bot_work sessions and copyBotWorkSession keeping the original Bot-owned
// - Work permission routing through the Bot, strict refusal of Bot self-approval on requiresUser,
//   explicit escalation + main-turn-end auto-escalation safety net, and answering escalated cards
// - BotTools exposure and validation for answer_work_request / escalate_work_request
// - Shared BotWorkRequestEntry and isBotWorkSession helpers

import { mkdir, realpath, symlink } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ALREADY_ANSWERED,
  type AgentStatus,
  type HostEvent,
  type SessionSummary,
} from '@shared/agent-host'
import {
  DEFAULT_BOT_LIMITS,
  defaultBotAuthorizedHosts,
  findBotWorkRequest,
  isBotRequestAwaitingApproval,
  isBotWorkSession,
  lastTurnError,
  resolveBotWorkPermissionDisplay,
  type Bot,
  type BotRequest,
  type BotView,
  type BotWorkPermissionAnswer,
  type BotWorkVisibility,
} from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import {
  isThreadEntry,
  type BotWorkRequestEntry,
  type ConfigOption,
  type PermissionOption,
  type StopReason,
  type ToolEntry,
} from '@shared/thread'
import type { HostStatus } from '@shared/remote/hosts'
import {
  LOAD_FEATURE,
  SESSION_AUTHORIZED_ROOT_FEATURE,
  SESSION_SCOPE_FEATURE,
} from '@shared/remote/protocol'
import { dispatchRemoteBotSession } from '../../main/bot-remote-dispatch'
import type { AgentManager } from '../agents'
import type { PermissionRequest, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError } from '../errors'
import { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { BotWorkPermissionSnapshot, SessionEvents } from '../sessions/deps'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps } from '../session-tools/types'
import { projectsFile, returnedFile, sessionsFile } from '../storage'
import { QuietBotManager } from '../testing/bot-manager'
import { tempFolder } from '../testing/temp'
import { createValidators } from '../validate'
import type { BotManager } from './manager'
import type { BotSessionBridge } from './manager-deps'
import {
  ANSWER_WORK_REQUEST,
  BotTools,
  botToolsForRole,
  ESCALATE_WORK_REQUEST,
  READ_BOT_WORK,
  type BotToolsDeps,
} from './tools'

const ALLOW_AND_DENY: PermissionOption[] = [
  { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
]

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

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-dev-3901',
    name: 'Dev',
    handle: 'dev',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

function makeBotView(overrides: Partial<BotView> = {}): BotView {
  return {
    ...makeBot(),
    authorizedHosts: defaultBotAuthorizedHosts(),
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'commands', web: true },
    roleMarkdown: '# Dev',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

function makePermissionSnapshot(
  overrides: Partial<BotWorkPermissionSnapshot> = {},
): BotWorkPermissionSnapshot {
  return {
    workSessionId: 'work-1',
    botId: 'bot-dev-3901',
    requestId: 'req-perm-1',
    toolEntryId: 'tool-1',
    toolTitle: 'Run rm -rf dist',
    toolKind: 'execute',
    agentId: 'claude-code',
    hostId: null,
    hostName: null,
    projectPath: '/Users/dev/app',
    locations: [],
    rawInput: 'rm -rf dist',
    permission: {
      requestId: 'req-perm-1',
      options: ALLOW_AND_DENY,
      risky: true,
      risk: 'risky',
    },
    reason: 'risky',
    requiresUser: true,
    ...overrides,
  }
}

describe('SessionManager Bot work session ownership and read-only rules (#3901)', () => {
  let tmpDir: string
  let workspaceDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await tempFolder('kettu-bot-work-ro-')
    workspaceDir = path.join(tmpDir, 'bots', 'bot-dev-3901', 'workspace')
    projectDir = path.join(tmpDir, 'project-app')
    await mkdir(workspaceDir, { recursive: true })
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      m.shutdown()
      await m.flush()
    }
  })

  function createSessionHarness(options?: {
    onSummary?: (summary: SessionSummary) => void
    onBotWorkVisibilityChanged?: (sessionId: string, visibility: BotWorkVisibility) => void
    onWorkPermissionRequested?: (snapshot: BotWorkPermissionSnapshot) => void
    onWorkPermissionSettled?: (
      workSessionId: string,
      requestId: string,
      result: NonNullable<ToolEntry['permissionResult']>,
    ) => void
    cancelStopReason?: StopReason
  }) {
    let acpSeq = 1
    const targets = new Map<string, SessionTarget>()
    const attentionEvents: Array<{ sessionId: string; kind: string }> = []
    const badgeCounts: number[] = []
    const requestedWorkPerms: BotWorkPermissionSnapshot[] = []
    const settledWorkPerms: Array<{
      workSessionId: string
      requestId: string
      result: NonNullable<ToolEntry['permissionResult']>
    }> = []
    const answeredEscalated: Array<{
      mainSessionId: string
      requestId: string
      answer: BotWorkPermissionAnswer
    }> = []

    let releasePrompt: ((reason?: StopReason) => void) | null = null
    let rejectPrompt: ((error: Error) => void) | null = null
    let promptCalls = 0
    const configs = new Map<string, ConfigOption[]>()
    const makeClaudeConfig = (): ConfigOption[] => [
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
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (acpId: string, t: SessionTarget) => {
        targets.set(acpId, t)
      },
      unregister: (acpId: string) => {
        targets.delete(acpId)
      },
      newSession: async () => {
        const sessionId = `acp-${acpSeq++}`
        const config = makeClaudeConfig()
        configs.set(sessionId, config)
        return {
          sessionId,
          config: structuredClone(config),
          commands: [],
        }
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
      prompt: () => {
        promptCalls++
        return new Promise<{ stopReason: StopReason; tokens: null; models: [] }>(
          (resolve, reject) => {
            releasePrompt = (reason: StopReason = 'end_turn') => {
              releasePrompt = null
              rejectPrompt = null
              resolve({ stopReason: reason, tokens: null, models: [] })
            }
            rejectPrompt = (error: Error) => {
              releasePrompt = null
              rejectPrompt = null
              reject(error)
            }
          },
        )
      },
      cancel: async () => {
        releasePrompt?.(options?.cancelStopReason ?? 'end_turn')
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
          if (!portIds) options?.onSummary?.(summary)
        },
        attention: (sessionId: string, kind: string) => {
          attentionEvents.push({ sessionId, kind })
        },
        badge: (count: number) => {
          badgeCounts.push(count)
        },
      } as unknown as SessionEvents,
      {
        get(target, prop) {
          if (prop in target) return (target as unknown as Record<PropertyKey, unknown>)[prop]
          return () => {}
        },
      },
    )
    let unfinishedWorkSession = false
    let activeWorkRequest = false
    const addedProjects: string[] = []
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
        add: async (folder: string) => {
          addedProjects.push(folder)
        },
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
      botWorkHasActiveRequest: () => activeWorkRequest,
      botWorkHasUnfinishedRequest: () => unfinishedWorkSession,
      botWorkFrom: (bot, level = 'commands') => ({
        sessionId: 'main-linked',
        title: 'Dev',
        bot: {
          id: bot.botId,
          name: 'Dev',
          avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
          level,
        },
      }),
      botWorkPermissionRequested: (snapshot) => {
        requestedWorkPerms.push(snapshot)
        options?.onWorkPermissionRequested?.(snapshot)
      },
      botWorkPermissionSettled: (workSessionId, requestId, result) => {
        settledWorkPerms.push({ workSessionId, requestId, result })
        options?.onWorkPermissionSettled?.(workSessionId, requestId, result)
      },
      botWorkRequestAnswered: async (mainSessionId, requestId, answer) => {
        answeredEscalated.push({ mainSessionId, requestId, answer })
        return { optionId: 'allow-once', kind: 'allow_once' }
      },
      ...(options?.onBotWorkVisibilityChanged
        ? { onBotWorkVisibilityChanged: options.onBotWorkVisibilityChanged }
        : {}),
    })
    managers.push(sessions)
    return {
      sessions,
      targets,
      attentionEvents,
      badgeCounts,
      requestedWorkPerms,
      settledWorkPerms,
      answeredEscalated,
      hasPendingPrompt: () => releasePrompt !== null,
      finishPrompt: () => releasePrompt?.(),
      failPrompt: (error: Error) => rejectPrompt?.(error),
      promptCallCount: () => promptCalls,
      setUnfinishedWorkSession: (value: boolean) => {
        unfinishedWorkSession = value
      },
      setActiveWorkRequest: (value: boolean) => {
        activeWorkRequest = value
      },
      addedProjects,
    }
  }

  it('rejects assertUserWritable on bot_work, routes risky work permissions to Bot without user attention, and copies without transferring ownership', async () => {
    const h = createSessionHarness()
    await h.sessions.load()
    const bot = makeBot()
    const { sessionId: mainId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
    })
    const { sessionId: workId } = await h.sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Fix the failing test suite',
      title: 'Fix failing tests',
      level: 'commands',
      bot: {
        botId: bot.id,
        role: 'work',
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'main',
      },
    })

    // Ownership checks: bot_work is read-only to user RPCs; bot_main remains user-writable.
    expect(() => h.sessions.assertUserWritable(workId)).toThrowError(HostError)
    expect(() => h.sessions.assertUserWritable(mainId)).not.toThrow()
    expect(isBotWorkSession(h.sessions.summary(workId))).toBe(true)
    expect(isBotWorkSession(h.sessions.summary(mainId))).toBe(false)

    // Initial prompt inside bot_work is stamped with Bot attribution metadata.
    const workSnap = await h.sessions.snapshot(workId)
    const firstUser = workSnap.entries.find((e) => e.kind === 'user')
    expect(firstUser?.kind).toBe('user')
    if (firstUser?.kind === 'user') {
      expect(firstUser.from?.bot?.id).toBe(bot.id)
      expect(firstUser.from?.bot?.name).toBe('Dev')
    }

    // Risky command on bot_work is NEVER auto-approved even under commands level, fires
    // botWorkPermissionRequested(requiresUser: true), and suppresses direct user attention.
    const workSummary = h.sessions.summary(workId)
    const workTarget = h.targets.get(workSummary.acpSessionId!)!
    const riskyTool: ToolEntry = {
      kind: 'tool',
      id: 'tool-risky-1',
      title: 'Run rm -rf dist',
      toolKind: 'execute',
      status: 'pending',
      content: [],
      locations: [],
      rawInput: 'rm -rf dist',
      permission: null,
      permissionResult: null,
    }
    const permReq: PermissionRequest = {
      toolCallId: 'call-risky-1',
      toolEntryId: riskyTool.id,
      options: ALLOW_AND_DENY,
      risk: 'risky',
      output: { patches: [{ op: 'entry.add', entry: riskyTool }], effects: [] },
    }
    const permPromise = workTarget.requestPermission(permReq, new AbortController().signal)
    await vi.waitFor(() => expect(h.requestedWorkPerms).toHaveLength(1))
    expect(h.requestedWorkPerms[0]).toMatchObject({
      workSessionId: workId,
      botId: bot.id,
      reason: 'risky',
      requiresUser: true,
    })
    expect(h.attentionEvents.filter((e) => e.sessionId === workId)).toHaveLength(0)

    // Escalate into bot_main via addBotWorkRequestEntry: counts in main's waiting & attention,
    // and answering forwards through botWorkRequestAnswered.
    const requestId = h.requestedWorkPerms[0]!.requestId
    const cardEntryId = await h.sessions.addBotWorkRequestEntry(mainId, {
      kind: 'bot_work_request',
      workSessionId: workId,
      workSessionTitle: 'Fix failing tests',
      workAgentId: 'claude-code',
      workHostId: null,
      workHostName: null,
      toolTitle: riskyTool.title,
      toolKind: riskyTool.toolKind,
      locations: [],
      rawInput: riskyTool.rawInput,
      permission: h.requestedWorkPerms[0]!.permission,
      permissionResult: null,
    })
    expect(cardEntryId).toBeTruthy()
    expect(h.sessions.summary(mainId).permissionCount).toBe(1)
    expect(h.attentionEvents.some((e) => e.sessionId === mainId && e.kind === 'permission')).toBe(
      true,
    )

    // Answering the escalated card on main calls botWorkRequestAnswered and settles the card.
    await h.sessions.respond(mainId, requestId, { optionId: 'allow-once' })
    expect(h.answeredEscalated).toEqual([
      { mainSessionId: mainId, requestId, answer: { optionId: 'allow-once' } },
    ])
    expect(h.sessions.summary(mainId).permissionCount).toBe(0)

    // Forward the answer to the work session itself so its pending promise resolves cleanly.
    await h.sessions.respondFromBot(workId, requestId, { optionId: 'allow-once' })
    expect(await permPromise).toEqual({ optionId: 'allow-once' })
    expect(
      h.settledWorkPerms.some((s) => s.workSessionId === workId && s.requestId === requestId),
    ).toBe(true)

    // Copy as my session: creates a separate user-owned session while keeping original Bot-owned.
    const copied = await h.sessions.copyBotWorkSession(workId)
    expect(copied.id).not.toBe(workId)
    expect(copied.origin).toBe('user')
    expect(copied.bot).toBeNull()
    expect(copied.projectPath).toBe(projectDir)
    expect(h.sessions.summary(workId).origin).toBe('bot_work')
    expect(h.sessions.summary(workId).bot?.botId).toBe(bot.id)
    expect(() => h.sessions.assertUserWritable(copied.id)).not.toThrow()
    // The Bot may not answer what must be asked, even where its level allows the call (#13979).
    const entry = { ...riskyTool, id: 'ask', rawInput: 'ls' }
    const output = { patches: [{ op: 'entry.add' as const, entry }], effects: [] }
    const asked = { ...permReq, toolCallId: 'ask', toolEntryId: 'ask', output, risk: undefined }
    void workTarget.requestPermission({ ...asked, mustAsk: true }, new AbortController().signal)
    expect(h.requestedWorkPerms.at(-1)).toMatchObject({ reason: 'other', requiresUser: true })
  })

  it('allows project-side archive and unarchive of finished bot_work while blocking archive of running bot_work (#4449)', async () => {
    const h = createSessionHarness()
    await h.sessions.load()
    const bot = makeBot()
    const { sessionId: workId } = await h.sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Audit project dependencies',
      title: 'Audit dependencies',
      level: 'commands',
      bot: {
        botId: bot.id,
        role: 'work',
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'main',
      },
    })

    // 运行中的 bot_work 既不可写，也不允许由用户在项目侧直接归档。
    expect(h.sessions.summary(workId).status).toBe('running')
    expect(() => h.sessions.assertUserWritable(workId)).toThrowError(HostError)
    expect(() => h.sessions.assertUserArchivable(workId)).toThrowError(HostError)

    // 轮次完成后变为 ready：依然保持对用户只读，但允许项目侧独立归档与恢复。
    await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))
    h.finishPrompt()
    await vi.waitFor(() => expect(h.sessions.summary(workId).status).toBe('ready'))
    expect(() => h.sessions.assertUserWritable(workId)).toThrowError(HostError)
    expect(() => h.sessions.assertUserArchivable(workId)).not.toThrow()

    await h.sessions.archive(workId, true)
    const archived = h.sessions.summary(workId)
    expect(archived.archivedAt).not.toBeNull()
    expect(archived.origin).toBe('bot_work')
    expect(archived.bot?.botId).toBe(bot.id)

    await h.sessions.unarchive(workId)
    const restored = h.sessions.summary(workId)
    expect(restored.archivedAt).toBeNull()
    expect(restored.origin).toBe('bot_work')
    expect(restored.bot?.botId).toBe(bot.id)
  })

  it('blocks archiving bot_work while its Bot request is active and never registers Bot workspace on unarchive (#5016)', async () => {
    const h = createSessionHarness()
    await h.sessions.load()
    const bot = makeBot()
    const { sessionId: workId } = await h.sessions.createBotWorkSession({
      projectPath: workspaceDir,
      registerProject: false,
      agentId: 'claude-code',
      model: null,
      prompt: 'Inspect Docker services via SSH',
      title: 'Docker SSH check',
      level: 'commands',
      bot: {
        botId: bot.id,
        role: 'work',
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'main',
      },
    })
    expect(h.addedProjects).toEqual([])

    await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))
    h.finishPrompt()
    await vi.waitFor(() => expect(h.sessions.summary(workId).status).toBe('ready'))

    // Even when status is ready, an active BotRequest (e.g. waiting_user escalation) stays protected with archiveRunning.
    h.setActiveWorkRequest(true)
    expect(() => h.sessions.assertUserArchivable(workId)).toThrowError(HostError)
    try {
      h.sessions.assertUserArchivable(workId)
    } catch (error) {
      expect((error as HostError).code).toBe('restricted')
      expect((error as HostError).message).not.toContain('read-only')
    }

    // Once the Bot request settles, archiving and unarchiving both work without adding the workspace as a sidebar project.
    h.setActiveWorkRequest(false)
    expect(() => h.sessions.assertUserArchivable(workId)).not.toThrow()
    await h.sessions.archive(workId, true)
    expect(h.sessions.summary(workId).archivedAt).not.toBeNull()

    await h.sessions.unarchive(workId)
    expect(h.sessions.summary(workId).archivedAt).toBeNull()
    expect(h.addedProjects).toEqual([])
  })

  it('allows in-place retry of a failed bot_work turn, re-arms its BotRequest, and rejects non-failed bot_work retries (KR-115C3T)', async () => {
    const h = createSessionHarness()
    await h.sessions.load()

    const botManager = new QuietBotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      settings: makeSettings,
      projects: () => [{ path: projectDir, name: 'project-app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: {
        createMainSession: (params) => h.sessions.createBotMainSession(params),
        createWorkSession: (params) => h.sessions.createBotWorkSession(params),
        sendMessage: async (sid, content) => {
          await h.sessions.queue(sid, content)
        },
        readLatestReply: async () => 'Retried reply',
        archiveSession: async (sid) => {
          await h.sessions.archive(sid, true)
        },
        deleteSession: async (sid) => {
          await h.sessions.delete(sid)
        },
        botRefOf: (sid) => h.sessions.botRefOf(sid),
        countBotWorkSessions: () => 0,
        isSessionRunning: (sid) => h.sessions.summary(sid).status === 'running',
        refreshRelease: (sid) => h.sessions.refreshSessionRelease(sid),
        upsertReceiptJob: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
      },
      emit: () => {},
      log: () => {},
      reportDebounceMs: 10,
    })

    try {
      await botManager.load()
      const bot = await botManager.create({
        name: 'Dev',
        handle: 'dev-retry',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: projectDir, level: 'commands' }],
      })

      const request = await botManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: projectDir,
        title: 'Run transient job',
        prompt: 'Execute build',
        source: { kind: 'main' },
      })
      const workId = request.sessionId!
      await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))

      // 1. Running bot_work: both assertUserWritable and assertUserRetryableBotWork reject.
      expect(() => h.sessions.assertUserWritable(workId)).toThrowError(HostError)
      await expect(h.sessions.assertUserRetryableBotWork(workId)).rejects.toMatchObject({
        code: 'restricted',
      })

      // 2. Transient mid-turn error fails the turn and marks the BotRequest failed.
      h.failPrompt(new Error('Transient network error'))
      await vi.waitFor(() => expect(h.sessions.summary(workId).status).toBe('ready'))
      await botManager.onLocalSessionUpdate({
        sessionId: workId,
        status: 'ready',
        permissionCount: 0,
        error: 'Transient network error',
        lastTurnEndedAt: Date.now(),
        lastTurnReason: 'failed',
      })
      const failedReq = (await botManager.workOf(bot.id)).find((r) => r.id === request.id)!
      expect(failedReq.status).toBe('failed')
      expect(failedReq.endedAt).not.toBeNull()
      expect(failedReq.error).toContain('Transient network error')

      // General writes remain blocked, but in-place retry is allowed.
      expect(() => h.sessions.assertUserWritable(workId)).toThrowError(HostError)
      await expect(h.sessions.assertUserRetryableBotWork(workId)).resolves.toBeUndefined()

      // 3. Re-arm BotRequest and retry the failed turn in place.
      const rearm = await botManager.rearmForRework(null, workId)
      expect(rearm).not.toBeNull()
      const rearmedReq = (await botManager.workOf(bot.id)).find((r) => r.id === request.id)!
      expect(rearmedReq.status).toBe('running')
      expect(rearmedReq.endedAt).toBeNull()
      expect(rearmedReq.error).toBeNull()

      const started = await h.sessions.retryBotWork(workId)
      expect(started).toBe(true)
      await vi.waitFor(() => expect(h.promptCallCount()).toBe(2))
      await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))

      // 4. Retried turn succeeds -> BotRequest transitions cleanly to delivered, and retry is now rejected again.
      h.finishPrompt()
      await vi.waitFor(() => expect(h.sessions.summary(workId).status).toBe('ready'))
      await botManager.onLocalSessionUpdate({
        sessionId: workId,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: Date.now(),
        lastTurnReason: 'end_turn',
      })
      const deliveredReq = (await botManager.workOf(bot.id)).find((r) => r.id === request.id)!
      expect(deliveredReq.status).toBe('delivered')
      expect(deliveredReq.error).toBeNull()
      await expect(h.sessions.assertUserRetryableBotWork(workId)).rejects.toMatchObject({
        code: 'restricted',
      })
    } finally {
      await botManager.dispose()
    }
  })

  it('keeps reworked and stop-resumed bot_work running across addPrompt and setBotWorkVisibility summaries (#5710, #5801)', async () => {
    const botManagerRef: { current: BotManager | null } = { current: null }
    const mainMessages: Array<{ sessionId: string; text: string; kettu?: boolean }> = []
    let latestReply: string | null = 'Turn 1 reply'

    const h = createSessionHarness({
      cancelStopReason: 'cancelled',
      onSummary: (summary) => {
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
      onBotWorkVisibilityChanged: (workSessionId, visibility) => {
        botManagerRef.current?.onWorkVisibilityChanged(workSessionId, visibility)
      },
    })
    await h.sessions.load()

    const botManager = new QuietBotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      settings: makeSettings,
      projects: () => [{ path: projectDir, name: 'project-app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: {
        createMainSession: (params) => h.sessions.createBotMainSession(params),
        createWorkSession: (params) => h.sessions.createBotWorkSession(params),
        sendMessage: async (sid, content, opts) => {
          const text = content
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
          mainMessages.push({ sessionId: sid, text, kettu: opts?.kettu })
        },
        readLatestReply: async () => latestReply,
        archiveSession: async (sid) => {
          await h.sessions.archive(sid, true)
        },
        deleteSession: async (sid) => {
          await h.sessions.delete(sid)
        },
        botRefOf: (sid) => h.sessions.botRefOf(sid),
        workState: (sid) => {
          if (!h.sessions.has(sid)) return null
          const summary = h.sessions.summary(sid)
          return {
            status: summary.status,
            permissionCount: summary.permissionCount,
            error: summary.lastTurn?.error ?? null,
            lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
            lastTurnReason: summary.lastTurn?.reason ?? null,
            workPending: summary.workPending === true,
            ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
            ...(summary.interrupted ? { interrupted: summary.interrupted } : {}),
          }
        },
        countBotWorkSessions: () => 0,
        isSessionRunning: (sid) => h.sessions.summary(sid).status === 'running',
        refreshRelease: (sid) => h.sessions.refreshSessionRelease(sid),
        upsertReceiptJob: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
      },
      emit: () => {},
      log: () => {},
      reportDebounceMs: 10,
    })
    botManagerRef.current = botManager

    try {
      await botManager.load()
      const bot = await botManager.create({
        name: 'Dev',
        handle: 'dev-rework',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: projectDir, level: 'commands' }],
      })
      const { sessionId: mainId } = await botManager.sendMain({
        botId: bot.id,
        text: 'Kick off task',
      })

      const request = await botManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: projectDir,
        title: 'Build feature',
        prompt: 'Turn 1',
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
      const workId = request.sessionId!
      await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))

      // 1. Finish Turn 1 -> request transitions to delivered and sends 1 completion report.
      h.finishPrompt()
      await vi.waitFor(() =>
        expect(
          mainMessages.filter((m) => m.kettu && m.text.includes('[Bot work report')),
        ).toHaveLength(1),
      )
      expect((await botManager.workOf(bot.id)).find((r) => r.id === request.id)?.status).toBe(
        'delivered',
      )

      // 2. Follow-up rework: addPrompt fires a pre-openTurn ready summary synchronously before
      // openTurn marks the session running, and setBotWorkVisibility toggles visibility mid-turn.
      latestReply = null
      const rearm1 = await botManager.rearmForRework(null, workId)
      expect(rearm1).not.toBeNull()
      await h.sessions.sendFromTool(workId, 'Turn 2 follow-up', undefined, false)
      await vi.waitFor(() => expect(h.promptCallCount()).toBe(2))
      await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))

      h.sessions.setBotWorkVisibility(workId, 'project')
      await new Promise((resolve) => setTimeout(resolve, 35))

      const runningTurn2 = (await botManager.workOf(bot.id)).find((r) => r.id === request.id)!
      expect(runningTurn2.status).toBe('running')
      expect(runningTurn2.visibility).toBe('project')
      expect(
        mainMessages.filter((m) => m.kettu && m.text.includes('[Bot work report')),
      ).toHaveLength(1)

      // 3. Stop Turn 2 -> request becomes cancelled; resuming via sendFromTool keeps it running
      // and delivers the final report once Turn 3 completes.
      const stopId = botManager.beginSessionStop({
        callerSessionId: mainId,
        targetHostId: null,
        sessionId: workId,
        cascade: true,
      })
      await h.sessions.stopFromTool(workId, true)
      await botManager.finishSessionStop({
        stopId,
        callerSessionId: mainId,
        targetHostId: null,
        sessionIds: [workId],
        cascade: true,
      })
      expect((await botManager.workOf(bot.id)).find((r) => r.id === request.id)?.status).toBe(
        'cancelled',
      )

      const rearm2 = await botManager.rearmForRework(null, workId)
      expect(rearm2).not.toBeNull()
      await h.sessions.sendFromTool(workId, 'Turn 3 after stop', undefined, false)
      await vi.waitFor(() => expect(h.promptCallCount()).toBe(3))
      await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))
      await new Promise((resolve) => setTimeout(resolve, 35))

      const runningTurn3 = (await botManager.workOf(bot.id)).find((r) => r.id === request.id)!
      expect(runningTurn3.status).toBe('running')
      expect(
        mainMessages.filter((m) => m.kettu && m.text.includes('[Bot work report')),
      ).toHaveLength(1)

      latestReply = 'Turn 3 completed cleanly'
      h.finishPrompt()
      await vi.waitFor(() =>
        expect(
          mainMessages.filter((m) => m.kettu && m.text.includes('[Bot work report')),
        ).toHaveLength(2),
      )
      const finished = (await botManager.workOf(bot.id)).find((r) => r.id === request.id)!
      expect(finished.status).toBe('delivered')
      expect(finished.summary).toBe('Turn 3 completed cleanly')
    } finally {
      await botManager.dispose()
    }
  })

  it('settles bot_work to failed on turn_failed when pendingInterSession has a queued follow-up and allows retry/clear (#6528)', async () => {
    const botManagerRef: { current: BotManager | null } = { current: null }
    let latestReply: string | null = 'Recovered after retry'

    const h = createSessionHarness({
      onSummary: (summary) => {
        void botManagerRef.current?.onLocalSessionUpdate({
          sessionId: summary.id,
          status: summary.status,
          permissionCount: summary.permissionCount,
          error: lastTurnError(summary.lastTurn) ?? summary.error ?? null,
          branch: summary.branch,
          archivedAt: summary.archivedAt,
          origin: summary.origin,
          workPending: summary.workPending === true,
          lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
          lastTurnReason: summary.lastTurn?.reason ?? null,
          interrupted: summary.interrupted ?? null,
        })
      },
    })
    await h.sessions.load()

    const botManager = new QuietBotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      settings: makeSettings,
      projects: () => [{ path: projectDir, name: 'project-app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: {
        createMainSession: (params) => h.sessions.createBotMainSession(params),
        createWorkSession: (params) => h.sessions.createBotWorkSession(params),
        sendMessage: async () => {},
        readLatestReply: async () => latestReply,
        archiveSession: async (sid) => {
          await h.sessions.archive(sid, true)
        },
        deleteSession: async (sid) => {
          await h.sessions.delete(sid)
        },
        botRefOf: (sid) => h.sessions.botRefOf(sid),
        workState: (sid) => {
          if (!h.sessions.has(sid)) return null
          const summary = h.sessions.summary(sid)
          return {
            status: summary.status,
            permissionCount: summary.permissionCount,
            error: lastTurnError(summary.lastTurn) ?? summary.error ?? null,
            lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
            lastTurnReason: summary.lastTurn?.reason ?? null,
            workPending: summary.workPending === true,
            ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
            ...(summary.interrupted ? { interrupted: summary.interrupted } : {}),
          }
        },
        countBotWorkSessions: () => 0,
        isSessionRunning: (sid) => h.sessions.summary(sid).status === 'running',
        refreshRelease: (sid) => h.sessions.refreshSessionRelease(sid),
        upsertReceiptJob: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
      },
      emit: () => {},
      log: () => {},
      reportDebounceMs: 10,
    })
    botManagerRef.current = botManager

    try {
      await botManager.load()
      const bot = await botManager.create({
        name: 'Queue Fail Bot',
        handle: 'queue-fail-bot',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: projectDir, level: 'commands' }],
      })
      await botManager.sendMain({ botId: bot.id, text: 'Start job' })

      const request = await botManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: projectDir,
        title: 'Build with follow-up',
        prompt: 'Run initial build',
        source: { kind: 'main' },
      })
      const workId = request.sessionId!
      await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))

      // Queue a follow-up into pendingInterSession while Turn 1 is still running.
      const queued = await h.sessions.sendFromTool(
        workId,
        'Also run integration checks',
        { sessionId: 'bot-main', title: 'Main' },
        false,
      )
      expect(queued).toEqual({ delivered: 'queued' })
      expect(h.sessions.pendingInterSessionOf(workId)).toHaveLength(1)

      // Fail Turn 1 with a turn_failed upstream error.
      h.failPrompt(new Error('Upstream stream interrupted'))
      await vi.waitFor(() => expect(h.sessions.summary(workId).status).toBe('ready'))

      // Session must NOT report workPending=true on a paused failure, while preserving the queued follow-up.
      const failedSummary = h.sessions.summary(workId)
      expect(failedSummary.lastTurn?.reason).toBe('failed')
      expect(failedSummary.workPending).toBeUndefined()
      expect(h.sessions.pendingInterSessionOf(workId)).toHaveLength(1)
      expect(h.promptCallCount()).toBe(1)

      // Bot request ledger must transition cleanly to failed instead of staying stuck in running.
      await vi.waitFor(async () => {
        const req = (await botManager.workOf(bot.id)).find((r) => r.id === request.id)!
        expect(req.status).toBe('failed')
        expect(req.error).toContain('Upstream stream interrupted')
        expect(req.endedAt).not.toBeNull()
      })

      // In-place retry restarts Turn 1, then drains the preserved follow-up after normal end_turn without premature settlement.
      const rearm = await botManager.rearmForRework(null, workId)
      expect(rearm).not.toBeNull()
      const started = await h.sessions.retryBotWork(workId)
      expect(started).toBe(true)
      await vi.waitFor(() => expect(h.promptCallCount()).toBe(2))
      await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))

      // Finish retried Turn 1 -> queued follow-up drains automatically as Turn 2 while request stays running.
      h.finishPrompt()
      await vi.waitFor(() => expect(h.promptCallCount()).toBe(3))
      await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))
      expect(h.sessions.pendingInterSessionOf(workId)).toHaveLength(0)
      expect((await botManager.workOf(bot.id)).find((r) => r.id === request.id)?.status).toBe(
        'running',
      )

      // Finish drained follow-up Turn 2 -> Bot request settles to delivered.
      latestReply = 'Build and integration checks passed'
      h.finishPrompt()
      await vi.waitFor(async () => {
        const req = (await botManager.workOf(bot.id)).find((r) => r.id === request.id)!
        expect(req.status).toBe('delivered')
        expect(req.summary).toBe('Build and integration checks passed')
      })

      // Also verify queued follow-ups on a failed turn can be explicitly cleared.
      const request2 = await botManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: projectDir,
        title: 'Clearable failed job',
        prompt: 'Run failing step',
        source: { kind: 'main' },
      })
      const workId2 = request2.sessionId!
      await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))
      await h.sessions.sendFromTool(workId2, 'Pending note', undefined, false)
      expect(h.sessions.pendingInterSessionOf(workId2)).toHaveLength(1)
      h.failPrompt(new Error('Stream dropped'))
      await vi.waitFor(() => expect(h.sessions.summary(workId2).status).toBe('ready'))
      await vi.waitFor(async () => {
        expect((await botManager.workOf(bot.id)).find((r) => r.id === request2.id)?.status).toBe(
          'failed',
        )
      })
      const stopped = await h.sessions.stopFromTool(workId2, false)
      expect(stopped.clearedQueue).toBe(1)
      expect(h.sessions.pendingInterSessionOf(workId2)).toHaveLength(0)
    } finally {
      await botManager.dispose()
    }
  })

  it('records device on settleBotWorkRequestEntry so late main-chat responses fail with ALREADY_ANSWERED and clears badge (#4603)', async () => {
    const h = createSessionHarness()
    await h.sessions.load()
    const bot = makeBot()
    const { sessionId: mainId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
    })
    const { sessionId: workId } = await h.sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Run deploy script',
      title: 'Deploy script',
      level: 'commands',
      bot: {
        botId: bot.id,
        role: 'work',
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'routine',
      },
    })

    const requestId = 'req-inline-sync-1'
    await h.sessions.addBotWorkRequestEntry(mainId, {
      kind: 'bot_work_request',
      workSessionId: workId,
      workSessionTitle: 'Deploy script',
      workAgentId: 'claude-code',
      workHostId: null,
      workHostName: null,
      toolTitle: 'Run deploy.sh',
      toolKind: 'execute',
      locations: [],
      rawInput: './deploy.sh',
      permission: { requestId, options: ALLOW_AND_DENY, risky: true },
      permissionResult: null,
    })
    expect(h.sessions.summary(mainId).permissionCount).toBe(1)
    expect(h.badgeCounts.at(-1)).toBe(1)

    // 模拟在 bot_work 或其他设备就地审批后，反向结算主对话卡片并同步清空未审批角标。
    const phone = { id: 'dev-phone', name: 'iPhone' }
    expect(
      h.sessions.settleBotWorkRequestEntry(mainId, requestId, {
        optionId: 'allow-once',
        kind: 'allow_once',
        device: phone,
      }),
    ).toBe(true)
    expect(h.sessions.summary(mainId).permissionCount).toBe(0)
    expect(h.badgeCounts.at(-1)).toBe(0)

    // 主对话/总览 Inbox 随后收到晚到的重复响应时，必须精准返回 ALREADY_ANSWERED 及抢先设备信息。
    expect(() => h.sessions.respond(mainId, requestId, { optionId: 'allow-once' })).toThrowError(
      expect.objectContaining({
        code: 'not_found',
        data: { reason: ALREADY_ANSWERED, device: phone },
      }),
    )

    // 非用户审批结果（cancelled/withdrawn）不写入 answered，避免误报「已在其他设备处理」。
    const withdrawnReq = 'req-withdrawn-1'
    await h.sessions.addBotWorkRequestEntry(mainId, {
      kind: 'bot_work_request',
      workSessionId: workId,
      workSessionTitle: 'Deploy script',
      workAgentId: 'claude-code',
      workHostId: null,
      workHostName: null,
      toolTitle: 'Run cleanup',
      toolKind: 'execute',
      locations: [],
      permission: { requestId: withdrawnReq, options: ALLOW_AND_DENY, risky: true },
      permissionResult: null,
    })
    expect(h.sessions.settleBotWorkRequestEntry(mainId, withdrawnReq, 'withdrawn')).toBe(true)
    try {
      await h.sessions.respond(mainId, withdrawnReq, { optionId: 'allow-once' })
      expect.unreachable('withdrawn request should throw not_found')
    } catch (error) {
      expect(error).toBeInstanceOf(HostError)
      expect((error as HostError).code).toBe('not_found')
      expect((error as HostError).data).toBeUndefined()
    }
  })

  it('enforces assertUserDeletable boundaries for bot_work: blocks running/unarchived, allows finished+archived (#4936)', async () => {
    const h = createSessionHarness()
    await h.sessions.load()
    const bot = makeBot()
    const { sessionId: workId } = await h.sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Audit repository',
      title: 'Audit repository',
      level: 'read',
      bot: {
        botId: bot.id,
        role: 'work',
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'main',
      },
    })

    // 1. Running bot_work session is blocked by assertUserDeletable.
    await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))
    expect(() => h.sessions.assertUserDeletable(workId)).toThrowError(HostError)

    // 2. Finished but unarchived bot_work session stays read-only and blocked.
    h.finishPrompt()
    await vi.waitFor(() => expect(h.sessions.summary(workId).status).toBe('ready'))
    expect(() => h.sessions.assertUserDeletable(workId)).toThrowError(HostError)

    // 3. Archived bot_work session still linked to an unfinished BotRequest stays blocked.
    await h.sessions.archive(workId, true)
    h.setUnfinishedWorkSession(true)
    expect(() => h.sessions.assertUserDeletable(workId)).toThrowError(HostError)

    // 4. Finished + archived bot_work session is deletable while remaining non-writable for other mutations.
    h.setUnfinishedWorkSession(false)
    expect(() => h.sessions.assertUserWritable(workId)).toThrowError(HostError)
    expect(() => h.sessions.assertUserDeletable(workId)).not.toThrow()

    await h.sessions.delete(workId)
    expect(h.sessions.has(workId)).toBe(false)
  })

  it('notifies botWorkPermissionRequested before awaiting_permission summary and prevents dual-entry race with BotManager (#7412)', async () => {
    const botManagerRef: { current: BotManager | null } = { current: null }
    const order: string[] = []
    const mainMessages: Array<{ sessionId: string; text: string }> = []
    const logs: Array<{ level: string; message: string }> = []

    const h = createSessionHarness({
      onSummary: (summary) => {
        if (summary.origin === 'bot_work' && summary.status === 'awaiting_permission') {
          order.push('summary:awaiting_permission')
        }
        void botManagerRef.current?.onLocalSessionUpdate({
          sessionId: summary.id,
          status: summary.status,
          permissionCount: summary.permissionCount,
          ...(summary.directPermissionCount !== undefined
            ? { directPermissionCount: summary.directPermissionCount }
            : {}),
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
      onWorkPermissionRequested: (snapshot) => {
        order.push(`requested:${snapshot.requestId}`)
        void botManagerRef.current?.onWorkPermissionRequested(snapshot)
      },
      onWorkPermissionSettled: (workSessionId, requestId, result) => {
        void botManagerRef.current?.onWorkPermissionSettled(workSessionId, requestId, result)
      },
    })
    await h.sessions.load()

    const respondSpy = vi.fn(
      (
        sid: string,
        rid: string,
        answer: BotWorkPermissionAnswer,
        device?: { id: string; name: string },
      ) => h.sessions.respondFromBot(sid, rid, answer, device),
    )

    const botManager = new QuietBotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      settings: makeSettings,
      projects: () => [{ path: projectDir, name: 'project-app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: {
        createMainSession: (params) => h.sessions.createBotMainSession(params),
        createWorkSession: (params) => h.sessions.createBotWorkSession(params),
        sendMessage: async (sid, content) => {
          const text = content
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
          mainMessages.push({ sessionId: sid, text })
        },
        readLatestReply: async () => 'Done',
        archiveSession: async (sid) => {
          await h.sessions.archive(sid, true)
        },
        deleteSession: async (sid) => {
          await h.sessions.delete(sid)
        },
        botRefOf: (sid) => h.sessions.botRefOf(sid),
        starterRank: () => 4,
        pendingWorkPermissions: (sid) => h.sessions.pendingWorkPermissions(sid),
        respondWorkPermission: respondSpy,
        workState: (sid) => {
          if (!h.sessions.has(sid)) return null
          const summary = h.sessions.summary(sid)
          return {
            status: summary.status,
            permissionCount: summary.permissionCount,
            error: summary.lastTurn?.error ?? null,
            lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
            lastTurnReason: summary.lastTurn?.reason ?? null,
            workPending: summary.workPending === true,
            ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
            ...(summary.interrupted ? { interrupted: summary.interrupted } : {}),
          }
        },
        countBotWorkSessions: () => 0,
        isSessionRunning: (sid) => h.sessions.summary(sid).status === 'running',
        refreshRelease: (sid) => h.sessions.refreshSessionRelease(sid),
        upsertReceiptJob: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
      },
      emit: () => {},
      log: (level, message) => {
        logs.push({ level, message })
      },
      reportDebounceMs: 10,
    })
    botManagerRef.current = botManager

    try {
      await botManager.load()
      const bot = await botManager.create({
        name: 'Reviewer',
        handle: 'reviewer-7412',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: projectDir, level: 'commands' }],
      })
      const { sessionId: mainId } = await botManager.sendMain({ botId: bot.id, text: 'Start' })
      // Dispatch an explicit read-only work session from a Full access owner chat.
      const roWork = await botManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: projectDir,
        title: 'Read-only blind audit',
        prompt: 'Inspect code strictly read-only',
        mode: 'read-only',
        source: { kind: 'main', sessionId: mainId },
      })
      const roWorkId = roWork.sessionId!
      expect(roWork.level).toBe('read')
      const roTarget = h.targets.get(h.sessions.summary(roWorkId).acpSessionId!)!

      // Out-of-bounds execute permission on a read-only work session must NOT be auto-approved
      // by ownerChatFullAccess, must notify botWorkPermissionRequested before summary, and must
      // wake the Bot main chat exactly once with zero ALREADY_ANSWERED warnings.
      const execTool: ToolEntry = {
        kind: 'tool',
        id: 'tool-exec-7412',
        title: 'Run python3 -c "print(1)"',
        toolKind: 'execute',
        status: 'pending',
        content: [],
        locations: [],
        rawInput: 'python3 -c "print(1)"',
        permission: null,
        permissionResult: null,
      }
      const execPermPromise = roTarget.requestPermission(
        {
          toolCallId: 'call-exec-7412',
          toolEntryId: execTool.id,
          options: ALLOW_AND_DENY,
          output: { patches: [{ op: 'entry.add', entry: execTool }], effects: [] },
        },
        new AbortController().signal,
      )
      await vi.waitFor(() =>
        expect(
          mainMessages.filter(
            (m) => m.sessionId === mainId && m.text.includes('Work session request'),
          ),
        ).toHaveLength(1),
      )
      const requestedIdx = order.findIndex((item) => item.startsWith('requested:'))
      const summaryIdx = order.indexOf('summary:awaiting_permission')
      expect(requestedIdx).toBeGreaterThanOrEqual(0)
      expect(summaryIdx).toBeGreaterThan(requestedIdx)
      expect(respondSpy).not.toHaveBeenCalled()
      expect(logs.filter((l) => l.level === 'warn')).toHaveLength(0)

      // Bot rejecting with an extra note on an option without `note: true` must succeed cleanly.
      const reqId = h.requestedWorkPerms[0]!.requestId
      await expect(
        botManager.answerWorkRequestFromBot({
          botId: bot.id,
          workSessionId: roWorkId,
          requestId: reqId,
          answer: { optionId: 'allow-once' },
        }),
      ).rejects.toMatchObject({ code: 'restricted' })
      await botManager.answerWorkRequestFromBot({
        botId: bot.id,
        workSessionId: roWorkId,
        requestId: reqId,
        answer: { optionId: 'reject-once', note: 'Use read-only tools instead' },
      })
      await expect(execPermPromise).resolves.toEqual({ optionId: 'reject-once' })
      expect(respondSpy).toHaveBeenCalledTimes(1)
      expect(logs.filter((l) => l.level === 'warn')).toHaveLength(0)

      // End-to-end dual-entry auto-approval test: a Full access work session with live
      // botWorkPermissionRequested + onLocalSessionUpdate -> pendingWorkPermissions wired settles
      // a plain tool permission once with zero ALREADY_ANSWERED errors and zero phantom wakeups.
      const fullWork = await botManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: projectDir,
        title: 'Full access verification',
        prompt: 'Run checks',
        source: { kind: 'main', sessionId: mainId },
      })
      const fullWorkId = fullWork.sessionId!
      const fullTarget = h.targets.get(h.sessions.summary(fullWorkId).acpSessionId!)!
      // Bypass SessionManager's own Full access fast-path by resetting permissionPolicy to auto
      // while BotRequest.level remains 'full', simulating remote/unranked auto-approval in BotManager.
      const liveFull = (
        h.sessions as unknown as {
          live: Map<string, { record: { permissionPolicy?: { source: string; level: string } } }>
        }
      ).live.get(fullWorkId)!
      liveFull.record.permissionPolicy = { source: 'explicit', level: 'auto' }
      const fullConfigOpt = h.sessions.summary(fullWorkId)
      expect(fullConfigOpt.origin).toBe('bot_work')
      await h.sessions.setConfigOption(fullWorkId, 'mode', 'auto')

      const mainMsgsBeforeFull = mainMessages.length
      const autoTool: ToolEntry = {
        kind: 'tool',
        id: 'tool-auto-7412',
        title: 'Run rm -rf dist',
        toolKind: 'execute',
        status: 'pending',
        content: [],
        locations: [],
        rawInput: 'rm -rf dist',
        permission: null,
        permissionResult: null,
      }
      const autoPermPromise = fullTarget.requestPermission(
        {
          toolCallId: 'call-auto-7412',
          toolEntryId: autoTool.id,
          options: ALLOW_AND_DENY,
          risk: 'risky',
          output: { patches: [{ op: 'entry.add', entry: autoTool }], effects: [] },
        },
        new AbortController().signal,
      )
      await expect(autoPermPromise).resolves.toEqual({ optionId: 'allow-once' })
      // Drain microtasks so both botWorkPermissionRequested and onLocalSessionUpdate settle.
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(respondSpy).toHaveBeenCalledTimes(2)
      expect(mainMessages).toHaveLength(mainMsgsBeforeFull)
      expect(logs.filter((l) => l.level === 'warn')).toHaveLength(0)
      expect((await botManager.workOf(bot.id)).find((r) => r.id === fullWork.id)?.status).toBe(
        'running',
      )
    } finally {
      await botManager.dispose()
    }
  })

  it('auto-archives finished real bot_work sessions in SessionManager when autoArchiveFinishedBotWork is enabled (#7038)', async () => {
    const tmp = await tempFolder('kettu-bot-work-7038-')
    const proj = path.join(tmp, 'repo')
    await mkdir(proj, { recursive: true })
    const sentToMain: string[] = []
    let botManagerRef: BotManager | null = null

    const h = createSessionHarness({
      onSummary: (summary) => {
        void botManagerRef?.onLocalSessionUpdate({
          sessionId: summary.id,
          status: summary.status,
          permissionCount: summary.permissionCount,
          ...(summary.directPermissionCount !== undefined
            ? { directPermissionCount: summary.directPermissionCount }
            : {}),
          error: summary.error ?? null,
          branch: summary.branch,
          archivedAt: summary.archivedAt,
          origin: summary.origin,
          workPending: summary.workPending === true,
          lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
          lastTurnReason: summary.lastTurn?.reason ?? null,
          interrupted: summary.interrupted ?? null,
        })
      },
    })
    await h.sessions.load()

    const botManager = new QuietBotManager({
      userDataPath: tmp,
      platform: 'darwin',
      homeDir: tmp,
      hostName: () => 'Test Mac',
      settings: () => ({ ...makeSettings(), autoArchiveFinishedBotWork: true }),
      projects: () => [{ path: proj, name: 'repo', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: {
        createMainSession: (params) => h.sessions.createBotMainSession(params),
        createWorkSession: (params) => h.sessions.createBotWorkSession(params),
        sendMessage: async (sid, content) => {
          const text = content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
          sentToMain.push(`${sid}:${text}`)
        },
        readLatestReply: (sid) => h.sessions.lastReply(sid),
        archiveSession: (sid) => h.sessions.archive(sid, true),
        deleteSession: (sid) => h.sessions.delete(sid),
        botRefOf: (sid) => h.sessions.botRefOf(sid),
        countBotWorkSessions: () => 0,
        isSessionRunning: (sid) => h.sessions.isSessionWorking(sid),
        isSessionWaiting: (sid) => h.sessions.isSessionWaiting(sid),
        isWorkSessionActive: (sid) => h.sessions.isWorkSessionActive(sid),
        hasRunningWork: (sid) => h.sessions.runningWork([sid]).length > 0,
        sessionHoldReason: (sid) => h.sessions.sessionHoldReason(sid),
        workState: (sid) => {
          if (!h.sessions.has(sid)) return null
          const summary = h.sessions.summary(sid)
          return {
            status: summary.status,
            permissionCount: summary.permissionCount,
            error: summary.error ?? null,
            lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
            lastTurnReason: summary.lastTurn?.reason ?? null,
            workPending: summary.workPending === true,
            ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
            ...(summary.pinnedAt !== null ? { pinnedAt: summary.pinnedAt } : {}),
            ...(summary.interrupted ? { interrupted: summary.interrupted } : {}),
          }
        },
        worktreeState: (sid) => h.sessions.worktreeState(sid),
        refreshRelease: (sid) => h.sessions.refreshSessionRelease(sid),
        upsertReceiptJob: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
      },
      emit: () => {},
      log: () => {},
      reportDebounceMs: 10,
    })
    botManagerRef = botManager

    try {
      await botManager.load()
      const bot = await botManager.create({
        name: 'Inspector',
        handle: 'inspector-7038',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: proj, level: 'read' }],
      })
      const mainSessionId = await botManager.ensureMainSession(bot.id)

      const request = await botManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: proj,
        title: 'Inspect workspace',
        prompt: 'Check files',
        source: { kind: 'main', sessionId: mainSessionId },
      })
      const workId = request.sessionId!
      await vi.waitFor(() => expect(h.hasPendingPrompt()).toBe(true))

      h.finishPrompt()

      // Completion report reaches the Bot main chat, and SessionManager archives the finished bot_work session.
      await vi.waitFor(() => {
        expect(
          sentToMain.some(
            (msg) => msg.startsWith(`${mainSessionId}:`) && msg.includes('Inspect workspace'),
          ),
        ).toBe(true)
        expect(h.sessions.summary(workId).archivedAt).not.toBeNull()
      })
      const ledger = await botManager.workOf(bot.id)
      expect(ledger.find((r) => r.id === request.id)?.archivedAt).not.toBeNull()

      // Manual unarchive restores the session without immediately re-archiving it.
      await h.sessions.unarchive(workId)
      expect(h.sessions.summary(workId).archivedAt).toBeNull()
    } finally {
      botManagerRef = null
      await botManager.dispose()
      h.sessions.shutdown()
      await h.sessions.flush()
    }
  })

  it('#7709: aligns read_bot_work and get_session for read-only Bot work on Claude Code, persists across reload, and clears on user takeover', async () => {
    const h = createSessionHarness()
    await h.sessions.load()

    const botManager = new QuietBotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      settings: makeSettings,
      projects: () => [{ path: projectDir, name: 'project-app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: {
        createMainSession: (params) => h.sessions.createBotMainSession(params),
        createWorkSession: (params) => h.sessions.createBotWorkSession(params),
        sendMessage: async (sid, content) => {
          await h.sessions.queue(sid, content)
        },
        readLatestReply: async () => 'Checked workspace files.',
        archiveSession: async (sid) => {
          await h.sessions.archive(sid, true)
        },
        deleteSession: async (sid) => {
          await h.sessions.delete(sid)
        },
        botRefOf: (sid) => h.sessions.botRefOf(sid),
        countBotWorkSessions: () => 0,
        isSessionRunning: (sid) => h.sessions.summary(sid).status === 'running',
        refreshRelease: (sid) => h.sessions.refreshSessionRelease(sid),
        upsertReceiptJob: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
      },
      emit: () => {},
      log: () => {},
      reportDebounceMs: 10,
    })

    try {
      await botManager.load()
      const bot = await botManager.create({
        name: 'Auditor',
        handle: 'auditor-7709',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: projectDir, level: 'commands' }],
      })
      const mainSessionId = await botManager.ensureMainSession(bot.id)

      // 1. Dispatch a read-only Bot work session on Claude Code (native mode falls back to default/Ask).
      const dispatched = await botManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: projectDir,
        prompt: 'Audit repository without editing files',
        title: 'Read-only audit',
        mode: 'read-only',
        source: { kind: 'main' },
      })
      const workSessionId = dispatched.sessionId!
      const requestId = dispatched.id
      expect(workSessionId).toBeTruthy()

      // Raw harness mode is Claude Code's 'default' (Ask before edits), while toolPermission captures the read ceiling.
      expect(await h.sessions.toolMode(workSessionId)).toEqual({
        id: 'default',
        name: 'Ask before edits',
      })
      expect(h.sessions.toolPermission(workSessionId)).toEqual({
        level: 'read',
        scopeLevel: 'read',
        requestedMode: 'read-only',
      })
      expect(botManager.workPermissionForSession(null, workSessionId)).toEqual({
        level: 'read',
        scopeLevel: 'read',
        requestedMode: 'read-only',
      })
      expect((await h.sessions.toolInspectSession(workSessionId))?.permission).toEqual({
        level: 'read',
        scopeLevel: 'read',
        requestedMode: 'read-only',
      })

      // 2. read_bot_work(requestId) and get_session(workSessionId) report consistent read-only permission.
      const botTools = new BotTools({
        list: () => botManager.list(),
        get: (id: string) => botManager.get(id),
        workOf: (id: string) => botManager.workOf(id),
        readWorkReply: async () => 'Checked workspace files.',
        requestAccess: async () => {
          throw new Error('unused')
        },
        handoff: async () => {
          throw new Error('unused')
        },
        countSessions: () => 0,
        allowAgentHandoff: () => true,
        botIdOfSession: (sid: string) => (sid === mainSessionId ? bot.id : null),
        sessionAgent: () => 'claude-code',
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        ask: () => null,
        settle: () => {},
      } as unknown as BotToolsDeps)

      const sessionTools = new SessionTools({
        info: (id: string) => h.sessions.sessionInfo(id),
        name: () => 'Auditor',
        lastReply: (id: string) => h.sessions.lastReply(id),
        mode: (id: string) => h.sessions.toolMode(id),
        permission: (id: string) => h.sessions.toolPermission(id),
        botWorkPermission: (sessionId: string, hostId?: string | null) =>
          botManager.workPermissionForSession(hostId ?? null, sessionId),
        choices: (id: string) => h.sessions.toolChoices(id),
      } as unknown as SessionToolsDeps)

      const readWorkRes = await botTools.call(
        { sessionId: mainSessionId, project: workspaceDir },
        READ_BOT_WORK,
        { botId: bot.id, requestId },
      )
      expect(readWorkRes.isError).toBeUndefined()
      const readWorkText = readWorkRes.content
        .map((c) => (c.type === 'text' ? c.text : ''))
        .join('\n')
      expect(readWorkText).toContain('level=read')
      expect(readWorkText).toContain('scope=read')
      expect(readWorkText).toContain('requestedMode=read-only')

      const getSessionRes = await sessionTools.call(
        { sessionId: mainSessionId, project: workspaceDir },
        'get_session',
        { id: workSessionId },
      )
      expect(getSessionRes.isError).toBeUndefined()
      expect(getSessionRes.structuredContent).toMatchObject({
        id: workSessionId,
        mode: { id: 'read-only', name: 'Read-only' },
        native_mode: { id: 'default', name: 'Ask before edits' },
        permission: {
          level: 'read',
          scope_level: 'read',
          effective_mode: 'read-only',
          requested_mode: 'read-only',
          enforced_by: 'kettu_ceiling',
        },
      })
      const getSessionText = getSessionRes.content
        .map((c) => (c.type === 'text' ? c.text : ''))
        .join('\n')
      expect(getSessionText).toContain('Read-only (read-only')
      expect(getSessionText).toContain(
        'Kettu Bot ceiling: level=read, scope=read, requested=read-only',
      )
      expect(getSessionText).toContain('native agent mode: Ask before edits / default')

      // 3. Reloading SessionManager from disk preserves botWorkPermission and restores read-only routineScope.
      h.finishPrompt()
      await vi.waitFor(() => {
        expect(h.sessions.summary(workSessionId).status).toBe('ready')
      })
      await h.sessions.flush()

      const reloaded = createSessionHarness()
      await reloaded.sessions.load()
      expect(reloaded.sessions.toolPermission(workSessionId)).toEqual({
        level: 'read',
        scopeLevel: 'read',
        requestedMode: 'read-only',
      })
      // Re-opening/reviving the read-only session restores routineScope=read so write permission requests
      // are still routed through the Bot gate (never auto-approved).
      const opened = await reloaded.sessions.open(workSessionId)
      const acpId = opened.session.acpSessionId!
      const writeTool: ToolEntry = {
        kind: 'tool',
        id: 'tool-write-after-reload',
        title: 'Write file',
        toolKind: 'edit',
        status: 'pending',
        content: [],
        locations: [{ path: path.join(projectDir, 'README.md') }],
        rawInput: path.join(projectDir, 'README.md'),
        permission: null,
        permissionResult: null,
      }
      const writeDecision = reloaded.targets.get(acpId)!.requestPermission(
        {
          toolCallId: 'call-write-after-reload',
          toolEntryId: writeTool.id,
          options: ALLOW_AND_DENY,
          risk: 'safe',
          output: { patches: [{ op: 'entry.add', entry: writeTool }], effects: [] },
        },
        new AbortController().signal,
      )
      await vi.waitFor(() => {
        expect(reloaded.requestedWorkPerms.some((p) => p.toolEntryId === writeTool.id)).toBe(true)
      })
      const permReqId = reloaded.requestedWorkPerms.find(
        (p) => p.toolEntryId === writeTool.id,
      )!.requestId
      await reloaded.sessions.respondFromBot(workSessionId, permReqId, {
        optionId: 'reject-once',
      })
      expect(await writeDecision).toEqual({ optionId: 'reject-once' })

      // 4. On a writable project-visibility bot_work session, user manually switching native mode
      // clears botWorkPermission so get_session reports the user-chosen native mode cleanly.
      const writable = await botManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: projectDir,
        prompt: 'Make an edit in project',
        title: 'Writable work',
        mode: 'accept-edits',
        visibility: 'project',
        source: { kind: 'main' },
      })
      const writableSessionId = writable.sessionId!
      expect(writableSessionId).toBeTruthy()
      expect(h.sessions.toolPermission(writableSessionId)).toEqual({
        level: 'write',
        scopeLevel: 'edit',
        requestedMode: 'accept-edits',
      })
      h.finishPrompt()
      await vi.waitFor(() => {
        expect(h.sessions.summary(writableSessionId).status).toBe('ready')
      })
      await h.sessions.setConfigOption(writableSessionId, 'mode', 'auto')
      expect(h.sessions.toolPermission(writableSessionId)).toBeNull()
    } finally {
      await botManager.dispose()
    }
  })
})

describe('BotManager work-request routing, escalation, and copyAsMySession (#3901)', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await tempFolder('kettu-bot-mgr-3901-')
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
  })

  function createManagerHarness(bridgeOverrides: Partial<BotSessionBridge> = {}) {
    let seq = 1
    let clock = 1_765_000_000_000
    const sent: Array<{ sessionId: string; text: string; kettu?: true }> = []
    const addedCards: Array<{
      mainSessionId: string
      entryId: string
      entry: Omit<BotWorkRequestEntry, 'id' | 'after'>
    }> = []
    const settledCards: Array<{
      mainSessionId: string
      requestId: string
      result: NonNullable<ToolEntry['permissionResult']>
    }> = []
    const forwardedAnswers: Array<{
      sessionId: string
      requestId: string
      answer: BotWorkPermissionAnswer
    }> = []
    const copiedCalls: string[] = []
    const stoppedCalls: string[] = []
    const deletedWorkSessions: string[] = []
    const activeWorkSessions = new Set<string>()
    const emittedEvents: HostEvent[] = []
    const remoteCalls: Array<{ kind: string; hostId?: string; sessionId?: string }> = []
    const logs: Array<{ level: string; message: string }> = []

    const bridge: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
      createWorkSession: vi.fn(async () => ({ sessionId: `work-${seq++}`, branch: 'feat/test' })),
      sendMessage: vi.fn(async (sessionId, content, options) => {
        const text = content
          .map((c: { type: string; text?: string }) => (c.type === 'text' ? (c.text ?? '') : ''))
          .join('\n')
        sent.push({ sessionId, text, kettu: options?.kettu })
      }),
      readLatestReply: vi.fn(async () => 'Finished cleanly'),
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async (sessionId) => {
        deletedWorkSessions.push(sessionId)
      }),
      deleteBotWorkSession: vi.fn(async (sessionId) => {
        deletedWorkSessions.push(sessionId)
      }),
      isWorkSessionActive: (sessionId) => activeWorkSessions.has(sessionId),
      stopSession: vi.fn(async (sessionId) => {
        stoppedCalls.push(sessionId)
      }),
      countBotWorkSessions: () => 0,
      countBotMainSessions: () => 1,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      isSessionInFront: () => false,
      markRead: vi.fn(),
      upsertReceiptJob: vi.fn(),
      addHandoffEntry: vi.fn(() => `handoff-${seq++}`),
      updateHandoffEntry: vi.fn(),
      copyBotWorkSession: vi.fn(async (sessionId): Promise<SessionSummary> => {
        copiedCalls.push(sessionId)
        return {
          id: `copy-of-${sessionId}`,
          agentId: 'claude-code',
          projectPath: '/Users/dev/app',
          scratch: false,
          title: 'Copied work',
          status: 'closed',
          attention: 'none',
          permissionCount: 0,
          createdAt: clock,
          updatedAt: clock,
          parentId: null,
          origin: 'user',
          routine: null,
          description: null,
          missing: false,
          branch: null,
          pr: null,
          cache: null,
          model: null,
          pinnedAt: null,
          archivedAt: null,
          acpSessionId: null,
        }
      }),
      addBotWorkRequestEntry: vi.fn(async (mainSessionId, entry) => {
        const entryId = `escalated-card-${seq++}`
        addedCards.push({ mainSessionId, entryId, entry })
        return entryId
      }),
      settleBotWorkRequestEntry: vi.fn((mainSessionId, requestId, result) => {
        settledCards.push({ mainSessionId, requestId, result })
        return true
      }),
      respondWorkPermission: vi.fn(
        async (
          sessionId: string,
          requestId: string,
          answer: BotWorkPermissionAnswer,
        ): Promise<NonNullable<ToolEntry['permissionResult']>> => {
          forwardedAnswers.push({ sessionId, requestId, answer })
          if ('optionId' in answer) {
            return {
              optionId: answer.optionId,
              kind: answer.optionId.includes('reject') ? 'reject_once' : 'allow_once',
            }
          }
          return { optionId: 'answer', kind: 'allow_once' }
        },
      ),
      ...bridgeOverrides,
    }

    const manager = new QuietBotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: bridge,
      emit: (event) => {
        emittedEvents.push(event)
      },
      remote: async (call) => {
        remoteCalls.push(call as { kind: string; hostId?: string; sessionId?: string })
        if (call.kind === 'delete_session') return { ok: true, data: null }
        return { ok: false, code: 'failed', message: 'unhandled' }
      },
      now: () => ++clock,
      reportDebounceMs: 10,
      log: (level, message) => {
        logs.push({ level, message })
      },
    })
    managers.push(manager)
    return {
      manager,
      bridge,
      sent,
      addedCards,
      settledCards,
      forwardedAnswers,
      copiedCalls,
      stoppedCalls,
      deletedWorkSessions,
      activeWorkSessions,
      emittedEvents,
      remoteCalls,
      logs,
    }
  }

  it('wakes the Bot for questions, refuses self-approval on requiresUser, escalates and forwards user answers, and auto-escalates when Bot turn ends', async () => {
    const h = createManagerHarness()
    await h.manager.load()
    const bot = await h.manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' }],
    })
    const { sessionId: mainId } = await h.manager.sendMain({ botId: bot.id, text: 'Start' })
    const work = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Release prep',
      prompt: 'Prepare release',
    })
    const workSessionId = work.sessionId!

    // 1. Non-user-required question keeps request 'running', wakes Bot, and allows Bot to answer.
    const questionSnap = makePermissionSnapshot({
      workSessionId,
      botId: bot.id,
      requestId: 'req-q-1',
      toolTitle: 'Clarify version bump',
      reason: 'question',
      requiresUser: false,
      permission: {
        requestId: 'req-q-1',
        options: ALLOW_AND_DENY,
        questions: [
          {
            question: 'Minor or patch bump?',
            header: 'Version',
            options: [
              { label: 'Patch', description: 'Bug fixes' },
              { label: 'Minor', description: 'Features' },
            ],
            multiSelect: false,
            allowsText: false,
            secret: false,
          },
        ],
      },
    })
    await h.manager.onWorkPermissionRequested(questionSnap)
    expect((await h.manager.workOf(bot.id)).find((r) => r.id === work.id)?.status).toBe('running')
    expect(h.sent.some((m) => m.sessionId === mainId && m.text.includes('req-q-1'))).toBe(true)

    await h.manager.answerWorkRequestFromBot({
      botId: bot.id,
      workSessionId,
      requestId: 'req-q-1',
      answer: { answers: [{ question: 0, choices: [0] }] },
    })
    expect(h.forwardedAnswers).toEqual([
      {
        sessionId: workSessionId,
        requestId: 'req-q-1',
        answer: { answers: [{ question: 0, choices: [0] }] },
      },
    ])

    // 2. Risky permission (requiresUser: true): Bot CANNOT self-approve, CAN reject, or CAN escalate.
    const riskySnap = makePermissionSnapshot({
      workSessionId,
      botId: bot.id,
      requestId: 'req-risk-1',
      toolTitle: 'git push --force',
      reason: 'risky',
      requiresUser: true,
    })
    await h.manager.onWorkPermissionRequested(riskySnap)

    await expect(
      h.manager.answerWorkRequestFromBot({
        botId: bot.id,
        workSessionId,
        requestId: 'req-risk-1',
        answer: { optionId: 'allow-once' },
      }),
    ).rejects.toMatchObject({ code: 'restricted' })
    expect(h.forwardedAnswers).toHaveLength(1)

    // Escalate to user: adds bot_work_request card in main chat and sets waiting_user + waitingTitle.
    const escalated = await h.manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId,
      requestId: 'req-risk-1',
      title: 'Force push release branch',
      reason: 'Rewrites remote history',
    })
    expect(h.addedCards).toHaveLength(1)
    expect(escalated.entryId).toBe(h.addedCards[0]!.entryId)
    const waitingReq = (await h.manager.workOf(bot.id)).find((r) => r.id === work.id)!
    expect(waitingReq.status).toBe('waiting_user')
    expect(waitingReq.waitingTitle).toBe('Force push release branch')
    expect(waitingReq.escalatedEntryId).toBe(escalated.entryId)
    expect((await h.manager.get(bot.id)).needsYouCount).toBe(1)

    // User answers escalated card in main chat -> forwards answer, settles card, returns work to running.
    await h.manager.answerEscalatedWorkRequest(mainId, 'req-risk-1', { optionId: 'allow-once' })
    expect(h.forwardedAnswers).toHaveLength(2)
    expect(h.forwardedAnswers[1]).toEqual({
      sessionId: workSessionId,
      requestId: 'req-risk-1',
      answer: { optionId: 'allow-once' },
    })
    expect(h.settledCards).toHaveLength(1)
    const resumedReq = (await h.manager.workOf(bot.id)).find((r) => r.id === work.id)!
    expect(resumedReq.status).toBe('running')
    expect(resumedReq.waitingTitle).toBeNull()
    expect(resumedReq.escalatedEntryId).toBeNull()

    // 3. Safety net: if Bot finishes main turn without answering or escalating, Kettu auto-escalates.
    const droppedSnap = makePermissionSnapshot({
      workSessionId,
      botId: bot.id,
      requestId: 'req-drop-1',
      toolTitle: 'Delete staging bucket',
      reason: 'above_grant',
      requiresUser: true,
    })
    await h.manager.onWorkPermissionRequested(droppedSnap)
    expect((await h.manager.workOf(bot.id)).find((r) => r.id === work.id)?.status).toBe('running')
    await h.manager.onLocalSessionUpdate({
      sessionId: mainId,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(h.addedCards).toHaveLength(2))
    const autoEscalated = (await h.manager.workOf(bot.id)).find((r) => r.id === work.id)!
    expect(autoEscalated.status).toBe('waiting_user')
    expect(autoEscalated.waitingTitle).toBe('Delete staging bucket')

    // 4. Bot rejection is permitted even when requiresUser is true.
    const rejectSnap = makePermissionSnapshot({
      workSessionId,
      botId: bot.id,
      requestId: 'req-rej-1',
      toolTitle: 'Publish npm package',
      reason: 'outside_scope',
      requiresUser: true,
    })
    await h.manager.onWorkPermissionRequested(rejectSnap)
    await h.manager.answerWorkRequestFromBot({
      botId: bot.id,
      workSessionId,
      requestId: 'req-rej-1',
      answer: { optionId: 'reject-once' },
    })
    expect(h.forwardedAnswers.at(-1)).toEqual({
      sessionId: workSessionId,
      requestId: 'req-rej-1',
      answer: { optionId: 'reject-once' },
    })

    // 5. copyAsMySession stops the active request, settles pending cards, keeps original in Bot ledger, and returns user copy.
    const copyRes = await h.manager.copyAsMySession(workSessionId)
    expect(h.copiedCalls).toEqual([workSessionId])
    expect(copyRes.session.origin).toBe('user')
    expect(copyRes.hostId).toBeNull()
    const afterCopy = (await h.manager.workOf(bot.id)).find((r) => r.id === work.id)!
    expect(afterCopy.status).toBe('cancelled')
    expect(afterCopy.sessionId).toBe(workSessionId)
  })

  it('auto-escalates immediately without waking when the Bot is paused', async () => {
    const h = createManagerHarness()
    await h.manager.load()
    const bot = await h.manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' }],
    })
    await h.manager.sendMain({ botId: bot.id, text: 'Start' })
    const work = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Paused task',
      prompt: 'Work',
    })
    await h.manager.setPaused(bot.id, true)
    const sentBefore = h.sent.length

    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId: work.sessionId!,
        botId: bot.id,
        requestId: 'req-paused-1',
        toolTitle: 'Need approval while paused',
      }),
    )
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.addedCards).toHaveLength(1)
    expect((await h.manager.workOf(bot.id)).find((r) => r.id === work.id)?.status).toBe(
      'waiting_user',
    )
  })

  it('answers escalated work requests inline from bot_work, syncs bot_main and badges, and guards concurrent races (#4603)', async () => {
    const h = createManagerHarness()
    await h.manager.load()
    const bot = await h.manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' }],
    })
    const { sessionId: mainId } = await h.manager.sendMain({ botId: bot.id, text: 'Start' })
    const work = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Scheduled migration',
      prompt: 'Run migration',
    })
    const workSessionId = work.sessionId!

    // 1. 已上报给用户的请求：从 bot_work 会话内直接就地审批，双向结算 bot_main 并清零 needsYouCount。
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId,
        botId: bot.id,
        requestId: 'req-inline-1',
        toolTitle: 'Run db:migrate',
        reason: 'risky',
        requiresUser: true,
      }),
    )
    await h.manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId,
      requestId: 'req-inline-1',
    })
    expect((await h.manager.get(bot.id)).needsYouCount).toBe(1)

    const inlineRes = await h.manager.answerWorkPermissionFromUser(workSessionId, 'req-inline-1', {
      optionId: 'allow-once',
    })
    expect(inlineRes).toMatchObject({ optionId: 'allow-once', kind: 'allow_once' })
    expect(h.forwardedAnswers).toEqual([
      { sessionId: workSessionId, requestId: 'req-inline-1', answer: { optionId: 'allow-once' } },
    ])
    expect(h.settledCards).toEqual([
      {
        mainSessionId: mainId,
        requestId: 'req-inline-1',
        result: { optionId: 'allow-once', kind: 'allow_once' },
      },
    ])
    const resumed = (await h.manager.workOf(bot.id)).find((r) => r.id === work.id)!
    expect(resumed.status).toBe('running')
    expect(resumed.escalatedEntryId).toBeNull()
    expect(resumed.escalatedSessionId).toBeNull()
    expect((await h.manager.get(bot.id)).needsYouCount).toBe(0)

    // 2. 并发竞态幂等保护：bot_work 与 bot_main 同时提交时只执行一次转发，后到者立即收到 ALREADY_ANSWERED。
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId,
        botId: bot.id,
        requestId: 'req-race-1',
        toolTitle: 'Run publish',
        reason: 'risky',
        requiresUser: true,
      }),
    )
    await h.manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId,
      requestId: 'req-race-1',
    })

    let releaseForward: (() => void) | null = null
    const origRespond = h.bridge.respondWorkPermission!
    h.bridge.respondWorkPermission = vi.fn(async (sid, rid, ans, dev) => {
      await new Promise<void>((resolve) => {
        releaseForward = resolve
      })
      return origRespond(sid, rid, ans, dev)
    })

    const desktopDevice = { id: 'dev-mac', name: 'MacBook Pro' }
    const phoneDevice = { id: 'dev-ios', name: 'iPhone' }
    const first = h.manager.answerWorkPermissionFromUser(
      workSessionId,
      'req-race-1',
      { optionId: 'allow-once' },
      desktopDevice,
    )
    await expect(
      h.manager.answerEscalatedWorkRequest(
        mainId,
        'req-race-1',
        { optionId: 'reject-once' },
        phoneDevice,
      ),
    ).rejects.toMatchObject({
      code: 'not_found',
      data: { reason: ALREADY_ANSWERED, device: desktopDevice },
    })
    await vi.waitFor(() => expect(releaseForward).not.toBeNull())
    releaseForward!()
    await expect(first).resolves.toMatchObject({ optionId: 'allow-once', kind: 'allow_once' })
    expect(h.bridge.respondWorkPermission).toHaveBeenCalledTimes(1)
    h.bridge.respondWorkPermission = origRespond

    // 3. 尚未上报（Bot 正在自主处理中）时用户直接从 bot_work 响应，同样安全放行并移除追踪，防止 Bot 重复答复。
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId,
        botId: bot.id,
        requestId: 'req-handling-1',
        toolTitle: 'Clarify option',
        reason: 'question',
        requiresUser: false,
      }),
    )
    const directRes = await h.manager.answerWorkPermissionFromUser(
      workSessionId,
      'req-handling-1',
      { optionId: 'allow-once' },
    )
    expect(directRes).toMatchObject({ optionId: 'allow-once', kind: 'allow_once' })
    await expect(
      h.manager.answerWorkRequestFromBot({
        botId: bot.id,
        workSessionId,
        requestId: 'req-handling-1',
        answer: { optionId: 'reject-once' },
      }),
    ).rejects.toMatchObject({ code: 'not_found' })

    // 4. 本机未追踪的请求返回 null，交由会话层兜底处理。
    await expect(
      h.manager.answerWorkPermissionFromUser(workSessionId, 'req-unknown', {
        optionId: 'allow-once',
      }),
    ).resolves.toBeNull()
  })

  it('protects running work records and links deletion between Bot work records and sessions (#4936)', async () => {
    const h = createManagerHarness()
    await h.manager.load()
    const bot = await h.manager.create({
      name: 'Yunxiao Reviewer',
      handle: 'yunxiao',
      agentId: 'claude-code',
      grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
      roleMarkdown: '# Reviewer',
    })

    // Seed requests covering running, superseded retry chain, local ended, and remote ended work.
    const runningReq: BotRequest = {
      id: 'req-running',
      botId: bot.id,
      title: 'Running review',
      prompt: 'Review PR #10',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'MacBook Pro',
      targetPlatform: 'darwin',
      projectPath: '/Users/dev/app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'commands', web: true },
      worktree: false,
      branch: null,
      sessionId: 'work-running',
      status: 'running',
      summary: null,
      error: null,
      dedupKey: null,
      createdAt: 1_765_000_000_000,
      updatedAt: 1_765_000_000_100,
      startedAt: 1_765_000_000_050,
      endedAt: null,
      archivedAt: null,
    }
    const attempt1: BotRequest = {
      ...runningReq,
      id: 'req-a1',
      title: 'Retryable review',
      sessionId: 'work-a1',
      status: 'failed',
      error: 'Timeout',
      endedAt: 1_765_000_000_200,
      archivedAt: 1_765_000_000_250,
      supersededBy: 'req-a2',
    }
    const attempt2: BotRequest = {
      ...runningReq,
      id: 'req-a2',
      title: 'Retryable review',
      taskId: 'req-a1',
      attempt: 2,
      sessionId: 'work-a2',
      status: 'delivered',
      summary: 'Done',
      endedAt: 1_765_000_000_400,
      archivedAt: 1_765_000_000_450,
    }
    const remoteEnded: BotRequest = {
      ...runningReq,
      id: 'req-remote',
      title: 'Remote check',
      targetHostId: 'host-linux',
      targetHostName: 'Linux Box',
      sessionId: 'work-remote-1',
      status: 'cancelled',
      endedAt: 1_765_000_000_500,
      archivedAt: 1_765_000_000_550,
    }
    const archivedForSessionDelete: BotRequest = {
      ...runningReq,
      id: 'req-from-archive',
      title: 'Deleted from archive page',
      sessionId: 'work-from-archive',
      status: 'delivered',
      endedAt: 1_765_000_000_600,
      archivedAt: 1_765_000_000_650,
    }
    const remoteForEventDelete: BotRequest = {
      ...runningReq,
      id: 'req-remote-event',
      title: 'Deleted on remote archive page',
      targetHostId: 'host-linux',
      targetHostName: 'Linux Box',
      sessionId: 'work-remote-2',
      status: 'expired',
      endedAt: 1_765_000_000_700,
      archivedAt: 1_765_000_000_750,
    }

    const reqMap = (h.manager as unknown as { requests: Map<string, BotRequest> }).requests
    for (const r of [
      runningReq,
      attempt1,
      attempt2,
      remoteEnded,
      archivedForSessionDelete,
      remoteForEventDelete,
    ]) {
      reqMap.set(r.id, r)
    }

    // 1. Running request is strictly protected (even if mixed in a batch with ended records).
    expect(h.manager.hasUnfinishedRequestForWorkSession('work-running')).toBe(true)
    expect(h.manager.hasUnfinishedRequestForWorkSession('work-a2')).toBe(false)
    await expect(h.manager.deleteRequests(['req-running'])).rejects.toMatchObject({
      code: 'restricted',
    })
    await expect(h.manager.deleteRequests(['req-a2', 'req-running'])).rejects.toMatchObject({
      code: 'restricted',
    })
    expect(reqMap.has('req-a2')).toBe(true)
    expect(h.deletedWorkSessions).toEqual([])

    // 2. Ended record whose local session is still active is also rejected.
    h.activeWorkSessions.add('work-a2')
    await expect(h.manager.deleteRequests(['req-a2'])).rejects.toMatchObject({
      code: 'restricted',
    })
    h.activeWorkSessions.delete('work-a2')

    // 3. Batch deleting ended local (retry chain) + remote records removes all attempts & sessions.
    h.emittedEvents.length = 0
    const res = await h.manager.deleteRequests(['req-a2', 'req-remote'])
    expect(new Set(res.deletedRequestIds)).toEqual(new Set(['req-a1', 'req-a2', 'req-remote']))
    expect(new Set(res.deletedSessionIds)).toEqual(new Set(['work-a1', 'work-a2', 'work-remote-1']))
    expect(new Set(h.deletedWorkSessions)).toEqual(new Set(['work-a1', 'work-a2']))
    expect(
      h.remoteCalls.some(
        (c) =>
          c.kind === 'delete_session' &&
          c.hostId === 'host-linux' &&
          c.sessionId === 'work-remote-1',
      ),
    ).toBe(true)
    expect(
      h.emittedEvents.some(
        (e) =>
          e.type === 'bot.requestsRemoved' &&
          e.botId === bot.id &&
          e.requestIds.includes('req-a1') &&
          e.requestIds.includes('req-a2') &&
          e.requestIds.includes('req-remote'),
      ),
    ).toBe(true)

    // 4. Direct deletion of an archived work session removes its linked BotRequest cleanly.
    const removedLocal = await h.manager.removeEndedRequestsForSession(null, 'work-from-archive')
    expect(removedLocal).toEqual(['req-from-archive'])
    expect(reqMap.has('req-from-archive')).toBe(false)

    // 5. Remote session_removed event removes the linked ended remote BotRequest.
    await h.manager.onRemoteEvent({
      kind: 'session_removed',
      hostId: 'host-linux',
      sessionId: 'work-remote-2',
    })
    expect(reqMap.has('req-remote-event')).toBe(false)

    // 6. Unexpected removal of a running session marks it failed instead of deleting the record.
    await h.manager.onLocalSessionRemoved('work-running')
    const failedRunning = reqMap.get('req-running')
    expect(failedRunning).toBeDefined()
    expect(failedRunning?.status).toBe('failed')

    // 7. Deletion persists across reload from disk.
    const reloaded = new QuietBotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: h.bridge,
      emit: () => {},
      log: () => {},
    })
    managers.push(reloaded)
    const persisted = await reloaded.workOf(bot.id)
    expect(persisted.map((r) => r.id)).toEqual(['req-running'])
  })

  it('clears supersededBy when deleting only the latest attempt session while an earlier attempt still owns its own session (#4936)', async () => {
    const h = createManagerHarness()
    await h.manager.load()
    const bot = await h.manager.create({
      name: 'Attempt Keeper',
      handle: 'keeper',
      agentId: 'claude-code',
      grants: [{ kind: 'computer', hostId: null, level: 'read' }],
      roleMarkdown: '# Keeper',
    })
    const base: BotRequest = {
      id: 'req-k1',
      botId: bot.id,
      title: 'Two-session retry',
      prompt: 'Check logs',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'MacBook Pro',
      targetPlatform: 'darwin',
      projectPath: '/Users/dev/app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'read', web: true },
      worktree: false,
      branch: null,
      sessionId: 'work-k1',
      status: 'failed',
      summary: null,
      error: 'Err',
      dedupKey: null,
      createdAt: 1_765_000_000_000,
      updatedAt: 1_765_000_000_100,
      startedAt: 1_765_000_000_050,
      endedAt: 1_765_000_000_100,
      archivedAt: 1_765_000_000_120,
      supersededBy: 'req-k2',
    }
    const latest: BotRequest = {
      ...base,
      id: 'req-k2',
      taskId: 'req-k1',
      attempt: 2,
      sessionId: 'work-k2',
      status: 'delivered',
      error: null,
      supersededBy: undefined,
    }
    const reqMap = (h.manager as unknown as { requests: Map<string, BotRequest> }).requests
    reqMap.set(base.id, base)
    reqMap.set(latest.id, latest)

    const removed = await h.manager.removeEndedRequestsForSession(null, 'work-k2')
    expect(removed).toEqual(['req-k2'])
    expect(reqMap.has('req-k2')).toBe(false)
    expect(reqMap.get('req-k1')?.supersededBy).toBeUndefined()
  })

  it('escalates cross-Bot handoff bot_work permissions immediately, propagates needsYouCount without double-counting, and clears on resolution (#6234)', async () => {
    const waitingSessions = new Set<string>()
    const directlyWaitingChats = new Set<string>()
    const h = createManagerHarness({
      isSessionWaiting: (sessionId) => waitingSessions.has(sessionId),
      isChatDirectlyWaiting: (sessionId) => directlyWaitingChats.has(sessionId),
    })
    await h.manager.load()

    const pm = await h.manager.create({
      name: 'PM',
      handle: 'pm',
      agentId: 'claude-code',
      grants: [],
    })
    const review = await h.manager.create({
      name: 'Review',
      handle: 'review',
      agentId: 'claude-code',
      grants: [],
    })
    const { sessionId: pmMainId } = await h.manager.sendMain({ botId: pm.id, text: 'Kick off' })

    // PM hands off work to @review (agent-to-Bot handoff runs as isolated bot_work, not in @review's main chat).
    const started = await h.manager.handoff({
      botId: review.id,
      sessionId: pmMainId,
      title: 'Audit PR #6234',
      text: 'Inspect PR and run checks',
    })
    const workSessionId = started.botSessionId!
    const requestId = started.requestId!
    const sentBefore = h.sent.length

    // Work session pauses on a tool permission: cross-Bot handoff must escalate immediately
    // instead of stalling in 'handling' with needsYouCount=0.
    waitingSessions.add(workSessionId)
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId,
        botId: review.id,
        botRequestId: requestId,
        requestId: 'perm-handoff-1',
        toolTitle: 'Run verification script',
        reason: 'above_grant',
        requiresUser: true,
      }),
    )

    expect(h.sent).toHaveLength(sentBefore)
    expect(h.addedCards).toHaveLength(1)
    const card = h.addedCards[0]!
    // Simulate SessionManager marking the escalated main chat as waiting due to live.workRequests.
    waitingSessions.add(card.mainSessionId)

    const waitingReq = (await h.manager.workOf(review.id)).find((r) => r.id === requestId)!
    expect(waitingReq.status).toBe('waiting_user')
    expect(waitingReq.escalatedSessionId).toBe(card.mainSessionId)
    expect(waitingReq.escalatedEntryId).toBe(card.entryId)

    const reviewWaiting = await h.manager.get(review.id)
    expect(reviewWaiting.status).toBe('needs_you')
    expect(reviewWaiting.needsYouCount).toBe(1)

    // If the main chat ALSO has its own direct permission card, needsYouCount reflects both.
    directlyWaitingChats.add(card.mainSessionId)
    expect((await h.manager.get(review.id)).needsYouCount).toBe(2)
    directlyWaitingChats.delete(card.mainSessionId)

    // Approving the escalated card forwards the answer, settles the card, resumes running, and clears needsYouCount.
    waitingSessions.delete(workSessionId)
    waitingSessions.delete(card.mainSessionId)
    await h.manager.answerEscalatedWorkRequest(card.mainSessionId, 'perm-handoff-1', {
      optionId: 'allow-once',
    })
    expect(h.forwardedAnswers).toContainEqual({
      sessionId: workSessionId,
      requestId: 'perm-handoff-1',
      answer: { optionId: 'allow-once' },
    })
    expect(h.settledCards).toHaveLength(1)

    const resumedReq = (await h.manager.workOf(review.id)).find((r) => r.id === requestId)!
    expect(resumedReq.status).toBe('running')
    expect(resumedReq.escalatedSessionId).toBeNull()
    expect(resumedReq.escalatedEntryId).toBeNull()
    expect(resumedReq.waitingTitle).toBeNull()

    const reviewAfter = await h.manager.get(review.id)
    expect(reviewAfter.needsYouCount).toBe(0)
    expect(reviewAfter.status).toBe('running')
  })

  it('recovers untracked awaiting_permission handoff work sessions during reconciliation (#6234)', async () => {
    const waitingSessions = new Set<string>()
    const pendingBySession = new Map<string, BotWorkPermissionSnapshot[]>()
    const h = createManagerHarness({
      isSessionWaiting: (sessionId) => waitingSessions.has(sessionId),
      isChatDirectlyWaiting: () => false,
      pendingWorkPermissions: (sessionId) => pendingBySession.get(sessionId) ?? [],
      workState: (sessionId) =>
        waitingSessions.has(sessionId)
          ? {
              status: 'awaiting_permission',
              permissionCount: pendingBySession.get(sessionId)?.length ?? 1,
              error: null,
              branch: null,
              archivedAt: null,
              workPending: false,
              lastTurnEndedAt: null,
              lastTurnReason: null,
              interrupted: null,
            }
          : {
              status: 'running',
              permissionCount: 0,
              error: null,
              branch: null,
              archivedAt: null,
              workPending: false,
              lastTurnEndedAt: null,
              lastTurnReason: null,
              interrupted: null,
            },
    })
    await h.manager.load()

    const pm = await h.manager.create({
      name: 'PM',
      handle: 'pm',
      agentId: 'claude-code',
      grants: [],
    })
    const review = await h.manager.create({
      name: 'Review',
      handle: 'review',
      agentId: 'claude-code',
      grants: [],
    })
    const { sessionId: pmMainId } = await h.manager.sendMain({ botId: pm.id, text: 'Start' })
    const started = await h.manager.handoff({
      botId: review.id,
      sessionId: pmMainId,
      title: 'Check build',
      text: 'Verify logs',
    })
    const workSessionId = started.botSessionId!
    const requestId = started.requestId!

    // Simulate a missed permission event: the work session is awaiting_permission on disk/live
    // while BotManager has not tracked it yet. Calling get() triggers reconciliation.
    waitingSessions.add(workSessionId)
    pendingBySession.set(workSessionId, [
      makePermissionSnapshot({
        workSessionId,
        botId: review.id,
        botRequestId: requestId,
        requestId: 'perm-reconcile-1',
        toolTitle: 'Read build artifact',
        reason: 'outside_scope',
        requiresUser: true,
      }),
    ])

    const view = await h.manager.get(review.id)
    expect(view.status).toBe('needs_you')
    expect(view.needsYouCount).toBe(1)
    expect(h.addedCards).toHaveLength(1)

    const waitingReq = (await h.manager.workOf(review.id)).find((r) => r.id === requestId)!
    expect(waitingReq.status).toBe('waiting_user')
    expect(waitingReq.escalatedEntryId).toBe(h.addedCards[0]!.entryId)

    // Resolving the recovered permission clears needsYouCount back to 0.
    waitingSessions.delete(workSessionId)
    pendingBySession.delete(workSessionId)
    await h.manager.answerEscalatedWorkRequest(h.addedCards[0]!.mainSessionId, 'perm-reconcile-1', {
      optionId: 'allow-once',
    })
    expect((await h.manager.get(review.id)).needsYouCount).toBe(0)
  })

  it('deduplicates concurrent onWorkPermissionRequested calls and exits silently on ALREADY_ANSWERED / not_found without phantom wakeups (#7412)', async () => {
    let releaseFirstForward: (() => void) | null = null
    let respondCount = 0
    const h = createManagerHarness({
      starterRank: () => 4,
      respondWorkPermission: vi.fn(
        async (
          sessionId: string,
          requestId: string,
          answer: BotWorkPermissionAnswer,
        ): Promise<NonNullable<ToolEntry['permissionResult']>> => {
          respondCount++
          h.forwardedAnswers.push({ sessionId, requestId, answer })
          if (requestId === 'perm-concurrent-1') {
            await new Promise<void>((resolve) => {
              releaseFirstForward = resolve
            })
            return { optionId: 'allow-once', kind: 'allow_once' }
          }
          if (
            requestId === 'perm-already-answered-full' ||
            requestId === 'perm-already-answered-mcp'
          ) {
            throw new HostError('not_found', 'Already answered', {
              reason: ALREADY_ANSWERED,
              device: null,
            })
          }
          if (requestId === 'perm-gone-not-found') {
            throw new HostError('not_found', 'Permission request is gone')
          }
          if (requestId === 'perm-transient-unavailable') {
            throw new HostError('unavailable', 'Transient forward error')
          }
          return { optionId: 'allow-once', kind: 'allow_once' }
        },
      ),
    })
    await h.manager.load()
    const bot = await h.manager.create({
      name: 'Ops',
      handle: 'ops-7412',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' },
        { kind: 'mcp_tool', server: 'linear', tool: 'get_issue', grantedAt: 1 },
      ],
    })
    const { sessionId: mainId } = await h.manager.sendMain({ botId: bot.id, text: 'Start' })
    const fullWork = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Full access task',
      prompt: 'Execute fix',
      source: { kind: 'main', sessionId: mainId },
    })
    expect(fullWork.level).toBe('full')
    const fullWorkId = fullWork.sessionId!
    const sentBefore = h.sent.length

    // 1. Two concurrent onWorkPermissionRequested calls for the same requestId share one in-flight
    //    auto-approval, forward once, log zero warnings, and send zero phantom main-chat wakeups.
    const concurrentSnap = makePermissionSnapshot({
      workSessionId: fullWorkId,
      botId: bot.id,
      botRequestId: fullWork.id,
      requestId: 'perm-concurrent-1',
      toolTitle: 'Run vitest',
      toolKind: 'execute',
      reason: 'above_grant',
      requiresUser: true,
    })
    const callA = h.manager.onWorkPermissionRequested(concurrentSnap)
    const callB = h.manager.onWorkPermissionRequested(concurrentSnap)
    await vi.waitFor(() => expect(releaseFirstForward).not.toBeNull())
    releaseFirstForward!()
    await Promise.all([callA, callB])

    expect(respondCount).toBe(1)
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.addedCards).toHaveLength(0)
    expect(h.logs.filter((l) => l.level === 'warn')).toHaveLength(0)

    // 2. Late duplicate notification after settlement is suppressed by settledWorkPermissions LRU.
    await h.manager.onWorkPermissionRequested(concurrentSnap)
    expect(respondCount).toBe(1)
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.logs.filter((l) => l.level === 'warn')).toHaveLength(0)

    // 3. ALREADY_ANSWERED in Full access auto-approve catch must return silently (no fall-through wakeup).
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId: fullWorkId,
        botId: bot.id,
        botRequestId: fullWork.id,
        requestId: 'perm-already-answered-full',
        toolTitle: 'Run lint',
        toolKind: 'execute',
        reason: 'above_grant',
        requiresUser: true,
      }),
    )
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.addedCards).toHaveLength(0)
    expect(h.logs.filter((l) => l.level === 'warn')).toHaveLength(0)

    // 4. Plain not_found in Full access auto-approve catch also returns silently without phantom wakeup.
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId: fullWorkId,
        botId: bot.id,
        botRequestId: fullWork.id,
        requestId: 'perm-gone-not-found',
        toolTitle: 'Run build',
        toolKind: 'execute',
        reason: 'above_grant',
        requiresUser: true,
      }),
    )
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.addedCards).toHaveLength(0)
    expect(h.logs.filter((l) => l.level === 'warn')).toHaveLength(0)

    // 5. ALREADY_ANSWERED in MCP grant auto-approve catch on a read-only work session returns silently.
    const roWork = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Read-only MCP check',
      prompt: 'Read Linear issue',
      mode: 'read-only',
      source: { kind: 'main', sessionId: mainId },
    })
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId: roWork.sessionId!,
        botId: bot.id,
        botRequestId: roWork.id,
        requestId: 'perm-already-answered-mcp',
        toolTitle: 'mcp__linear__get_issue',
        toolKind: 'other',
        reason: 'above_grant',
        requiresUser: true,
        mcpTool: { server: 'linear', tool: 'get_issue' },
      }),
    )
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.addedCards).toHaveLength(0)
    expect(h.logs.filter((l) => l.level === 'warn')).toHaveLength(0)

    // 6. Genuine non-settled forwarding failure still logs a warning and wakes the Bot as fallback.
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId: fullWorkId,
        botId: bot.id,
        botRequestId: fullWork.id,
        requestId: 'perm-transient-unavailable',
        toolTitle: 'Run deploy check',
        toolKind: 'execute',
        reason: 'above_grant',
        requiresUser: true,
      }),
    )
    expect(h.sent).toHaveLength(sentBefore + 1)
    expect(h.sent.at(-1)?.text).toContain('perm-transient-unavailable')
    expect(
      h.logs.some((l) => l.level === 'warn' && l.message.includes('perm-transient-unavailable')),
    ).toBe(true)
  })

  it('prevents ownerChatFullAccess from bypassing explicit read-only and narrower mode downgrades in auto-approve and answerWorkRequestFromBot (#7412)', async () => {
    const h = createManagerHarness({
      starterRank: () => 4,
    })
    await h.manager.load()
    const bot = await h.manager.create({
      name: 'Auditor',
      handle: 'auditor-7412',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    const { sessionId: mainId } = await h.manager.sendMain({ botId: bot.id, text: 'Start' })

    // 1. Explicit mode: 'read-only' under a Full access personal Bot chat.
    const roWork = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Blind code review',
      prompt: 'Review PR read-only',
      mode: 'read-only',
      source: { kind: 'main', sessionId: mainId },
    })
    expect(roWork.level).toBe('read')
    expect(roWork.requestedMode).toBe('read-only')
    const roWorkId = roWork.sessionId!
    const sentBefore = h.sent.length

    // 1a. Execute (above_grant), edit (above_grant), risky, and outside_scope must NOT auto-approve
    //     and must NOT allow Bot self-approval via answerWorkRequestFromBot.
    const blockedCases = [
      {
        requestId: 'ro-exec-1',
        toolTitle: 'python3 -c "print(1)"',
        toolKind: 'execute' as const,
        reason: 'above_grant' as const,
        requiresUser: true,
      },
      {
        requestId: 'ro-edit-1',
        toolTitle: 'Edit src/app.ts',
        toolKind: 'edit' as const,
        reason: 'above_grant' as const,
        requiresUser: true,
      },
      {
        requestId: 'ro-risky-1',
        toolTitle: 'Read .env',
        toolKind: 'read' as const,
        reason: 'risky' as const,
        requiresUser: true,
        risky: true,
      },
      {
        requestId: 'ro-outside-1',
        toolTitle: 'Read /Users/dev/sibling-worktree/secret.ts',
        toolKind: 'read' as const,
        reason: 'outside_scope' as const,
        requiresUser: true,
      },
    ]

    for (const item of blockedCases) {
      await h.manager.onWorkPermissionRequested(
        makePermissionSnapshot({
          workSessionId: roWorkId,
          botId: bot.id,
          botRequestId: roWork.id,
          requestId: item.requestId,
          toolTitle: item.toolTitle,
          toolKind: item.toolKind,
          reason: item.reason,
          requiresUser: item.requiresUser,
          permission: {
            requestId: item.requestId,
            options: ALLOW_AND_DENY,
            ...(item.risky ? { risky: true, risk: 'risky' } : {}),
          },
        }),
      )
      expect(h.forwardedAnswers.some((a) => a.requestId === item.requestId)).toBe(false)
      await expect(
        h.manager.answerWorkRequestFromBot({
          botId: bot.id,
          workSessionId: roWorkId,
          requestId: item.requestId,
          answer: { optionId: 'allow-once' },
        }),
      ).rejects.toMatchObject({ code: 'restricted' })
    }
    expect(h.sent).toHaveLength(sentBefore + blockedCases.length)

    // 1b. Bot rejection with note on a reject_once option without `note: true` strips note cleanly.
    const rejectRes = await h.manager.answerWorkRequestFromBot({
      botId: bot.id,
      workSessionId: roWorkId,
      requestId: 'ro-exec-1',
      answer: { optionId: 'reject-once', note: 'Please use read-only tools' },
    })
    expect(rejectRes.message).toContain('note omitted')
    expect(h.forwardedAnswers.at(-1)).toEqual({
      sessionId: roWorkId,
      requestId: 'ro-exec-1',
      answer: { optionId: 'reject-once' },
    })

    // 1c. Rejection option WITH `note: true` preserves the note verbatim.
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId: roWorkId,
        botId: bot.id,
        botRequestId: roWork.id,
        requestId: 'ro-plan-1',
        toolTitle: 'Review plan',
        toolKind: 'other',
        reason: 'plan',
        requiresUser: false,
        permission: {
          requestId: 'ro-plan-1',
          options: [
            { id: 'approve', name: 'Approve', kind: 'allow_once' },
            { id: 'keep-planning', name: 'Keep planning', kind: 'reject_once', note: true },
          ],
          plan: { markdown: '# Audit plan', previous: null },
        },
      }),
    )
    await h.manager.answerWorkRequestFromBot({
      botId: bot.id,
      workSessionId: roWorkId,
      requestId: 'ro-plan-1',
      answer: { optionId: 'keep-planning', note: 'Check edge cases too' },
    })
    expect(h.forwardedAnswers.at(-1)).toEqual({
      sessionId: roWorkId,
      requestId: 'ro-plan-1',
      answer: { optionId: 'keep-planning', note: 'Check edge cases too' },
    })

    // 1d. Safe in-grant read inside the read-only ceiling IS auto-approved cleanly.
    const sentBeforeSafeRead = h.sent.length
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId: roWorkId,
        botId: bot.id,
        botRequestId: roWork.id,
        requestId: 'ro-safe-read-1',
        toolTitle: 'Read src/index.ts',
        toolKind: 'read',
        reason: 'other',
        requiresUser: false,
        permission: {
          requestId: 'ro-safe-read-1',
          options: ALLOW_AND_DENY,
          risky: false,
          risk: 'safe',
        },
      }),
    )
    expect(h.sent).toHaveLength(sentBeforeSafeRead)
    expect(h.forwardedAnswers.at(-1)).toEqual({
      sessionId: roWorkId,
      requestId: 'ro-safe-read-1',
      answer: { optionId: 'allow-once' },
    })

    // 2. Explicit narrower mode: 'accept-edits' narrows req.level to 'write' and also blocks
    //    execute/above_grant auto-approval and Bot self-approval.
    const editWork = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Edit-only cleanup',
      prompt: 'Format files without running shell commands',
      mode: 'accept-edits',
      source: { kind: 'main', sessionId: mainId },
    })
    expect(editWork.level).toBe('write')
    expect(editWork.scope).toEqual({ level: 'edit', web: true })
    expect(editWork.requestedMode).toBe('accept-edits')
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId: editWork.sessionId!,
        botId: bot.id,
        botRequestId: editWork.id,
        requestId: 'edit-exec-1',
        toolTitle: 'Run rm -rf build',
        toolKind: 'execute',
        reason: 'above_grant',
        requiresUser: true,
      }),
    )
    expect(h.forwardedAnswers.some((a) => a.requestId === 'edit-exec-1')).toBe(false)
    await expect(
      h.manager.answerWorkRequestFromBot({
        botId: bot.id,
        workSessionId: editWork.sessionId!,
        requestId: 'edit-exec-1',
        answer: { optionId: 'allow-once' },
      }),
    ).rejects.toMatchObject({ code: 'restricted' })

    // 2b. Legacy persisted record with stale level='full' and requestedMode='accept-edits' stays
    //     bounded by workPermissionCeiling too.
    editWork.level = 'full'
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId: editWork.sessionId!,
        botId: bot.id,
        botRequestId: editWork.id,
        requestId: 'edit-exec-legacy-1',
        toolTitle: 'Run git push --force',
        toolKind: 'execute',
        reason: 'above_grant',
        requiresUser: true,
      }),
    )
    expect(h.forwardedAnswers.some((a) => a.requestId === 'edit-exec-legacy-1')).toBe(false)
    await expect(
      h.manager.answerWorkRequestFromBot({
        botId: bot.id,
        workSessionId: editWork.sessionId!,
        requestId: 'edit-exec-legacy-1',
        answer: { optionId: 'allow-once' },
      }),
    ).rejects.toMatchObject({ code: 'restricted' })
    editWork.level = 'write'

    // 3. Undowngraded Full access work session still auto-approves plain tool permissions while
    //    keeping questions interactive.
    const fullWork = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Unrestricted fix',
      prompt: 'Run tests and fix',
      source: { kind: 'main', sessionId: mainId },
    })
    expect(fullWork.level).toBe('full')
    const sentBeforeFull = h.sent.length
    await h.manager.onWorkPermissionRequested(
      makePermissionSnapshot({
        workSessionId: fullWork.sessionId!,
        botId: bot.id,
        botRequestId: fullWork.id,
        requestId: 'full-exec-1',
        toolTitle: 'Run pnpm test',
        toolKind: 'execute',
        reason: 'above_grant',
        requiresUser: true,
      }),
    )
    expect(h.sent).toHaveLength(sentBeforeFull)
    expect(h.forwardedAnswers.at(-1)).toEqual({
      sessionId: fullWork.sessionId!,
      requestId: 'full-exec-1',
      answer: { optionId: 'allow-once' },
    })
    // 4. What must be asked is left to the user, even if the work's host says otherwise (#13979).
    const asked = makePermissionSnapshot({ botId: bot.id, workSessionId: fullWork.sessionId! })
    const permission = { ...asked.permission, mustAsk: true as const }
    await h.manager.onWorkPermissionRequested({ ...asked, permission, requiresUser: false })
    const own = h.manager.answerWorkRequestFromBot({ ...asked, answer: { optionId: 'allow-once' } })
    await expect(own).rejects.toMatchObject({ code: 'restricted' })
  })

  it('narrows BotRequest.level, receipts, writesFiles, workspace, and deferred retries for explicit modes (#7424)', async () => {
    const extraDir = await tempFolder('kettu-7424-extra-')
    let remoteOnline = true
    let seq = 1
    let clock = 1_766_000_000_000
    const receipts: Array<{
      sessionId: string
      botId: string
      job: { requestId: string; level?: string }
    }> = []
    const createdWork: Array<{ level: string; mode?: string; worktree: boolean; title: string }> =
      []
    const remoteDispatches: Array<{
      title: string
      permissionMode?: string | null
      mode?: string | null
      scope: { level: string; web: boolean }
      worktree?: boolean
    }> = []

    const bridge: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
      createWorkSession: vi.fn(async (params) => {
        createdWork.push({
          level: params.level,
          mode: params.mode,
          worktree: params.worktree,
          title: params.title,
        })
        return {
          sessionId: `work-${seq++}`,
          branch: params.worktree ? `feat/work-${seq}` : null,
          worktree: params.worktree,
        }
      }),
      sendMessage: vi.fn(async () => {}),
      readLatestReply: vi.fn(async () => 'Done'),
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      deleteBotWorkSession: vi.fn(async () => {}),
      isWorkSessionActive: () => false,
      stopSession: vi.fn(async () => {}),
      countBotWorkSessions: () => 0,
      countBotMainSessions: () => 1,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      isSessionInFront: () => false,
      markRead: vi.fn(),
      upsertReceiptJob: vi.fn((sessionId, botId, job) => {
        receipts.push({ sessionId, botId, job: { requestId: job.requestId, level: job.level } })
      }),
      addHandoffEntry: vi.fn(() => `handoff-${seq++}`),
      updateHandoffEntry: vi.fn(),
      starterRank: () => 4,
    }

    const manager = new QuietBotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [
        fakeAgent('antigravity', 'Antigravity'),
        fakeAgent('claude-code', 'Claude Code'),
        fakeAgent('codex', 'Codex'),
      ],
      sessions: bridge,
      emit: () => {},
      remote: async (call) => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'host-linux',
                name: 'Linux',
                platform: 'linux',
                online: remoteOnline,
                self: false,
                projects: [{ path: '/srv/app', name: 'app' }],
                agents: [
                  { id: 'antigravity', name: 'Antigravity', ready: true, mcp: true },
                  { id: 'claude-code', name: 'Claude Code', ready: true, mcp: true },
                  { id: 'codex', name: 'Codex', ready: true, mcp: true },
                ],
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          if (!remoteOnline) return { ok: false, code: 'offline', message: 'offline' }
          remoteDispatches.push({
            title: call.title,
            permissionMode: call.permissionMode,
            mode: call.mode,
            scope: call.scope,
            worktree: call.worktree,
          })
          return {
            ok: true,
            data: {
              sessionId: `remote-${seq++}`,
              branch: call.worktree ? `feat/remote-${seq}` : null,
              worktree: call.worktree,
            },
          }
        }
        return { ok: true, data: null }
      },
      now: () => ++clock,
      reportDebounceMs: 10,
      log: () => {},
    })
    managers.push(manager)
    await manager.load()

    const bot = await manager.create({
      name: 'NarrowBot',
      handle: 'narrowbot-7424',
      agentId: 'antigravity',
      limits: { maxConcurrent: 20, maxDaily: null },
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'full' },
        { kind: 'folder', hostId: null, path: extraDir, level: 'full' },
        { kind: 'project', hostId: 'host-linux', path: '/srv/app', level: 'full' },
      ],
    })
    const mainId = await manager.ensureMainSession(bot.id)
    const latestReceiptLevel = (requestId: string) =>
      receipts.filter((r) => r.job.requestId === requestId).at(-1)?.job.level

    // 1. Project dispatches with explicit narrowed modes across Antigravity, Claude Code, and Codex.
    const matrix: Array<{
      agentId: 'antigravity' | 'claude-code' | 'codex'
      mode?: string
      expectedLevel: 'read' | 'write' | 'commands' | 'full'
      expectedScope: 'read' | 'edit' | 'commands'
      expectedWorktree: boolean
    }> = [
      {
        agentId: 'antigravity',
        mode: 'auto',
        expectedLevel: 'commands',
        expectedScope: 'commands',
        expectedWorktree: true,
      },
      {
        agentId: 'claude-code',
        mode: 'accept-edits',
        expectedLevel: 'write',
        expectedScope: 'edit',
        expectedWorktree: true,
      },
      {
        agentId: 'codex',
        mode: 'workspace-write',
        expectedLevel: 'write',
        expectedScope: 'edit',
        expectedWorktree: true,
      },
      {
        agentId: 'antigravity',
        mode: 'default',
        expectedLevel: 'read',
        expectedScope: 'read',
        expectedWorktree: false,
      },
      {
        agentId: 'claude-code',
        mode: 'plan',
        expectedLevel: 'read',
        expectedScope: 'read',
        expectedWorktree: false,
      },
      {
        agentId: 'codex',
        mode: 'read-only',
        expectedLevel: 'read',
        expectedScope: 'read',
        expectedWorktree: false,
      },
      {
        agentId: 'antigravity',
        mode: undefined,
        expectedLevel: 'full',
        expectedScope: 'commands',
        expectedWorktree: true,
      },
      {
        agentId: 'antigravity',
        mode: 'full-access',
        expectedLevel: 'full',
        expectedScope: 'commands',
        expectedWorktree: true,
      },
    ]

    for (const item of matrix) {
      const title = `${item.agentId}:${item.mode ?? 'omitted'}`
      const req = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        agentId: item.agentId,
        title,
        prompt: `Run ${title}`,
        ...(item.mode ? { mode: item.mode } : {}),
        source: { kind: 'main', sessionId: mainId },
      })
      expect(req.level, title).toBe(item.expectedLevel)
      expect(req.scope, title).toEqual({ level: item.expectedScope, web: true })
      expect(req.worktree, title).toBe(item.expectedWorktree)
      expect(latestReceiptLevel(req.id), title).toBe(item.expectedLevel)
      expect(createdWork.at(-1), title).toMatchObject({
        title,
        level: item.expectedLevel,
        worktree: item.expectedWorktree,
        ...(item.mode ? { mode: item.mode } : {}),
      })
      await manager.cancelRequest(req.id)
    }

    // 2. Workspace dispatch also narrows BotRequest.level for explicit modes.
    const wsAuto = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      agentId: 'antigravity',
      title: 'Workspace auto',
      prompt: 'Check workspace',
      mode: 'auto',
      source: { kind: 'main', sessionId: mainId },
    })
    expect(wsAuto.level).toBe('commands')
    expect(latestReceiptLevel(wsAuto.id)).toBe('commands')
    await manager.cancelRequest(wsAuto.id)

    const wsPlan = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      agentId: 'claude-code',
      title: 'Workspace plan',
      prompt: 'Plan workspace task',
      mode: 'plan',
      source: { kind: 'main', sessionId: mainId },
    })
    expect(wsPlan.level).toBe('read')
    expect(latestReceiptLevel(wsPlan.id)).toBe('read')
    await manager.cancelRequest(wsPlan.id)

    // 3. Extra folder: active in-place writer does NOT block mode="plan" or mode="default",
    //    while mode="accept-edits" / mode="auto" still serialize as writers.
    const activeWriter = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: extraDir,
      title: 'Active extra writer',
      prompt: 'Modify extra folder',
      source: { kind: 'main', sessionId: mainId },
    })
    expect(activeWriter.status).toBe('running')
    expect(activeWriter.inPlace).toBe(true)

    for (const mode of ['plan', 'default'] as const) {
      const roExtra = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: extraDir,
        title: `Extra ${mode}`,
        prompt: `Inspect in ${mode}`,
        mode,
        source: { kind: 'main', sessionId: mainId },
      })
      expect(roExtra.status, mode).toBe('running')
      expect(roExtra.level, mode).toBe('read')
      expect(roExtra.inPlace, mode).toBeUndefined()
      expect(roExtra.waitsFor, mode).toBeUndefined()
    }

    const writeExtra = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: extraDir,
      title: 'Extra accept-edits',
      prompt: 'Edit extra folder',
      mode: 'accept-edits',
      source: { kind: 'main', sessionId: mainId },
    })
    expect(writeExtra.level).toBe('write')
    expect(writeExtra.status).toBe('queued')
    expect(writeExtra.waitsFor).toBe(activeWriter.id)

    // 4. Held offline remote request + legacy persisted level='full' are narrowed across retryPending.
    remoteOnline = false
    const heldAuto = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/app',
      agentId: 'antigravity',
      title: 'Held remote auto',
      prompt: 'Run remotely in auto',
      mode: 'auto',
      source: { kind: 'main', sessionId: mainId },
    })
    expect(heldAuto.status).toBe('waiting_host')
    expect(heldAuto.level).toBe('commands')
    // Simulate a legacy v0.1.84 persisted request that had level='full' with requestedMode='auto'.
    heldAuto.level = 'full'
    remoteOnline = true
    const retriedAuto = await manager.retryPending(heldAuto.id)
    expect(retriedAuto.level).toBe('commands')
    expect(retriedAuto.scope).toEqual({ level: 'commands', web: true })
    expect(latestReceiptLevel(retriedAuto.id)).toBe('commands')
    expect(remoteDispatches.at(-1)).toMatchObject({
      title: 'Held remote auto',
      permissionMode: 'auto',
      mode: 'auto',
      scope: { level: 'commands', web: true },
      worktree: true,
    })

    // Legacy held request with requestedMode='plan' narrows to read and skips remote worktree.
    remoteOnline = false
    const heldPlan = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/app',
      agentId: 'claude-code',
      title: 'Held remote plan',
      prompt: 'Plan remotely',
      mode: 'plan',
      source: { kind: 'main', sessionId: mainId },
    })
    heldPlan.level = 'full'
    heldPlan.inPlace = true
    remoteOnline = true
    const retriedPlan = await manager.retryPending(heldPlan.id)
    expect(retriedPlan.level).toBe('read')
    expect(retriedPlan.worktree).toBe(false)
    expect(retriedPlan.inPlace).toBeUndefined()
    expect(latestReceiptLevel(retriedPlan.id)).toBe('read')
    expect(remoteDispatches.at(-1)).toMatchObject({
      title: 'Held remote plan',
      mode: 'plan',
      scope: { level: 'read', web: true },
      worktree: false,
    })
    expect(remoteDispatches.at(-1)?.permissionMode).toBeUndefined()
  })
})

describe('BotTools work-request MCP tools and shared schema (#3901)', () => {
  it('exposes answer_work_request and escalate_work_request only to bot_main sessions and validates arguments', async () => {
    const bot = makeBotView({ mainSessionId: 'main-1' })
    const answerWorkRequest = vi.fn(async () => ({ message: 'Answered' }))
    const escalateWorkRequest = vi.fn(async () => ({ entryId: 'card-1', title: 'Approve deploy' }))
    const deps: BotToolsDeps = {
      list: async () => ({ bots: [bot], requests: [], channels: [] }),
      get: async () => bot,
      findByHandle: () => bot,
      create: async () => bot,
      update: async () => bot,
      delete: async () => undefined,
      workOf: async () => [],
      handoff: vi.fn(),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: (sid) => (sid === 'main-1' ? bot.id : null),
      sessionAgent: () => 'claude-code',
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      ask: () => null,
      settle: () => {},
      answerWorkRequest,
      escalateWorkRequest,
    }
    const tools = new BotTools(deps)

    const userToolNames = botToolsForRole({ origin: 'user', isDerived: false }).map((t) => t.name)
    const workToolNames = botToolsForRole({ origin: 'bot_work', isDerived: false }).map(
      (t) => t.name,
    )
    const botToolNames = botToolsForRole({ origin: 'bot_main', isDerived: false }).map(
      (t) => t.name,
    )
    expect(userToolNames).not.toContain(ANSWER_WORK_REQUEST)
    expect(userToolNames).not.toContain(ESCALATE_WORK_REQUEST)
    expect(workToolNames).not.toContain(ANSWER_WORK_REQUEST)
    expect(workToolNames).not.toContain(ESCALATE_WORK_REQUEST)
    expect(botToolNames).toContain(ANSWER_WORK_REQUEST)
    expect(botToolNames).toContain(ESCALATE_WORK_REQUEST)

    // Non-Bot callers are refused.
    const refused = await tools.call(
      { sessionId: 'user-1', project: '/repo' },
      ESCALATE_WORK_REQUEST,
      {
        sessionId: 'work-1',
        requestId: 'req-1',
      },
    )
    expect(refused.isError).toBe(true)

    // Missing answer fields are rejected.
    const invalidAnswer = await tools.call(
      { sessionId: 'main-1', project: '/bot' },
      ANSWER_WORK_REQUEST,
      { sessionId: 'work-1', requestId: 'req-1' },
    )
    expect(invalidAnswer.isError).toBe(true)

    // Valid calls forward cleanly with caller's botId.
    const okAnswer = await tools.call(
      { sessionId: 'main-1', project: '/bot' },
      ANSWER_WORK_REQUEST,
      {
        sessionId: 'work-1',
        requestId: 'req-1',
        optionId: 'reject-once',
        note: 'Not needed',
      },
    )
    expect(okAnswer.isError).toBeUndefined()
    expect(answerWorkRequest).toHaveBeenCalledWith({
      botId: bot.id,
      callerSessionId: 'main-1',
      workSessionId: 'work-1',
      requestId: 'req-1',
      answer: { optionId: 'reject-once', note: 'Not needed' },
    })

    const okEscalate = await tools.call(
      { sessionId: 'main-1', project: '/bot' },
      ESCALATE_WORK_REQUEST,
      {
        sessionId: 'work-1',
        requestId: 'req-1',
        title: 'Approve deploy',
        reason: 'Production release',
      },
    )
    expect(okEscalate.isError).toBeUndefined()
    expect(escalateWorkRequest).toHaveBeenCalledWith({
      botId: bot.id,
      workSessionId: 'work-1',
      requestId: 'req-1',
      title: 'Approve deploy',
      reason: 'Production release',
    })
  })

  it('validates bot_work_request thread entries in isThreadEntry', () => {
    const entry: BotWorkRequestEntry = {
      kind: 'bot_work_request',
      id: 'e-1',
      workSessionId: 'work-1',
      workSessionTitle: 'Fix auth',
      workAgentId: 'claude-code',
      workHostId: null,
      workHostName: null,
      toolTitle: 'Run migration',
      toolKind: 'execute',
      locations: [{ path: '/repo/db.sql' }],
      rawInput: 'pnpm migrate',
      permission: { requestId: 'req-1', options: ALLOW_AND_DENY, risky: true },
      permissionResult: null,
      after: null,
    }
    expect(isThreadEntry(entry)).toBe(true)
    expect(isThreadEntry({ ...entry, workAgentId: 'not-real' })).toBe(false)
  })

  it('resolves bot_work inline approval display and cross-host response routing (#4603)', () => {
    const makeReq = (overrides: Partial<BotRequest>): BotRequest =>
      ({
        id: 'req-1',
        botId: 'bot-1',
        title: 'Run task',
        prompt: 'Do work',
        targetHostId: null,
        targetHostName: 'Mac',
        targetPlatform: 'darwin',
        projectPath: '/repo',
        projectName: 'repo',
        agentId: 'claude-code',
        model: null,
        scope: { level: 'commands' },
        level: 'commands',
        worktree: false,
        sessionId: 'work-1',
        branch: null,
        status: 'running',
        summary: null,
        error: null,
        dedupKey: null,
        createdAt: 1,
        updatedAt: 1,
        startedAt: 1,
        endedAt: null,
        archivedAt: null,
        source: { kind: 'routine' },
        ...overrides,
      }) as BotRequest

    // 1. 等待审批口径：waiting_user 与带打开卡片的 approval_timeout 为 true，running/queued/已归档为 false。
    const waitingReq = makeReq({
      status: 'waiting_user',
      escalatedEntryId: 'card-1',
      escalatedSessionId: 'main-1',
    })
    const timeoutWithCard = makeReq({
      status: 'approval_timeout',
      escalatedEntryId: 'card-1',
      escalatedSessionId: 'main-1',
      releasedAt: 100,
    })
    const timeoutWithoutCard = makeReq({ status: 'approval_timeout', releasedAt: 100 })
    const heldQueued = makeReq({
      status: 'queued',
      escalatedEntryId: 'card-1',
      escalatedSessionId: 'main-1',
      releasedAt: 100,
    })
    expect(isBotRequestAwaitingApproval(waitingReq)).toBe(true)
    expect(isBotRequestAwaitingApproval(timeoutWithCard)).toBe(true)
    expect(isBotRequestAwaitingApproval(timeoutWithoutCard)).toBe(false)
    expect(isBotRequestAwaitingApproval(heldQueued)).toBe(false)
    expect(isBotRequestAwaitingApproval({ ...waitingReq, archivedAt: 200 })).toBe(false)

    // 2. findBotWorkRequest 在历史记录与返工待审批记录共存时优先命中最新待审批记录。
    const oldDelivered = makeReq({ id: 'req-old', status: 'delivered', updatedAt: 500 })
    const superseded = makeReq({
      id: 'req-sup',
      status: 'waiting_user',
      supersededBy: 'req-new',
      updatedAt: 900,
    })
    const activeWaiting = makeReq({
      id: 'req-new',
      status: 'waiting_user',
      escalatedEntryId: 'card-2',
      escalatedSessionId: 'main-1',
      updatedAt: 300,
    })
    expect(
      findBotWorkRequest({ old: oldDelivered, sup: superseded, active: activeWaiting }, 'work-1')
        ?.id,
    ).toBe('req-new')

    // 3. resolveBotWorkPermissionDisplay：同机发往 workSessionId，跨机发往 escalatedSessionId，处理中与排队态只读占位。
    expect(
      resolveBotWorkPermissionDisplay({
        workSessionId: 'work-1',
        workRequest: waitingReq,
        botsLoaded: true,
        workHostId: null,
        escalatedHostId: null,
      }),
    ).toEqual({ mode: 'inline', respondSessionId: 'work-1' })

    expect(
      resolveBotWorkPermissionDisplay({
        workSessionId: 'work-1',
        workRequest: waitingReq,
        botsLoaded: true,
        workHostId: 'host-b',
        escalatedHostId: 'host-a',
      }),
    ).toEqual({ mode: 'inline', respondSessionId: 'main-1' })

    expect(
      resolveBotWorkPermissionDisplay({
        workSessionId: 'work-1',
        workRequest: timeoutWithCard,
        botsLoaded: true,
        workHostId: null,
        escalatedHostId: null,
      }),
    ).toEqual({ mode: 'inline', respondSessionId: 'work-1' })

    expect(
      resolveBotWorkPermissionDisplay({
        workSessionId: 'work-1',
        workRequest: makeReq({ status: 'running' }),
        botsLoaded: true,
        workHostId: null,
        escalatedHostId: null,
      }),
    ).toEqual({ mode: 'bot_handling' })

    expect(
      resolveBotWorkPermissionDisplay({
        workSessionId: 'work-1',
        workRequest: heldQueued,
        botsLoaded: true,
        workHostId: null,
        escalatedHostId: null,
      }),
    ).toEqual({ mode: 'bot_handling' })

    expect(
      resolveBotWorkPermissionDisplay({
        workSessionId: 'work-1',
        workRequest: undefined,
        botsLoaded: false,
        workHostId: null,
      }),
    ).toEqual({ mode: 'bot_handling' })

    expect(
      resolveBotWorkPermissionDisplay({
        workSessionId: 'work-1',
        workRequest: undefined,
        botsLoaded: true,
        workHostId: 'host-b',
      }),
    ).toEqual({ mode: 'inline', respondSessionId: 'work-1' })
  })

  it('toggles bot_work visibility in-place between bot_private (read-only/hidden) and project (collaborative/searchable) (Module 1)', async () => {
    const tmp = await tempFolder('kettu-bot-vis-')
    const ws = path.join(tmp, 'bots', 'bot-vis', 'workspace')
    const proj = path.join(tmp, 'proj-a')
    await mkdir(ws, { recursive: true })
    await mkdir(proj, { recursive: true })
    const visibilityChanges: Array<{ sessionId: string; visibility: string }> = []
    let acpSeq = 1
    const configs = new Map<string, ConfigOption[]>()
    const makeConfig = (): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'Ask' },
          { value: 'acceptEdits', name: 'Accept edits' },
          { value: 'bypassPermissions', name: 'Full access' },
        ],
      },
    ]
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      newSession: async () => {
        const sessionId = `acp-vis-${acpSeq++}`
        const config = makeConfig()
        configs.set(sessionId, config)
        return { sessionId, config: structuredClone(config), commands: [] }
      },
      loadSession: async (sessionId: string) => ({
        config: structuredClone(configs.get(sessionId) ?? makeConfig()),
        commands: [],
      }),
      setConfigOption: async (acpSessionId: string, optionId: string, value: string | boolean) => {
        const next = (configs.get(acpSessionId) ?? makeConfig()).map((opt) =>
          opt.id === optionId ? ({ ...opt, value } as ConfigOption) : opt,
        )
        configs.set(acpSessionId, next)
        return structuredClone(next)
      },
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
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
    const agents = {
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
    } as unknown as AgentManager
    const events = new Proxy({} as SessionEvents, {
      get: () => () => {},
    })
    const sessions = new SessionManager({
      platform: 'darwin',
      agents,
      projects: {
        has: (folder: string) => folder === proj,
        find: (folder: string) =>
          folder === proj
            ? { path: proj, name: 'proj-a', missing: false, lastOpenedAt: 1 }
            : undefined,
        findPrimary: (folder: string) =>
          folder === proj
            ? { path: proj, name: 'proj-a', missing: false, lastOpenedAt: 1 }
            : undefined,
        list: () => [{ path: proj, name: 'proj-a', missing: false, lastOpenedAt: 1 }],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmp, () => {}),
      returned: returnedFile(tmp, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmp, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      settings: () => ({ startModes: {} }) as never,
      botDefaultWorkVisibility: () => 'bot_private',
      onBotWorkVisibilityChanged: (sessionId, visibility) => {
        visibilityChanges.push({ sessionId, visibility })
      },
    })
    try {
      await sessions.load()
      const bot = makeBot({ id: 'bot-vis' })
      const { sessionId: workId } = await sessions.createBotWorkSession({
        projectPath: proj,
        agentId: 'claude-code',
        model: null,
        prompt: 'Analyze module',
        title: 'Analyze module',
        level: 'commands',
        bot: {
          botId: bot.id,
          role: 'work',
          botName: bot.name,
          botHandle: bot.handle,
          sourceKind: 'main',
        },
      })

      // Default visibility is bot_private: read-only to user & hidden from full-text search.
      const isSearchable = (id: string) =>
        (
          sessions as unknown as { threadPages: { searchable(sessionId: string): boolean } }
        ).threadPages.searchable(id)
      expect(sessions.botWorkVisibilityOf(sessions.summary(workId))).toBe('bot_private')
      expect(sessions.isBotWorkReadOnly(workId)).toBe(true)
      expect(() => sessions.assertUserWritable(workId)).toThrowError(HostError)
      expect(isSearchable(workId)).toBe(false)

      // Toggle in-place to project: unlocks user collaboration without changing sessionId or projectPath.
      sessions.setBotWorkVisibility(workId, 'project')
      const promoted = sessions.summary(workId)
      expect(promoted.id).toBe(workId)
      expect(promoted.projectPath).toBe(proj)
      expect(promoted.bot?.visibility).toBe('project')
      expect(sessions.isBotWorkReadOnly(workId)).toBe(false)
      expect(() => sessions.assertUserWritable(workId)).not.toThrow()
      expect(isSearchable(workId)).toBe(true)
      expect(visibilityChanges).toContainEqual({ sessionId: workId, visibility: 'project' })

      // User can rename and switch mode on project-visible bot_work!
      sessions.rename(workId, 'Collaborated Task')
      expect(sessions.summary(workId).title).toBe('Collaborated Task')
      await sessions.setConfigOption(workId, 'mode', 'bypassPermissions')

      // Toggle back to bot_private re-locks user writes & hides from search.
      sessions.setBotWorkVisibility(workId, 'bot_private')
      const demoted = sessions.summary(workId)
      expect(demoted.bot?.visibility).toBe('bot_private')
      expect(sessions.isBotWorkReadOnly(workId)).toBe(true)
      expect(() => sessions.assertUserWritable(workId)).toThrowError(HostError)
      expect(isSearchable(workId)).toBe(false)

      // Workspace-only bot_work (unregistered folder) cannot be promoted to 'project'.
      const { sessionId: wsWorkId } = await sessions.createBotWorkSession({
        projectPath: ws,
        agentId: 'claude-code',
        model: null,
        prompt: 'Workspace note',
        title: 'Workspace note',
        level: 'commands',
        bot: {
          botId: bot.id,
          role: 'work',
          botName: bot.name,
          botHandle: bot.handle,
          sourceKind: 'main',
        },
      })
      expect(() => sessions.setBotWorkVisibility(wsWorkId, 'project')).toThrowError(HostError)
    } finally {
      sessions.shutdown()
      await sessions.flush()
    }
  })

  it('escalates local bot_work computer_app and computer_setup requests into bot_main and settles both entries when answered (Module 4)', async () => {
    const tmp = await tempFolder('kettu-bot-cu-')
    const ws = path.join(tmp, 'bots', 'bot-cu', 'workspace')
    const proj = path.join(tmp, 'proj-cu')
    await mkdir(ws, { recursive: true })
    await mkdir(proj, { recursive: true })
    let acpSeq = 1
    const appEscalations: Array<{ workSessionId: string; requestId: number; appName: string }> = []
    const setupEscalations: Array<{ workSessionId: string; requestId: number; steps: string[] }> =
      []
    const settledKeys: Array<{ workSessionId: string; key: string }> = []
    let mainId = ''

    const codexConfigs = new Map<string, ConfigOption[]>()
    const makeCodexConfig = (): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'workspace-write',
        choices: [
          { value: 'read-only', name: 'Read-only' },
          { value: 'workspace-write', name: 'Workspace write' },
          { value: 'agent', name: 'Agent' },
          { value: 'agent-full-access', name: 'Full access' },
        ],
      },
    ]
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      newSession: async () => {
        const sessionId = `acp-cu-${acpSeq++}`
        const config = makeCodexConfig()
        codexConfigs.set(sessionId, config)
        return { sessionId, config: structuredClone(config), commands: [] }
      },
      loadSession: async (sessionId: string) => ({
        config: structuredClone(codexConfigs.get(sessionId) ?? makeCodexConfig()),
        commands: [],
      }),
      setConfigOption: async (acpSessionId: string, optionId: string, value: string | boolean) => {
        const next = (codexConfigs.get(acpSessionId) ?? makeCodexConfig()).map((opt) =>
          opt.id === optionId ? ({ ...opt, value } as ConfigOption) : opt,
        )
        codexConfigs.set(acpSessionId, next)
        return structuredClone(next)
      },
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
    }
    const runtime = {
      agentId: 'codex' as const,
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
    const agents = {
      has: () => true,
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
    } as unknown as AgentManager
    const events = new Proxy({} as SessionEvents, {
      get: () => () => {},
    })

    const sessions: SessionManager = new SessionManager({
      platform: 'darwin',
      agents,
      projects: {
        has: (folder: string) => folder === proj,
        list: () => [{ path: proj, name: 'proj-cu', missing: false, lastOpenedAt: 1 }],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmp, () => {}),
      returned: returnedFile(tmp, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmp, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      settings: () => ({ startModes: {} }) as never,
      botWorkComputerAppRequested: (info) => {
        appEscalations.push({
          workSessionId: info.workSessionId,
          requestId: info.requestId,
          appName: info.app.name,
        })
        void sessions.mirrorComputerAppToBotMain(
          mainId,
          info.requestId,
          info.app,
          info.workSessionId,
          info.workSessionTitle,
        )
      },
      botWorkComputerSetupRequested: (info) => {
        setupEscalations.push({
          workSessionId: info.workSessionId,
          requestId: info.requestId,
          steps: info.steps,
        })
        void sessions.mirrorComputerSetupToBotMain(
          mainId,
          info.requestId,
          info.steps,
          info.workSessionId,
          info.workSessionTitle,
        )
      },
      botWorkComputerRequestSettled: (workSessionId, key) => {
        settledKeys.push({ workSessionId, key })
      },
    })

    try {
      await sessions.load()
      const bot = makeBot({ id: 'bot-cu', agentId: 'codex' })
      mainId = (
        await sessions.createBotMainSession({
          bot,
          workspaceDir: ws,
          workspaceScoped: true,
          title: bot.name,
        })
      ).sessionId
      const { sessionId: workId } = await sessions.createBotWorkSession({
        projectPath: proj,
        agentId: 'codex',
        model: null,
        prompt: 'Inspect Figma window',
        title: 'Inspect Figma',
        level: 'commands',
        bot: {
          botId: bot.id,
          role: 'work',
          botName: bot.name,
          botHandle: bot.handle,
          sourceKind: 'main',
        },
      })

      // 1. Computer app request on local bot_work mirrors into bot_main with workSessionId & workSessionTitle.
      sessions.computerAppAsked(workId, 41, { id: 'com.figma.desktop', name: 'Figma' })
      await vi.waitFor(() => expect(appEscalations).toHaveLength(1))
      const mainSnap1 = await sessions.snapshot(mainId)
      const mirroredApp = mainSnap1.entries.find(
        (e) => e.kind === 'computer_app' && e.requestId === 41,
      )
      expect(mirroredApp).toMatchObject({
        kind: 'computer_app',
        appName: 'Figma',
        workSessionId: workId,
        workSessionTitle: 'Dev · Inspect Figma',
        decision: null,
      })
      // User answers the mirrored card inside bot_main -> returns original requestId & settles both entries!
      expect(sessions.answerComputerApp(mainId, mirroredApp!.id, 'session')).toBe(41)
      sessions.computerAppSettled(41, 'session')
      const workSnap1 = await sessions.snapshot(workId)
      const mainSnap2 = await sessions.snapshot(mainId)
      expect(
        workSnap1.entries.find((e) => e.kind === 'computer_app' && e.requestId === 41),
      ).toMatchObject({ decision: 'session' })
      expect(
        mainSnap2.entries.find((e) => e.kind === 'computer_app' && e.requestId === 41),
      ).toMatchObject({ decision: 'session' })
      expect(settledKeys).toContainEqual({ workSessionId: workId, key: 'computer_app:41' })

      // 2. Computer setup request on local bot_work mirrors into bot_main, reflects step progress, and declines cleanly from bot_main.
      sessions.computerSetupAsked(workId, 42, ['enable', 'accessibility'])
      await vi.waitFor(() => expect(setupEscalations).toHaveLength(1))
      const mainSnap3 = await sessions.snapshot(mainId)
      const mirroredSetup = mainSnap3.entries.find(
        (e) => e.kind === 'computer_setup' && e.requestId === 42,
      )
      expect(mirroredSetup).toMatchObject({
        kind: 'computer_setup',
        steps: ['enable', 'accessibility'],
        workSessionId: workId,
        workSessionTitle: 'Dev · Inspect Figma',
        outcome: null,
      })
      sessions.computerSetupDone(42, ['enable'])
      expect(
        (await sessions.snapshot(mainId)).entries.find(
          (e) => e.kind === 'computer_setup' && e.requestId === 42,
        ),
      ).toMatchObject({ done: ['enable'] })
      expect(sessions.declineComputerSetup(mainId, mirroredSetup!.id)).toBe(42)
      sessions.computerSetupSettled(42, 'declined')
      expect(
        (await sessions.snapshot(workId)).entries.find(
          (e) => e.kind === 'computer_setup' && e.requestId === 42,
        ),
      ).toMatchObject({ outcome: 'declined' })
      expect(
        (await sessions.snapshot(mainId)).entries.find(
          (e) => e.kind === 'computer_setup' && e.requestId === 42,
        ),
      ).toMatchObject({ outcome: 'declined' })
      expect(settledKeys).toContainEqual({ workSessionId: workId, key: 'computer_setup:42' })
    } finally {
      sessions.shutdown()
      await sessions.flush()
    }
  })

  it('resolves botWorkFrom with level, isolates remote homeHostId from local bots, and stamps hostId fallback', async () => {
    const tmp = await tempFolder('kettu-bot-work-from-')
    const proj = path.join(tmp, 'proj')
    await mkdir(proj, { recursive: true })
    const botWorkFromCalls: Array<{ botId: string; requestId?: string; level?: string }> = []
    let acpSeq = 0
    const codexConfigs = new Map<string, ConfigOption[]>()
    const makeCodexConfig = (): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'workspace-write',
        choices: [
          { value: 'read-only', name: 'Read-only' },
          { value: 'workspace-write', name: 'Workspace write' },
          { value: 'agent', name: 'Agent' },
          { value: 'agent-full-access', name: 'Full access' },
        ],
      },
    ]
    const setModeCalls: Array<{ acpSessionId: string; value: string | boolean }> = []
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      newSession: async () => {
        const sessionId = `acp-${++acpSeq}`
        const config = makeCodexConfig()
        codexConfigs.set(sessionId, config)
        return { sessionId, config: structuredClone(config), commands: [] }
      },
      loadSession: async (sessionId: string) => ({
        config: structuredClone(codexConfigs.get(sessionId) ?? makeCodexConfig()),
        commands: [],
      }),
      setConfigOption: async (acpSessionId: string, optionId: string, value: string | boolean) => {
        setModeCalls.push({ acpSessionId, value })
        const next = (codexConfigs.get(acpSessionId) ?? makeCodexConfig()).map((opt) =>
          opt.id === optionId ? ({ ...opt, value } as ConfigOption) : opt,
        )
        codexConfigs.set(acpSessionId, next)
        return structuredClone(next)
      },
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
    }
    const runtime = {
      agentId: 'codex' as const,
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
    const agents = {
      has: () => true,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      name: () => 'Codex',
      isDisabled: () => false,
      signedIn: () => {},
      authRequired: () => {},
      hasContext: () => false,
      refreshLimits: async () => {},
    } as unknown as AgentManager
    const events = new Proxy({} as SessionEvents, {
      get: () => () => {},
    })
    const sessions = new SessionManager({
      platform: process.platform,
      agents,
      projects: {
        has: (folder: string) => folder === proj,
        list: () => [{ path: proj, name: 'proj', missing: false, lastOpenedAt: 1 }],
        find: (folder: string) =>
          folder === proj
            ? { path: proj, name: 'proj', missing: false, lastOpenedAt: 1 }
            : undefined,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmp, () => {}),
      returned: returnedFile(tmp, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmp, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      settings: () => ({ startModes: {} }) as never,
      botWorkFrom: (bot, level = 'commands') => {
        botWorkFromCalls.push({ botId: bot.botId, requestId: bot.requestId, level })
        return {
          sessionId: 'chat-origin-1',
          title: 'Issue #6594',
          bot: {
            id: bot.botId,
            name: 'Local Bot',
            avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
            level,
          },
        }
      },
    })
    try {
      await sessions.load()

      // 1. Local createBotWorkSession passes actual resolved level into botWorkFrom.
      const localWork = await sessions.createBotWorkSession({
        projectPath: proj,
        agentId: 'codex',
        model: null,
        prompt: 'Inspect repo',
        title: 'Local inspect',
        level: 'read',
        bot: {
          botId: 'shared-bot-id',
          role: 'work',
          requestId: 'req-local-1',
          homeHostId: null,
          botName: 'Local Bot',
          sourceKind: 'main',
        },
      })
      const localSnap = await sessions.snapshot(localWork.sessionId)
      const localPrompt = localSnap.entries.find((e) => e.kind === 'user')
      expect(localPrompt?.kind === 'user' ? localPrompt.from : undefined).toEqual({
        sessionId: 'chat-origin-1',
        title: 'Issue #6594',
        bot: {
          id: 'shared-bot-id',
          name: 'Local Bot',
          avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
          level: 'read',
        },
      })
      expect(botWorkFromCalls).toEqual([
        { botId: 'shared-bot-id', requestId: 'req-local-1', level: 'read' },
      ])

      // 2. Explicit params.from overrides botWorkFrom directly.
      const explicitFrom = {
        sessionId: 'chat-explicit',
        title: 'Explicit Chat',
        bot: {
          id: 'shared-bot-id',
          name: 'Explicit Bot',
          avatar: { kind: 'preset' as const, preset: 'whale' as const, palette: 'cyan' as const },
          level: 'full' as const,
        },
      }
      const explicitWork = await sessions.createBotWorkSession({
        projectPath: proj,
        agentId: 'codex',
        model: null,
        prompt: 'Run task',
        title: 'Explicit work',
        level: 'full',
        bot: {
          botId: 'shared-bot-id',
          role: 'work',
          requestId: 'req-local-2',
          homeHostId: null,
          botName: 'Explicit Bot',
          sourceKind: 'main',
        },
        from: explicitFrom,
      })
      const explicitSnap = await sessions.snapshot(explicitWork.sessionId)
      const explicitPrompt = explicitSnap.entries.find((e) => e.kind === 'user')
      expect(explicitPrompt?.kind === 'user' ? explicitPrompt.from : undefined).toEqual(
        explicitFrom,
      )
      expect(botWorkFromCalls).toHaveLength(1)

      // 3. Remote-dispatched work session with homeHostId != null never queries local botWorkFrom
      // even when botId collides with a synced local Bot, and stamps hostId + resolved level.
      const remoteCreated = await sessions.create({
        agentId: 'codex',
        projectPath: proj,
        prompt: [{ type: 'text', text: 'Remote prompt without from' }],
        title: 'Remote work',
        scope: { level: 'read', web: false },
        bot: {
          botId: 'shared-bot-id',
          role: 'work',
          requestId: 'req-remote-1',
          homeHostId: 'host-remote-origin',
          botName: 'Remote Bot',
          sourceKind: 'main',
        },
      })
      const remoteSnap = await sessions.snapshot(remoteCreated.id)
      const remotePrompt = remoteSnap.entries.find((e) => e.kind === 'user')
      expect(remotePrompt?.kind === 'user' ? remotePrompt.from : undefined).toEqual({
        sessionId: '',
        title: 'Remote Bot',
        hostId: 'host-remote-origin',
        bot: {
          id: 'shared-bot-id',
          name: 'Remote Bot',
          level: 'read',
        },
      })
      expect(botWorkFromCalls).toHaveLength(1)

      // 4. Follow-up sendFromTool on a bot_private work session preserves from.bot without
      // lowering the session's own mode.
      const modeCallsBeforeFollowUp = setModeCalls.length
      const followUpFrom = {
        sessionId: 'chat-explicit',
        title: 'Explicit Chat',
        bot: {
          id: 'shared-bot-id',
          name: 'Explicit Bot',
          avatar: { kind: 'preset' as const, preset: 'whale' as const, palette: 'cyan' as const },
          level: 'commands' as const,
        },
      }
      await sessions.sendFromTool(explicitWork.sessionId, 'Follow-up step', followUpFrom, false)
      const afterFollowUp = await sessions.snapshot(explicitWork.sessionId)
      const userEntries = afterFollowUp.entries.filter((e) => e.kind === 'user')
      expect(userEntries).toHaveLength(2)
      expect(userEntries[1]?.kind === 'user' ? userEntries[1].from : undefined).toEqual(
        followUpFrom,
      )
      expect(setModeCalls).toHaveLength(modeCallsBeforeFollowUp)
    } finally {
      sessions.shutdown()
      await sessions.flush()
    }
  })

  async function handoffHarness() {
    const tmp = await tempFolder('kettu-handoff-7976-')
    const proj = path.join(tmp, 'proj')
    await mkdir(proj, { recursive: true })

    let acpSeq = 0
    const promptsByAcp = new Map<string, string[]>()
    const gates = new Map<string, Promise<void>>()
    const acpToReply = new Map<string, string>()
    let botManagerRef: BotManager | null = null
    let holdWorkPrompt: Promise<void> | null = null
    let releaseWorkPrompt: (() => void) | null = null
    const armWorkGate = () => {
      holdWorkPrompt = new Promise<void>((resolve) => {
        releaseWorkPrompt = resolve
      })
    }
    const releaseWorkGate = () => {
      const done = releaseWorkPrompt
      holdWorkPrompt = null
      releaseWorkPrompt = null
      done?.()
    }

    const codexMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'workspace-write',
      choices: [
        { value: 'read-only', name: 'Read only' },
        { value: 'workspace-write', name: 'Workspace write' },
        { value: 'agent', name: 'Auto' },
        { value: 'agent-full-access', name: 'Full access' },
      ],
    }
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      newSession: async () => ({
        sessionId: `acp-7976-${++acpSeq}`,
        config: [structuredClone(codexMode)],
        commands: [],
      }),
      loadSession: async () => ({ config: [structuredClone(codexMode)], commands: [] }),
      setConfigOption: async (_acpId: string, optionId: string, value: string | boolean) => [
        { ...structuredClone(codexMode), ...(optionId === 'mode' ? { value } : {}) },
      ],
      prompt: async (acpId: string, blocks: Array<{ type: string; text?: string }>) => {
        const text = blocks.map((b) => b.text ?? '').join('\n')
        promptsByAcp.set(acpId, [...(promptsByAcp.get(acpId) ?? []), text])
        const gate = gates.get(acpId) ?? holdWorkPrompt
        if (gate) await gate
        if (!acpToReply.has(acpId)) {
          acpToReply.set(acpId, `Reply from ${acpId}`)
        }
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
    }
    const runtime = {
      agentId: 'codex' as const,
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
    const agents = {
      has: () => true,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      name: () => 'Codex',
      isDisabled: () => false,
      signedIn: () => {},
      authRequired: () => {},
      hasContext: () => false,
      refreshLimits: async () => {},
    } as unknown as AgentManager

    const events = new Proxy(
      {
        summary: (summary: {
          id: string
          status: SessionSummary['status']
          permissionCount: number
          directPermissionCount?: number
          error?: string | null
          branch: string | null
          archivedAt: number | null
          origin: SessionSummary['origin']
          workPending?: boolean
          lastTurn?: SessionSummary['lastTurn']
          interrupted?: SessionSummary['interrupted']
        }) => {
          void botManagerRef?.onLocalSessionUpdate({
            sessionId: summary.id,
            status: summary.status,
            permissionCount: summary.permissionCount,
            ...(summary.directPermissionCount !== undefined
              ? { directPermissionCount: summary.directPermissionCount }
              : {}),
            error: summary.error ?? null,
            branch: summary.branch,
            archivedAt: summary.archivedAt,
            origin: summary.origin,
            workPending: summary.workPending === true,
            lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
            lastTurnReason: summary.lastTurn?.reason ?? null,
            interrupted: summary.interrupted ?? null,
          })
        },
      } as unknown as SessionEvents,
      {
        get: (target, prop) => (prop in target ? target[prop as keyof SessionEvents] : () => {}),
      },
    )

    const sessions = new SessionManager({
      platform: process.platform,
      agents,
      projects: {
        has: (folder: string) => folder === proj,
        list: () => [{ path: proj, name: 'proj', missing: false, lastOpenedAt: 1 }],
        find: (folder: string) =>
          folder === proj
            ? { path: proj, name: 'proj', missing: false, lastOpenedAt: 1 }
            : undefined,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmp, () => {}),
      returned: returnedFile(tmp, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmp, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      settings: () => ({ startModes: {}, startedSessions: { reports: 10 } }) as never,
      botWorkReportsTo: (workSessionId, callerSessionId) =>
        botManagerRef?.reportsWorkSessionTo(null, workSessionId, callerSessionId) ?? false,
      botWorkHasActiveRequest: (id) => botManagerRef?.hasActiveRequestForWorkSession(id) ?? false,
      botWorkHasUnfinishedRequest: (id) =>
        botManagerRef?.hasUnfinishedRequestForWorkSession(id) ?? false,
      botWorkFrom: (bot, level) => botManagerRef?.workFrom(bot, level) ?? null,
    })

    const repliesBySession = new Map<string, string>()
    const botManager = new QuietBotManager({
      userDataPath: tmp,
      platform: process.platform,
      homeDir: tmp,
      hostName: () => 'Test Mac',
      settings: makeSettings,
      projects: () => [{ path: proj, name: 'proj', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent('codex', 'Codex')],
      sessions: {
        createMainSession: (params) => sessions.createBotMainSession(params),
        createWorkSession: (params) => sessions.createBotWorkSession(params),
        sendMessage: async (sid, content, options) => {
          const { portId, device, ...queueOptions } = options ?? {}
          await sessions.queue(
            sid,
            content,
            portId,
            device,
            undefined,
            Object.keys(queueOptions).length > 0 ? queueOptions : undefined,
          )
        },
        deliverReport: (sid, text, from) => sessions.deliverBotReport(sid, text, from),
        readLatestReply: async (sid) => {
          const explicit = repliesBySession.get(sid)
          if (explicit !== undefined) return explicit
          const snap = await sessions.snapshot(sid)
          const acpId = snap.session.acpSessionId
          return (acpId && acpToReply.get(acpId)) || 'Completed work reply'
        },
        archiveSession: async (sid) => {
          await sessions.archive(sid, true)
        },
        deleteSession: async (sid) => {
          await sessions.delete(sid)
        },
        botRefOf: (sid) => sessions.botRefOf(sid),
        countBotWorkSessions: () => 0,
        isSessionRunning: (sid) => sessions.summary(sid).status === 'running',
        refreshRelease: (sid) => sessions.refreshSessionRelease(sid),
        upsertReceiptJob: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
      },
      emit: () => {},
      log: () => {},
      reportDebounceMs: 10,
    })
    botManagerRef = botManager

    return {
      botManager,
      sessions,
      proj,
      promptsByAcp,
      repliesBySession,
      armWorkGate,
      releaseWorkGate,
      gates,
    }
  }

  it('waits for send_message to an earlier handoff child and delivers only the resumed answer (#14508)', async () => {
    const { botManager, sessions, proj, repliesBySession, armWorkGate, releaseWorkGate, gates } =
      await handoffHarness()
    const childGate = Promise.withResolvers<void>()
    try {
      await sessions.load()
      await botManager.load()
      const botA = await botManager.create({
        name: 'Bot A',
        handle: 'bot-a',
        agentId: 'codex',
        grants: [],
      })
      const botB = await botManager.create({
        name: 'Bot B',
        handle: 'bot-b',
        agentId: 'codex',
        grants: [{ kind: 'project', hostId: null, path: proj, level: 'read' }],
      })
      const { sessionId } = await botManager.sendMain({ botId: botA.id, text: 'Coordinate' })
      await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('ready'))
      const handoff = async (title: string) => {
        armWorkGate()
        const h = await botManager.handoff({ botId: botB.id, sessionId, title, text: title })
        const id = h.botSessionId!
        await vi.waitFor(() => expect(sessions.summary(id).status).toBe('running'))
        return { sessionId: id, project: '' }
      }
      const request = async (id: string) =>
        (await botManager.list()).requests.find((item) => item.sessionId === id)!
      const answers = async () =>
        (await sessions.snapshot(sessionId)).entries.flatMap((entry) =>
          entry.kind === 'user' && entry.from?.handoff ? [entry.from.handoff.result] : [],
        )
      const deps: Partial<SessionToolsDeps> = {
        info: (id) => sessions.sessionInfo(id),
        name: () => 'Bot B',
        starterRank: (id) => sessions.starterRank(id),
        botIdOfSession: (id) => sessions.botIdOfSession(id),
        botSender: (id) => botManager.senderOf(id),
        botFolderWork: (id) => botManager.isFolderWorkSession(id),
        botReportsWorkTo: (...args) => botManager.reportsWorkSessionTo(...args),
        handoffFollowUp: (...args) => botManager.handoffFollowUp(...args),
        rearmBotWork: (...args) => botManager.rearmForRework(...args),
        send: (...args) => sessions.sendFromTool(...args),
        sendFromBot: (...args) => sessions.sendFromBot(...args),
        botUserSessionLevel: () => 'read',
        botDispatch: async (p) => {
          expect(p.fromFolderWork).toBe(true)
          const child = await botManager.dispatch({
            botId: p.botId,
            targetHostId: p.hostId,
            projectPath: p.projectPath,
            title: p.title,
            prompt: p.prompt,
            parentSessionId: p.sourceSessionId,
          })
          return { ...child, requestId: child.id }
        },
      }
      const tools = new SessionTools({
        ...deps,
        dispatcher: {
          localTarget: async () => ({ hostId: null, platform: process.platform }),
          resolveProject: () => ({ path: proj }),
        },
      } as unknown as SessionToolsDeps)
      const first = await handoff('Initial work')
      const started = await tools.call(first, 'start_session', {
        project: proj,
        prompt: 'Inspect files',
      })
      expect(started.isError, JSON.stringify(started.content)).toBeUndefined()
      const child = String(started.structuredContent?.id)
      expect((await request(child)).parentRequestId).toBe((await request(first.sessionId)).id)
      expect(botManager.reportsWorkSessionTo(null, child, first.sessionId)).toBe(true)
      await vi.waitFor(() => expect(sessions.summary(child).status).toBe('running'))
      const acp = (await sessions.snapshot(child)).session.acpSessionId!
      repliesBySession.set(first.sessionId, 'First answer')
      releaseWorkGate()
      await vi.waitFor(async () => expect(await answers()).toEqual(['First answer']))
      expect((await request(first.sessionId)).status).toBe('delivered')
      expect(botManager.reportsWorkSessionTo(null, child, first.sessionId)).toBe(false)

      const second = await handoff('Revisit the files')
      expect(botManager.reportsWorkSessionTo(null, child, second.sessionId)).toBe(false)
      gates.set(acp, childGate.promise)
      const sent = await tools.call(second, 'send_message', { id: child, text: 'Revise the patch' })
      expect(sent.isError, JSON.stringify(sent.content)).toBeUndefined()
      await vi.waitFor(() => expect(sessions.summary(child).status).toBe('running'))
      repliesBySession.set(second.sessionId, 'Waiting for revision')
      releaseWorkGate()
      await vi.waitFor(() => expect(sessions.summary(second.sessionId).status).toBe('ready'))
      expect(sessions.summary(second.sessionId).workPending).toBe(true)
      expect((await request(second.sessionId)).status).toBe('running')
      expect(await answers()).toEqual(['First answer'])

      repliesBySession.set(second.sessionId, 'Revised answer')
      childGate.resolve()
      await vi.waitFor(async () =>
        expect(await answers()).toEqual(['First answer', 'Revised answer']),
      )
      const resumed = await sessions.snapshot(second.sessionId)
      expect(
        resumed.entries.filter(
          (e) => e.kind === 'user' && e.from?.sessionId === child && e.from.ended,
        ),
      ).toHaveLength(1)
      expect((await request(second.sessionId)).status).toBe('delivered')
    } finally {
      releaseWorkGate()
      childGate.resolve()
      await botManager.dispose()
      sessions.shutdown()
      await sessions.flush()
    }
  })

  it('routes cross-bot handoff completion strictly to caller without leaking reportTurn into target Bot main or promoted sibling chat, while preserving owner bot_work reporting (#7976)', async () => {
    const {
      botManager,
      sessions,
      proj,
      promptsByAcp,
      repliesBySession,
      armWorkGate,
      releaseWorkGate,
    } = await handoffHarness()

    try {
      await sessions.load()
      await botManager.load()

      const botA = await botManager.create({
        name: 'Bot A',
        handle: 'bot-a-7976',
        agentId: 'codex',
        grants: [],
      })
      const botB = await botManager.create({
        name: 'Bot B',
        handle: 'bot-b-7976',
        agentId: 'codex',
        grants: [{ kind: 'project', hostId: null, path: proj, level: 'read' }],
      })

      const { sessionId: botAMainId } = await botManager.sendMain({
        botId: botA.id,
        text: 'Ask Bot B for help',
      })
      const { sessionId: botBMainId } = await botManager.sendMain({
        botId: botB.id,
        text: 'Bot B personal main chat',
      })
      await vi.waitFor(() => {
        expect(sessions.summary(botAMainId).status).toBe('ready')
        expect(sessions.summary(botBMainId).status).toBe('ready')
      })

      const botBSibling = await botManager.openSiblingChat({
        callerSessionId: botBMainId,
        title: 'Bot B Personal Sibling',
        brief: 'Separate sibling chat',
        startTurn: true,
      })
      await vi.waitFor(() => {
        expect(sessions.summary(botBSibling.sessionId).status).toBe('ready')
      })

      const botBMainSnapBefore = await sessions.snapshot(botBMainId)
      const botBSiblingSnapBefore = await sessions.snapshot(botBSibling.sessionId)
      const botBMainEntriesBefore = botBMainSnapBefore.entries.length
      const botBSiblingEntriesBefore = botBSiblingSnapBefore.entries.length
      const botBMainPromptsBefore = (
        promptsByAcp.get(botBMainSnapBefore.session.acpSessionId!) ?? []
      ).length
      const botBSiblingPromptsBefore = (
        promptsByAcp.get(botBSiblingSnapBefore.session.acpSessionId!) ?? []
      ).length

      // 1. Bot A hands off to Bot B while Bot B has an active mainSessionId.
      armWorkGate()
      const h1 = await botManager.handoff({
        botId: botB.id,
        sessionId: botAMainId,
        title: 'Handoff round 1',
        text: 'Investigate handoff issue #1',
      })
      repliesBySession.set(h1.botSessionId!, 'Handoff #1 result for Bot A')
      releaseWorkGate()

      await vi.waitFor(async () => {
        const snapA = await sessions.snapshot(botAMainId)
        expect(
          snapA.entries.some(
            (e) =>
              e.kind === 'user' &&
              e.from?.handoff?.title === 'Handoff round 1' &&
              e.from.handoff.status === 'completed' &&
              e.from.handoff.result?.includes('Handoff #1 result for Bot A'),
          ),
        ).toBe(true)
      })
      await new Promise((resolve) => setTimeout(resolve, 120))

      // Zero reportTurn / wakeup leakage into Bot B's main or sibling chat.
      const botBMainAfter1 = await sessions.snapshot(botBMainId)
      const botBSiblingAfter1 = await sessions.snapshot(botBSibling.sessionId)
      expect(botBMainAfter1.entries).toHaveLength(botBMainEntriesBefore)
      expect(botBMainAfter1.session.queue).toEqual([])
      expect(promptsByAcp.get(botBMainAfter1.session.acpSessionId!) ?? []).toHaveLength(
        botBMainPromptsBefore,
      )
      expect(botBSiblingAfter1.entries).toHaveLength(botBSiblingEntriesBefore)
      expect(botBSiblingAfter1.session.queue).toEqual([])
      expect(promptsByAcp.get(botBSiblingAfter1.session.acpSessionId!) ?? []).toHaveLength(
        botBSiblingPromptsBefore,
      )

      // 2. Archive Bot B's original main chat so syncDefaultChat() promotes the sibling chat.
      const storedB = await botManager.get(botB.id)
      const origMain = storedB.chats!.find((c) => c.sessionId === botBMainId)!
      await botManager.archiveChat(botB.id, origMain.id)
      expect((await botManager.get(botB.id)).mainSessionId).toBe(botBSibling.sessionId)

      armWorkGate()
      const h2 = await botManager.handoff({
        botId: botB.id,
        sessionId: botAMainId,
        title: 'Handoff round 2',
        text: 'Investigate handoff issue #2',
      })
      repliesBySession.set(h2.botSessionId!, 'Handoff #2 result for Bot A')
      releaseWorkGate()

      await vi.waitFor(async () => {
        const snapA = await sessions.snapshot(botAMainId)
        expect(
          snapA.entries.some(
            (e) =>
              e.kind === 'user' &&
              e.from?.handoff?.title === 'Handoff round 2' &&
              e.from.handoff.status === 'completed' &&
              e.from.handoff.result?.includes('Handoff #2 result for Bot A'),
          ),
        ).toBe(true)
      })
      await new Promise((resolve) => setTimeout(resolve, 120))

      // Promoted sibling chat (now mainSessionId) must still receive ZERO leaked wakeups.
      const botBSiblingAfter2 = await sessions.snapshot(botBSibling.sessionId)
      expect(botBSiblingAfter2.entries).toHaveLength(botBSiblingEntriesBefore)
      expect(botBSiblingAfter2.session.queue).toEqual([])
      expect(promptsByAcp.get(botBSiblingAfter2.session.acpSessionId!) ?? []).toHaveLength(
        botBSiblingPromptsBefore,
      )

      // 3. Regular Bot B owner-initiated bot_work still properly reports back to Bot B's chat
      // via BotManager ([Bot work report]) without any duplicate generic reportTurn message.
      armWorkGate()
      const ownerWork = await botManager.dispatch({
        botId: botB.id,
        targetHostId: null,
        projectPath: proj,
        title: 'Owner repo check',
        prompt: 'Inspect repository files',
        source: { kind: 'main', sessionId: botBSibling.sessionId },
      })
      repliesBySession.set(ownerWork.sessionId!, 'Owner check summary')
      releaseWorkGate()

      await vi.waitFor(async () => {
        const snapSibling = await sessions.snapshot(botBSibling.sessionId)
        expect(
          snapSibling.entries.some(
            (e) =>
              e.kind === 'user' &&
              e.content.some(
                (block) =>
                  block.type === 'text' &&
                  block.text.includes('[Bot work report — 1 item finished]'),
              ),
          ),
        ).toBe(true)
      })
      await new Promise((resolve) => setTimeout(resolve, 120))

      const finalSiblingSnap = await sessions.snapshot(botBSibling.sessionId)
      const genericReportEntries = finalSiblingSnap.entries.filter(
        (e) =>
          e.kind === 'user' &&
          e.content.some(
            (block) => block.type === 'text' && block.text.includes('Kettu: the turn (round'),
          ),
      )
      expect(genericReportEntries).toEqual([])
    } finally {
      releaseWorkGate()
      await botManager.dispose()
      sessions.shutdown()
      await sessions.flush()
    }
  })

  it('enforces realpath authorizedRoots containment on remote SessionManager.create and end-to-end Bot dispatch (#8109)', async () => {
    const tmp = await tempFolder('kettu-8109-remote-')
    const base = await realpath(tmp)
    const remoteUserData = path.join(base, 'remote-user-data')
    const homeUserData = path.join(base, 'home-user-data')
    const remoteRoot = path.join(base, 'srv')
    const appDir = path.join(remoteRoot, 'app')
    const subDir = path.join(appDir, 'packages', 'core')
    const gitDir = path.join(appDir, '.git')
    const outsideDir = path.join(remoteRoot, 'outside')
    const outsideNested = path.join(outsideDir, 'nested')
    const linkToApp = path.join(remoteRoot, 'link-app')
    const escapeLink = path.join(appDir, 'escape')
    const brokenLink = path.join(appDir, 'broken')
    const internalAlias = path.join(appDir, 'alias')
    const sneakyGitLink = path.join(appDir, 'sneaky-git')

    await Promise.all([
      mkdir(remoteUserData, { recursive: true }),
      mkdir(homeUserData, { recursive: true }),
      mkdir(subDir, { recursive: true }),
      mkdir(gitDir, { recursive: true }),
      mkdir(outsideNested, { recursive: true }),
    ])
    await symlink(appDir, linkToApp)
    await symlink(outsideDir, escapeLink)
    await symlink(path.join(outsideDir, 'does-not-exist'), brokenLink)
    await symlink(subDir, internalAlias)
    await symlink(gitDir, sneakyGitLink)

    const platform =
      process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const realProjects = new Projects({
      file: projectsFile(remoteUserData, () => {}),
      platform,
    })
    await realProjects.add(appDir)

    let acpSeq = 1
    const remoteConfigs = new Map<string, ConfigOption[]>()
    const makeModeConfig = (): ConfigOption[] => [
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
    const newSessionSpy = vi.fn(async () => {
      const sessionId = `remote-acp-${acpSeq++}`
      const config = makeModeConfig()
      remoteConfigs.set(sessionId, config)
      return {
        sessionId,
        config: structuredClone(config),
        commands: [],
      }
    })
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
      connection: {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        register: () => {},
        unregister: () => {},
        newSession: newSessionSpy,
        loadSession: async (sessionId: string) => ({
          config: structuredClone(remoteConfigs.get(sessionId) ?? makeModeConfig()),
          commands: [],
        }),
        setConfigOption: async (acpId: string, optionId: string, value: string | boolean) => {
          const next = (remoteConfigs.get(acpId) ?? makeModeConfig()).map((opt) =>
            opt.id === optionId ? ({ ...opt, value } as ConfigOption) : opt,
          )
          remoteConfigs.set(acpId, next)
          return structuredClone(next)
        },
        prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
        cancel: async () => {},
        closeSession: async () => {},
      },
    }
    const events = new Proxy({} as SessionEvents, {
      get: () => () => {},
    })
    const remoteSessions = new SessionManager({
      platform,
      userDataPath: remoteUserData,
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
      projects: realProjects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(remoteUserData, () => {}),
      returned: returnedFile(remoteUserData, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(remoteUserData, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      settings: () => makeSettings(),
    })

    const botRef = (requestId: string) => ({
      botId: 'bot-8109',
      role: 'work' as const,
      requestId,
      homeHostId: 'home-1',
      botName: 'RemoteBot',
      botHandle: 'remotebot',
      sourceKind: 'main' as const,
    })

    try {
      // 1. Direct remote SessionManager.create rejects symlink escape, nested escape, broken
      //    symlink, `..` traversal, secret symlink target, missing root, and empty authorizedRoots.
      const rejectedCases: Array<{
        projectPath: string
        authorizedRoots: string[]
        code: 'forbidden' | 'invalid_params'
      }> = [
        { projectPath: escapeLink, authorizedRoots: [appDir], code: 'forbidden' },
        {
          projectPath: path.join(escapeLink, 'nested'),
          authorizedRoots: [appDir],
          code: 'forbidden',
        },
        { projectPath: brokenLink, authorizedRoots: [appDir], code: 'forbidden' },
        {
          projectPath: `${appDir}/escape/../outside`,
          authorizedRoots: [appDir],
          code: 'forbidden',
        },
        {
          projectPath: `${appDir}/packages/../packages/core`,
          authorizedRoots: [appDir],
          code: 'forbidden',
        },
        { projectPath: sneakyGitLink, authorizedRoots: [appDir], code: 'forbidden' },
        {
          projectPath: subDir,
          authorizedRoots: [path.join(remoteRoot, 'nonexistent-root')],
          code: 'forbidden',
        },
        { projectPath: subDir, authorizedRoots: [], code: 'invalid_params' },
      ]

      for (const [idx, c] of rejectedCases.entries()) {
        await expect(
          remoteSessions.create({
            agentId: 'claude-code',
            projectPath: c.projectPath,
            registerProject: false,
            authorizedRoots: c.authorizedRoots,
            scope: { level: 'commands', web: true },
            bot: botRef(`req-reject-${idx}`),
            title: `Reject ${idx}`,
          }),
        ).rejects.toSatisfy((err: unknown) => err instanceof HostError && err.code === c.code)
      }
      expect(newSessionSpy).not.toHaveBeenCalled()
      expect(remoteSessions.list()).toHaveLength(0)

      // 2. Legitimate subdirectory, internal symlink, and symlinked project root succeed.
      const legitSub = await remoteSessions.create({
        agentId: 'claude-code',
        projectPath: subDir,
        registerProject: false,
        authorizedRoots: [appDir],
        scope: { level: 'commands', web: true },
        bot: botRef('req-legit-sub'),
        title: 'Legit subdir',
      })
      expect(legitSub.projectPath).toBe(subDir)

      const legitInternal = await remoteSessions.create({
        agentId: 'claude-code',
        projectPath: internalAlias,
        registerProject: false,
        authorizedRoots: [appDir],
        scope: { level: 'commands', web: true },
        bot: botRef('req-legit-internal'),
        title: 'Legit internal symlink',
      })
      expect(legitInternal.projectPath).toBe(subDir)

      const legitLinkedRoot = await remoteSessions.create({
        agentId: 'claude-code',
        projectPath: path.join(linkToApp, 'packages', 'core'),
        registerProject: false,
        authorizedRoots: [linkToApp],
        scope: { level: 'commands', web: true },
        bot: botRef('req-legit-linked-root'),
        title: 'Legit symlinked root',
      })
      expect(legitLinkedRoot.projectPath).toBe(subDir)

      // 3. End-to-end BotManager -> dispatchRemoteBotSession -> validate -> remote SessionManager:
      const remoteHostId = '0123456789abcdef0123456789abcdef'
      let remoteFeatures: string[] = [
        LOAD_FEATURE,
        SESSION_SCOPE_FEATURE,
        SESSION_AUTHORIZED_ROOT_FEATURE,
      ]
      const makeRemoteHostStatus = (): HostStatus => ({
        id: remoteHostId,
        publicKey: 'AAAA',
        name: 'Remote Linux',
        platform,
        version: '0.1.87',
        addresses: [],
        deviceName: 'Mac',
        addedAt: 1,
        lastOnlineAt: 2,
        removed: false,
        connection: { state: 'online', relay: 'https://relay.kettu.sh', features: remoteFeatures },
      })
      const remoteCreateValidator = createValidators(platform)['sessions.create']
      const remoteCallHost = vi.fn(async (_hostId: string, method: string, payload: unknown) => {
        if (method === 'sessions.create') {
          const validated = remoteCreateValidator(payload)
          return remoteSessions.create(validated)
        }
        throw new HostError('unknown_method', `Unexpected method ${method}`)
      })

      const homeMgr = new QuietBotManager({
        userDataPath: homeUserData,
        platform,
        hostName: () => 'Home Mac',
        settings: () => makeSettings(),
        sessions: {
          createMainSession: async () => ({ sessionId: 'main-e2e' }),
          createWorkSession: async () => ({ sessionId: 'local-unused', branch: null }),
          sendMessage: async () => {},
          readLatestReply: async () => null,
          archiveSession: async () => {},
          deleteSession: async () => {},
          isSessionRunning: () => false,
          countBotWorkSessions: () => 0,
          upsertReceiptJob: () => {},
          addHandoffEntry: () => null,
          updateHandoffEntry: () => {},
        },
        agents: () => [
          {
            id: 'claude-code',
            name: 'Claude Code',
            state: 'ready',
            installed: true,
            kettuServer: { runs: true },
            capabilities: { mcpHttp: true },
          } as unknown as AgentStatus,
        ],
        projects: () => [],
        remote: async (call) => {
          if (call.kind === 'list_targets') {
            return {
              ok: true,
              data: [
                {
                  hostId: remoteHostId,
                  name: 'Remote Linux',
                  platform,
                  online: true,
                  self: false,
                  projects: [{ path: appDir, name: 'app' }],
                  agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                  load: { cpuPct: 10, memPct: 20, workingSessions: 0 },
                },
              ],
            }
          }
          if (call.kind === 'dispatch_session') {
            return dispatchRemoteBotSession({
              call,
              host: makeRemoteHostStatus(),
              callHost: remoteCallHost,
            })
          }
          return { ok: true, data: null }
        },
        emit: () => {},
        log: () => {},
      })

      try {
        await homeMgr.load()
        const bot = await homeMgr.create({
          name: 'RemoteSecBot',
          handle: 'remotesec',
          agentId: 'claude-code',
          chatLevel: 'full',
          grants: [
            { kind: 'project', hostId: remoteHostId, path: appDir, name: 'app', level: 'full' },
          ],
        })

        // 3a. Remote symlink escape is rejected on the remote host; no session is created.
        const countBeforeEscape = remoteSessions.list().length
        const escapeReq = await homeMgr.dispatch({
          botId: bot.id,
          targetHostId: remoteHostId,
          projectPath: escapeLink,
          title: 'Remote escape',
          prompt: 'Read outside',
          source: { kind: 'main' },
        })
        expect(escapeReq.status).toBe('failed')
        expect(escapeReq.sessionId).toBeNull()
        expect(escapeReq.error).toMatch(/authorized root/i)
        expect(remoteSessions.list()).toHaveLength(countBeforeEscape)

        // 3b. Legitimate remote subdirectory succeeds end-to-end.
        const okReq = await homeMgr.dispatch({
          botId: bot.id,
          targetHostId: remoteHostId,
          projectPath: subDir,
          title: 'Remote legit subdir',
          prompt: 'Run tests',
          source: { kind: 'main' },
        })
        expect({ status: okReq.status, error: okReq.error }).toEqual({
          status: 'running',
          error: null,
        })
        expect(okReq.sessionId).toBeTruthy()
        expect(okReq.authorizedRoots).toEqual([appDir])
        expect(remoteSessions.list()).toHaveLength(countBeforeEscape + 1)

        // 3c. Older remote host without SESSION_AUTHORIZED_ROOT_FEATURE fails closed before
        //     ever calling sessions.create.
        remoteFeatures = [LOAD_FEATURE, SESSION_SCOPE_FEATURE]
        remoteCallHost.mockClear()
        const oldHostReq = await homeMgr.dispatch({
          botId: bot.id,
          targetHostId: remoteHostId,
          projectPath: path.join(appDir, 'packages'),
          title: 'Remote old host',
          prompt: 'Run tests',
          source: { kind: 'main' },
        })
        expect(oldHostReq.status).toBe('failed')
        expect(oldHostReq.sessionId).toBeNull()
        expect(oldHostReq.error).toMatch(/upgrade kettu/i)
        expect(remoteCallHost).not.toHaveBeenCalled()
      } finally {
        await homeMgr.dispose()
      }
    } finally {
      remoteSessions.shutdown()
      await remoteSessions.flush()
    }
  })
})

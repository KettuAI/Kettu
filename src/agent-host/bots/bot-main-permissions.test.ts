import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  agent,
  methods,
  type AgentContext,
  type CreateElicitationResponse,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ANTIGRAVITY_FULL_ACCESS } from '@shared/agents'
import { DEFAULT_BOT_LIMITS, type Bot, type BotGrantLevel } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import {
  threadFromSnapshot,
  type ConfigOption,
  type FromSession,
  type PermissionOption,
  type StopReason,
  type ToolEntry,
} from '@shared/thread'
import { turnPhase } from '@shared/turn-phase'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import type { AgentManager } from '../agents'
import type { PermissionRequest, PromptBlock, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import {
  SESSION_TIMINGS,
  type BotWorkPermissionSnapshot,
  type SessionEvents,
} from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { BotManager } from './manager'
import { BotStorage } from './storage'
import { BotTools, HANDOFF_TO_BOT } from './tools'

const ALLOW_AND_DENY: PermissionOption[] = [
  { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
]

function makeToolPermissionRequest(
  id: string,
  toolKind: ToolEntry['toolKind'],
  locations: string[],
): PermissionRequest {
  const entry: ToolEntry = {
    kind: 'tool',
    id,
    title: `${toolKind} tool`,
    toolKind,
    status: 'pending',
    content: [],
    locations: locations.map((p) => ({ path: p })),
    permission: null,
    permissionResult: null,
  }
  return {
    toolCallId: `call-${id}`,
    toolEntryId: id,
    options: ALLOW_AND_DENY,
    output: {
      patches: [{ op: 'entry.add', entry }],
      effects: [],
    },
  }
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-aabbcc112233',
    name: 'Dev Lead',
    handle: 'dev',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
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

describe("A Bot main chat's permissions in its workspace", () => {
  let tmpDir: string
  let workspaceDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-perm-'))
    workspaceDir = path.join(tmpDir, 'bots', 'bot-aabbcc112233', 'workspace')
    projectDir = path.join(tmpDir, 'real-project')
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

  function createHarness(options?: {
    botMainScope?: ConstructorParameters<typeof SessionManager>[0]['botMainScope']
    botChatLevel?: ConstructorParameters<typeof SessionManager>[0]['botChatLevel']
    botChatCeiling?: ConstructorParameters<typeof SessionManager>[0]['botChatCeiling']
    botReadRoots?: ConstructorParameters<typeof SessionManager>[0]['botReadRoots']
    botWriteRoots?: ConstructorParameters<typeof SessionManager>[0]['botWriteRoots']
    botWorkPermissionRequested?: ConstructorParameters<
      typeof SessionManager
    >[0]['botWorkPermissionRequested']
    initialConfig?: ConfigOption[]
    agentId?: Bot['agentId']
    agents?: HostSettings['agents']
    startModes?: Partial<Record<Bot['agentId'], string>>
    offersFullAccess?: (agentId: Bot['agentId']) => boolean
    worktrees?: ConstructorParameters<typeof SessionManager>[0]['worktrees']
    releaseHiddenMs?: number
    strictPermissions?: () => boolean
    onPrompt?: (acpSessionId: string) => void | Promise<void>
  }) {
    let target: SessionTarget | null = null
    let currentConfig: ConfigOption[] = options?.initialConfig
      ? structuredClone(options.initialConfig)
      : []
    const setConfigCalls: { optionId: string; value: string | boolean }[] = []
    const newSessionCalls: {
      cwd: string
      fullAccess?: boolean
      additionalDirectories?: readonly string[]
    }[] = []
    const loadSessionCalls: {
      sessionId: string
      fullAccess?: boolean
      additionalDirectories?: readonly string[]
    }[] = []
    const agentId = options?.agentId ?? 'claude-code'
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, t: SessionTarget) => {
        target = t
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async (
        cwd: string,
        attach?: { fullAccess?: boolean; additionalDirectories?: readonly string[] },
      ) => {
        newSessionCalls.push({
          cwd,
          fullAccess: attach?.fullAccess,
          ...(attach?.additionalDirectories
            ? { additionalDirectories: [...attach.additionalDirectories] }
            : {}),
        })
        return {
          sessionId: 'acp-bot-main',
          config: structuredClone(currentConfig),
          commands: [],
        }
      },
      loadSession: async (
        sessionId: string,
        _cwd: string,
        attach?: { fullAccess?: boolean; additionalDirectories?: readonly string[] },
      ) => {
        loadSessionCalls.push({
          sessionId,
          fullAccess: attach?.fullAccess,
          ...(attach?.additionalDirectories
            ? { additionalDirectories: [...attach.additionalDirectories] }
            : {}),
        })
        return {
          config: structuredClone(currentConfig),
          commands: [],
        }
      },
      setConfigOption: async (_acpSessionId: string, optionId: string, value: string | boolean) => {
        setConfigCalls.push({ optionId, value })
        currentConfig = currentConfig.map((opt) =>
          opt.id === optionId ? ({ ...opt, value } as ConfigOption) : opt,
        )
        return structuredClone(currentConfig)
      },
      setMode: async (_acpSessionId: string, mode: string) => {
        setConfigCalls.push({ optionId: 'mode', value: mode })
      },
      prompt: async (acpSessionId: string) => {
        await options?.onPrompt?.(acpSessionId)
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
      closeSession: async () => {},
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
        ...(options?.offersFullAccess ? { offersFullAccess: options.offersFullAccess } : {}),
      } as unknown as AgentManager,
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
      events: new Proxy({} as SessionEvents, {
        get: () => () => {},
      }),
      settings: () =>
        ({
          startModes: options?.startModes ?? {},
          strictPermissions: options?.strictPermissions?.() ?? false,
          ...(options?.agents ? { agents: options.agents } : {}),
        }) as never,
      ...(options?.releaseHiddenMs !== undefined
        ? { timings: { releaseHiddenMs: options.releaseHiddenMs } }
        : {}),
      ...(options?.botMainScope ? { botMainScope: options.botMainScope } : {}),
      ...(options?.botChatLevel ? { botChatLevel: options.botChatLevel } : {}),
      ...(options?.botChatCeiling ? { botChatCeiling: options.botChatCeiling } : {}),
      ...(options?.botReadRoots ? { botReadRoots: options.botReadRoots } : {}),
      ...(options?.botWriteRoots ? { botWriteRoots: options.botWriteRoots } : {}),
      ...(options?.botWorkPermissionRequested
        ? { botWorkPermissionRequested: options.botWorkPermissionRequested }
        : {}),
      ...(options?.worktrees ? { worktrees: options.worktrees } : {}),
    })
    managers.push(sessions)
    return {
      sessions,
      getTarget: () => target,
      setConfigCalls,
      newSessionCalls,
      loadSessionCalls,
    }
  }

  it('allows reads, edits and commands inside workspaceDir and never outside it', async () => {
    const { sessions, getTarget } = createHarness()
    await sessions.load()
    const bot = makeBot()
    const { sessionId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
    })

    const target = getTarget()!
    expect(target).not.toBeNull()

    // 1. Edits inside workspaceDir, by absolute or relative path, are allowed.
    const insideAbs = await target.requestPermission(
      makeToolPermissionRequest('tool-inside-abs', 'edit', [path.join(workspaceDir, 'draft.md')]),
      new AbortController().signal,
    )
    expect(insideAbs).toEqual({ optionId: 'allow-once' })
    // Answered within the Bot's level, never as a Routine's.
    const answered = (await sessions.snapshot(sessionId)).entries.find(
      (entry) => entry.id === 'tool-inside-abs',
    )
    expect(answered).toMatchObject({ permissionResult: { kind: 'allow_once', by: 'bot' } })

    const insideRel = await target.requestPermission(
      makeToolPermissionRequest('tool-inside-rel', 'edit', ['reports/weekly.md']),
      new AbortController().signal,
    )
    expect(insideRel).toEqual({ optionId: 'allow-once' })

    // 2. So are deletes inside it.
    const insideDelete = await target.requestPermission(
      makeToolPermissionRequest('tool-inside-del', 'delete', [path.join(workspaceDir, 'tmp.txt')]),
      new AbortController().signal,
    )
    expect(insideDelete).toEqual({ optionId: 'allow-once' })

    // 3. An edit in a project outside workspaceDir waits for the user.
    const outsideAbort = new AbortController()
    let outsideSettled = false
    const outsidePromise = target
      .requestPermission(
        makeToolPermissionRequest('tool-outside-edit', 'edit', [
          path.join(projectDir, 'src', 'index.ts'),
        ]),
        outsideAbort.signal,
      )
      .then((res) => {
        outsideSettled = true
        return res
      })
      .catch(() => 'aborted')

    await new Promise((r) => setTimeout(r, 15))
    expect(outsideSettled).toBe(false)
    expect(sessions.summary(sessionId).permissionCount).toBe(1)
    outsideAbort.abort(new Error('test cleanup'))
    await outsidePromise

    // 4. So does one that reaches bot.json through `..`.
    const traverseAbort = new AbortController()
    let traverseSettled = false
    const traversePromise = target
      .requestPermission(
        makeToolPermissionRequest('tool-traverse-edit', 'edit', ['../bot.json']),
        traverseAbort.signal,
      )
      .then((res) => {
        traverseSettled = true
        return res
      })
      .catch(() => 'aborted')

    await new Promise((r) => setTimeout(r, 15))
    expect(traverseSettled).toBe(false)
    traverseAbort.abort(new Error('test cleanup'))
    await traversePromise

    // 5. The Bot's own folder runs at read-write + commands, so a command there is allowed.
    const exec = await target.requestPermission(
      makeToolPermissionRequest('tool-exec', 'execute', [workspaceDir]),
      new AbortController().signal,
    )
    expect(exec).toEqual({ optionId: 'allow-once' })
  })

  it("puts a chat another agent takes over under the chat's level from its first turn", async () => {
    const { sessions, getTarget } = createHarness({
      botMainScope: (_botId, agentId) =>
        agentId === 'claude-code' ? { level: 'edit', web: false } : null,
      botChatLevel: () => 'write',
    })
    await sessions.load()
    const bot = makeBot({ agentId: 'opencode' })
    const { sessionId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
      level: 'write',
    })
    await sessions.switchAgent({
      sessionId,
      agentId: 'claude-code',
      content: [{ type: 'text', text: 'Carry on' }],
    })
    await vi.waitFor(() => expect(getTarget()).not.toBeNull())
    const answer = await Promise.race([
      getTarget()!.requestPermission(
        makeToolPermissionRequest('tool-after-switch', 'edit', [
          path.join(workspaceDir, 'notes.md'),
        ]),
        new AbortController().signal,
      ),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 10_000)),
    ])
    expect(answer).toEqual({ optionId: 'allow-once' })
  })

  it('keeps the workspace bounds through botMainScope once a restart reopens the main chat', async () => {
    const first = createHarness()
    await first.sessions.load()
    const bot = makeBot()
    const { sessionId } = await first.sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
    })
    first.sessions.shutdown()
    await first.sessions.flush()

    // After a restart: sessions.json loaded from disk and the main chat reopened.
    const second = createHarness({
      botMainScope: (botId) => (botId === bot.id ? { level: 'edit', web: false } : null),
    })
    await second.sessions.load()
    await second.sessions.open(sessionId)
    const target = second.getTarget()!
    expect(target).not.toBeNull()

    // An edit inside is allowed.
    const inside = await target.requestPermission(
      makeToolPermissionRequest('tool-reopen-inside', 'edit', [
        path.join(workspaceDir, 'restored.md'),
      ]),
      new AbortController().signal,
    )
    expect(inside).toEqual({ optionId: 'allow-once' })

    // An edit outside waits for the user.
    const abort = new AbortController()
    let settled = false
    const outside = target
      .requestPermission(
        makeToolPermissionRequest('tool-reopen-outside', 'edit', [path.join(projectDir, 'a.ts')]),
        abort.signal,
      )
      .then((res) => {
        settled = true
        return res
      })
      .catch(() => 'aborted')
    await new Promise((r) => setTimeout(r, 15))
    expect(settled).toBe(false)
    abort.abort(new Error('cleanup'))
    await outside
  })

  it('个人 Antigravity 对话默认以原生 auto 模式启动，支持显式 mode，并允许自由切换解除 routineScope', async () => {
    const modeOption: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
        { value: ANTIGRAVITY_FULL_ACCESS, name: 'Full access' },
      ],
    }
    const { sessions, setConfigCalls } = createHarness({
      agentId: 'antigravity',
      initialConfig: [modeOption],
    })
    await sessions.load()
    const bot = makeBot({ agentId: 'antigravity' })

    // 默认 commands 级别下，个人 Antigravity 对话启动即下发原生 auto 模式。
    const { sessionId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
      level: 'commands',
    })
    expect(setConfigCalls).toContainEqual({ optionId: 'mode', value: 'auto' })

    // 显式指定 mode 启动时，直接下发该原生模式。
    setConfigCalls.length = 0
    await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
      mode: 'plan',
    })
    expect(setConfigCalls).toContainEqual({ optionId: 'mode', value: 'plan' })

    // 会话中自由切换原生权限模式也正常生效。
    setConfigCalls.length = 0
    await sessions.setConfigOption(sessionId, 'mode', 'accept-edits')
    expect(setConfigCalls).toContainEqual({ optionId: 'mode', value: 'accept-edits' })
  })

  it('enables directConfigAccess for owner-direct non-read-only/non-plan sessions and blocks plan, read-only, external chats, derived sessions, and bot_work', async () => {
    const claudeMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'plan', name: 'Plan' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    }
    const { sessions } = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
    })
    await sessions.load()
    const bot = makeBot({ agentId: 'claude-code' })

    const { sessionId: ownerMain } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
      level: 'commands',
    })
    expect(sessions.isOwnerDirectBotMain(ownerMain)).toBe(true)
    // Ask/default, Accept edits, Auto, and Full access all allow direct non-sensitive config writes.
    expect(sessions.directConfigAccess(ownerMain)).toBe(true)

    await sessions.setConfigOption(ownerMain, 'mode', 'acceptEdits')
    expect(sessions.directConfigAccess(ownerMain)).toBe(true)

    await sessions.setConfigOption(ownerMain, 'mode', 'auto')
    expect(sessions.directConfigAccess(ownerMain)).toBe(true)

    await sessions.setConfigOption(ownerMain, 'mode', 'bypassPermissions')
    expect(sessions.directConfigAccess(ownerMain)).toBe(true)

    // Plan mode still requires a confirmation card.
    await sessions.setConfigOption(ownerMain, 'mode', 'plan')
    expect(sessions.directConfigAccess(ownerMain)).toBe(false)

    // Top-level user session follows the same non-read-only/non-plan rule.
    await sessions.setConfigOption(ownerMain, 'mode', 'default')
    const { id: userSession } = await sessions.create({
      agentId: 'claude-code',
      projectPath: workspaceDir,
    })
    expect(sessions.directConfigAccess(userSession)).toBe(true)
    await sessions.setConfigOption(userSession, 'mode', 'plan')
    expect(sessions.directConfigAccess(userSession)).toBe(false)
    await sessions.setConfigOption(userSession, 'mode', 'auto')
    expect(sessions.directConfigAccess(userSession)).toBe(true)

    // Derived and child sub-sessions (local, manual parentId, or cross-host remoteStartedBy)
    // always require confirmation cards (#5226).
    const { id: childSession } = await sessions.create({
      agentId: 'claude-code',
      projectPath: workspaceDir,
      startedBy: userSession,
    })
    expect(sessions.directConfigAccess(childSession)).toBe(false)
    expect(sessions.isSubOrDerivedSession(childSession)).toBe(true)

    const { id: manualSubsession } = await sessions.create({
      agentId: 'claude-code',
      projectPath: workspaceDir,
      parentId: userSession,
    })
    expect(sessions.directConfigAccess(manualSubsession)).toBe(false)
    expect(sessions.isSubOrDerivedSession(manualSubsession)).toBe(true)

    const { id: remoteDerivedSession } = await sessions.create({
      agentId: 'claude-code',
      projectPath: workspaceDir,
      remoteStartedBy: { hostId: 'host-remote', hostName: 'Remote Mac', sessionId: 'remote-p1' },
    })
    expect(sessions.directConfigAccess(remoteDerivedSession)).toBe(false)
    expect(sessions.isSubOrDerivedSession(remoteDerivedSession)).toBe(true)
    expect(sessions.isSubOrDerivedSession(userSession)).toBe(false)
    expect(sessions.isSubOrDerivedSession(ownerMain)).toBe(false)

    const { sessionId: channelMain } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: 'Team group',
      level: 'full',
      outside: true,
    })
    expect(sessions.isOwnerDirectBotMain(channelMain)).toBe(false)
    expect(sessions.directConfigAccess(channelMain)).toBe(false)
    expect(sessions.relaxedSurfaceAccess(ownerMain)).toBe(true)
    expect(sessions.relaxedSurfaceAccess(userSession)).toBe(true)
    expect(sessions.relaxedSurfaceAccess(channelMain)).toBe(false)
    expect(sessions.requiresStrictBrowserOrigins(ownerMain)).toBe(false)
    expect(sessions.requiresStrictBrowserOrigins(userSession)).toBe(false)
    expect(sessions.requiresStrictBrowserOrigins(channelMain)).toBe(true)

    // Strict permissions toggle disables direct config and relaxed surface bypasses immediately.
    let strict = false
    const { sessions: toggleSessions } = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
      strictPermissions: () => strict,
    })
    await toggleSessions.load()
    const { sessionId: toggleBotMain } = await toggleSessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
      level: 'commands',
    })
    expect(toggleSessions.directConfigAccess(toggleBotMain)).toBe(true)
    expect(toggleSessions.relaxedSurfaceAccess(toggleBotMain)).toBe(true)
    strict = true
    expect(toggleSessions.directConfigAccess(toggleBotMain)).toBe(false)
    expect(toggleSessions.relaxedSurfaceAccess(toggleBotMain)).toBe(false)

    const { sessionId: workId } = await sessions.createBotWorkSession({
      projectPath: workspaceDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Do task',
      title: 'Work',
      level: 'full',
      worktree: false,
      bot: {
        botId: bot.id,
        role: 'work',
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'main',
      },
    })
    expect(sessions.isOwnerDirectBotMain(workId)).toBe(false)
    expect(sessions.directConfigAccess(workId)).toBe(false)

    // Codex read-only mode also blocks direct config writes.
    const codexMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'read-only',
      choices: [
        { value: 'read-only', name: 'Read only' },
        { value: 'workspace-write', name: 'Workspace write' },
        { value: 'agent', name: 'Agent' },
        { value: 'agent-full-access', name: 'Full access' },
      ],
    }
    const { sessions: codexSessions } = createHarness({
      agentId: 'codex',
      initialConfig: [codexMode],
    })
    await codexSessions.load()
    const { id: codexSession } = await codexSessions.create({
      agentId: 'codex',
      projectPath: workspaceDir,
    })
    expect(codexSessions.directConfigAccess(codexSession)).toBe(false)
    await codexSessions.setConfigOption(codexSession, 'mode', 'workspace-write')
    expect(codexSessions.directConfigAccess(codexSession)).toBe(true)

    // Unranked agent (e.g. OpenCode) allows direct config writes outside plan mode.
    const openCodeMode: ConfigOption = {
      id: 'agent_mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'build',
      choices: [
        { value: 'build', name: 'Build' },
        { value: 'plan', name: 'Plan' },
      ],
    }
    const { sessions: openCodeSessions } = createHarness({
      agentId: 'opencode',
      initialConfig: [openCodeMode],
    })
    await openCodeSessions.load()
    const { id: openCodeSession } = await openCodeSessions.create({
      agentId: 'opencode',
      projectPath: workspaceDir,
    })
    expect(openCodeSessions.directConfigAccess(openCodeSession)).toBe(true)
    await openCodeSessions.setConfigOption(openCodeSession, 'agent_mode', 'plan')
    expect(openCodeSessions.directConfigAccess(openCodeSession)).toBe(false)
  })

  it('allows isUserMessageTurn only on user-initiated turns in user sub-sessions and derived sessions while blocking agent/inter-session turns (#5226)', async () => {
    const claudeMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    }
    let observedSessionId: string | null = null
    const observed: boolean[] = []
    const { sessions } = createHarness({
      initialConfig: [claudeMode],
      onPrompt: () => {
        if (observedSessionId) observed.push(sessions.isUserMessageTurn(observedSessionId))
      },
    })
    await sessions.load()

    const { id: topUser } = await sessions.create({
      agentId: 'claude-code',
      projectPath: workspaceDir,
    })

    // 1. Manual child sub-session: user-sent prompt is allowed; inter-session send is blocked.
    const { id: manualChild } = await sessions.create({
      agentId: 'claude-code',
      projectPath: workspaceDir,
      parentId: topUser,
    })
    observedSessionId = manualChild
    await sessions.prompt(manualChild, [{ type: 'text', text: 'Create a release Bot' }])
    await vi.waitFor(() => expect(observed).toHaveLength(1))
    expect(observed[0]).toBe(true)

    await sessions.sendFromTool(
      manualChild,
      'Agent follow-up',
      {
        sessionId: topUser,
        title: 'Parent',
      },
      false,
    )
    await vi.waitFor(() => expect(observed).toHaveLength(2))
    expect(observed[1]).toBe(false)

    // 2. Local derived session (startedBy): opening agent turn is blocked; subsequent user turn is allowed.
    const localDerivedObserved: boolean[] = []
    let localDerivedId: string | null = null
    const { sessions: localSessions } = createHarness({
      onPrompt: () => {
        if (localDerivedId) {
          localDerivedObserved.push(localSessions.isUserMessageTurn(localDerivedId))
        }
      },
    })
    await localSessions.load()
    const { id: parentForLocal } = await localSessions.create({
      agentId: 'claude-code',
      projectPath: workspaceDir,
    })
    const localDerived = await localSessions.create({
      agentId: 'claude-code',
      projectPath: workspaceDir,
      parentId: parentForLocal,
      startedBy: parentForLocal,
      prompt: [{ type: 'text', text: 'Delegated initial prompt' }],
    })
    localDerivedId = localDerived.id
    // Verify userTurn was false on the delegated opening turn by checking a fresh inter-session send
    // and then a direct user turn.
    await vi.waitFor(async () => {
      expect((await localSessions.snapshot(localDerived.id)).session.status).toBe('ready')
    })
    localDerivedObserved.length = 0
    await localSessions.sendFromTool(
      localDerived.id,
      'Inter-session prompt',
      {
        sessionId: parentForLocal,
        title: 'Parent',
      },
      false,
    )
    await vi.waitFor(() => expect(localDerivedObserved).toHaveLength(1))
    expect(localDerivedObserved[0]).toBe(false)

    await localSessions.prompt(localDerived.id, [{ type: 'text', text: 'Now make this a Bot' }])
    await vi.waitFor(() => expect(localDerivedObserved).toHaveLength(2))
    expect(localDerivedObserved[1]).toBe(true)

    // 3. Cross-host derived session (remoteStartedBy): agent opening turn blocked; user follow-up allowed.
    const remoteObserved: Array<{ id: string; allowed: boolean }> = []
    let remoteId: string | null = null
    let releaseRemoteOpening!: () => void
    let remoteOpeningStarted = false
    const { sessions: remoteSessions } = createHarness({
      onPrompt: async () => {
        if (!remoteOpeningStarted) {
          remoteOpeningStarted = true
          await new Promise<void>((resolve) => {
            releaseRemoteOpening = resolve
          })
        }
        if (remoteId) {
          remoteObserved.push({
            id: remoteId,
            allowed: remoteSessions.isUserMessageTurn(remoteId),
          })
        }
      },
    })
    await remoteSessions.load()
    const remoteDerived = await remoteSessions.create({
      agentId: 'claude-code',
      projectPath: workspaceDir,
      remoteStartedBy: { hostId: 'host-b', hostName: 'Host B', sessionId: 'remote-parent-1' },
      prompt: [{ type: 'text', text: 'Remote delegated task' }],
    })
    remoteId = remoteDerived.id
    await vi.waitFor(() => expect(remoteOpeningStarted).toBe(true))
    expect(remoteSessions.isUserMessageTurn(remoteDerived.id)).toBe(false)
    releaseRemoteOpening()
    await vi.waitFor(() => expect(remoteObserved).toHaveLength(1))
    expect(remoteObserved[0]?.allowed).toBe(false)

    await remoteSessions.prompt(remoteDerived.id, [{ type: 'text', text: 'Create Bot from this' }])
    await vi.waitFor(() => expect(remoteObserved).toHaveLength(2))
    expect(remoteObserved[1]?.allowed).toBe(true)

    // 4. Bot work session stays blocked even if user prompts directly.
    const bot = makeBot({ agentId: 'claude-code' })
    const { sessionId: workId } = await sessions.createBotWorkSession({
      projectPath: workspaceDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Work task',
      title: 'Work',
      level: 'full',
      worktree: false,
      bot: {
        botId: bot.id,
        role: 'work',
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'main',
      },
    })
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(workId)).session.status).toBe('ready')
    })
    observedSessionId = workId
    const beforeWork = observed.length
    await sessions.prompt(workId, [{ type: 'text', text: 'User follow-up in bot_work' }])
    await vi.waitFor(() => expect(observed).toHaveLength(beforeWork + 1))
    expect(observed[beforeWork]).toBe(false)
  })

  it('外部群聊 Bot 对话受入口权限上限强制约束，越权切换原生模式时被拒绝', async () => {
    const claudeMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    }
    const ceiling: BotGrantLevel = 'write'
    const { sessions, setConfigCalls } = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
      botChatCeiling: () => ceiling,
    })
    await sessions.load()
    const bot = makeBot({ agentId: 'claude-code' })
    const { sessionId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: 'Team group',
      level: 'write',
      outside: true,
    })

    // write 上限内允许切换到 acceptEdits。
    await sessions.setConfigOption(sessionId, 'mode', 'acceptEdits')
    expect(setConfigCalls).toContainEqual({ optionId: 'mode', value: 'acceptEdits' })

    // 超过 write 上限的 auto 与 bypassPermissions 均被后端硬拒绝。
    await expect(sessions.setConfigOption(sessionId, 'mode', 'auto')).rejects.toThrow()
    await expect(sessions.setConfigOption(sessionId, 'mode', 'bypassPermissions')).rejects.toThrow()
  })

  it('Antigravity 外部渠道对话与工作会话按权限级别映射到对应原生模式，支持升级到 Full access', async () => {
    const modeOption: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
        { value: ANTIGRAVITY_FULL_ACCESS, name: 'Full access' },
      ],
    }
    let ceiling: BotGrantLevel = 'commands'
    const { sessions, setConfigCalls } = createHarness({
      agentId: 'antigravity',
      initialConfig: [modeOption],
      botChatCeiling: () => ceiling,
    })
    await sessions.load()
    const bot = makeBot({ agentId: 'antigravity' })

    // 1. 外部渠道对话在 commands 级别启动时直接进入原生 auto，而不是卡死在 default。
    const { sessionId: cmdChatId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: 'KettuAI/Kettu',
      level: 'commands',
      outside: true,
    })
    expect(setConfigCalls).toContainEqual({ optionId: 'mode', value: 'auto' })

    // 2. 外部渠道对话在 write 级别启动时直接进入原生 accept-edits。
    setConfigCalls.length = 0
    await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: 'Write channel',
      level: 'write',
      outside: true,
    })
    expect(setConfigCalls).toContainEqual({ optionId: 'mode', value: 'accept-edits' })

    // 3. 渠道上限放开至 full 后，setBotChatLevel 实时将 Antigravity 对话切换到 Full access，且手动切换放行。
    ceiling = 'full'
    setConfigCalls.length = 0
    await sessions.setBotChatLevel(cmdChatId, 'full')
    expect(setConfigCalls).toContainEqual({ optionId: 'mode', value: ANTIGRAVITY_FULL_ACCESS })

    setConfigCalls.length = 0
    await sessions.setBotChatLevel(cmdChatId, 'write')
    expect(setConfigCalls).toContainEqual({ optionId: 'mode', value: 'accept-edits' })

    setConfigCalls.length = 0
    await sessions.setConfigOption(cmdChatId, 'mode', ANTIGRAVITY_FULL_ACCESS)
    expect(setConfigCalls).toContainEqual({ optionId: 'mode', value: ANTIGRAVITY_FULL_ACCESS })

    // 4. Antigravity bot_work 工作会话在 write / commands / full 级别下分别映射到 accept-edits / auto / Full access。
    for (const [level, expected] of [
      ['write', 'accept-edits'],
      ['commands', 'auto'],
      ['full', ANTIGRAVITY_FULL_ACCESS],
    ] as const) {
      setConfigCalls.length = 0
      await sessions.createBotWorkSession({
        projectPath: projectDir,
        agentId: 'antigravity',
        model: null,
        prompt: `run at ${level}`,
        title: `Work ${level}`,
        level,
        worktree: false,
        bot: {
          botId: bot.id,
          role: 'work',
          requestId: `req-${level}`,
          homeHostId: null,
          botName: bot.name,
          botHandle: bot.handle,
          sourceKind: 'channel',
        },
      })
      expect(setConfigCalls).toContainEqual({ optionId: 'mode', value: expected })
    }
  })

  it('starterRank 准确识别 Bot 主对话的 Kettu 作用域级别与持久化原生 Full access 模式 (#4327)', async () => {
    const claudeMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    }
    const claude = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
      botMainScope: () => ({ level: 'commands', web: true }),
      botChatLevel: () => 'commands',
    })
    await claude.sessions.load()
    const claudeBot = makeBot({ agentId: 'claude-code' })
    const { sessionId: claudeMain } = await claude.sessions.createBotMainSession({
      bot: claudeBot,
      workspaceDir,
      workspaceScoped: true,
      title: 'Claude main',
      level: 'commands',
    })
    // Claude Code 在 Kettu 作用域把关的默认 commands 级别下，虽然原生模式停留在 default，starterRank 应返回 3 而非 1。
    expect(claude.sessions.starterRank(claudeMain)).toBe(3)

    // 用户在主对话主动切换到原生 Full access 后，starterRank 立即变为 4。
    await claude.sessions.setConfigOption(claudeMain, 'mode', 'bypassPermissions')
    expect(claude.sessions.starterRank(claudeMain)).toBe(4)

    // Antigravity 主对话切换到 Full access 并在重启/关闭后未唤醒时，仍应通过持久化的 record.config 识别为 rank 4。
    const agyMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
        { value: ANTIGRAVITY_FULL_ACCESS, name: 'Full access' },
      ],
    }
    const agy = createHarness({
      agentId: 'antigravity',
      initialConfig: [agyMode],
      botChatLevel: () => 'commands',
    })
    await agy.sessions.load()
    const agyBot = makeBot({ id: 'bot-agy-112233', agentId: 'antigravity' })
    const { sessionId: agyMain } = await agy.sessions.createBotMainSession({
      bot: agyBot,
      workspaceDir,
      workspaceScoped: true,
      title: 'Agy main',
      level: 'commands',
    })
    expect(agy.sessions.starterRank(agyMain)).toBe(3)

    await agy.sessions.setConfigOption(agyMain, 'mode', ANTIGRAVITY_FULL_ACCESS)
    expect(agy.sessions.starterRank(agyMain)).toBe(4)
    agy.sessions.shutdown()
    await agy.sessions.flush()

    // 模拟宿主重启后重新加载索引（此时 agyMain 未进入 live 内存），仍可从持久化 record.config 读出 Full access (rank 4)。
    const agyReloaded = createHarness({
      agentId: 'antigravity',
      initialConfig: [agyMode],
      botChatLevel: () => 'commands',
    })
    await agyReloaded.sessions.load()
    expect(agyReloaded.sessions.starterRank(agyMain)).toBe(4)
  })

  it('launches ranked agents in native Full access mode when chatLevel is full without explicit start.mode and preserves fullAccess on reopen (#4807)', async () => {
    const cases: Array<{
      agentId: Bot['agentId']
      expectedMode: string
      choices: Array<{ value: string; name: string }>
    }> = [
      {
        agentId: 'claude-code',
        expectedMode: 'bypassPermissions',
        choices: [
          { value: 'default', name: 'Ask' },
          { value: 'acceptEdits', name: 'Accept edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'bypassPermissions', name: 'Full access' },
        ],
      },
      {
        agentId: 'codex',
        expectedMode: 'agent-full-access',
        choices: [
          { value: 'read-only', name: 'Read only' },
          { value: 'workspace-write', name: 'Workspace write' },
          { value: 'agent-full-access', name: 'Full access' },
        ],
      },
      {
        agentId: 'grok',
        expectedMode: 'bypassPermissions',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
          { value: 'bypassPermissions', name: 'Full access' },
        ],
      },
      {
        agentId: 'antigravity',
        expectedMode: ANTIGRAVITY_FULL_ACCESS,
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept edits' },
          { value: 'auto', name: 'Auto' },
          { value: ANTIGRAVITY_FULL_ACCESS, name: 'Full access' },
        ],
      },
    ]

    for (const item of cases) {
      const modeOption: ConfigOption = {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: item.choices[0]!.value,
        choices: item.choices,
      }
      const h = createHarness({
        agentId: item.agentId,
        initialConfig: [modeOption],
        botChatLevel: () => 'full',
      })
      await h.sessions.load()
      const bot = makeBot({
        id: `bot-full-${item.agentId}`,
        agentId: item.agentId,
        chatLevel: 'full',
      })
      const { sessionId } = await h.sessions.createBotMainSession({
        bot,
        workspaceDir,
        workspaceScoped: true,
        title: bot.name,
        level: 'full',
      })
      expect(h.newSessionCalls[0]?.fullAccess).toBe(true)
      expect(h.setConfigCalls).toContainEqual({ optionId: 'mode', value: item.expectedMode })
      expect(h.sessions.starterRank(sessionId)).toBe(4)

      // Shut down and reopen from stored record: fullAccess must be preserved on loadSession.
      h.sessions.shutdown()
      await h.sessions.flush()
      const hReopen = createHarness({
        agentId: item.agentId,
        initialConfig: [
          {
            ...modeOption,
            value: item.expectedMode,
          },
        ],
        botChatLevel: () => 'full',
      })
      await hReopen.sessions.load()
      await hReopen.sessions.queue(sessionId, [{ type: 'text', text: 'Continue after restart' }])
      await vi.waitFor(() => expect(hReopen.loadSessionCalls).toHaveLength(1))
      expect(hReopen.loadSessionCalls[0]?.fullAccess).toBe(true)
      hReopen.sessions.shutdown()
      await hReopen.sessions.flush()

      // Also verify cross-agent 'full-access' alias normalizes cleanly to the agent's native mode on a fresh session.
      const hAlias = createHarness({
        agentId: item.agentId,
        initialConfig: [modeOption],
        botChatLevel: () => 'commands',
      })
      await hAlias.sessions.load()
      await hAlias.sessions.createBotMainSession({
        bot: makeBot({ id: `bot-alias-${item.agentId}`, agentId: item.agentId }),
        workspaceDir,
        workspaceScoped: true,
        title: `${bot.name} alias`,
        level: 'commands',
        mode: 'full-access',
      })
      expect(hAlias.newSessionCalls[0]?.fullAccess).toBe(true)
      expect(hAlias.setConfigCalls).toContainEqual({ optionId: 'mode', value: item.expectedMode })
      hAlias.sessions.shutdown()
      await hAlias.sessions.flush()
    }
  })

  it('allows reads and writes inside granted folder subdirectories across scope-gated, native-auto, symlinked, and Pi full-access Bot sessions (#4281)', async () => {
    const realShared = path.join(tmpDir, 'real-share', 'ideas')
    const subDir = path.join(realShared, 'sub')
    const linkShared = path.join(tmpDir, 'link-ideas')
    await mkdir(subDir, { recursive: true })
    await symlink(realShared, linkShared)

    // 1. Scope-gated Claude Code bot_main: granted writable folder subdirectory is allowed, while ungranted project edit still waits.
    const claude = createHarness({
      agentId: 'claude-code',
      botReadRoots: () => [realShared, linkShared],
      botWriteRoots: () => [realShared, linkShared],
    })
    await claude.sessions.load()
    const claudeBot = makeBot({ agentId: 'claude-code' })
    await claude.sessions.createBotMainSession({
      bot: claudeBot,
      workspaceDir,
      workspaceScoped: true,
      title: claudeBot.name,
      level: 'commands',
    })
    const claudeTarget = claude.getTarget()!
    expect(
      await claudeTarget.requestPermission(
        makeToolPermissionRequest('granted-sub-read', 'read', [
          path.join(linkShared, 'sub', 'a.md'),
        ]),
        new AbortController().signal,
      ),
    ).toEqual({ optionId: 'allow-once' })
    expect(
      await claudeTarget.requestPermission(
        makeToolPermissionRequest('granted-sub-edit', 'edit', [
          path.join(realShared, 'sub', 'a.md'),
        ]),
        new AbortController().signal,
      ),
    ).toEqual({ optionId: 'allow-once' })

    // 2. Native-mode Antigravity bot_main (routineScope === null): outside write inside granted folder auto-approves, while ungranted folder still waits.
    const agyMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'auto',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
      ],
    }
    const agy = createHarness({
      agentId: 'antigravity',
      initialConfig: [agyMode],
      botReadRoots: () => [realShared, linkShared],
      botWriteRoots: () => [realShared, linkShared],
    })
    await agy.sessions.load()
    const agyBot = makeBot({ id: 'bot-agy-folder', agentId: 'antigravity' })
    await agy.sessions.createBotMainSession({
      bot: agyBot,
      workspaceDir,
      workspaceScoped: true,
      title: agyBot.name,
      level: 'commands',
    })
    const agyTarget = agy.getTarget()!
    expect(
      await agyTarget.requestPermission(
        {
          ...makeToolPermissionRequest('agy-granted-sub-edit', 'edit', [
            path.join(linkShared, 'sub', 'plan.md'),
          ]),
          risk: 'risky',
        },
        new AbortController().signal,
      ),
    ).toEqual({ optionId: 'allow-once' })

    // What must be asked waits for the user even in a granted folder (#13979).
    const edit = makeToolPermissionRequest('asked', 'edit', [path.join(realShared, 'a.md')])
    void agyTarget.requestPermission({ ...edit, mustAsk: true }, new AbortController().signal)
    expect(agyTarget.context().thread.byId.asked).toMatchObject({ permission: { mustAsk: true } })

    // Ungranted project outside workspaceDir still waits for user approval.
    const ungrantedAbort = new AbortController()
    let ungrantedSettled = false
    const ungrantedPromise = agyTarget
      .requestPermission(
        {
          ...makeToolPermissionRequest('agy-ungranted-edit', 'edit', [
            path.join(projectDir, 'index.ts'),
          ]),
          risk: 'risky',
        },
        ungrantedAbort.signal,
      )
      .then((res) => {
        ungrantedSettled = true
        return res
      })
      .catch(() => 'aborted')
    await new Promise((r) => setTimeout(r, 15))
    expect(ungrantedSettled).toBe(false)
    ungrantedAbort.abort(new Error('cleanup'))
    await ungrantedPromise

    // 3. Pi bot_work at level 'full' enables sessionAlwaysAllow and auto-approves non-destructive edits in subdirectories.
    const pi = createHarness({
      agentId: 'pi',
      botReadRoots: () => [realShared],
      botWriteRoots: () => [realShared],
    })
    await pi.sessions.load()
    const piBot = makeBot({ id: 'bot-pi-folder', agentId: 'pi' })
    await pi.sessions.createBotWorkSession({
      projectPath: realShared,
      agentId: 'pi',
      model: null,
      prompt: 'Edit file in subdir',
      title: 'Pi folder work',
      level: 'full',
      registerProject: false,
      bot: {
        botId: piBot.id,
        role: 'work',
        requestId: 'req-pi-full',
        homeHostId: null,
        botName: piBot.name,
        botHandle: piBot.handle,
        sourceKind: 'main',
      },
    })
    const piTarget = pi.getTarget()!
    expect(
      await piTarget.requestPermission(
        makeToolPermissionRequest('pi-full-sub-edit', 'edit', [path.join(subDir, 'notes.md')]),
        new AbortController().signal,
      ),
    ).toEqual({ optionId: 'allow-once' })
  })

  it('inherits settings.startModes for unpinned personal Bot chats, preserves fullAccess on reopen, and respects security boundaries', async () => {
    const claudeMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    }

    // 1. Personal Bot chat with inheritAgentMode: true inherits settings.startModes['claude-code'] = 'bypassPermissions'
    //    and keeps fullAccess: true across restarts (even if botMainScope would otherwise return commands scope).
    const hInherit = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
      startModes: { 'claude-code': 'bypassPermissions' },
      botMainScope: () => ({ level: 'commands', web: true }),
      botChatLevel: () => 'commands',
    })
    await hInherit.sessions.load()
    const bot = makeBot({ id: 'bot-inherit-mode', agentId: 'claude-code' })
    const { sessionId: inheritedId } = await hInherit.sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: 'Personal inherited',
      level: 'commands',
      inheritAgentMode: true,
    })
    expect(hInherit.newSessionCalls[0]?.fullAccess).toBe(true)
    expect(hInherit.setConfigCalls).toContainEqual({ optionId: 'mode', value: 'bypassPermissions' })
    expect(hInherit.sessions.starterRank(inheritedId)).toBe(4)

    hInherit.sessions.shutdown()
    await hInherit.sessions.flush()

    const hReopen = createHarness({
      agentId: 'claude-code',
      initialConfig: [{ ...claudeMode, value: 'bypassPermissions' }],
      startModes: { 'claude-code': 'bypassPermissions' },
      botMainScope: () => ({ level: 'commands', web: true }),
      botChatLevel: () => 'commands',
    })
    await hReopen.sessions.load()
    // Even before reviving into live memory, persisted botModeChosen + config report rank 4.
    expect(hReopen.sessions.starterRank(inheritedId)).toBe(4)
    await hReopen.sessions.queue(inheritedId, [{ type: 'text', text: 'Resume after restart' }])
    await vi.waitFor(() => expect(hReopen.loadSessionCalls).toHaveLength(1))
    expect(hReopen.loadSessionCalls[0]?.fullAccess).toBe(true)
    hReopen.sessions.shutdown()
    await hReopen.sessions.flush()

    // 2. When host disallows Full access for Claude Code, inherited bypassPermissions clamps safely to 'auto'.
    const hClamped = createHarness({
      agentId: 'claude-code',
      initialConfig: [
        {
          ...claudeMode,
          choices: claudeMode.choices!.filter((c) => c.value !== 'bypassPermissions'),
        },
      ],
      startModes: { 'claude-code': 'bypassPermissions' },
      offersFullAccess: () => false,
    })
    await hClamped.sessions.load()
    const { sessionId: clampedId } = await hClamped.sessions.createBotMainSession({
      bot: makeBot({ id: 'bot-clamped-mode', agentId: 'claude-code' }),
      workspaceDir,
      workspaceScoped: true,
      title: 'Clamped personal',
      level: 'commands',
      inheritAgentMode: true,
    })
    expect(hClamped.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(hClamped.setConfigCalls).toContainEqual({ optionId: 'mode', value: 'auto' })
    expect(hClamped.sessions.starterRank(clampedId)).toBe(3)
    hClamped.sessions.shutdown()
    await hClamped.sessions.flush()

    // 3. Explicit bot.chatLevel pin (inheritAgentMode: false) ignores settings.startModes and stays scope-gated.
    const hPinned = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
      startModes: { 'claude-code': 'bypassPermissions' },
      botMainScope: () => ({ level: 'commands', web: true }),
      botChatLevel: () => 'commands',
    })
    await hPinned.sessions.load()
    const { sessionId: pinnedId } = await hPinned.sessions.createBotMainSession({
      bot: makeBot({ id: 'bot-pinned-mode', agentId: 'claude-code', chatLevel: 'commands' }),
      workspaceDir,
      workspaceScoped: true,
      title: 'Pinned commands',
      level: 'commands',
      inheritAgentMode: false,
    })
    expect(hPinned.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(hPinned.setConfigCalls).not.toContainEqual({
      optionId: 'mode',
      value: 'bypassPermissions',
    })
    expect(hPinned.sessions.starterRank(pinnedId)).toBe(3)
    hPinned.sessions.shutdown()
    await hPinned.sessions.flush()

    // 4. External group chat (outside: true) NEVER inherits settings.startModes, even if inheritAgentMode is passed.
    const hOutside = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
      startModes: { 'claude-code': 'bypassPermissions' },
      botChatCeiling: () => 'read',
    })
    await hOutside.sessions.load()
    await hOutside.sessions.createBotMainSession({
      bot: makeBot({ id: 'bot-outside-mode', agentId: 'claude-code' }),
      workspaceDir,
      workspaceScoped: true,
      title: 'External group',
      level: 'read',
      inheritAgentMode: true,
      outside: true,
    })
    expect(hOutside.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(hOutside.setConfigCalls).not.toContainEqual({
      optionId: 'mode',
      value: 'bypassPermissions',
    })
    hOutside.sessions.shutdown()
    await hOutside.sessions.flush()

    // 5. bot_work dispatched work sessions NEVER inherit settings.startModes.
    const hWork = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
      startModes: { 'claude-code': 'bypassPermissions' },
    })
    await hWork.sessions.load()
    await hWork.sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Inspect repository',
      title: 'Read-only work',
      level: 'read',
      worktree: false,
      bot: {
        botId: bot.id,
        role: 'work',
        requestId: 'req-no-inherit',
        homeHostId: null,
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'main',
      },
    })
    expect(hWork.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(hWork.setConfigCalls).not.toContainEqual({
      optionId: 'mode',
      value: 'bypassPermissions',
    })
  })

  it('launches owner main-origin bot_work in native full/auto/accept-edits modes instead of trapping in default, while keeping external non-full bot_work scoped', async () => {
    const cases: Array<{
      agentId: Bot['agentId']
      choices: Array<{ value: string; name: string }>
      expected: Record<'full' | 'commands' | 'write', string>
    }> = [
      {
        agentId: 'claude-code',
        choices: [
          { value: 'default', name: 'Ask' },
          { value: 'acceptEdits', name: 'Accept edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'bypassPermissions', name: 'Full access' },
        ],
        expected: { full: 'bypassPermissions', commands: 'auto', write: 'acceptEdits' },
      },
      {
        agentId: 'codex',
        choices: [
          { value: 'read-only', name: 'Read only' },
          { value: 'workspace-write', name: 'Workspace write' },
          { value: 'agent', name: 'Auto' },
          { value: 'agent-full-access', name: 'Full access' },
        ],
        expected: { full: 'agent-full-access', commands: 'agent', write: 'workspace-write' },
      },
      {
        agentId: 'antigravity',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept edits' },
          { value: 'auto', name: 'Auto' },
          { value: ANTIGRAVITY_FULL_ACCESS, name: 'Full access' },
        ],
        expected: { full: ANTIGRAVITY_FULL_ACCESS, commands: 'auto', write: 'accept-edits' },
      },
      {
        agentId: 'pi',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'full-access', name: 'Full access' },
        ],
        expected: { full: 'full-access', commands: 'auto', write: 'accept-edits' },
      },
    ]

    for (const item of cases) {
      const modeOption: ConfigOption = {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: item.choices[0]!.value,
        choices: item.choices,
      }
      for (const level of ['full', 'commands', 'write'] as const) {
        const h = createHarness({
          agentId: item.agentId,
          initialConfig: [modeOption],
          ...(level === 'full' ? { releaseHiddenMs: 20 } : {}),
        })
        await h.sessions.load()
        const created = await h.sessions.createBotWorkSession({
          projectPath: projectDir,
          agentId: item.agentId,
          model: null,
          prompt: `Run ${item.agentId} at ${level}`,
          title: `${item.agentId} ${level}`,
          level,
          worktree: false,
          bot: {
            botId: `bot-work-${item.agentId}`,
            role: 'work',
            requestId: `req-${item.agentId}-${level}`,
            homeHostId: null,
            botName: 'Dev',
            botHandle: 'dev',
            sourceKind: 'main',
          },
        })
        expect(h.setConfigCalls).toContainEqual({ optionId: 'mode', value: item.expected[level] })
        expect(Boolean(h.newSessionCalls[0]?.fullAccess)).toBe(level === 'full')
        if (level === 'full') {
          await vi.waitFor(() =>
            expect(h.sessions.summary(created.sessionId).status).toBe('closed'),
          )
          await h.sessions.queue(created.sessionId, [{ type: 'text', text: 'Follow up' }])
          await vi.waitFor(() => expect(h.loadSessionCalls).toHaveLength(1))
          expect(h.loadSessionCalls[0]?.fullAccess).toBe(true)
        }
        h.sessions.shutdown()
        await h.sessions.flush()
      }
    }

    // External non-full bot_work on Claude Code stays scope-gated in asking mode (default).
    const claudeMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    }
    const hExt = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
    })
    await hExt.sessions.load()
    await hExt.sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'External channel task',
      title: 'External commands',
      level: 'commands',
      worktree: false,
      bot: {
        botId: 'bot-ext',
        role: 'work',
        requestId: 'req-ext-cmd',
        homeHostId: null,
        botName: 'Dev',
        botHandle: 'dev',
        sourceKind: 'channel',
      },
    })
    expect(hExt.setConfigCalls).not.toContainEqual({ optionId: 'mode', value: 'auto' })
    expect(hExt.newSessionCalls[0]?.fullAccess).not.toBe(true)
  })

  it('launches trusted handoff bot_work sessions in native full/auto/accept-edits modes, honors narrowing mode, and keeps external sources scoped (#6722)', async () => {
    const claudeMode: ConfigOption = {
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
    }

    // 1. Local createBotWorkSession with sourceKind: 'handoff' maps full/commands/write to native modes.
    for (const [level, expectedMode] of [
      ['full', 'bypassPermissions'],
      ['commands', 'auto'],
      ['write', 'acceptEdits'],
    ] as const) {
      const h = createHarness({
        agentId: 'claude-code',
        initialConfig: [claudeMode],
      })
      await h.sessions.load()
      await h.sessions.createBotWorkSession({
        projectPath: projectDir,
        agentId: 'claude-code',
        model: null,
        prompt: `Handoff ${level}`,
        title: `Handoff ${level}`,
        level,
        worktree: false,
        bot: {
          botId: 'bot-specialist',
          role: 'work',
          requestId: `req-ho-${level}`,
          homeHostId: null,
          botName: 'Specialist',
          botHandle: 'specialist',
          sourceKind: 'handoff',
        },
      })
      expect(h.setConfigCalls).toContainEqual({ optionId: 'mode', value: expectedMode })
      expect(Boolean(h.newSessionCalls[0]?.fullAccess)).toBe(level === 'full')
      h.sessions.shutdown()
      await h.sessions.flush()
    }

    // 2. Narrowing mode: 'plan' on handoff locks into read-only scope + plan mode (never fullAccess).
    const hPlan = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
    })
    await hPlan.sessions.load()
    await hPlan.sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Handoff plan only',
      title: 'Handoff plan',
      level: 'full',
      mode: 'plan',
      worktree: false,
      bot: {
        botId: 'bot-specialist',
        role: 'work',
        requestId: 'req-ho-plan',
        homeHostId: null,
        botName: 'Specialist',
        botHandle: 'specialist',
        sourceKind: 'handoff',
      },
    })
    expect(hPlan.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(hPlan.setConfigCalls).toContainEqual({ optionId: 'mode', value: 'plan' })
    hPlan.sessions.shutdown()
    await hPlan.sessions.flush()

    // 3. Remote sessions.create with sourceKind: 'handoff' honors auto / accept-edits, narrows via
    //    options.mode, refuses widening options.mode, and keeps channel/webhook scope-gated.
    const hRemoteAuto = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
    })
    await hRemoteAuto.sessions.load()
    const autoCreated = await hRemoteAuto.sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Remote handoff auto' }],
      title: 'Remote handoff auto',
      scope: { level: 'commands', web: true },
      permissionMode: 'auto',
      options: { mode: 'bypassPermissions' },
      bot: {
        botId: 'bot-specialist',
        role: 'work',
        requestId: 'req-remote-ho-auto',
        homeHostId: null,
        botName: 'Specialist',
        botHandle: 'specialist',
        sourceKind: 'handoff',
      },
    })
    expect(hRemoteAuto.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(hRemoteAuto.setConfigCalls).toContainEqual({ optionId: 'mode', value: 'auto' })
    expect(hRemoteAuto.sessions.starterRank(autoCreated.id)).toBe(3)
    hRemoteAuto.sessions.shutdown()
    await hRemoteAuto.sessions.flush()

    const hRemoteNarrow = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
    })
    await hRemoteNarrow.sessions.load()
    const narrowCreated = await hRemoteNarrow.sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Remote handoff acceptEdits' }],
      title: 'Remote handoff acceptEdits',
      scope: { level: 'commands', web: true },
      permissionMode: 'auto',
      options: { mode: 'acceptEdits' },
      bot: {
        botId: 'bot-specialist',
        role: 'work',
        requestId: 'req-remote-ho-write',
        homeHostId: null,
        botName: 'Specialist',
        botHandle: 'specialist',
        sourceKind: 'handoff',
      },
    })
    expect(hRemoteNarrow.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(hRemoteNarrow.setConfigCalls).toContainEqual({ optionId: 'mode', value: 'acceptEdits' })
    expect(hRemoteNarrow.sessions.starterRank(narrowCreated.id)).toBe(2)
    hRemoteNarrow.sessions.shutdown()
    await hRemoteNarrow.sessions.flush()

    const hRemoteExternal = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
    })
    await hRemoteExternal.sessions.load()
    await hRemoteExternal.sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'External webhook work' }],
      title: 'Remote webhook',
      scope: { level: 'commands', web: true },
      permissionMode: 'full-access',
      options: { mode: 'bypassPermissions' },
      bot: {
        botId: 'bot-specialist',
        role: 'work',
        requestId: 'req-remote-webhook',
        homeHostId: null,
        botName: 'Specialist',
        botHandle: 'specialist',
        sourceKind: 'webhook',
      },
    })
    expect(hRemoteExternal.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(hRemoteExternal.setConfigCalls).not.toContainEqual({
      optionId: 'mode',
      value: 'bypassPermissions',
    })
    expect(hRemoteExternal.setConfigCalls).not.toContainEqual({ optionId: 'mode', value: 'auto' })
    hRemoteExternal.sessions.shutdown()
    await hRemoteExternal.sessions.flush()

    // 4. End-to-end BotManager + SessionManager: Full-access coordinator Bot handing off via
    //    handoff_to_bot to a Full-granted claude-code target Bot whose historical main chat is
    //    stuck in `default` still launches the handoff session in `bypassPermissions`, and an
    //    optional narrowing `mode: 'auto'` launches in native `auto` instead of `default`.
    const hE2e = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
    })
    await hE2e.sessions.load()
    const e2eTmp = await mkdtemp(path.join(tmpdir(), 'kettu-6722-e2e-'))
    const e2eBots = new BotManager({
      userDataPath: e2eTmp,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => ({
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
        bots: { maxConcurrent: 8, allowAgentHandoff: true },
        usage: { fromComputer: false },
        sessionTitles: true,
        promptSuggestions: true,
        continueAfterLimit: true,
        agentPasswords: false,
        lightModel: { mode: 'small' },
        defaultAgent: 'claude-code',
        computerUse: DEFAULT_SETTINGS.computerUse,
        downloadService: false,
      }),
      projects: () => [],
      agents: () => [
        {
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
          capabilities: {
            mcp: true,
            mcpHttp: true,
            resumeSession: true,
            forkSession: false,
            image: false,
            audio: false,
            embeddedContext: false,
            loadSession: true,
          },
          kettuServer: { runs: true, ready: true },
          installed: true,
          authenticated: true,
          message: null,
        } as unknown as ReturnType<ConstructorParameters<typeof BotManager>[0]['agents']>[number],
      ],
      sessions: {
        createMainSession: (p) => hE2e.sessions.createBotMainSession(p),
        createWorkSession: (p) => hE2e.sessions.createBotWorkSession(p),
        sendMessage: async () => {},
        readLatestReply: async () => null,
        archiveSession: async () => {},
        deleteSession: async () => {},
        deleteBotSessions: async () => [],
        countBotWorkSessions: () => 0,
        isSessionRunning: () => false,
        starterRank: (sid) =>
          sid === 'coord-full-main'
            ? 4
            : hE2e.sessions.has(sid)
              ? hE2e.sessions.starterRank(sid)
              : null,
        addHandoffEntry: () => 'entry-e2e',
        updateHandoffEntry: () => {},
        upsertReceiptJob: () => {},
      },
      emit: () => {},
      log: () => {},
    })
    try {
      await e2eBots.load()
      const targetBot = await e2eBots.create({
        name: 'Claude Specialist',
        handle: 'claude-spec',
        agentId: 'claude-code',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      })
      // Open targetBot's main chat and switch it to `default` (rank 1 = Ask before edits) to
      // reproduce a historical main chat stuck in default mode.
      const targetMainId = await e2eBots.ensureMainSession(targetBot.id)
      await hE2e.sessions.setConfigOption(targetMainId, 'mode', 'default')
      expect(hE2e.sessions.starterRank(targetMainId)).toBe(1)

      hE2e.newSessionCalls.length = 0
      hE2e.setConfigCalls.length = 0
      const fullHand = await e2eBots.handoff({
        botId: targetBot.id,
        sessionId: 'coord-full-main',
        title: 'Run full handoff',
        text: 'Apply fix with full access',
      })
      expect(hE2e.newSessionCalls.at(-1)?.fullAccess).toBe(true)
      expect(hE2e.setConfigCalls).toContainEqual({ optionId: 'mode', value: 'bypassPermissions' })
      expect(hE2e.sessions.starterRank(fullHand.botSessionId!)).toBe(4)

      hE2e.newSessionCalls.length = 0
      hE2e.setConfigCalls.length = 0
      const autoHand = await e2eBots.handoff({
        botId: targetBot.id,
        sessionId: 'coord-full-main',
        title: 'Run auto handoff',
        text: 'Apply fix in auto mode',
        mode: 'auto',
      })
      expect(hE2e.newSessionCalls.at(-1)?.fullAccess).not.toBe(true)
      expect(hE2e.setConfigCalls).toContainEqual({ optionId: 'mode', value: 'auto' })
      expect(hE2e.sessions.starterRank(autoHand.botSessionId!)).toBe(3)
    } finally {
      await e2eBots.dispose()
      hE2e.sessions.shutdown()
      await hE2e.sessions.flush()
      await rm(e2eTmp, { recursive: true, force: true })
    }
  })

  it('auto-approves normal dev shell syntax and worktree deletes under scoped commands bot_work while escalating destructive risk', async () => {
    const claudeMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    }
    const { sessions, getTarget } = createHarness({
      agentId: 'claude-code',
      initialConfig: [claudeMode],
    })
    await sessions.load()
    const { sessionId } = await sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Run build and cleanup',
      title: 'Scoped commands work',
      level: 'commands',
      worktree: false,
      bot: {
        botId: 'bot-scoped',
        role: 'work',
        requestId: 'req-scoped-cmd',
        homeHostId: null,
        botName: 'Dev',
        botHandle: 'dev',
        sourceKind: 'channel',
      },
    })
    await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('ready'))
    const target = getTarget()!

    const makeExecRequest = (
      id: string,
      rawInput: string,
      risk?: PermissionRequest['risk'],
    ): PermissionRequest => {
      const entry: ToolEntry = {
        kind: 'tool',
        id,
        title: `Run ${rawInput}`,
        toolKind: 'execute',
        status: 'pending',
        content: [],
        locations: [],
        rawInput,
        permission: null,
        permissionResult: null,
      }
      return {
        toolCallId: `call-${id}`,
        toolEntryId: id,
        options: ALLOW_AND_DENY,
        ...(risk ? { risk } : {}),
        output: { patches: [{ op: 'entry.add', entry }], effects: [] },
      }
    }

    // Routine dev commands with redirects, globs, env vars, multiline scripts, and node -e auto-approve.
    for (const [idx, cmd] of [
      'pnpm test 2>&1 | tail -n 20',
      'ls src/*.ts',
      'echo $NODE_ENV',
      'set -e\npnpm build\npnpm test',
      'node -e "console.log(1 + 1)"',
    ].entries()) {
      const res = await target.requestPermission(
        makeExecRequest(`cmd-ok-${idx}`, cmd),
        new AbortController().signal,
      )
      expect(res).toEqual({ optionId: 'allow-once' })
    }

    // In-worktree file delete auto-approves under commands scope.
    const delRes = await target.requestPermission(
      makeToolPermissionRequest('del-in-worktree', 'delete', [path.join(projectDir, 'stale.tmp')]),
      new AbortController().signal,
    )
    expect(delRes).toEqual({ optionId: 'allow-once' })

    // Genuinely destructive operations still wait for escalation/approval.
    const destructiveAbort = new AbortController()
    let destructiveSettled = false
    const destructivePromise = target
      .requestPermission(
        makeExecRequest('cmd-destructive', 'rm -rf /', 'destructive'),
        destructiveAbort.signal,
      )
      .then((res) => {
        destructiveSettled = true
        return res
      })
      .catch(() => 'aborted')
    await new Promise((r) => setTimeout(r, 15))
    expect(destructiveSettled).toBe(false)
    expect(sessions.summary(sessionId).permissionCount).toBe(1)
    destructiveAbort.abort(new Error('cleanup'))
    await destructivePromise
  })

  it('skips worktree creation and enforces read-only scope when Bot work explicitly passes mode="read-only" (#5701)', async () => {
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
    const wtDir = path.join(tmpDir, 'wt-1')
    await mkdir(wtDir, { recursive: true })
    const createDefault = vi.fn(async () => ({
      path: wtDir,
      branch: 'kettu/wt-1',
      base: 'main',
      baseOid: 'a'.repeat(40),
    }))
    const h = createHarness({
      agentId: 'codex',
      initialConfig: [codexMode],
      worktrees: {
        createDefault,
        settings: () => ({ waitForSetup: false }),
        prepare: (_p: string, _w: unknown, onState: (state: { state: 'ready' }) => void) =>
          onState({ state: 'ready' }),
        stop: vi.fn(),
        recreate: vi.fn(),
      } as never,
    })
    await h.sessions.load()

    // Local Bot work with level: 'full' and explicit mode: 'read-only' must not create a worktree.
    const localRo = await h.sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'codex',
      model: null,
      prompt: 'Audit repository',
      title: 'Read-only audit',
      level: 'full',
      mode: 'read-only',
      worktree: true,
      bot: {
        botId: 'bot-ro',
        role: 'work',
        requestId: 'req-ro-local',
        homeHostId: null,
        botName: 'Auditor',
        botHandle: 'auditor',
        sourceKind: 'main',
      },
    })
    expect(localRo.branch).toBeNull()
    expect(createDefault).not.toHaveBeenCalled()
    expect(h.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(h.setConfigCalls).toContainEqual({ optionId: 'mode', value: 'read-only' })

    // Remote sessions.create with permissionMode: 'full-access' + options.mode: 'read-only' also stays read-only with no worktree.
    const remoteRo = await h.sessions.create({
      agentId: 'codex',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Audit remote repository' }],
      title: 'Remote read-only audit',
      scope: { level: 'commands', web: true },
      permissionMode: 'full-access',
      options: { mode: 'read-only' },
      bot: {
        botId: 'bot-ro',
        role: 'work',
        requestId: 'req-ro-remote',
        homeHostId: null,
        botName: 'Auditor',
        botHandle: 'auditor',
        sourceKind: 'main',
      },
    })
    expect(remoteRo.branch).toBeNull()
    expect(createDefault).not.toHaveBeenCalled()
    expect(h.newSessionCalls[1]?.fullAccess).not.toBe(true)

    // Explicit plan/default modes also skip worktree allocation when passed with level: 'full' (#7424).
    const localPlan = await h.sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'codex',
      model: null,
      prompt: 'Plan architecture',
      title: 'Plan-only audit',
      level: 'full',
      mode: 'plan',
      worktree: true,
      bot: {
        botId: 'bot-ro',
        role: 'work',
        requestId: 'req-plan-local',
        homeHostId: null,
        botName: 'Auditor',
        botHandle: 'auditor',
        sourceKind: 'main',
      },
    })
    expect(localPlan.branch).toBeNull()
    expect(createDefault).not.toHaveBeenCalled()

    const remoteDefault = await h.sessions.create({
      agentId: 'codex',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Inspect in default mode' }],
      title: 'Remote default mode',
      scope: { level: 'commands', web: true },
      permissionMode: 'full-access',
      options: { mode: 'default' },
      bot: {
        botId: 'bot-ro',
        role: 'work',
        requestId: 'req-default-remote',
        homeHostId: null,
        botName: 'Auditor',
        botHandle: 'auditor',
        sourceKind: 'main',
      },
    })
    expect(remoteDefault.branch).toBeNull()
    expect(createDefault).not.toHaveBeenCalled()

    // Writable Bot work without read-only mode still creates an isolated worktree.
    const writable = await h.sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'codex',
      model: null,
      prompt: 'Implement fix',
      title: 'Writable task',
      level: 'full',
      worktree: false,
      bot: {
        botId: 'bot-ro',
        role: 'work',
        requestId: 'req-rw-local',
        homeHostId: null,
        botName: 'Builder',
        botHandle: 'builder',
        sourceKind: 'main',
      },
    })
    expect(writable.branch).toBe('kettu/wt-1')
    expect(createDefault).toHaveBeenCalledTimes(1)
  })

  it('preserves full-access permissionPolicy on remote handoff Codex sessions and respects host allowsAgentFullAccess (#5780)', async () => {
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

    const hFull = createHarness({
      agentId: 'codex',
      initialConfig: [codexMode],
      offersFullAccess: () => true,
    })
    await hFull.sessions.load()
    const created = await hFull.sessions.create({
      agentId: 'codex',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Implement fix in worktree' }],
      title: 'Handoff full-access task',
      scope: { level: 'commands', web: true },
      permissionMode: 'full-access',
      bot: {
        botId: 'bot-dev',
        role: 'work',
        requestId: 'req-handoff-full',
        homeHostId: null,
        botName: 'Dev',
        botHandle: 'dev',
        sourceKind: 'handoff',
      },
    })
    expect(hFull.newSessionCalls[0]?.fullAccess).toBe(true)
    expect(hFull.setConfigCalls).toContainEqual({ optionId: 'mode', value: 'agent-full-access' })
    expect(hFull.sessions.starterRank(created.id)).toBe(4)

    // When the host disallows Full access for Codex, remote handoff clamps safely below agent-full-access.
    const hCapped = createHarness({
      agentId: 'codex',
      initialConfig: [codexMode],
      offersFullAccess: () => false,
    })
    await hCapped.sessions.load()
    await hCapped.sessions.create({
      agentId: 'codex',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Implement fix without full access' }],
      title: 'Handoff capped task',
      scope: { level: 'commands', web: true },
      permissionMode: 'full-access',
      bot: {
        botId: 'bot-dev',
        role: 'work',
        requestId: 'req-handoff-capped',
        homeHostId: null,
        botName: 'Dev',
        botHandle: 'dev',
        sourceKind: 'handoff',
      },
    })
    expect(hCapped.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(hCapped.setConfigCalls).not.toContainEqual({
      optionId: 'mode',
      value: 'agent-full-access',
    })

    // Closed bot_main with persisted record.config lacking a mode key falls back to botChatLevel ('full' -> rank 4).
    const hClosed = createHarness({
      agentId: 'codex',
      initialConfig: [codexMode],
      botChatLevel: () => 'full',
      releaseHiddenMs: 20,
    })
    await hClosed.sessions.load()
    const { sessionId: mainId } = await hClosed.sessions.createBotMainSession({
      bot: {
        id: 'bot-pm',
        name: 'PM',
        handle: 'pm',
        agentId: 'codex',
        model: null,
        effort: null,
        chatLevel: 'full',
        grants: [],
        limits: { maxConcurrent: null, maxDaily: null },
        paused: false,
        mainSessionId: null,
        createdAt: 1,
        updatedAt: 1,
      } as unknown as Bot,
      workspaceDir,
      workspaceScoped: false,
      title: 'PM',
      level: 'full',
      inheritAgentMode: false,
    })
    await vi.waitFor(() => expect(hClosed.sessions.summary(mainId).status).toBe('closed'))
    const internalRecords = (
      hClosed.sessions as unknown as {
        records: Map<string, { config?: Record<string, string | boolean> }>
      }
    ).records
    internalRecords.get(mainId)!.config = { model: 'o3' }
    expect(hClosed.sessions.starterRank(mainId)).toBe(4)
  })

  it('launches trusted routine bot_work in native full/auto/accept-edits modes locally and remotely while keeping outside-held routines scoped (#13479)', async () => {
    const claudeMode: ConfigOption = {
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
    }

    // 1. Local createBotWorkSession with trusted sourceKind: 'routine' maps full/commands/write to native modes.
    for (const [level, expectedMode] of [
      ['full', 'bypassPermissions'],
      ['commands', 'auto'],
      ['write', 'acceptEdits'],
    ] as const) {
      const h = createHarness({ agentId: 'claude-code', initialConfig: [claudeMode] })
      await h.sessions.load()
      await h.sessions.createBotWorkSession({
        projectPath: projectDir,
        agentId: 'claude-code',
        model: null,
        prompt: `Routine child ${level}`,
        title: `Routine child ${level}`,
        level,
        worktree: false,
        bot: {
          botId: 'bot-routine',
          role: 'work',
          requestId: `req-rt-${level}`,
          homeHostId: null,
          botName: 'Routine Bot',
          botHandle: 'routine-bot',
          sourceKind: 'routine',
        },
      })
      expect(h.setConfigCalls).toContainEqual({ optionId: 'mode', value: expectedMode })
      expect(Boolean(h.newSessionCalls[0]?.fullAccess)).toBe(level === 'full')
      h.sessions.shutdown()
      await h.sessions.flush()
    }

    // 2. Outside-held routine (`from.outside: true`) at commands stays strictly scope-gated in default mode.
    const hOutsideLocal = createHarness({ agentId: 'claude-code', initialConfig: [claudeMode] })
    await hOutsideLocal.sessions.load()
    await hOutsideLocal.sessions.createBotWorkSession({
      projectPath: projectDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Outside-held routine child',
      title: 'Outside routine child',
      level: 'commands',
      worktree: false,
      bot: {
        botId: 'bot-routine',
        role: 'work',
        requestId: 'req-rt-out',
        homeHostId: null,
        botName: 'Routine Bot',
        botHandle: 'routine-bot',
        sourceKind: 'routine',
      },
      from: { sessionId: 'parent-outside', title: 'Outside Routine', outside: true },
    })
    expect(hOutsideLocal.setConfigCalls).not.toContainEqual({ optionId: 'mode', value: 'auto' })
    expect(hOutsideLocal.newSessionCalls[0]?.fullAccess).not.toBe(true)

    // 3. Remote sessions.create with trusted sourceKind: 'routine' honors permissionMode: 'full-access'
    //    and narrows cleanly, while refusing widening and blocking from.outside: true.
    const hRemoteFull = createHarness({ agentId: 'claude-code', initialConfig: [claudeMode] })
    await hRemoteFull.sessions.load()
    const fullCreated = await hRemoteFull.sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Remote full routine subsession' }],
      title: 'Remote routine full',
      scope: { level: 'commands', web: true },
      permissionMode: 'full-access',
      bot: {
        botId: 'bot-routine',
        role: 'work',
        requestId: 'req-remote-rt-full',
        homeHostId: 'home-mac',
        botName: 'Routine Bot',
        botHandle: 'routine-bot',
        sourceKind: 'routine',
      },
    })
    expect(hRemoteFull.newSessionCalls[0]?.fullAccess).toBe(true)
    expect(hRemoteFull.setConfigCalls).toContainEqual({
      optionId: 'mode',
      value: 'bypassPermissions',
    })
    expect(hRemoteFull.sessions.starterRank(fullCreated.id)).toBe(4)

    const hRemoteCapped = createHarness({ agentId: 'claude-code', initialConfig: [claudeMode] })
    await hRemoteCapped.sessions.load()
    const cappedCreated = await hRemoteCapped.sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Remote capped routine subsession' }],
      title: 'Remote routine capped',
      scope: { level: 'commands', web: true },
      permissionMode: 'auto',
      options: { mode: 'bypassPermissions' },
      bot: {
        botId: 'bot-routine',
        role: 'work',
        requestId: 'req-remote-rt-cap',
        homeHostId: 'home-mac',
        botName: 'Routine Bot',
        botHandle: 'routine-bot',
        sourceKind: 'routine',
      },
    })
    expect(hRemoteCapped.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(hRemoteCapped.setConfigCalls).toContainEqual({ optionId: 'mode', value: 'auto' })
    expect(hRemoteCapped.sessions.starterRank(cappedCreated.id)).toBe(3)

    const hRemoteOutside = createHarness({ agentId: 'claude-code', initialConfig: [claudeMode] })
    await hRemoteOutside.sessions.load()
    await hRemoteOutside.sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Remote outside routine subsession' }],
      title: 'Remote outside routine',
      scope: { level: 'commands', web: true },
      permissionMode: 'full-access',
      options: { mode: 'bypassPermissions' },
      from: { sessionId: 'remote-parent-out', title: 'Outside Routine', outside: true },
      bot: {
        botId: 'bot-routine',
        role: 'work',
        requestId: 'req-remote-rt-out',
        homeHostId: 'home-mac',
        botName: 'Routine Bot',
        botHandle: 'routine-bot',
        sourceKind: 'routine',
      },
    })
    expect(hRemoteOutside.newSessionCalls[0]?.fullAccess).not.toBe(true)
    expect(hRemoteOutside.setConfigCalls).not.toContainEqual({
      optionId: 'mode',
      value: 'bypassPermissions',
    })
  })

  it('passes granted non-Git botWriteRoots as additionalDirectories for writable handoff bot_work sessions and isolates read-only and cross-host sessions (#13521)', async () => {
    const externalNonGit = path.join(tmpDir, 'external-vol', 'design-docs')
    const externalSub = path.join(externalNonGit, 'markdown-out')
    await mkdir(externalSub, { recursive: true })

    const ompMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'auto',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
        { value: 'full-access', name: 'Full access' },
      ],
    }

    // 1. Writable local handoff_to_bot OMP work session receives granted non-Git project & subfolder
    //    in additionalDirectories on newSession and loadSession, and auto-approves writes there.
    const hFull = createHarness({
      agentId: 'omp',
      initialConfig: [ompMode],
      releaseHiddenMs: 10,
      botReadRoots: () => [externalNonGit, externalSub],
      botWriteRoots: () => [externalNonGit, externalSub],
    })
    await hFull.sessions.load()
    const created = await hFull.sessions.createBotWorkSession({
      projectPath: workspaceDir,
      agentId: 'omp',
      model: null,
      prompt: 'Write 3 markdown files into markdown-out/',
      title: 'Handoff write docs',
      level: 'full',
      worktree: false,
      registerProject: false,
      bot: {
        botId: 'bot-aabbcc112233',
        role: 'work',
        requestId: 'req-handoff-13521',
        homeHostId: null,
        botName: 'Docs Bot',
        botHandle: 'docs',
        sourceKind: 'handoff',
      },
    })
    expect(hFull.newSessionCalls[0]?.fullAccess).toBe(true)
    expect(hFull.newSessionCalls[0]?.additionalDirectories).toEqual([externalNonGit, externalSub])
    expect(
      await hFull
        .getTarget()!
        .requestPermission(
          makeToolPermissionRequest('omp-write-sub', 'edit', [path.join(externalSub, 'part-1.md')]),
          new AbortController().signal,
        ),
    ).toEqual({ optionId: 'allow-once' })

    // Reopen / loadSession preserves additionalDirectories and fullAccess.
    await vi.waitFor(() => expect(hFull.sessions.summary(created.sessionId).status).toBe('closed'))
    await hFull.sessions.queue(created.sessionId, [{ type: 'text', text: 'Write another file' }])
    await vi.waitFor(() => expect(hFull.loadSessionCalls).toHaveLength(1))
    expect(hFull.loadSessionCalls[0]?.fullAccess).toBe(true)
    expect(hFull.loadSessionCalls[0]?.additionalDirectories).toEqual([externalNonGit, externalSub])

    // 2. Read-only bot_work never passes botWriteRoots as additionalDirectories.
    const hRead = createHarness({
      agentId: 'omp',
      initialConfig: [ompMode],
      botReadRoots: () => [externalNonGit],
      botWriteRoots: () => [externalNonGit],
    })
    await hRead.sessions.load()
    await hRead.sessions.createBotWorkSession({
      projectPath: workspaceDir,
      agentId: 'omp',
      model: null,
      prompt: 'Read only audit',
      title: 'Handoff read only',
      level: 'read',
      worktree: false,
      registerProject: false,
      bot: {
        botId: 'bot-aabbcc112233',
        role: 'work',
        requestId: 'req-handoff-ro',
        homeHostId: null,
        botName: 'Docs Bot',
        botHandle: 'docs',
        sourceKind: 'handoff',
      },
    })
    expect(hRead.newSessionCalls[0]?.additionalDirectories).toBeUndefined()

    // 3. Cross-host bot_work (`homeHostId !== null`) never receives local Bot writeRoots in
    //    additionalDirectories or scopeExtraRoots even when raw botId collides.
    const hRemote = createHarness({
      agentId: 'claude-code',
      botReadRoots: () => [externalNonGit],
      botWriteRoots: () => [externalNonGit],
    })
    await hRemote.sessions.load()
    await hRemote.sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Cross-host work' }],
      title: 'Cross-host work',
      scope: { level: 'commands', web: true },
      bot: {
        botId: 'bot-aabbcc112233',
        role: 'work',
        requestId: 'req-remote-collision',
        homeHostId: 'remote-home-host',
        botName: 'Remote Bot',
        botHandle: 'remote',
        sourceKind: 'handoff',
      },
    })
    expect(hRemote.newSessionCalls[0]?.additionalDirectories).toBeUndefined()
  })

  it('derives full handoff callerLevel for top-level native Pi sessions (agents.pi.permissionModes !== true) while keeping ranked/derived/unknown callers fail-closed (#13319)', async () => {
    const piModelOnly: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'claude-sonnet-4',
      choices: [{ value: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
    }
    const piModes: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
        { value: 'full-access', name: 'Full access' },
      ],
    }

    // 1. Default Pi (`agents.pi.permissionModes !== true`): top-level user session has starterRank === null
    //    (preserving start_session inheritance) AND nativeCallerLevel === 'full' -> handoff_to_bot honors target grants.
    const hPiNative = createHarness({
      agentId: 'pi',
      initialConfig: [piModelOnly],
      agents: {},
    })
    await hPiNative.sessions.load()
    const topPi = await hPiNative.sessions.create({
      agentId: 'pi',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Top-level Pi prompt' }],
    })
    expect(hPiNative.sessions.starterRank(topPi.id)).toBeNull()
    expect(hPiNative.sessions.nativeCallerLevel(topPi.id)).toBe('full')

    // Child/derived Pi session (`startedBy`) never passes through nativeCallerLevel (always null);
    // a cross-scope/unverified derived child stays strictly fail-closed to 'read'.
    const childPi = await hPiNative.sessions.create({
      agentId: 'pi',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Derived Pi child' }],
      startedBy: topPi.id,
      parentId: topPi.id,
    })
    expect(hPiNative.sessions.nativeCallerLevel(childPi.id)).toBeNull()
    const restrictedChildPi = await hPiNative.sessions.create({
      agentId: 'pi',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Read-only derived Pi child' }],
      startedBy: topPi.id,
      parentId: topPi.id,
      scope: { level: 'read', web: false },
    })
    expect(hPiNative.sessions.nativeCallerLevel(restrictedChildPi.id)).toBeNull()

    const botTmp = await mkdtemp(path.join(tmpdir(), 'kettu-pi-handoff-13319-'))
    const bots = new BotManager({
      userDataPath: botTmp,
      platform: 'darwin',
      hostName: () => 'Dev Mac',
      settings: () =>
        ({
          ...DEFAULT_SETTINGS,
          bots: { maxConcurrent: 5, allowAgentHandoff: true },
        }) as unknown as HostSettings,
      projects: () => [{ path: projectDir, name: 'proj', missing: false, lastOpenedAt: 1 }],
      agents: () => [
        {
          id: 'pi',
          name: 'Pi',
          status: 'ready',
          protocol: 'pi',
          limits: [],
          capabilities: {
            mcp: true,
            mcpHttp: true,
            resumeSession: true,
            forkSession: false,
            image: false,
            audio: false,
            embeddedContext: false,
            loadSession: true,
          },
          kettuServer: { runs: true, ready: true },
          installed: true,
          authenticated: true,
          message: null,
        } as unknown as ReturnType<ConstructorParameters<typeof BotManager>[0]['agents']>[number],
      ],
      sessions: {
        createMainSession: (p) => hPiNative.sessions.createBotMainSession(p),
        createWorkSession: (p) => hPiNative.sessions.createBotWorkSession(p),
        sendMessage: async () => {},
        readLatestReply: async () => null,
        archiveSession: async () => {},
        deleteSession: async () => {},
        deleteBotSessions: async () => [],
        countBotWorkSessions: () => 0,
        isSessionRunning: () => false,
        starterRank: (sid) =>
          hPiNative.sessions.has(sid) ? hPiNative.sessions.starterRank(sid) : null,
        nativeCallerLevel: (sid) =>
          hPiNative.sessions.has(sid) ? hPiNative.sessions.nativeCallerLevel(sid) : null,
        addHandoffEntry: () => 'entry-pi-13319',
        updateHandoffEntry: () => {},
        upsertReceiptJob: () => {},
      },
      emit: () => {},
      log: () => {},
    })
    try {
      await bots.load()
      const fullBot = await bots.create({
        name: 'Full Bot',
        handle: 'full-bot',
        agentId: 'pi',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      })
      const commandsBot = await bots.create({
        name: 'Cmd Bot',
        handle: 'cmd-bot',
        agentId: 'pi',
        chatLevel: 'commands',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      })
      const readBot = await bots.create({
        name: 'Read Bot',
        handle: 'read-bot',
        agentId: 'pi',
        chatLevel: 'read',
        grants: [{ kind: 'computer', hostId: null, level: 'read' }],
      })

      // Top-level native Pi reaches full on a full-granted Bot, and is still strictly bounded
      // by chatLevel / read grants on narrower Bots.
      const fullHand = await bots.handoff({
        botId: fullBot.id,
        sessionId: topPi.id,
        title: 'Full Pi handoff',
        text: 'Do full work',
      })
      expect((await bots.workOf(fullBot.id)).find((r) => r.id === fullHand.requestId)?.level).toBe(
        'full',
      )

      const cmdHand = await bots.handoff({
        botId: commandsBot.id,
        sessionId: topPi.id,
        title: 'Cmd Pi handoff',
        text: 'Do cmd work',
      })
      expect(
        (await bots.workOf(commandsBot.id)).find((r) => r.id === cmdHand.requestId)?.level,
      ).toBe('commands')

      const readHand = await bots.handoff({
        botId: readBot.id,
        sessionId: topPi.id,
        title: 'Read Pi handoff',
        text: 'Do read work',
      })
      expect((await bots.workOf(readBot.id)).find((r) => r.id === readHand.requestId)?.level).toBe(
        'read',
      )

      // Unknown caller and read-only derived Pi child remain fail-closed to 'read'.
      const unknownHand = await bots.handoff({
        botId: fullBot.id,
        sessionId: 'unknown-session-id',
        title: 'Unknown caller',
        text: 'Should stay read-only',
      })
      expect(
        (await bots.workOf(fullBot.id)).find((r) => r.id === unknownHand.requestId)?.level,
      ).toBe('read')

      const restrictedChildHand = await bots.handoff({
        botId: fullBot.id,
        sessionId: restrictedChildPi.id,
        title: 'Restricted derived child caller',
        text: 'Should stay read-only',
      })
      expect(
        (await bots.workOf(fullBot.id)).find((r) => r.id === restrictedChildHand.requestId)?.level,
      ).toBe('read')
    } finally {
      await bots.dispose()
      await rm(botTmp, { recursive: true, force: true })
    }

    // 2. When `agents.pi.permissionModes: true`, Pi honors exact starterRank (default -> 1 -> read).
    const hPiModesOn = createHarness({
      agentId: 'pi',
      initialConfig: [piModes, piModelOnly],
      agents: { pi: { permissionModes: true } },
    })
    await hPiModesOn.sessions.load()
    const piRanked = await hPiModesOn.sessions.create({
      agentId: 'pi',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Pi with permissionModes enabled' }],
    })
    expect(hPiModesOn.sessions.starterRank(piRanked.id)).toBe(1)
    expect(hPiModesOn.sessions.nativeCallerLevel(piRanked.id)).toBeNull()
  })
})

describe('Bot report silent stall and idle release guards (#4714, #4723, #4604)', () => {
  interface PromptInvocation {
    index: number
    blocks: readonly PromptBlock[]
    target: SessionTarget | null
    resolve: (result: PromptResult) => void
  }

  let tmpDir: string
  let workspaceDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-stall-'))
    workspaceDir = path.join(tmpDir, 'bots', 'bot-stall-112233', 'workspace')
    await mkdir(workspaceDir, { recursive: true })
  })

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      manager.shutdown()
      await manager.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  function makeReportFrom(): FromSession {
    return {
      sessionId: 'work-session-1',
      title: 'Build feature',
      ended: { agent: 'Antigravity', stopReason: 'end_turn', completedAt: 5000 },
    }
  }

  function createStallHarness(options?: {
    botReportSilentStallMs?: number
    cancelFallbackMs?: number
    releaseHiddenMs?: number
    initialConfig?: ConfigOption[]
    botWorkHasActiveRequest?: (sessionId: string) => boolean
    onPrompt?: (invocation: PromptInvocation) => void
  }) {
    const closeCalls: string[] = []
    const cancelCalls: string[] = []
    const promptCalls: PromptInvocation[] = []
    const promptWaiters: Array<{ count: number; resolve: () => void }> = []
    let target: SessionTarget | null = null
    let currentConfig: ConfigOption[] = options?.initialConfig
      ? structuredClone(options.initialConfig)
      : []

    const waitForPromptCount = (count: number): Promise<void> => {
      if (promptCalls.length >= count) return Promise.resolve()
      return new Promise<void>((resolve) => {
        promptWaiters.push({ count, resolve })
      })
    }

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, nextTarget: SessionTarget) => {
        target = nextTarget
      },
      unregister: () => {
        target = null
      },
      reopen: () => {},
      newSession: async () => ({
        sessionId: 'acp-bot-stall',
        config: structuredClone(currentConfig),
      }),
      loadSession: async () => ({ config: structuredClone(currentConfig) }),
      resumeSession: async () => ({ config: structuredClone(currentConfig) }),
      setConfigOption: async (_acpSessionId: string, optionId: string, value: string | boolean) => {
        currentConfig = currentConfig.map((opt) =>
          opt.id === optionId ? ({ ...opt, value } as ConfigOption) : opt,
        )
        return structuredClone(currentConfig)
      },
      closeSession: async (sessionId: string) => {
        closeCalls.push(sessionId)
      },
      prompt: (_sessionId: string, blocks: readonly PromptBlock[]) => {
        let resolve!: (result: PromptResult) => void
        const promise = new Promise<PromptResult>((res) => {
          resolve = res
        })
        const invocation: PromptInvocation = {
          index: promptCalls.length,
          blocks,
          target,
          resolve,
        }
        promptCalls.push(invocation)
        for (let i = promptWaiters.length - 1; i >= 0; i--) {
          if (promptCalls.length >= promptWaiters[i]!.count) {
            promptWaiters.splice(i, 1)[0]!.resolve()
          }
        }
        options?.onPrompt?.(invocation)
        return promise
      },
      cancel: async (sessionId: string) => {
        cancelCalls.push(sessionId)
      },
    }

    const runtime = {
      agentId: 'antigravity' as const,
      init: {
        capabilities: {
          loadSession: true,
          resumeSession: true,
          closeSession: true,
          steering: false,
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
        name: () => 'Antigravity',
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
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => ({ startModes: {} }) as never,
      ...(options?.botWorkHasActiveRequest
        ? { botWorkHasActiveRequest: options.botWorkHasActiveRequest }
        : {}),
      timings: {
        ...(options?.botReportSilentStallMs !== undefined
          ? { botReportSilentStallMs: options.botReportSilentStallMs }
          : {}),
        ...(options?.cancelFallbackMs !== undefined
          ? { cancelFallbackMs: options.cancelFallbackMs }
          : {}),
        ...(options?.releaseHiddenMs !== undefined
          ? { releaseHiddenMs: options.releaseHiddenMs }
          : {}),
      },
    })
    managers.push(sessions)
    return { sessions, closeCalls, cancelCalls, promptCalls, waitForPromptCount }
  }

  it('defaults botReportSilentStallMs to 5 minutes (300_000 ms) so long-context reasoning turns are not aborted (#4714)', () => {
    expect(SESSION_TIMINGS.botReportSilentStallMs).toBe(300_000)
  })

  it('disarms silent stall on plan updates, real usage progression, request effects, and contextRefresh (#4714)', async () => {
    const scenarios = ['plan', 'usage', 'request', 'contextRefresh'] as const
    for (const kind of scenarios) {
      let pendingPrompt: PromptInvocation | null = null
      const harness = createStallHarness({
        botReportSilentStallMs: 35,
        cancelFallbackMs: 15,
        onPrompt: (inv) => {
          pendingPrompt = inv
          if (kind === 'plan') {
            inv.target?.apply({
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'plan',
                    id: 'plan-1',
                    items: [{ content: 'Inspect logs', status: 'in_progress', priority: 'medium' }],
                  },
                },
              ],
              effects: [],
            })
          } else if (kind === 'usage') {
            inv.target?.apply({
              patches: [
                {
                  op: 'session.update',
                  changes: {
                    usage: {
                      used: 42_000,
                      size: 1_000_000,
                      cost: null,
                      tokens: {
                        total: 42_000,
                        input: 40_000,
                        output: 2_000,
                        thought: 1_500,
                        cacheRead: null,
                        cacheWrite: null,
                      },
                    },
                  },
                },
              ],
              effects: [],
            })
          } else if (kind === 'request') {
            inv.target?.apply({ patches: [], effects: [{ kind: 'request' }] })
          } else if (kind === 'contextRefresh') {
            inv.target?.apply({ patches: [], effects: [{ kind: 'contextRefresh' }] })
          }
        },
      })
      await harness.sessions.load()
      const bot = makeBot({ id: `bot-stall-${kind}`, agentId: 'antigravity' })
      const { sessionId } = await harness.sessions.createBotMainSession({
        bot,
        workspaceDir,
        workspaceScoped: true,
        title: bot.name,
        level: 'commands',
      })
      await harness.sessions.queue(
        sessionId,
        [{ type: 'text', text: `Work completed (${kind})` }],
        undefined,
        undefined,
        undefined,
        { kettu: true, from: makeReportFrom() },
      )
      await harness.waitForPromptCount(1)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(harness.promptCalls).toHaveLength(1)
      expect(harness.cancelCalls).toHaveLength(0)

      pendingPrompt!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
      await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'))
    }
  })

  it('unpauses and drains queued follow-up messages after retrying a silently stalled Bot report turn (#4723)', async () => {
    const harness = createStallHarness({
      botReportSilentStallMs: 35,
      cancelFallbackMs: 15,
      onPrompt: (inv) => {
        if (inv.index === 2 || inv.index === 3) {
          inv.target?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: `a-ok-${inv.index}`,
                  markdown: `Handled prompt ${inv.index}.`,
                  streaming: false,
                  attachments: [],
                },
              },
            ],
            effects: [],
          })
          inv.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
        }
      },
    })
    await harness.sessions.load()
    const bot = makeBot({ id: 'bot-stall-queue', agentId: 'antigravity' })
    const { sessionId } = await harness.sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: true,
      title: bot.name,
      level: 'commands',
    })

    await harness.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Work completed: build' }],
      undefined,
      undefined,
      undefined,
      { kettu: true, from: makeReportFrom() },
    )
    await harness.waitForPromptCount(1)

    const followUp = await harness.sessions.queue(sessionId, [
      { type: 'text', text: 'Next: run release checks' },
    ])
    expect(followUp.itemId).not.toBeNull()

    await vi.waitFor(
      () => expect(harness.sessions.summary(sessionId).lastTurn?.reason).toBe('failed'),
      { timeout: 10_000, interval: 5 },
    )
    const stalledSnap = await harness.sessions.snapshot(sessionId)
    expect(stalledSnap.session.queuePaused).toBe(true)
    expect(stalledSnap.session.queue).toHaveLength(1)

    await harness.sessions.retry(sessionId)
    await harness.waitForPromptCount(4)
    await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'), {
      timeout: 10_000,
      interval: 5,
    })
    const finalSnap = await harness.sessions.snapshot(sessionId)
    expect(finalSnap.session.queue).toHaveLength(0)
    expect(finalSnap.session.queuePaused).toBe(false)
    expect(
      harness.promptCalls[3]!.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
    ).toContain('Next: run release checks')
  })

  it('holds bot_work sessions from out-of-view idle release while an active BotRequest or background work is present (#4604)', async () => {
    let activeRequest = true
    const holder: { target: SessionTarget | null } = { target: null }
    const agyMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
      ],
    }
    const harness = createStallHarness({
      releaseHiddenMs: 30,
      initialConfig: [agyMode],
      botWorkHasActiveRequest: () => activeRequest,
      onPrompt: (inv) => {
        holder.target = inv.target
        inv.target?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'a-work',
                markdown: 'Done work.',
                streaming: false,
                attachments: [],
              },
            },
          ],
          effects: [],
        })
        inv.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
      },
    })
    await harness.sessions.load()
    const bot = makeBot({ id: 'bot-hold-work', agentId: 'antigravity' })
    const { sessionId: workId } = await harness.sessions.createBotWorkSession({
      projectPath: workspaceDir,
      agentId: 'antigravity',
      model: null,
      prompt: 'Execute task',
      title: 'Long task',
      level: 'commands',
      worktree: false,
      bot: {
        botId: bot.id,
        role: 'work',
        requestId: 'req-hold-1',
        homeHostId: null,
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'main',
      },
    })
    await vi.waitFor(() => expect(harness.sessions.summary(workId).status).toBe('ready'))

    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(harness.closeCalls).toHaveLength(0)
    expect(harness.sessions.summary(workId).status).toBe('ready')

    holder.target?.apply({
      patches: [],
      effects: [{ kind: 'backgroundRunning', running: true, listed: false }],
    })
    activeRequest = false
    harness.sessions.refreshSessionRelease(workId)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(harness.closeCalls).toHaveLength(0)
    expect(harness.sessions.summary(workId).status).toBe('ready')

    holder.target?.apply({
      patches: [],
      effects: [{ kind: 'backgroundRunning', running: false, listed: false }],
    })
    await vi.waitFor(() => expect(harness.closeCalls).toEqual(['acp-bot-stall']), {
      timeout: 10_000,
      interval: 5,
    })
    expect(harness.sessions.summary(workId).status).toBe('closed')
  })

  it('persists full-access permissionPolicy and sessionAlwaysAllow on every concurrent Pi handoff_to_bot session (#6783)', async () => {
    const targetsByAcpId = new Map<string, SessionTarget>()
    let acpSeq = 0
    const piMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan' },
        { value: 'auto', name: 'Auto' },
        { value: 'full-access', name: 'Full access' },
      ],
    }
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { pi: { permissionModes: true } },
      addedAgents: [],
      disabledAgents: [],
      proxy: { mode: 'environment' },
      git: { ...DEFAULT_SETTINGS.git },
      mcp: { kettu: { off: [] } },
      marketplace: { mcp: [], skills: [] },
      startModes: { pi: 'full-access' },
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
      defaultAgent: 'pi',
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (acpId: string, t: SessionTarget) => {
        targetsByAcpId.set(acpId, t)
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({
        sessionId: `acp-pi-${++acpSeq}`,
        config: structuredClone([piMode]),
        commands: [],
      }),
      loadSession: async () => ({
        config: structuredClone([piMode]),
        commands: [],
      }),
      setConfigOption: async (_acpId: string, optionId: string, value: string | boolean) =>
        [piMode].map((opt) => (opt.id === optionId ? ({ ...opt, value } as ConfigOption) : opt)),
      setMode: async () => {},
      // Keep prompts running so we can inspect live permission gating on each work session.
      prompt: () => new Promise<PromptResult>(() => {}),
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      agentId: 'pi' as const,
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
        name: () => 'Pi',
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
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, {
        get: () => () => {},
      }),
      settings: () => settings as never,
    })
    managers.push(sessions)
    await sessions.load()

    const botManager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => settings,
      projects: () => [],
      agents: () => [
        {
          id: 'pi',
          name: 'Pi',
          harnessId: 'pi',
          harnessName: 'Pi',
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
          capabilities: {
            mcp: true,
            mcpHttp: true,
            resumeSession: true,
            forkSession: false,
            image: false,
            audio: false,
            embeddedContext: false,
            loadSession: true,
          },
          kettuServer: { runs: true, ready: true },
          installed: true,
          authenticated: true,
          message: null,
        } as unknown as ReturnType<ConstructorParameters<typeof BotManager>[0]['agents']>[number],
      ],
      sessions: {
        createMainSession: (p) => sessions.createBotMainSession(p),
        createWorkSession: (p) => sessions.createBotWorkSession(p),
        sendMessage: async () => {},
        readLatestReply: async () => null,
        archiveSession: async () => {},
        deleteSession: async () => {},
        deleteBotSessions: async () => [],
        countBotWorkSessions: () => 0,
        isSessionRunning: () => false,
        starterRank: (sid) => (sessions.has(sid) ? sessions.starterRank(sid) : null),
        addHandoffEntry: () => 'entry-1',
        updateHandoffEntry: () => {},
        upsertReceiptJob: () => {},
      },
      emit: () => {},
      log: () => {},
    })

    try {
      await botManager.load()
      const fullGrants = [{ kind: 'computer' as const, hostId: null, level: 'full' as const }]
      const coordinator = await botManager.create({
        name: 'Coordinator',
        handle: 'coordinator',
        agentId: 'pi',
        grants: fullGrants,
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
      })
      const reviewer = await botManager.create({
        name: 'Reviewer',
        handle: 'reviewer',
        agentId: 'pi',
        grants: fullGrants,
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
      })
      const coordinatorMain = await botManager.ensureMainSession(coordinator.id)

      const tools = new BotTools({
        list: () => botManager.list(),
        get: (id) => botManager.get(id),
        findByHandle: async (handle) => {
          const found = botManager.findByHandle(handle)
          return found ? botManager.get(found.id) : null
        },
        create: (d) => botManager.create(d),
        update: (id, c) => botManager.update(id, c),
        delete: (id) => botManager.delete(id),
        workOf: (id) => botManager.workOf(id),
        handoff: (p) => botManager.handoff(p),
        canSeeBot: (sid, botId) => botManager.canSeeBot(sid, botId),
        countSessions: (id) => botManager.countSessions(id),
        allowAgentHandoff: () => true,
        botIdOfSession: (sid) => botManager.botIdOfMainSession(sid),
        sessionAgent: () => 'pi',
        agents: () => [],
        ask: () => {
          throw new Error('unexpected ask')
        },
        settle: () => {},
      })

      const origSaveHandoffs = BotStorage.prototype.saveHandoffs
      let releaseFirstSave!: () => void
      let firstSaveEntered!: () => void
      const firstSaveReady = new Promise<void>((resolve) => {
        firstSaveEntered = resolve
      })
      const firstSaveGate = new Promise<void>((resolve) => {
        releaseFirstSave = resolve
      })
      let saveCalls = 0
      const saveSpy = vi
        .spyOn(BotStorage.prototype, 'saveHandoffs')
        .mockImplementation(async function (this: BotStorage, ...args) {
          saveCalls++
          if (saveCalls === 1) {
            firstSaveEntered()
            await firstSaveGate
          }
          return origSaveHandoffs.apply(this, args)
        })

      let sessionIds: string[]
      try {
        const caller = { sessionId: coordinatorMain, project: workspaceDir }
        const firstCall = tools.call(caller, HANDOFF_TO_BOT, {
          bot: '@reviewer',
          title: 'Pi concurrent job 1',
          text: 'Run bash check 1',
        })
        await firstSaveReady
        const siblingCalls = [2, 3].map((idx) =>
          tools.call(caller, HANDOFF_TO_BOT, {
            bot: '@reviewer',
            title: `Pi concurrent job ${idx}`,
            text: `Run bash check ${idx}`,
          }),
        )
        await new Promise((r) => setTimeout(r, 15))
        releaseFirstSave()
        const results = await Promise.all([firstCall, ...siblingCalls])
        for (const res of results) {
          expect(res.isError).toBeUndefined()
        }
        const workReqs = await botManager.workOf(reviewer.id)
        expect(workReqs).toHaveLength(3)
        for (const req of workReqs) {
          expect(req.level).toBe('full')
          expect(req.scope).toEqual({ level: 'commands', web: true })
        }
        sessionIds = workReqs.map((r) => r.sessionId!).filter(Boolean)
      } finally {
        saveSpy.mockRestore()
      }

      await sessions.flush()
      const persistedSessions = JSON.parse(
        await readFile(path.join(tmpDir, 'state', 'sessions.json'), 'utf8'),
      ) as {
        sessions: Array<{
          id: string
          acpSessionId: string
          permissionPolicy?: { source: string; level: string | null }
          sessionAlwaysAllow?: boolean
        }>
      }

      expect(sessionIds).toHaveLength(3)
      for (const sid of sessionIds) {
        const rec = persistedSessions.sessions.find((s) => s.id === sid)
        expect(rec).toMatchObject({
          permissionPolicy: { source: 'explicit', level: 'full-access' },
          sessionAlwaysAllow: true,
        })
        const target = targetsByAcpId.get(rec!.acpSessionId)!
        expect(target).toBeDefined()
        // Ordinary command execution is auto-approved rather than blocking in awaiting_permission.
        expect(
          await target.requestPermission(
            makeToolPermissionRequest(`bash-${sid}`, 'execute', []),
            new AbortController().signal,
          ),
        ).toEqual({ optionId: 'allow-once' })
      }
    } finally {
      await botManager.dispose()
    }
  })
})

const AGY_BOT_ASK_SCHEMA = {
  type: 'object',
  properties: {
    q1: {
      type: 'string',
      title: 'Which deploy strategy should we use?',
      oneOf: [
        { const: '1', title: 'Blue-green', description: 'Zero-downtime swap' },
        { const: '2', title: 'Canary', description: 'Gradual rollout' },
      ],
    },
    q1_other: {
      type: 'string',
      title: 'Other',
    },
    q2: {
      type: 'array',
      title: 'Which checks should run before release?',
      items: {
        anyOf: [
          { const: '1', title: 'Lint' },
          { const: '2', title: 'Unit tests' },
          { const: '3', title: 'Smoke build' },
        ],
      },
    },
    q2_other: {
      type: 'string',
      title: 'Other',
    },
  },
}

describe('Antigravity ask_question in Bot chats and unattended turns (#7704)', () => {
  let tmpDir: string
  let workspaceDir: string
  let projectDir: string
  const managers: SessionManager[] = []
  const connections: AcpConnection[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-agy-ask-'))
    workspaceDir = path.join(tmpDir, 'bots', 'bot-agy-7704', 'workspace')
    projectDir = path.join(tmpDir, 'project')
    await mkdir(workspaceDir, { recursive: true })
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const conn of connections.splice(0)) conn.close()
    for (const m of managers.splice(0)) {
      m.shutdown()
      await m.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function createAgyBotHarness(options?: {
    servingHandoff?: (sessionId: string) => boolean
    channelChat?: (sessionId: string) => boolean
    onPromptTurn?: (
      ctx: { client: AgentContext; sessionId: string; promptIndex: number },
      ask: (callId?: string) => Promise<{ response?: CreateElicitationResponse; error?: unknown }>,
    ) => Promise<void>
  }) {
    let nextAcpSession = 0
    let promptCount = 0
    const workSnapshots: BotWorkPermissionSnapshot[] = []
    const elicitationResults: Array<{
      acpSessionId: string
      callId: string
      response?: CreateElicitationResponse
      error?: unknown
    }> = []

    const askOnAgy = async (
      client: AgentContext,
      acpSessionId: string,
      callId: string,
    ): Promise<{ response?: CreateElicitationResponse; error?: unknown }> => {
      const call = {
        toolCallId: callId,
        name: 'ask_question',
        status: 'in_progress' as const,
        kind: 'other' as const,
        title: 'Run ask_question',
        rawInput: {
          questions: [
            {
              question: 'Which deploy strategy should we use?',
              is_multi_select: false,
              options: ['Blue-green', 'Canary'],
            },
            {
              question: 'Which checks should run before release?',
              is_multi_select: true,
              options: ['Lint', 'Unit tests', 'Smoke build'],
            },
          ],
        },
      }
      await client.notify(methods.client.session.update, {
        sessionId: acpSessionId,
        update: { sessionUpdate: 'tool_call', ...call } as SessionUpdate,
      })
      try {
        const response = await client.request(methods.client.elicitation.create, {
          sessionId: acpSessionId,
          toolCallId: callId,
          mode: 'form',
          message: 'The agent has questions.',
          requestedSchema: AGY_BOT_ASK_SCHEMA,
        } as never)
        elicitationResults.push({ acpSessionId, callId, response })
        await client.notify(methods.client.session.update, {
          sessionId: acpSessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            ...call,
            status: 'completed',
          } as SessionUpdate,
        })
        return { response }
      } catch (error) {
        elicitationResults.push({ acpSessionId, callId, error })
        await client.notify(methods.client.session.update, {
          sessionId: acpSessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            ...call,
            status: 'failed',
          } as SessionUpdate,
        })
        return { error }
      }
    }

    const defaultConfigOptions = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        currentValue: 'default',
        options: [{ value: 'default', name: 'Default' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ]

    const app = agent({ name: 'agy-bot-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
        authMethods: [],
        _meta: { 'sh.kettu/session-flag': '--dangerously-skip-permissions' },
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: `agy-s-${++nextAcpSession}`,
        configOptions: defaultConfigOptions,
      }))
      .onRequest(methods.agent.session.resume, () => ({
        configOptions: defaultConfigOptions,
      }))
      .onRequest(methods.agent.session.setConfigOption, (ctx) => ({
        configOptions: defaultConfigOptions.map((opt) =>
          opt.id === ctx.params.configId ? { ...opt, currentValue: String(ctx.params.value) } : opt,
        ),
      }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const promptIndex = ++promptCount
        const runAsk = (callId = `ask-${promptIndex}`) =>
          askOnAgy(ctx.client, ctx.params.sessionId, callId)
        if (options?.onPromptTurn) {
          await options.onPromptTurn(
            { client: ctx.client, sessionId: ctx.params.sessionId, promptIndex },
            runAsk,
          )
        } else {
          await runAsk()
        }
        return { stopReason: 'end_turn' }
      })
      .onNotification(methods.agent.session.cancel, () => {})

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    connections.push(connection)
    const init = await connection.initialize('1.0.0')

    const settings: HostSettings = {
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
      defaultAgent: 'antigravity',
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const runtime = {
      agentId: 'antigravity' as const,
      init,
      connection,
    }
    let botManagerRef: BotManager | null = null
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
        name: () => 'Google Antigravity',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
        offersFullAccess: () => true,
      } as unknown as AgentManager,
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
      events: new Proxy({} as SessionEvents, {
        get: () => () => {},
      }),
      settings: () => settings as never,
      botMainServingHandoff: (sid) =>
        options?.servingHandoff?.(sid) ?? botManagerRef?.isMainServingHandoff(sid) ?? false,
      botMainChannelChat: (sid) =>
        options?.channelChat?.(sid) ?? botManagerRef?.isChannelChatSession(sid) ?? false,
      botWorkPermissionRequested: (snapshot) => {
        workSnapshots.push(snapshot)
      },
    })
    managers.push(sessions)
    await sessions.load()

    const botManager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => settings,
      projects: () => [],
      agents: () => [
        {
          id: 'antigravity',
          name: 'Google Antigravity',
          harnessId: 'antigravity',
          harnessName: 'Google Antigravity',
          isDefault: true,
          hidden: false,
          disabled: false,
          apiKey: null,
          state: 'ready',
          version: '1.6.1',
          package: null,
          signIn: 'signed-in',
          authMethods: [],
          canLogout: false,
          account: null,
          limits: [],
          capabilities: init.capabilities,
          kettuServer: { runs: true, ready: true },
          installed: true,
          authenticated: true,
          message: null,
        } as unknown as ReturnType<ConstructorParameters<typeof BotManager>[0]['agents']>[number],
      ],
      sessions: {
        createMainSession: (p) => sessions.createBotMainSession(p),
        createWorkSession: (p) => sessions.createBotWorkSession(p),
        sendMessage: async (sid, content, sendOptions) => {
          const { portId, device, ...queueOptions } = sendOptions ?? {}
          await sessions.queue(
            sid,
            content,
            portId,
            device,
            undefined,
            Object.keys(queueOptions).length > 0 ? queueOptions : undefined,
          )
        },
        readLatestReply: async () => null,
        archiveSession: async () => {},
        deleteSession: async () => {},
        deleteBotSessions: async () => [],
        countBotWorkSessions: () => 0,
        isSessionRunning: (sid) => sessions.summary(sid).status === 'running',
        isSessionWaiting: (sid) => sessions.isSessionWaiting(sid),
        isChatDirectlyWaiting: (sid) => sessions.isChatDirectlyWaiting(sid),
        starterRank: (sid) => (sessions.has(sid) ? sessions.starterRank(sid) : null),
        addHandoffEntry: () => 'entry-1',
        updateHandoffEntry: () => {},
        upsertReceiptJob: () => {},
      },
      emit: () => {},
      log: () => {},
    })
    botManagerRef = botManager
    await botManager.load()

    return { sessions, botManager, elicitationResults, workSnapshots }
  }

  it('renders and answers multi-select + Other ask_question cards in Bot main chat (even in full-access) and updates Bot needs_you state', async () => {
    const { sessions, botManager, elicitationResults } = await createAgyBotHarness()
    try {
      const bot = await botManager.create({
        name: 'Release Fox',
        handle: 'release',
        agentId: 'antigravity',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      })

      // Interactive owner message in Bot main chat under Full access.
      const { sessionId } = await botManager.sendMain({
        botId: bot.id,
        text: 'Plan the release',
        start: { mode: ANTIGRAVITY_FULL_ACCESS },
      })

      await vi.waitFor(() => {
        expect(sessions.summary(sessionId).status).toBe('awaiting_permission')
      })

      expect(sessions.summary(sessionId).permissionCount).toBe(1)
      expect(sessions.isChatDirectlyWaiting(sessionId)).toBe(true)

      const snapshot = await sessions.snapshot(sessionId)
      const thread = threadFromSnapshot(snapshot)
      expect(turnPhase(thread)).toEqual({ phase: 'question', count: 1 })

      const tool = snapshot.entries.find(
        (entry): entry is ToolEntry =>
          entry.kind === 'tool' && Boolean(entry.permission?.questions),
      )
      expect(tool).toBeDefined()
      expect(tool!.permission!.questions).toEqual([
        {
          header: '',
          question: 'Which deploy strategy should we use?',
          multiSelect: false,
          options: [
            { label: 'Blue-green', description: 'Zero-downtime swap' },
            { label: 'Canary', description: 'Gradual rollout' },
          ],
          allowsText: true,
          secret: false,
        },
        {
          header: '',
          question: 'Which checks should run before release?',
          multiSelect: true,
          options: [{ label: 'Lint' }, { label: 'Unit tests' }, { label: 'Smoke build' }],
          allowsText: true,
          secret: false,
        },
      ])

      const waitingView = await botManager.get(bot.id)
      expect(waitingView.status).toBe('needs_you')
      expect(waitingView.needsYouCount).toBe(1)

      // Answer with single-select + multi-select + custom Other text.
      await sessions.respond(sessionId, tool!.permission!.requestId, {
        answers: [
          { question: 0, choices: [1] },
          { question: 1, choices: [2, 0], text: 'Verify macOS DMG' },
        ],
      })

      await vi.waitFor(() => {
        expect(sessions.summary(sessionId).status).toBe('ready')
      })

      expect(elicitationResults).toHaveLength(1)
      expect(elicitationResults[0]!.response).toEqual({
        action: 'accept',
        content: {
          q1: '2',
          q2: ['1', '3'],
          q2_other: 'Verify macOS DMG',
        },
      })
      expect(sessions.summary(sessionId).permissionCount).toBe(0)
      expect(sessions.isChatDirectlyWaiting(sessionId)).toBe(false)

      const settledSnap = await sessions.snapshot(sessionId)
      const settledTool = settledSnap.entries.find(
        (entry): entry is ToolEntry => entry.kind === 'tool' && entry.id === tool!.id,
      )
      expect(settledTool?.permission).toBeNull()
      expect(settledTool?.permissionResult).toMatchObject({
        questions: [
          {
            question: 'Which deploy strategy should we use?',
            answered: true,
            answer: 'Canary',
          },
          {
            question: 'Which checks should run before release?',
            answered: true,
            answer: 'Lint, Smoke build, Verify macOS DMG',
          },
        ],
      })

      const readyView = await botManager.get(bot.id)
      expect(readyView.status).toBe('idle')
      expect(readyView.needsYouCount).toBe(0)
    } finally {
      await botManager.dispose()
    }
  })

  it('supports skip and cancel on ask_question in Bot sibling chats without leaving stale waiting state', async () => {
    const { sessions, botManager, elicitationResults } = await createAgyBotHarness()
    try {
      const bot = await botManager.create({
        name: 'Sibling Fox',
        handle: 'sibling',
        agentId: 'antigravity',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      })
      const { chatId: siblingChatId } = await botManager.newChat(bot.id)

      // 1. Skip submits empty answers -> agy receives `{ action: 'decline' }`.
      const { sessionId: siblingSessionId } = await botManager.sendChat({
        botId: bot.id,
        chatId: siblingChatId,
        text: 'Ask me a question in sibling chat',
      })
      await vi.waitFor(() => {
        expect(sessions.summary(siblingSessionId).status).toBe('awaiting_permission')
      })
      expect((await botManager.get(bot.id)).status).toBe('needs_you')
      const snap1 = await sessions.snapshot(siblingSessionId)
      const ask1 = snap1.entries.find(
        (entry): entry is ToolEntry =>
          entry.kind === 'tool' && Boolean(entry.permission?.questions),
      )!
      await sessions.respond(siblingSessionId, ask1.permission!.requestId, { answers: [] })
      await vi.waitFor(() => {
        expect(sessions.summary(siblingSessionId).status).toBe('ready')
      })
      expect(elicitationResults[0]!.response).toEqual({ action: 'decline' })
      expect((await botManager.get(bot.id)).status).toBe('idle')

      // 2. Cancelling the turn clears the question card and waiting status cleanly.
      await botManager.sendChat({
        botId: bot.id,
        chatId: siblingChatId,
        text: 'Ask another question that I will cancel',
      })
      await vi.waitFor(() => {
        expect(sessions.summary(siblingSessionId).status).toBe('awaiting_permission')
      })
      await sessions.cancel(siblingSessionId)
      await vi.waitFor(() => {
        expect(sessions.summary(siblingSessionId).status).toBe('ready')
      })
      expect(sessions.summary(siblingSessionId).permissionCount).toBe(0)
      expect(sessions.isChatDirectlyWaiting(siblingSessionId)).toBe(false)
      expect((await botManager.get(bot.id)).status).toBe('idle')
      const snap2 = await sessions.snapshot(siblingSessionId)
      const pendingAfterCancel = snap2.entries.filter(
        (entry): entry is ToolEntry => entry.kind === 'tool' && entry.permission !== null,
      )
      expect(pendingAfterCancel).toEqual([])
    } finally {
      await botManager.dispose()
    }
  })

  it('declines ask_question cleanly on unattended Bot turns while allowing owner-direct work report wakeups, owner channel turns, external tool gates, and bot_work questions (#7704, #11249)', async () => {
    let handoffActive = false
    let askToolGate = false
    const channelDmIds = new Set<string>()
    const { sessions, botManager, elicitationResults, workSnapshots } = await createAgyBotHarness({
      servingHandoff: () => handoffActive,
      channelChat: (sid) => channelDmIds.has(sid),
      onPromptTurn: async ({ client, sessionId, promptIndex }, runAsk) => {
        await runAsk(`ask-${promptIndex}`)
        if (askToolGate) {
          askToolGate = false
          await client.request(methods.client.session.requestPermission, {
            sessionId,
            toolCall: {
              toolCallId: `perm-${promptIndex}`,
              title: 'Run shell command',
              kind: 'execute',
              status: 'pending',
              rawInput: { CommandLine: 'rm -rf /tmp/demo' },
            },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' },
            ],
          } as never)
        }
      },
    })

    try {
      const bot = makeBot({ id: 'bot-agy-7704', agentId: 'antigravity' })
      const { sessionId: mainId } = await sessions.createBotMainSession({
        bot,
        workspaceDir,
        workspaceScoped: true,
        title: bot.name,
      })

      // 1. Non-report Bot wakeup (`kettu: true`, `from` without `ended`, e.g. work-permission wake)
      //    declines ask_question immediately with `questionEnd: 'unavailable'` and no RPC error.
      await sessions.queue(
        mainId,
        [{ type: 'text', text: 'Work session needs approval' }],
        undefined,
        undefined,
        undefined,
        {
          kettu: true,
          from: { sessionId: 'work-1', title: 'Work 1' },
        },
      )
      await vi.waitFor(() => {
        expect(elicitationResults).toHaveLength(1)
        expect(sessions.summary(mainId).status).toBe('ready')
      })
      expect(elicitationResults[0]!.error).toBeUndefined()
      expect(elicitationResults[0]!.response).toEqual({ action: 'decline' })
      expect(sessions.summary(mainId).permissionCount).toBe(0)
      const mainSnapAfterWakeup = await sessions.snapshot(mainId)
      expect(
        mainSnapAfterWakeup.entries.find(
          (e) =>
            e.kind === 'tool' &&
            e.permissionResult === 'withdrawn' &&
            e.questionEnd === 'unavailable',
        ),
      ).toBeDefined()

      // 1b. Owner-direct bot_main woken by a work completion report (`from.ended`) ALLOWS the
      //     interactive ask_question card (#11249).
      await sessions.queue(
        mainId,
        [{ type: 'text', text: '[Bot work report — 1 item finished]' }],
        undefined,
        undefined,
        undefined,
        {
          kettu: true,
          from: {
            sessionId: 'work-1',
            title: 'Release v1.4.2',
            ended: { agent: 'Google Antigravity', stopReason: 'end_turn', completedAt: Date.now() },
          },
        },
      )
      await vi.waitFor(() => {
        expect(sessions.summary(mainId).status).toBe('awaiting_permission')
      })
      expect(sessions.isChatDirectlyWaiting(mainId)).toBe(true)
      const reportSnap = await sessions.snapshot(mainId)
      const reportAsk = reportSnap.entries.find(
        (entry): entry is ToolEntry =>
          entry.kind === 'tool' && Boolean(entry.permission?.questions),
      )
      expect(reportAsk).toBeDefined()
      await sessions.respond(mainId, reportAsk!.permission!.requestId, {
        answers: [{ question: 0, choices: [0] }],
      })
      await vi.waitFor(() => {
        expect(elicitationResults).toHaveLength(2)
        expect(sessions.summary(mainId).status).toBe('ready')
      })
      expect(elicitationResults[1]!.response).toEqual({
        action: 'accept',
        content: { q1: '1' },
      })

      // 1c. Redirected outside work report (`from.outside: true`) into mainId STILL declines.
      await sessions.queue(
        mainId,
        [{ type: 'text', text: '[Bot work report — outside work]' }],
        undefined,
        undefined,
        undefined,
        {
          kettu: true,
          from: {
            sessionId: 'work-outside',
            title: 'Group task',
            outside: true,
            ended: { agent: 'Google Antigravity', stopReason: 'end_turn', completedAt: Date.now() },
          },
        },
      )
      await vi.waitFor(() => {
        expect(elicitationResults).toHaveLength(3)
        expect(sessions.summary(mainId).status).toBe('ready')
      })
      expect(elicitationResults[2]!.error).toBeUndefined()
      expect(elicitationResults[2]!.response).toEqual({ action: 'decline' })

      // 2. Cross-Bot / @handle hand-off turn (even on a completion report summary) declines.
      handoffActive = true
      try {
        await sessions.queue(
          mainId,
          [{ type: 'text', text: '[Bot work report — handoff summary]' }],
          undefined,
          undefined,
          undefined,
          {
            kettu: true,
            from: {
              sessionId: 'work-handoff',
              title: 'Handoff work',
              ended: {
                agent: 'Google Antigravity',
                stopReason: 'end_turn',
                completedAt: Date.now(),
              },
            },
          },
        )
        await vi.waitFor(() => {
          expect(elicitationResults).toHaveLength(4)
          expect(sessions.summary(mainId).status).toBe('ready')
        })
      } finally {
        handoffActive = false
      }
      expect(elicitationResults[3]!.error).toBeUndefined()
      expect(elicitationResults[3]!.response).toEqual({ action: 'decline' })
      expect(sessions.summary(mainId).permissionCount).toBe(0)

      // 2b. External channel owner DM (`chat.kind === 'channel'`, direct DM without `outside: true`)
      //     woken by a work completion report STILL declines because replies return to the channel.
      const { sessionId: channelDmId } = await sessions.createBotMainSession({
        bot,
        workspaceDir,
        workspaceScoped: true,
        title: 'Telegram DM',
      })
      channelDmIds.add(channelDmId)
      await sessions.queue(
        channelDmId,
        [{ type: 'text', text: '[Bot work report — 1 item finished]' }],
        undefined,
        undefined,
        undefined,
        {
          kettu: true,
          from: {
            sessionId: 'work-dm',
            title: 'DM task',
            ended: { agent: 'Google Antigravity', stopReason: 'end_turn', completedAt: Date.now() },
          },
        },
      )
      await vi.waitFor(() => {
        expect(elicitationResults).toHaveLength(5)
        expect(sessions.summary(channelDmId).status).toBe('ready')
      })
      expect(elicitationResults[4]!.error).toBeUndefined()
      expect(elicitationResults[4]!.response).toEqual({ action: 'decline' })

      // 3. External channel chat: inbound channel turn declines ask_question cleanly,
      //    while a regular tool permission gate in the same turn STILL waits for owner approval.
      const { sessionId: channelId } = await sessions.createBotMainSession({
        bot,
        workspaceDir,
        workspaceScoped: true,
        title: 'Telegram Group',
        outside: true,
      })
      askToolGate = true
      await sessions.queue(
        channelId,
        [{ type: 'text', text: 'Deploy now?' }],
        undefined,
        undefined,
        undefined,
        {
          channel: {
            channelKey: 'plugin:telegram:bot1',
            title: 'Telegram',
            chatTitle: 'Telegram Group',
            senderLabel: 'Alice',
          },
        },
      )
      await vi.waitFor(() => {
        expect(elicitationResults).toHaveLength(6)
        expect(sessions.summary(channelId).status).toBe('awaiting_permission')
      })
      expect(elicitationResults[5]!.error).toBeUndefined()
      expect(elicitationResults[5]!.response).toEqual({ action: 'decline' })
      // Regular tool permission gate still paused cleanly for owner decision.
      const channelSnap = await sessions.snapshot(channelId)
      const permTool = channelSnap.entries.find(
        (entry): entry is ToolEntry =>
          entry.kind === 'tool' && entry.permission !== null && !entry.permission.questions,
      )
      expect(permTool).toBeDefined()
      await sessions.respond(channelId, permTool!.permission!.requestId, {
        optionId: 'reject-once',
      })
      await vi.waitFor(() => {
        expect(sessions.summary(channelId).status).toBe('ready')
      })

      // 4. Owner-typed turn inside the same channel chat STILL shows the interactive question card!
      await sessions.queue(channelId, [{ type: 'text', text: 'Owner direct follow-up' }])
      await vi.waitFor(() => {
        expect(sessions.summary(channelId).status).toBe('awaiting_permission')
      })
      const ownerChannelSnap = await sessions.snapshot(channelId)
      const ownerAsk = ownerChannelSnap.entries.find(
        (entry): entry is ToolEntry =>
          entry.kind === 'tool' && Boolean(entry.permission?.questions),
      )
      expect(ownerAsk).toBeDefined()
      await sessions.respond(channelId, ownerAsk!.permission!.requestId, {
        answers: [{ question: 0, choices: [0] }],
      })
      await vi.waitFor(() => {
        expect(sessions.summary(channelId).status).toBe('ready')
      })
      expect(elicitationResults[6]!.response).toEqual({
        action: 'accept',
        content: { q1: '1' },
      })

      // 5. Unattended Bot-owned routine run declines ask_question on its automated run, then allows interactive follow-up.
      const routineSummary = await sessions.createRun({
        agentId: 'antigravity',
        projectPath: projectDir,
        prompt: 'Nightly Bot check',
        mode: 'default',
        scope: { level: 'read', web: false },
        options: {},
        bot: {
          botId: bot.id,
          role: 'work',
          homeHostId: null,
          botName: bot.name,
          botHandle: bot.handle,
          sourceKind: 'routine',
        },
        routine: {
          routineId: 'r-1',
          runId: 'run-1',
          trigger: 'schedule',
          scheduledFor: null,
        },
      })
      await vi.waitFor(() => {
        expect(elicitationResults).toHaveLength(8)
        expect(sessions.summary(routineSummary.id).status).toBe('ready')
      })
      expect(elicitationResults[7]!.error).toBeUndefined()
      expect(elicitationResults[7]!.response).toEqual({ action: 'decline' })

      await sessions.queue(routineSummary.id, [
        { type: 'text', text: 'Interactive follow-up on routine' },
      ])
      await vi.waitFor(() => {
        expect(sessions.summary(routineSummary.id).status).toBe('awaiting_permission')
      })
      const routineSnap = await sessions.snapshot(routineSummary.id)
      const routineAsk = routineSnap.entries.find(
        (entry): entry is ToolEntry =>
          entry.kind === 'tool' && Boolean(entry.permission?.questions),
      )
      expect(routineAsk).toBeDefined()
      await sessions.respond(routineSummary.id, routineAsk!.permission!.requestId, {
        answers: [{ question: 0, choices: [1] }],
      })
      await vi.waitFor(() => {
        expect(sessions.summary(routineSummary.id).status).toBe('ready')
      })
      expect(elicitationResults[8]!.response).toEqual({
        action: 'accept',
        content: { q1: '2' },
      })

      // Standalone user routine runs keep interactive question cards for the routine's waiting notification.
      const userRoutineSummary = await sessions.createRun({
        agentId: 'antigravity',
        projectPath: projectDir,
        prompt: 'User routine check',
        mode: 'default',
        scope: { level: 'read', web: false },
        options: {},
        routine: {
          routineId: 'r-user',
          runId: 'run-user',
          trigger: 'manual',
          scheduledFor: null,
        },
      })
      await vi.waitFor(() => {
        expect(sessions.summary(userRoutineSummary.id).status).toBe('awaiting_permission')
      })
      const userRoutineSnap = await sessions.snapshot(userRoutineSummary.id)
      const userRoutineAsk = userRoutineSnap.entries.find(
        (entry): entry is ToolEntry =>
          entry.kind === 'tool' && Boolean(entry.permission?.questions),
      )
      expect(userRoutineAsk).toBeDefined()
      await sessions.respond(userRoutineSummary.id, userRoutineAsk!.permission!.requestId, {
        answers: [{ question: 0, choices: [0] }],
      })
      await vi.waitFor(() => {
        expect(sessions.summary(userRoutineSummary.id).status).toBe('ready')
      })
      expect(elicitationResults[9]!.response).toEqual({
        action: 'accept',
        content: { q1: '1' },
      })

      // 6. Bot work session ask_question still pauses and notifies botWorkPermissionRequested.
      const { sessionId: workId } = await sessions.createBotWorkSession({
        projectPath: projectDir,
        agentId: 'antigravity',
        model: null,
        prompt: 'Implement feature and ask if unclear',
        title: 'Work job',
        level: 'full',
        bot: {
          botId: bot.id,
          role: 'work',
          homeHostId: null,
          botName: bot.name,
          botHandle: bot.handle,
          requestId: 'req-work-1',
        },
      })
      await vi.waitFor(() => {
        expect(workSnapshots).toHaveLength(1)
        expect(sessions.summary(workId).status).toBe('awaiting_permission')
      })
      expect(workSnapshots[0]).toMatchObject({
        workSessionId: workId,
        reason: 'question',
        requiresUser: false,
      })
      await sessions.respond(workId, workSnapshots[0]!.requestId, {
        answers: [{ question: 0, choices: [0] }],
      })
      await vi.waitFor(() => {
        expect(sessions.summary(workId).status).toBe('ready')
      })
      expect(elicitationResults[10]!.response).toEqual({
        action: 'accept',
        content: { q1: '1' },
      })
    } finally {
      await botManager.dispose()
    }
  })

  it('does not let a mirrored computer-use request mask direct ask_question waiting status in Bot main chat', async () => {
    const { sessions, botManager } = await createAgyBotHarness()
    try {
      const bot = await botManager.create({
        name: 'Desktop Fox',
        handle: 'desktop',
        agentId: 'antigravity',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      })
      const { sessionId: mainId } = await botManager.sendMain({
        botId: bot.id,
        text: 'Ask me while computer approval is mirrored',
      })
      await vi.waitFor(() => {
        expect(sessions.summary(mainId).status).toBe('awaiting_permission')
      })

      // Even when the work session has an escalated computer request mirrored into mainId,
      // mainId's own ask_question card still reports direct waiting on both SessionManager and BotManager.
      expect(sessions.isChatDirectlyWaiting(mainId)).toBe(true)
      const isDirect = (
        botManager as unknown as {
          isOpenChatDirectlyWaiting(
            sessionId: string,
            escalatedChatSessions: ReadonlySet<string>,
            escalatedComputerSessions: ReadonlySet<string>,
          ): boolean
        }
      ).isOpenChatDirectlyWaiting(mainId, new Set<string>(), new Set<string>([mainId]))
      expect(isDirect).toBe(true)

      await sessions.cancel(mainId)
      await vi.waitFor(() => {
        expect(sessions.summary(mainId).status).toBe('ready')
      })
    } finally {
      await botManager.dispose()
    }
  })

  it('distinguishes personal Bot main/sibling chats from bound channel DM and group chats via isChannelChatSession (#11249)', async () => {
    const { sessions, botManager, elicitationResults } = await createAgyBotHarness()
    try {
      const bot = await botManager.create({
        name: 'Channel Check Fox',
        handle: 'chancheck',
        agentId: 'antigravity',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      })
      const { sessionId: mainId } = await botManager.sendMain({
        botId: bot.id,
        text: 'Open main chat',
      })
      await vi.waitFor(() => {
        expect(sessions.summary(mainId).status).toBe('awaiting_permission')
      })
      await sessions.cancel(mainId)
      await vi.waitFor(() => {
        expect(sessions.summary(mainId).status).toBe('ready')
      })

      const { chatId: siblingChatId } = await botManager.newChat(bot.id)
      const { sessionId: siblingId } = await botManager.sendChat({
        botId: bot.id,
        chatId: siblingChatId,
        text: 'Open sibling chat',
      })
      await vi.waitFor(() => {
        expect(sessions.summary(siblingId).status).toBe('awaiting_permission')
      })
      await sessions.cancel(siblingId)
      await vi.waitFor(() => {
        expect(sessions.summary(siblingId).status).toBe('ready')
      })

      const { sessionId: dmSessionId } = await sessions.createBotMainSession({
        bot,
        workspaceDir,
        workspaceScoped: true,
        title: 'Telegram DM',
      })
      const { sessionId: groupSessionId } = await sessions.createBotMainSession({
        bot,
        workspaceDir,
        workspaceScoped: true,
        title: 'Telegram Group',
        outside: true,
      })
      const botsMap = (botManager as unknown as { bots: Map<string, Bot> }).bots
      const current = botsMap.get(bot.id)!
      const now = Date.now()
      botsMap.set(bot.id, {
        ...current,
        chats: [
          ...(current.chats ?? []),
          {
            id: 'chat-dm',
            kind: 'channel',
            sessionId: dmSessionId,
            title: 'Telegram DM',
            archived: false,
            createdAt: now,
            updatedAt: now,
            channel: {
              channelKey: 'plugin:telegram:bot1',
              chatId: 'dm-1',
              direct: true,
            },
          },
          {
            id: 'chat-group',
            kind: 'channel',
            sessionId: groupSessionId,
            title: 'Telegram Group',
            archived: false,
            createdAt: now,
            updatedAt: now,
            channel: {
              channelKey: 'plugin:telegram:bot1',
              chatId: 'group-1',
              chatTitle: 'Telegram Group',
            },
          },
        ],
      })

      expect(botManager.isChannelChatSession(mainId)).toBe(false)
      expect(botManager.isChannelChatSession(siblingId)).toBe(false)
      expect(botManager.isChannelChatSession(dmSessionId)).toBe(true)
      expect(botManager.isChannelChatSession(groupSessionId)).toBe(true)

      const reportFrom = {
        sessionId: 'work-sibling',
        title: 'Release prep',
        ended: { agent: 'Google Antigravity', stopReason: 'end_turn' as const, completedAt: now },
      }

      // Sibling personal chat woken by work report allows ask_question card.
      await sessions.deliverBotReport(siblingId, '[Bot work report — 1 item finished]', reportFrom)
      await vi.waitFor(() => {
        expect(sessions.summary(siblingId).status).toBe('awaiting_permission')
      })
      const sibSnap = await sessions.snapshot(siblingId)
      const sibAsk = sibSnap.entries.find(
        (entry): entry is ToolEntry =>
          entry.kind === 'tool' && Boolean(entry.permission?.questions),
      )
      expect(sibAsk).toBeDefined()
      await sessions.respond(siblingId, sibAsk!.permission!.requestId, {
        answers: [{ question: 0, choices: [0] }],
      })
      await vi.waitFor(() => {
        expect(sessions.summary(siblingId).status).toBe('ready')
      })
      expect(elicitationResults.at(-1)?.response).toEqual({
        action: 'accept',
        content: { q1: '1' },
      })

      // Bound channel direct DM (no `outside` flag) woken by work report declines ask_question cleanly.
      const beforeDm = elicitationResults.length
      await sessions.deliverBotReport(
        dmSessionId,
        '[Bot work report — 1 item finished]',
        reportFrom,
      )
      await vi.waitFor(() => {
        expect(elicitationResults.length).toBeGreaterThan(beforeDm)
        expect(sessions.summary(dmSessionId).status).toBe('ready')
      })
      expect(elicitationResults.at(-1)?.error).toBeUndefined()
      expect(elicitationResults.at(-1)?.response).toEqual({ action: 'decline' })
    } finally {
      await botManager.dispose()
    }
  })
})

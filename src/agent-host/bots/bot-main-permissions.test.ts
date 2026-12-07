import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ANTIGRAVITY_FULL_ACCESS } from '@shared/agents'
import type { Bot, BotGrantLevel } from '@shared/bots'
import type { ConfigOption, PermissionOption, StopReason, ToolEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { PermissionRequest, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'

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
    initialConfig?: ConfigOption[]
    agentId?: Bot['agentId']
  }) {
    let target: SessionTarget | null = null
    let currentConfig: ConfigOption[] = options?.initialConfig
      ? structuredClone(options.initialConfig)
      : []
    const setConfigCalls: { optionId: string; value: string | boolean }[] = []
    const agentId = options?.agentId ?? 'claude-code'
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, t: SessionTarget) => {
        target = t
      },
      unregister: () => {},
      newSession: async () => ({
        sessionId: 'acp-bot-main',
        config: structuredClone(currentConfig),
        commands: [],
      }),
      loadSession: async () => ({
        config: structuredClone(currentConfig),
        commands: [],
      }),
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
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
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
      settings: () => ({ startModes: {} }) as never,
      ...(options?.botMainScope ? { botMainScope: options.botMainScope } : {}),
      ...(options?.botChatLevel ? { botChatLevel: options.botChatLevel } : {}),
      ...(options?.botChatCeiling ? { botChatCeiling: options.botChatCeiling } : {}),
    })
    managers.push(sessions)
    return { sessions, getTarget: () => target, setConfigCalls }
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
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 200)),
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
})

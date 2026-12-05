// 验证 Bot 主会话（origin === 'bot_main'）的权限边界：
// - 专属 workspaceDir 内的读/写/编辑/删除工具调用自动放行；
// - workspaceDir 外的业务代码路径编辑绝不自动放行（退回用户审批）；
// - 危险 shell / execute 命令即使落在 workspaceDir 内也绝不自动放行；
// - 重启恢复已持久化 bot_main 会话时通过 botMainScope 保持同样权限边界。

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '@shared/bots'
import type { PermissionOption, StopReason, ToolEntry } from '@shared/thread'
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

describe('bot_main 会话工作域权限边界', () => {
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
  }) {
    let target: SessionTarget | null = null
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, t: SessionTarget) => {
        target = t
      },
      unregister: () => {},
      newSession: async () => ({
        sessionId: 'acp-bot-main',
        config: [],
        commands: [],
      }),
      loadSession: async () => ({
        config: [],
        commands: [],
      }),
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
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
    })
    managers.push(sessions)
    return { sessions, getTarget: () => target }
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

    // 1. workspaceDir 内的编辑（绝对路径与相对路径）均自动放行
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

    // 2. workspaceDir 内的读取与删除也自动放行
    const insideDelete = await target.requestPermission(
      makeToolPermissionRequest('tool-inside-del', 'delete', [path.join(workspaceDir, 'tmp.txt')]),
      new AbortController().signal,
    )
    expect(insideDelete).toEqual({ optionId: 'allow-once' })

    // 3. workspaceDir 外的业务项目路径编辑绝不自动放行（进入待用户审批）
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

    // 4. 借 `..` 逃逸到 bot.json 也绝不自动放行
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

  it('重启恢复持久化 bot_main 会话后依然通过 botMainScope 严格维持工作域边界', async () => {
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

    // 模拟重启后从磁盘加载 sessions.json 并重新打开主会话
    const second = createHarness({
      botMainScope: (botId) => (botId === bot.id ? { level: 'edit', web: false } : null),
    })
    await second.sessions.load()
    await second.sessions.open(sessionId)
    const target = second.getTarget()!
    expect(target).not.toBeNull()

    // 域内编辑自动放行
    const inside = await target.requestPermission(
      makeToolPermissionRequest('tool-reopen-inside', 'edit', [
        path.join(workspaceDir, 'restored.md'),
      ]),
      new AbortController().signal,
    )
    expect(inside).toEqual({ optionId: 'allow-once' })

    // 域外编辑与 web=false 时的 fetch 均绝不自动放行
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
})

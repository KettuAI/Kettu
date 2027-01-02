// Bot work stopped by a plan usage limit with automatic continuation enabled keeps its worktree,
// branch, and downstream `after` waiters until the limit resets or the continuation is dropped.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PlanLimit, SessionSummary } from '@shared/agent-host'
import {
  holdsBotSlot,
  isBotRequestWaitingLimit,
  type BotRemoteCall,
  type BotRequest,
  type BotWorkSessionState,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import {
  botRemoteSessionUpdateEvent,
  readRemoteBotSessionState,
} from '../../main/bot-remote-dispatch'
import type { AgentManager } from '../agents'
import { AgentRequestError, type AgentConnection, type PromptResult } from '../connection'
import { Diagnostics } from '../diagnostics'
import { createExec } from '../git/exec'
import { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { projectsFile, returnedFile, sessionsFile } from '../storage'
import { createWorktreeGit } from '../worktrees/git'
import { WorktreeManager } from '../worktrees/manager'
import { BotManager } from './manager'
import type { BotSessionBridge } from './manager-deps'
import { plannedLimitContinueAt, workStateOf } from './work-state'
import { parseRemoteRequestMatch } from './remote-request-match'
import { WorkReports } from '../sessions/work-reports'

it.each([-1, 0, NaN, Infinity, 8.64e15 + 1, '123'])(
  'rejects an invalid reset %s on every path',
  async (continuesAt) => {
    const summary = {
      id: 'far',
      status: 'failed',
      lastTurn: { reason: 'limit', continuesAt, limit: { label: 'daily' } },
    } as unknown as SessionSummary
    const probe = await readRemoteBotSessionState({
      call: { kind: 'session_state', hostId: 'far', sessionId: 'far' },
      callHost: async () => [summary],
    })
    if (!probe.ok) throw new Error(probe.message)
    const state = { lastTurnReason: 'limit' as const, lastTurnContinuesAt: continuesAt }
    const adopted = parseRemoteRequestMatch({ sessionId: 'far', state })!
    for (const s of [
      workStateOf(summary),
      botRemoteSessionUpdateEvent('far', summary),
      probe.data as BotWorkSessionState,
      adopted.state!,
    ]) {
      expect(s.lastTurnContinuesAt).toBeUndefined()
      expect(s.limitWindow).toBeUndefined()
    }
    expect(plannedLimitContinueAt(state as BotWorkSessionState)).toBeNull()
  },
)

it.each([
  {},
  { label: '   ' },
  { label: null },
  { label: 42 },
  { label: { trim: true } },
  { label: 'daily' },
])(
  'ignores a scheduled non-quota failure and invalid window %j on all summary paths',
  async (limit) => {
    const summary = {
      id: 'far-1',
      status: 'failed',
      lastTurn: {
        reason: 'failed',
        failureReason: 'auth_required',
        continuesAt: 123456,
        limit,
      },
    } as unknown as SessionSummary
    const probed = await readRemoteBotSessionState({
      call: { kind: 'session_state', hostId: 'far', sessionId: 'far-1' },
      callHost: async () => [summary],
    })
    if (!probed.ok) throw new Error(probed.message)
    for (const state of [
      workStateOf(summary),
      botRemoteSessionUpdateEvent('far', summary),
      probed.data as BotWorkSessionState,
    ]) {
      expect(state.lastTurnContinuesAt).toBeUndefined()
      expect(state.limitWindow).toBeUndefined()
      expect(plannedLimitContinueAt(state)).toBeNull()
    }
  },
)

const PLATFORM = process.platform as Platform
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
}

async function makeRepo(): Promise<{ dir: string; repo: string }> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-limit-continue-')))
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const repo = path.join(dir, 'app')
  await mkdir(repo)
  await writeFile(path.join(repo, 'README.md'), 'hello\n')
  git(repo, 'init', '-b', 'trunk')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'initial')
  return { dir, repo }
}

function branchExists(repo: string, branch: string): boolean {
  try {
    git(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`)
    return true
  } catch {
    return false
  }
}

interface HostOptions {
  continueAfterLimit?: boolean
  now?: () => number
  limits?: PlanLimit[]
  maxConcurrent?: number
  remoteHandler?: (call: BotRemoteCall) => Promise<unknown>
}

async function startHost(dir: string, repo: string, opts: HostOptions = {}) {
  let continueAfterLimit = opts.continueAfterLimit ?? true
  let limits: PlanLimit[] = opts.limits ?? []
  const now = opts.now ?? (() => Date.now())

  const projects = new Projects({
    file: projectsFile(dir, () => {}),
    platform: PLATFORM,
    now,
  } as ConstructorParameters<typeof Projects>[0])
  await projects.load()
  if (projects.list().length === 0) await projects.add(repo)

  const exec = createExec(() => GIT_ENV).exec
  const worktrees = new WorktreeManager({
    git: createWorktreeGit({ exec, platform: PLATFORM, homeDir: dir }),
    platform: PLATFORM,
    root: () => path.join(dir, 'worktrees'),
    settings: (folder) => projects.worktreeSettings(folder),
    env: async () => GIT_ENV,
    log: () => {},
  })

  const modes = ['read-only', 'agent', 'agent-full-access']
  let mode = 'agent'
  const config = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: mode,
      choices: modes.map((value) => ({ value, name: value })),
    },
  ]

  type TurnHandle = {
    sessionId: string
    resolve: (result: PromptResult) => void
    reject: (error: Error) => void
  }
  const pendingTurns: TurnHandle[] = []
  let acp = 0
  let promptCount = 0

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    systemPromptAppend: true,
    newSession: async () => ({ sessionId: `acp-${++acp}`, config: config() }),
    resumeSession: async (id) => ({ sessionId: id, config: config() }),
    setConfigOption: async (_session, id, value) => {
      if (id === 'mode') mode = String(value)
      return config()
    },
    prompt: (sessionId) => {
      promptCount += 1
      return new Promise<PromptResult>((resolve, reject) => {
        pendingTurns.push({ sessionId, resolve, reject })
      })
    },
    cancel: async (sessionId) => {
      const idx = pendingTurns.findIndex((item) => item.sessionId === sessionId)
      if (idx >= 0) {
        const [turn] = pendingTurns.splice(idx, 1)
        turn?.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
      }
    },
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    closeSession: async () => {},
  }

  const runtime = {
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection,
  }

  const agentStatus = () => ({
    id: 'codex' as const,
    name: 'Codex',
    capabilities: {},
    signIn: 'signed-in' as const,
    limits,
  })

  const events = {
    summary: (summary: SessionSummary) => {
      void bots.onLocalSessionUpdate({
        sessionId: summary.id,
        ...workStateOf(summary),
        branch: summary.branch,
        archivedAt: summary.archivedAt,
        origin: summary.origin,
        interrupted: summary.interrupted ?? null,
      })
    },
  }

  const sessions: SessionManager = new SessionManager({
    platform: PLATFORM,
    now,
    agents: {
      has: (id: AgentId) => id === 'codex',
      name: () => 'Codex',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_id: string, value: unknown[]) => value,
      offersFullAccess: () => true,
      status: () => agentStatus(),
      statuses: () => [agentStatus()],
      refreshLimits: async () => {},
      whileOpening: (_id: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    worktrees,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy(events, {
      get: (target, key) => target[key as keyof typeof target] ?? (() => {}),
    }) as unknown as SessionEvents,
    settings: () => ({ ...DEFAULT_SETTINGS, continueAfterLimit }) as never,
    botWorkHasActiveRequest: (sessionId) => bots.hasActiveRequestForWorkSession(sessionId),
    botWorkHasUnfinishedRequest: (sessionId) => bots.hasUnfinishedRequestForWorkSession(sessionId),
    botWorkSuperseded: (sessionId) => bots.isWorkSessionSuperseded(sessionId),
  } as ConstructorParameters<typeof SessionManager>[0])

  const remoteCalls: BotRemoteCall[] = []
  const notices: { to: string; hostId?: string | null; text: string }[] = []
  const bridge = {
    createMainSession: async () => ({ sessionId: 'main-1' }),
    createWorkSession: (params) => sessions.createBotWorkSession(params),
    sendMessage: async (id, content, options) => {
      const first = content[0]
      if (first?.type === 'text' && first.text.startsWith('[Bot work limit notice')) {
        notices.push({ to: id, hostId: options?.from?.hostId, text: first.text })
      }
      if (sessions.has(id)) {
        await sessions.queue(id, content, undefined, undefined, undefined, { from: options?.from })
      }
    },
    addNotice: () => {},
    readLatestReply: async () => 'Completed after reset.',
    archiveSession: (id) => sessions.archive(id),
    cancelSession: (id) => sessions.cancel(id),
    cancelContinue: async (id) => {
      if (sessions.has(id)) await sessions.cancelContinue(id)
    },
    stopSession: async (id) => {
      await sessions.stopFromTool(id)
    },
    deleteSession: async () => {},
    countBotWorkSessions: () => 0,
    isBotMainNonEmpty: () => false,
    hasActiveMainSession: () => true,
    isSessionRunning: (id) => sessions.isSessionWorking(id),
    isSessionWaiting: (id) => sessions.isSessionWaiting(id),
    sessionHoldReason: (id) => sessions.sessionHoldReason(id),
    hasRunningWork: (id) => sessions.runningWork([id]).length > 0,
    botRefOf: (id) => sessions.botRefOf(id),
    workState: (id) => {
      if (!sessions.has(id)) return null
      const summary = sessions.summary(id)
      return {
        ...workStateOf(summary),
        ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
        ...(summary.pinnedAt !== null ? { pinnedAt: summary.pinnedAt } : {}),
        ...(summary.interrupted ? { interrupted: summary.interrupted } : {}),
      }
    },
    upsertReceiptJob: () => {},
    addHandoffEntry: () => null,
    updateHandoffEntry: () => {},
    worktreeState: (id) => sessions.worktreeState(id),
    isBotWorktreeMerged: (id) => sessions.isBotWorktreeMerged(id),
    removeBotWorktree: (id, why, options) => sessions.removeBotWorktree(id, why, options),
  } as BotSessionBridge

  const bots: BotManager = new BotManager({
    userDataPath: dir,
    platform: PLATFORM,
    homeDir: dir,
    hostName: () => 'Test',
    now,
    settings: () =>
      ({
        ...DEFAULT_SETTINGS,
        continueAfterLimit,
        bots: { maxConcurrent: opts.maxConcurrent ?? 6 },
      }) as never,
    projects: () => projects.list(),
    projectsScanned: () => projects.listScanned(),
    agents: () => [],
    sessions: bridge,
    emit: () => {},
    log: () => {},
    reportDebounceMs: 1,
    remote: async (call: BotRemoteCall) => {
      remoteCalls.push(call)
      if (opts.remoteHandler) return (await opts.remoteHandler(call)) as never
      if (call.kind === 'list_targets') {
        const project = { path: '/srv/api', name: 'api' }
        const far = { hostId: 'far', name: 'Far', platform: 'linux', online: true, self: false }
        return { ok: true, data: [{ ...far, projects: [project], agents: [], load: null }] }
      }
      if (call.kind === 'dispatch_session') {
        return { ok: true, data: { sessionId: 'far-1', branch: 'kettu/far', worktree: true } }
      }
      if (call.kind === 'work_delivery') return { ok: true, data: { result: 'removed' } }
      return { ok: true, data: null }
    },
  })

  await sessions.load()
  await bots.load()

  let stopped = false
  const dispose = async () => {
    if (stopped) return
    stopped = true
    const saved = bots.dispose()
    sessions.shutdown()
    await saved
    await sessions.flush()
    await projects.flush()
    projects.dispose()
  }
  cleanups.push(dispose)

  const requestOf = async (botId: string, requestId: string): Promise<BotRequest> => {
    const req = (await bots.workOf(botId)).find((item) => item.id === requestId)
    if (!req) throw new Error(`Missing request ${requestId}`)
    return req
  }

  const triggerContinue = async (sessionId: string): Promise<void> => {
    const internals = sessions as unknown as { continueSession(id: string): Promise<void> }
    await internals.continueSession(sessionId)
  }

  return {
    sessions,
    bots,
    worktrees,
    pendingTurns,
    notices,
    remoteCalls,
    getPromptCount: () => promptCount,
    setLimits: (next: PlanLimit[]) => {
      limits = next
    },
    setContinueAfterLimit: (next: boolean) => {
      continueAfterLimit = next
      sessions.atLimitSettingChanged()
    },
    triggerContinue,
    requestOf,
    dispose,
  }
}

async function createBot(h: Awaited<ReturnType<typeof startHost>>, repo: string) {
  const bot = await h.bots.create({
    name: 'IssueBot',
    handle: 'issuebot',
    agentId: 'codex',
    grants: [
      { kind: 'project', hostId: null, path: repo, level: 'commands' },
      { kind: 'project', hostId: 'far', path: '/srv/api', level: 'commands' },
    ],
  })
  await h.bots.ensureMainSession(bot.id)
  return bot
}

describe('Bot work plan-limit automatic continuation (#11759)', () => {
  it('accepts a child report while the parent waits for a limit reset (#14508)', async () => {
    const { dir, repo } = await makeRepo()
    let clock = Date.now()
    const resetsAt = clock + 3_600_000
    const h = await startHost(dir, repo, {
      now: () => clock,
      limits: [
        {
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 100,
          resetsAt,
          state: 'reached',
          observedAt: clock,
        },
      ],
    })
    const bot = await createBot(h, repo)
    const parent = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Coordinate',
      prompt: 'Coordinate a revision',
    })
    const id = parent.sessionId!
    await vi.waitFor(() => expect(h.pendingTurns).toHaveLength(1))
    h.pendingTurns
      .shift()!
      .reject(new AgentRequestError('agent_error', 'Rate limit reached for 5-hour window.'))
    await vi.waitFor(async () => {
      expect(isBotRequestWaitingLimit(await h.requestOf(bot.id, parent.id))).toBe(true)
    })
    expect(h.bots.hasActiveRequestForWorkSession(id)).toBe(false)
    expect(h.bots.hasUnfinishedRequestForWorkSession(id)).toBe(true)
    const from = {
      sessionId: 'prior-work',
      title: 'Revision',
      ended: { agent: 'Codex', stopReason: 'end_turn' as const, completedAt: clock },
    }
    // The second validity check runs after revive, just before queueing.
    const valid = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    WorkReports.guards.set(from, valid)
    expect(await h.sessions.deliverBotReport(id, 'Stopped child', from)).toBe(false)
    WorkReports.guards.delete(from)
    expect(valid).toHaveBeenCalledTimes(2)
    expect(h.sessions.pendingInterSessionOf(id)).toEqual([])
    expect(await h.sessions.deliverBotReport(id, 'Revision done', from)).toBe(true)
    const { live } = h.sessions as unknown as { live: Map<string, { interSessionTimer: unknown }> }
    await vi.waitFor(() => expect(live.get(id)?.interSessionTimer).toBeNull())
    expect(h.pendingTurns).toHaveLength(0)
    expect(h.sessions.pendingInterSessionOf(id)).toMatchObject([{ from }])
    expect(await h.requestOf(bot.id, parent.id)).toMatchObject({
      status: 'running',
      continuesAt: resetsAt,
      endedAt: null,
    })
    clock = resetsAt + 60_000
    h.setLimits([])
    await h.triggerContinue(id)
    await vi.waitFor(() => expect(h.pendingTurns).toHaveLength(1))
    h.pendingTurns.shift()!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(h.pendingTurns).toHaveLength(1))
    expect(h.sessions.pendingInterSessionOf(id)).toEqual([])
    h.pendingTurns.shift()!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(async () =>
      expect((await h.requestOf(bot.id, parent.id)).status).toBe('delivered'),
    )
  })

  it('keeps clean worktree, branch, and after-waiter while waiting for limit reset, continues after reset, and cleans up after completion', async () => {
    const { dir, repo } = await makeRepo()
    let clock = 1_800_000_000_000
    const resetsAt = clock + 2 * 3_600_000
    const h = await startHost(dir, repo, {
      now: () => clock,
      continueAfterLimit: true,
      maxConcurrent: 1,
      limits: [
        {
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 100,
          resetsAt,
          state: 'reached',
          observedAt: clock,
        },
      ],
    })
    const bot = await createBot(h, repo)

    const first = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Fix bug A',
      prompt: 'Fix bug A',
      worktree: true,
    })
    const dependent = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Fix bug B after A',
      prompt: 'Fix bug B',
      worktree: true,
      after: first.id,
    })
    const independent = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Independent C',
      prompt: 'Independent C',
      worktree: true,
    })

    await vi.waitFor(() => expect(h.pendingTurns.length).toBe(1))
    const wtPath = h.sessions.summary(first.sessionId!).worktree!.path
    const branch = first.branch!
    expect(existsSync(wtPath)).toBe(true)
    expect(branchExists(repo, branch)).toBe(true)

    // The turn hits the 5-hour limit while the worktree is completely clean.
    h.pendingTurns
      .shift()!
      .reject(new AgentRequestError('agent_error', 'Rate limit reached for 5-hour window.'))

    await vi.waitFor(async () => {
      const req = await h.requestOf(bot.id, first.id)
      expect(isBotRequestWaitingLimit(req)).toBe(true)
      expect(req.continuesAt).toBe(resetsAt)
    })

    // Freed concurrency slot lets the independent job run while the dependent `after` job waits.
    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, independent.id)).status).toBe('running')
    })
    const firstWhileWaiting = await h.requestOf(bot.id, first.id)
    expect(h.notices).toMatchObject([{ to: 'main-1' }])
    const depWhileWaiting = await h.requestOf(bot.id, dependent.id)
    expect(firstWhileWaiting.status).toBe('running')
    expect(firstWhileWaiting.endedAt).toBeNull()
    expect(holdsBotSlot(firstWhileWaiting)).toBe(false)
    expect(depWhileWaiting.status).toBe('queued')
    expect(depWhileWaiting.waitsFor).toBe(first.id)

    // Direct cleanup attempts also refuse to delete a worktree with a planned continuation.
    expect(await h.sessions.removeBotWorktree(first.sessionId!, 'merged')).toBe('merged_kept')
    expect(existsSync(wtPath)).toBe(true)
    expect(branchExists(repo, branch)).toBe(true)

    // Finish the independent job to keep turns deterministic.
    await vi.waitFor(() => expect(h.pendingTurns.length).toBe(1))
    h.pendingTurns.shift()!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, independent.id)).status).toBe('delivered')
    })

    // The 5-hour limit resets and automatic continuation resumes the same session & worktree.
    clock = resetsAt + 60_000
    h.setLimits([
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 0,
        resetsAt: resetsAt + 5 * 3_600_000,
        state: 'ok',
        observedAt: clock,
      },
    ])
    await h.triggerContinue(first.sessionId!)

    await vi.waitFor(() => expect(h.pendingTurns.length).toBe(1))
    const resumedFirst = await h.requestOf(bot.id, first.id)
    expect(resumedFirst.status).toBe('running')
    expect(resumedFirst.continuesAt).toBeUndefined()
    expect(holdsBotSlot(resumedFirst)).toBe(true)

    // Complete the continued turn -> delivered, clean worktree removed, dependent `after` starts.
    h.pendingTurns.shift()!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, first.id)).status).toBe('delivered')
    })
    await vi.waitFor(() => {
      expect(existsSync(wtPath)).toBe(false)
      expect(branchExists(repo, branch)).toBe(false)
    })
    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, dependent.id)).status).toBe('running')
    })
    expect(h.notices).toHaveLength(1)
  })

  it('marks request failed, removes clean worktree, and fails after-waiter once user cancels continue', async () => {
    const { dir, repo } = await makeRepo()
    const clock = 1_800_000_000_000
    const resetsAt = clock + 2 * 3_600_000
    const h = await startHost(dir, repo, {
      now: () => clock,
      continueAfterLimit: true,
      limits: [
        {
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 100,
          resetsAt,
          state: 'reached',
          observedAt: clock,
        },
      ],
    })
    const bot = await createBot(h, repo)

    const first = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Cancel continue target',
      prompt: 'Work A',
      worktree: true,
    })
    const dependent = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Waits for A',
      prompt: 'Work B',
      worktree: true,
      after: first.id,
    })

    await vi.waitFor(() => expect(h.pendingTurns.length).toBe(1))
    const wtPath = h.sessions.summary(first.sessionId!).worktree!.path
    const branch = first.branch!

    h.pendingTurns
      .shift()!
      .reject(new AgentRequestError('agent_error', 'Rate limit reached for 5-hour window.'))

    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, first.id)).continuesAt).toBe(resetsAt)
    })
    expect(existsSync(wtPath)).toBe(true)
    expect((await h.requestOf(bot.id, dependent.id)).status).toBe('queued')

    // User clicks "Don't continue".
    await h.sessions.cancelContinue(first.sessionId!)

    await vi.waitFor(async () => {
      const failed = await h.requestOf(bot.id, first.id)
      expect(failed.status).toBe('failed')
      expect(failed.continuesAt).toBeUndefined()
    })
    await vi.waitFor(() => {
      expect(existsSync(wtPath)).toBe(false)
      expect(branchExists(repo, branch)).toBe(false)
    })
    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, dependent.id)).status).toBe('failed')
    })
  })

  it('cleans up worktree and fails request when continueAfterLimit setting is turned off', async () => {
    const { dir, repo } = await makeRepo()
    const clock = 1_800_000_000_000
    const resetsAt = clock + 2 * 3_600_000
    const h = await startHost(dir, repo, {
      now: () => clock,
      continueAfterLimit: true,
      limits: [
        {
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 100,
          resetsAt,
          state: 'reached',
          observedAt: clock,
        },
      ],
    })
    const bot = await createBot(h, repo)

    const first = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Setting toggled off',
      prompt: 'Work A',
      worktree: true,
    })
    await vi.waitFor(() => expect(h.pendingTurns.length).toBe(1))
    const wtPath = h.sessions.summary(first.sessionId!).worktree!.path
    const branch = first.branch!

    h.pendingTurns
      .shift()!
      .reject(new AgentRequestError('agent_error', 'Rate limit reached for 5-hour window.'))
    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, first.id)).continuesAt).toBe(resetsAt)
    })
    expect(existsSync(wtPath)).toBe(true)

    h.setContinueAfterLimit(false)

    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, first.id)).status).toBe('failed')
    })
    await vi.waitFor(() => {
      expect(existsSync(wtPath)).toBe(false)
      expect(branchExists(repo, branch)).toBe(false)
    })
  })

  it('allows replacing limit-waiting work with retry_of, drops old continue and worktree, and keeps after-waiter queued', async () => {
    const { dir, repo } = await makeRepo()
    const clock = 1_800_000_000_000
    const resetsAt = clock + 2 * 3_600_000
    const h = await startHost(dir, repo, {
      now: () => clock,
      continueAfterLimit: true,
      limits: [
        {
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 100,
          resetsAt,
          state: 'reached',
          observedAt: clock,
        },
      ],
    })
    const bot = await createBot(h, repo)

    const first = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Replaceable work',
      prompt: 'Work A',
      worktree: true,
    })
    const dependent = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Follow-up work',
      prompt: 'Work B',
      worktree: true,
      after: first.id,
    })

    await vi.waitFor(() => expect(h.pendingTurns.length).toBe(1))
    const oldWtPath = h.sessions.summary(first.sessionId!).worktree!.path
    const oldBranch = first.branch!

    h.pendingTurns
      .shift()!
      .reject(new AgentRequestError('agent_error', 'Rate limit reached for 5-hour window.'))
    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, first.id)).continuesAt).toBe(resetsAt)
    })

    const replacement = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Replaceable work v2',
      prompt: 'Work A retry',
      worktree: true,
      retryOf: first.id,
    })

    expect(replacement.status).toBe('running')
    expect(replacement.id).not.toBe(first.id)
    await vi.waitFor(() => {
      expect(h.sessions.worktreeState(first.sessionId!)).toBe('removed')
      expect(existsSync(oldWtPath)).toBe(false)
      expect(branchExists(repo, oldBranch)).toBe(false)
    })
    const superseded = await h.requestOf(bot.id, first.id)
    expect(superseded.supersededBy).toBe(replacement.id)
    expect(superseded.continuesAt).toBeUndefined()
    await h.bots.onLocalSessionUpdate({
      sessionId: first.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnReason: 'limit',
      lastTurnContinuesAt: resetsAt + 60_000,
    })
    expect(h.notices).toHaveLength(1)
    expect(h.sessions.summary(first.sessionId!).lastTurn?.continuesAt).toBeNull()
    expect((await h.requestOf(bot.id, dependent.id)).status).toBe('queued')
  })

  it('survives Kettu restart while waiting for limit reset, and settles cleanly if setting is off on restart', async () => {
    const { dir, repo } = await makeRepo()
    let clock = 1_800_000_000_000
    const resetsAt = clock + 2 * 3_600_000
    const reachedLimit: PlanLimit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      resetsAt,
      state: 'reached',
      observedAt: clock,
    }

    const h1 = await startHost(dir, repo, {
      now: () => clock,
      continueAfterLimit: true,
      limits: [reachedLimit],
    })
    const bot = await createBot(h1, repo)
    const first = await h1.bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Restart survives limit wait',
      prompt: 'Work A',
      worktree: true,
    })
    await vi.waitFor(() => expect(h1.pendingTurns.length).toBe(1))
    const wtPath = h1.sessions.summary(first.sessionId!).worktree!.path
    const branch = first.branch!

    h1.pendingTurns
      .shift()!
      .reject(new AgentRequestError('agent_error', 'Rate limit reached for 5-hour window.'))
    await vi.waitFor(async () => {
      expect((await h1.requestOf(bot.id, first.id)).continuesAt).toBe(resetsAt)
    })
    await h1.dispose()

    // Restart #1: continueAfterLimit is still on -> stays waiting (no premature cut/resume),
    // and direct removeBotWorktree while session is closed (!live) still refuses removal.
    clock += 60_000
    const h2 = await startHost(dir, repo, {
      now: () => clock,
      continueAfterLimit: true,
      limits: [reachedLimit],
    })
    await new Promise((r) => setTimeout(r, 80))
    const afterRestart = await h2.requestOf(bot.id, first.id)
    expect(afterRestart.status).toBe('running')
    expect(afterRestart.continuesAt).toBe(resetsAt)
    expect(afterRestart.cutAt).toBeUndefined()
    expect(h2.getPromptCount()).toBe(0)
    expect(await h2.sessions.removeBotWorktree(first.sessionId!, 'merged')).toBe('merged_kept')
    expect(existsSync(wtPath)).toBe(true)
    expect(branchExists(repo, branch)).toBe(true)
    await h2.dispose()

    // Restart #2: continueAfterLimit was turned off while closed -> drops stale continuesAt,
    // reconciles request to failed, and removes the clean worktree.
    const h3 = await startHost(dir, repo, {
      now: () => clock,
      continueAfterLimit: false,
      limits: [reachedLimit],
    })
    await vi.waitFor(async () => {
      const settled = await h3.requestOf(bot.id, first.id)
      expect(settled.status).toBe('failed')
      expect(settled.continuesAt).toBeUndefined()
    })
    await vi.waitFor(() => {
      expect(existsSync(wtPath)).toBe(false)
      expect(branchExists(repo, branch)).toBe(false)
    })
  })

  it.each(['limit', 'failed'] as const)('remote quota waits (%s) #14894', async (reason) => {
    const { dir, repo } = await makeRepo()
    let clock = 1_800_000_000_000
    const resetsAt = clock + 2 * 3_600_000
    let remoteSessionNum = 0
    let remoteState: BotWorkSessionState
    const cleanCalls: string[] = []

    const h = await startHost(dir, repo, {
      now: () => clock,
      remoteHandler: async (call) => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'far',
                name: 'Far',
                platform: 'linux',
                online: true,
                self: false,
                projects: [{ path: '/srv/api', name: 'api' }],
                agents: [],
                load: null,
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          remoteSessionNum += 1
          return {
            ok: true,
            data: {
              sessionId: `far-${remoteSessionNum}`,
              branch: `kettu/far-${remoteSessionNum}`,
              worktree: true,
            },
          }
        }
        if (call.kind === 'session_state') {
          return { ok: true, data: remoteState }
        }
        if (call.kind === 'work_delivery' && call.op === 'clean') {
          cleanCalls.push(call.sessionId)
          return { ok: true, data: { result: 'removed' } }
        }
        return { ok: true, data: null }
      },
    })
    const bot = await createBot(h, repo)

    // Verify remote bridge helpers carry lastTurnContinuesAt from SessionSummary.
    const remoteSummary = {
      id: 'far-1',
      agentId: 'codex',
      title: 'Remote work',
      projectPath: '/srv/api',
      branch: 'kettu/far-1',
      status: 'ready',
      permissionCount: 0,
      error: null,
      archivedAt: null,
      createdAt: clock,
      updatedAt: clock + 100,
      lastTurn: {
        reason,
        failureReason: 'usage_limit',
        endedAt: clock + 100,
        error: 'Rate limit reached.',
        limit: { window: 'five_hour', label: '5-hour', account: 'private-account', resetsAt },
        continuesAt: resetsAt,
      },
    } as unknown as SessionSummary
    const updateEvent = botRemoteSessionUpdateEvent('far', remoteSummary)
    expect(updateEvent.lastTurnContinuesAt).toBe(resetsAt)
    const probed = await readRemoteBotSessionState({
      call: { kind: 'session_state', hostId: 'far', sessionId: 'far-1' },
      callHost: async () => [remoteSummary],
    })
    if (!probed.ok) throw new Error(probed.message)
    remoteState = probed.data as BotWorkSessionState
    expect(remoteState.lastTurnContinuesAt).toBe(resetsAt)

    // 1. Remote work with planned continue stays non-terminal, keeps worktree & after-waiter.
    const remoteWork = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: 'far',
      projectPath: '/srv/api',
      title: 'Remote A',
      prompt: 'Remote A',
      worktree: true,
    })
    const remoteWaiter = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: 'far',
      projectPath: '/srv/api',
      title: 'Remote B after A',
      prompt: 'Remote B',
      worktree: true,
      after: remoteWork.id,
    })

    // Recover a missed update by probing, then replay the push for the same wait.
    clock += 20_000
    await h.bots.onRemoteEvent({ kind: 'host_online', hostId: 'far', hostName: 'Far' })
    expect(h.notices).toMatchObject([{ to: 'main-1', hostId: 'far' }])
    expect(workStateOf(remoteSummary)).toMatchObject({
      lastTurnReason: reason,
      lastTurnContinuesAt: resetsAt,
      limitWindow: '5-hour',
    })
    await h.bots.onRemoteEvent(updateEvent)
    const waitingRemote = await h.requestOf(bot.id, remoteWork.id)
    expect(waitingRemote.status).toBe('running')
    expect(waitingRemote.continuesAt).toBe(resetsAt)
    expect(cleanCalls).toEqual([])
    expect((await h.requestOf(bot.id, remoteWaiter.id)).status).toBe('queued')

    // Offline -> online reconnect does not mark cutAt or fail while remote still plans to continue.
    await h.bots.onRemoteEvent({ kind: 'host_offline', hostId: 'far' })
    expect((await h.requestOf(bot.id, remoteWork.id)).cutAt).toBeUndefined()
    await h.bots.onRemoteEvent({ kind: 'host_online', hostId: 'far', hostName: 'Far' })
    expect((await h.requestOf(bot.id, remoteWork.id)).continuesAt).toBe(resetsAt)
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]!.text).toContain('Far / api')
    expect(h.notices[0]!.text).toContain('sessionId=far-1')
    expect(h.notices[0]!.text).toContain('5-hour')
    expect(h.notices[0]!.text).not.toContain('private-account')
    const later = { ...updateEvent, lastTurnContinuesAt: resetsAt + 60_000 }
    await h.bots.onRemoteEvent(later)
    await h.bots.onRemoteEvent(later)
    expect(h.notices).toHaveLength(2)
    expect(cleanCalls).toEqual([])

    // Remote user cancels continue -> reconnect/update drops continuesAt -> fails & cleans up.
    remoteState = {
      status: 'ready',
      permissionCount: 0,
      error: 'Rate limit reached.',
      lastTurnEndedAt: clock + 100,
      lastTurnReason: 'limit',
      workPending: false,
    }
    await h.bots.onRemoteEvent({
      ...updateEvent,
      lastTurnContinuesAt: null,
    })
    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, remoteWork.id)).status).toBe('failed')
    })
    await vi.waitFor(() => expect(cleanCalls).toEqual(['far-1']))
    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, remoteWaiter.id)).status).toBe('failed')
    })

    // 2. Older remote peer without continuesAt in SessionSummary still fails immediately (no hang).
    const legacyWork = await h.bots.dispatch({
      botId: bot.id,
      targetHostId: 'far',
      projectPath: '/srv/api',
      title: 'Legacy peer work',
      prompt: 'Legacy peer work',
      worktree: true,
    })
    await h.bots.onRemoteEvent({
      kind: 'session_update',
      hostId: 'far',
      sessionId: legacyWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
      error: 'Plan limit reached.',
      lastTurnEndedAt: clock + 200,
      lastTurnReason: 'limit',
      workPending: false,
    })
    await vi.waitFor(async () => {
      expect((await h.requestOf(bot.id, legacyWork.id)).status).toBe('failed')
    })
    await vi.waitFor(() => expect(cleanCalls).toContain(legacyWork.sessionId!))
    expect(h.notices).toHaveLength(2)
  })
})

// Unit and regression tests for stalled Bot sub-session detection, non-destructive parent stall
// notices, and the inactivity/stall timeout guardrail alongside total timeLimitMinutes (#7708).

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { RoutineReportPolicy } from '@shared/routines'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import {
  type BackgroundTaskView,
  type FromSession,
  type ThreadEntry,
  type ThreadState,
  type ToolEntry,
  type UserContent,
} from '@shared/thread'
import {
  inspectThreadWorkActivity,
  type BotWorkActivitySnapshot,
} from '../sessions/thread-activity'
import { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'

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
    bots: { maxConcurrent: 8, allowAgentHandoff: true },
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
}

function makeAgent(id: 'antigravity' | 'claude-code' = 'antigravity'): AgentStatus {
  const name = id === 'antigravity' ? 'Antigravity' : 'Claude Code'
  return {
    id,
    name,
    harnessId: id,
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
    kettuServer: { runs: true, kind: 'http', detail: null },
    capabilities: { mcpHttp: true },
  } as unknown as AgentStatus
}

function makeTool(id: string, status: ToolEntry['status'], title = 'run_command'): ToolEntry {
  return {
    kind: 'tool',
    id,
    title,
    toolKind: 'execute',
    status,
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
  }
}

function makeThread(
  entries: ThreadEntry[],
  options?: {
    status?: ThreadState['session']['status']
    waitingBackground?: boolean
    background?: BackgroundTaskView[]
  },
): Pick<ThreadState, 'order' | 'byId' | 'session'> {
  const byId: Record<string, ThreadEntry> = {}
  const order: string[] = []
  for (const entry of entries) {
    byId[entry.id] = entry
    order.push(entry.id)
  }
  return {
    session: {
      status: options?.status ?? 'running',
      ...(options?.waitingBackground ? { waitingBackground: true } : {}),
      ...(options?.background ? { background: options.background } : {}),
    } as ThreadState['session'],
    order,
    byId,
  }
}

interface FakeBridgeHarness {
  bridge: BotSessionBridge
  sentMessages: Array<{
    sessionId: string
    text: string
    options?: { kettu?: true; from?: FromSession }
  }>
  deliveredReports: Array<{ sessionId: string; text: string; from: FromSession }>
  stopped: string[]
  cancelled: string[]
  archived: string[]
  replies: Map<string, string>
  activities: Map<string, BotWorkActivitySnapshot>
  worktrees: Set<string>
  archivedChats: Set<string>
}

function createBridgeHarness(getNow: () => number): FakeBridgeHarness {
  let seq = 0
  const sentMessages: FakeBridgeHarness['sentMessages'] = []
  const deliveredReports: FakeBridgeHarness['deliveredReports'] = []
  const stopped: string[] = []
  const cancelled: string[] = []
  const archived: string[] = []
  const replies = new Map<string, string>()
  const activities = new Map<string, BotWorkActivitySnapshot>()
  const worktrees = new Set<string>()
  const archivedChats = new Set<string>()
  const mainChatBots = new Map<string, string>()

  const bridge: BotSessionBridge = {
    createMainSession: async ({ bot }) => {
      const sessionId = `main-${++seq}`
      mainChatBots.set(sessionId, bot.id)
      return { sessionId }
    },
    chatSessionState: (sessionId, botId) => {
      if (mainChatBots.get(sessionId) !== botId) return 'missing'
      return archivedChats.has(sessionId) ? 'archived' : 'active'
    },
    hasActiveMainSession: (sessionId, botId) =>
      mainChatBots.get(sessionId) === botId && !archivedChats.has(sessionId),
    createWorkSession: async (params) => {
      const sessionId = `work-${++seq}`
      if (params.worktree) worktrees.add(sessionId)
      activities.set(sessionId, {
        running: true,
        lastActivityAt: getNow(),
        segmentEntryId: 'u-1',
        hasFinalReply: false,
        hasActiveForegroundTool: false,
        hasBlockingWait: false,
        waitingBackground: false,
        lingeringBackgroundTasks: [],
      })
      return {
        sessionId,
        branch: params.worktree ? `kettu/${sessionId}` : null,
        worktree: params.worktree,
        baseBranch: params.worktree ? 'dev' : null,
      }
    },
    sendMessage: async (sessionId, content, options) => {
      if (archivedChats.has(sessionId)) {
        throw new Error(`Session ${sessionId} is archived`)
      }
      const text = content
        .filter((item): item is Extract<UserContent, { type: 'text' }> => item.type === 'text')
        .map((item) => item.text)
        .join('\n')
      sentMessages.push({
        sessionId,
        text,
        options: options ? { kettu: options.kettu, from: options.from } : undefined,
      })
    },
    deliverReport: async (sessionId, text, from) => {
      deliveredReports.push({ sessionId, text, from })
      return true
    },
    readLatestReply: async (sessionId) => replies.get(sessionId) ?? null,
    archiveSession: async (sessionId) => {
      archived.push(sessionId)
    },
    deleteSession: async () => {},
    cancelSession: async (sessionId) => {
      cancelled.push(sessionId)
    },
    stopSession: async (sessionId) => {
      stopped.push(sessionId)
    },
    countBotWorkSessions: () => activities.size,
    isSessionRunning: (sessionId) => activities.get(sessionId)?.running ?? false,
    workActivity: (sessionId) => activities.get(sessionId) ?? null,
    worktreeState: (sessionId) => (worktrees.has(sessionId) ? 'active' : 'none'),
    botWorkChange: async (sessionId) =>
      worktrees.has(sessionId)
        ? {
            base: 'dev',
            branch: `kettu/${sessionId}`,
            commits: 1,
            files: 2,
            added: 20,
            removed: 4,
            uncommitted: 0,
          }
        : null,
    upsertReceiptJob: () => {},
    addHandoffEntry: () => 'ho-entry',
    updateHandoffEntry: () => {},
  }

  return {
    bridge,
    sentMessages,
    deliveredReports,
    stopped,
    cancelled,
    archived,
    replies,
    activities,
    worktrees,
    archivedChats,
  }
}

describe('inspectThreadWorkActivity (#7708)', () => {
  it('detects a post-reply session stuck in running with a lingering non-daemon background task', () => {
    const thread = makeThread(
      [
        { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Fix #7708' }], at: 1_000 },
        makeTool('t:bg-1', 'in_progress', 'npm run hang'),
        makeTool('t:work-2', 'completed', 'vitest'),
        {
          kind: 'agent',
          id: 'a1',
          markdown: 'All checks passed and PR is ready.',
          attachments: [],
          streaming: false,
        },
        { kind: 'turn_end', id: 'te1', stopReason: 'end_turn', durationMs: 4_000 },
      ],
      {
        status: 'running',
        waitingBackground: true,
        background: [
          {
            id: 'bg-1',
            kind: 'shell',
            title: 'Hanging dev check',
            command: 'npm run hang',
            status: 'running',
            startedAt: 1_100,
            endedAt: null,
            summary: null,
            entryId: 't:bg-1',
          },
          {
            id: 'daemon-1',
            kind: 'shell',
            title: 'Preview dev server',
            command: 'pnpm dev',
            status: 'running',
            startedAt: 1_200,
            endedAt: null,
            summary: null,
            entryId: 't:daemon-1',
            daemon: true,
          },
        ],
      },
    )

    const result = inspectThreadWorkActivity(thread)
    expect(result).toEqual({
      segmentEntryId: 'u1',
      hasFinalReply: true,
      hasActiveForegroundTool: false,
      hasBlockingWait: false,
      waitingBackground: true,
      lingeringBackgroundTasks: ['Hanging dev check'],
    })
  })

  it('treats an active foreground build tool as busy and never mistakes pre-tool text for a final reply', () => {
    const thread = makeThread(
      [
        { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Build app' }], at: 1_000 },
        {
          kind: 'agent',
          id: 'a1',
          markdown: 'Running xcodebuild now.',
          attachments: [],
          streaming: false,
        },
        makeTool('t:build-1', 'in_progress', 'xcodebuild'),
      ],
      { status: 'running', waitingBackground: false },
    )

    const result = inspectThreadWorkActivity(thread)
    expect(result.hasActiveForegroundTool).toBe(true)
    expect(result.hasFinalReply).toBe(false)
    expect(result.hasBlockingWait).toBe(false)
  })

  it('does not count pre-tool narration as a final reply after a completed foreground tool', () => {
    const thread = makeThread(
      [
        { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Run lint' }], at: 1_000 },
        {
          kind: 'agent',
          id: 'a1',
          markdown: 'Running pnpm lint.',
          attachments: [],
          streaming: false,
        },
        makeTool('t:lint-1', 'completed', 'pnpm lint'),
      ],
      { status: 'running', waitingBackground: false },
    )

    const result = inspectThreadWorkActivity(thread)
    expect(result.hasActiveForegroundTool).toBe(false)
    expect(result.hasFinalReply).toBe(false)
  })

  it('resets hasFinalReply when a steered follow-up user message opens a new segment', () => {
    const thread = makeThread(
      [
        { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Step 1' }], at: 1_000 },
        { kind: 'agent', id: 'a1', markdown: 'Step 1 done.', attachments: [], streaming: false },
        {
          kind: 'user',
          id: 'u2',
          steered: true,
          content: [{ type: 'text', text: 'Now do step 2' }],
          at: 2_000,
        },
      ],
      { status: 'running' },
    )

    const result = inspectThreadWorkActivity(thread)
    expect(result.segmentEntryId).toBe('u2')
    expect(result.hasFinalReply).toBe(false)
  })

  it('flags runtime or thread blocking waits (permissions, subagents, blocking decisions)', () => {
    const thread = makeThread(
      [
        { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Check' }], at: 1_000 },
        { kind: 'agent', id: 'a1', markdown: 'Need input.', attachments: [], streaming: false },
        {
          kind: 'control_ask',
          id: 'ask-1',
          sessionId: 'work-1',
          tool: 'browser',
          target: 'tab-1',
          title: 'Allow browser',
          outcome: null,
        } as unknown as ThreadEntry,
      ],
      { status: 'running' },
    )

    expect(inspectThreadWorkActivity(thread).hasBlockingWait).toBe(true)
    expect(
      inspectThreadWorkActivity(
        makeThread(
          [
            { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Check' }], at: 1_000 },
            {
              kind: 'agent',
              id: 'a1',
              markdown: 'Waiting on subagent.',
              attachments: [],
              streaming: false,
            },
          ],
          { status: 'running' },
        ),
        { hasRuntimeBlockingWait: true },
      ).hasBlockingWait,
    ).toBe(true)
  })
})

describe('BotManager stalled sub-session detection & inactivity timeout guardrail (#7708)', () => {
  const realSetTimeout = globalThis.setTimeout
  let tmpDir: string
  const managers: BotManager[] = []

  async function waitForReportFlush(predicate: () => boolean, advanceMs = 150): Promise<void> {
    for (let i = 0; i < 2_000; i++) {
      if (predicate()) return
      await new Promise<void>((resolve) => realSetTimeout(resolve, 5))
      await vi.advanceTimersByTimeAsync(advanceMs)
    }
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-work-stall-'))
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    })
    vi.setSystemTime(1_000_000)
  })

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      await manager.dispose()
    }
    vi.useRealTimers()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function makeManager(
    harness: FakeBridgeHarness,
    overrides?: Partial<BotManagerDeps>,
  ): BotManager {
    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Mac',
      settings: () => makeHostSettings(),
      projects: () => [
        { name: 'Kettu', path: '/Users/dev/app', folders: [], missing: false, lastOpenedAt: 0 },
      ],
      agents: () => [makeAgent('antigravity'), makeAgent('claude-code')],
      sessions: harness.bridge,
      emit: () => {},
      log: () => {},
      now: () => Date.now(),
      reportDebounceMs: 100,
      minuteMs: 60_000,
      workStallNoticeMs: 5 * 60_000,
      ...overrides,
    })
    managers.push(manager)
    return manager
  }

  async function createBotWithMainChat(
    manager: BotManager,
    limits?: { timeLimitMinutes?: 15 | 30 | 60 | null; inactivityLimitMinutes?: number | null },
  ) {
    const bot = await manager.create({
      name: 'Issue Bot',
      handle: 'github-issue',
      agentId: 'antigravity',
      grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      ...(limits ? { limits } : {}),
    })
    await manager.sendMain({ botId: bot.id, text: 'Start orchestrating' })
    const latest = (await manager.list()).bots.find((b) => b.id === bot.id)!
    return latest
  }

  it('sends a single non-destructive stall notice when a post-reply sub-session stays running with zero activity', async () => {
    const harness = createBridgeHarness(() => Date.now())
    const manager = makeManager(harness)
    await manager.load()
    const bot = await createBotWithMainChat(manager)

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix #7708',
      prompt: 'Fix the bug',
    })
    const workId = req.sessionId!
    harness.replies.set(workId, 'All tests passed and PR #999 is ready.')
    harness.activities.set(workId, {
      running: true,
      lastActivityAt: Date.now(),
      segmentEntryId: 'u-1',
      hasFinalReply: true,
      hasActiveForegroundTool: false,
      hasBlockingWait: false,
      waitingBackground: true,
      lingeringBackgroundTasks: ['Hung integration watcher'],
    })
    manager.onLocalSessionActivity(workId, 'activity')

    const beforeMessages = harness.sentMessages.length

    // Still under threshold at 4m 59s -> no notice yet.
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1_000)
    expect(harness.sentMessages.length).toBe(beforeMessages)

    // Crosses 5m silence threshold -> sends one clear non-destructive notice.
    await vi.advanceTimersByTimeAsync(1_000)
    expect(harness.sentMessages.length).toBe(beforeMessages + 1)
    const notice = harness.sentMessages.at(-1)!
    expect(notice.sessionId).toBe(bot.mainSessionId)
    expect(notice.options?.kettu).toBe(true)
    expect(notice.options?.from).toMatchObject({
      sessionId: workId,
      title: 'Fix #7708',
      report: false,
      event: { kind: 'work_stall', minutes: 5 },
    })
    expect(notice.text).toContain('[Bot work stall notice')
    expect(notice.text).toContain(req.id)
    expect(notice.text).toContain(workId)
    expect(notice.text).toContain('Emitted a final assistant reply')
    expect(notice.text).toContain('Hung integration watcher')
    expect(notice.text).toContain('All tests passed and PR #999 is ready.')
    expect(notice.text).toContain('non-destructive: the sub-session has NOT been stopped')

    // Non-destructive: sub-session is NOT stopped and request remains running.
    expect(harness.stopped).toEqual([])
    expect(harness.cancelled).toEqual([])
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('running')

    // Duplicate notice suppression: staying quiet and receiving benign status/state updates never re-notifies.
    await manager.onLocalSessionUpdate({
      sessionId: workId,
      status: 'running',
      permissionCount: 0,
    })
    manager.onLocalSessionActivity(workId, 'state')
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(harness.sentMessages.length).toBe(beforeMessages + 1)

    // Genuine resumed activity followed by a new stall episode resets suppression and notifies once again.
    harness.activities.set(workId, {
      running: true,
      lastActivityAt: Date.now(),
      segmentEntryId: 'u-2',
      hasFinalReply: true,
      hasActiveForegroundTool: false,
      hasBlockingWait: false,
      waitingBackground: true,
      lingeringBackgroundTasks: ['Hung integration watcher'],
    })
    manager.onLocalSessionActivity(workId, 'activity')
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(harness.sentMessages.length).toBe(beforeMessages + 2)
  })

  it('detects a stalled sub-session after report_delivery even without a later assistant reply', async () => {
    const harness = createBridgeHarness(() => Date.now())
    const manager = makeManager(harness)
    await manager.load()
    const bot = await createBotWithMainChat(manager)

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Implement guardrail',
      prompt: 'Fix and deliver',
      worktree: true,
    })
    const workId = req.sessionId!
    harness.activities.set(workId, {
      running: true,
      lastActivityAt: Date.now(),
      segmentEntryId: 'u-1',
      hasFinalReply: false,
      hasActiveForegroundTool: false,
      hasBlockingWait: false,
      waitingBackground: true,
      lingeringBackgroundTasks: [],
    })

    await manager.reportDelivery(workId, {
      summary: 'Implemented stall guardrail',
      checks: [{ name: 'Unit tests', ok: true, count: 12 }],
      checksMs: 1_000,
      rule: null,
      steps: [],
    })

    const beforeMessages = harness.sentMessages.length
    await vi.advanceTimersByTimeAsync(5 * 60_000)

    expect(harness.sentMessages.length).toBe(beforeMessages + 1)
    expect(harness.sentMessages.at(-1)!.text).toContain('Called report_delivery')
    expect(harness.stopped).toEqual([])
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('running')
  })

  it('never false-alarms on active long-running builds, foreground tools, streaming activity, or post-delivery tool work', async () => {
    const harness = createBridgeHarness(() => Date.now())
    const manager = makeManager(harness)
    await manager.load()
    const bot = await createBotWithMainChat(manager, {
      inactivityLimitMinutes: 10,
    })

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Long build & CI',
      prompt: 'Run full build and push',
      worktree: true,
    })
    const workId = req.sessionId!
    const beforeMessages = harness.sentMessages.length

    // Phase 1: Long silent foreground build tool runs for 25 minutes (past both 5m notice and 10m inactivity).
    harness.activities.set(workId, {
      running: true,
      lastActivityAt: Date.now(),
      segmentEntryId: 'u-1',
      hasFinalReply: false,
      hasActiveForegroundTool: true,
      hasBlockingWait: false,
      waitingBackground: false,
      lingeringBackgroundTasks: [],
    })
    manager.onLocalSessionActivity(workId, 'activity')
    await vi.advanceTimersByTimeAsync(25 * 60_000)
    expect(harness.sentMessages.length).toBe(beforeMessages)
    expect(harness.stopped).toEqual([])

    // Phase 2: Build finishes; time spent inside foreground tool must NOT count as inactivity.
    harness.activities.set(workId, {
      running: true,
      lastActivityAt: Date.now(),
      segmentEntryId: 'u-1',
      hasFinalReply: true,
      hasActiveForegroundTool: false,
      hasBlockingWait: false,
      waitingBackground: false,
      lingeringBackgroundTasks: [],
    })
    manager.onLocalSessionActivity(workId, 'activity')

    // Phase 3: Active streaming chunks every 3 minutes for 18 minutes -> resets timers, zero false alarms!
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(3 * 60_000)
      harness.activities.set(workId, {
        ...harness.activities.get(workId)!,
        lastActivityAt: Date.now(),
      })
      manager.onLocalSessionActivity(workId, 'activity')
    }
    expect(harness.sentMessages.length).toBe(beforeMessages)
    expect(harness.stopped).toEqual([])

    // Phase 4: Calls report_delivery, then immediately runs foreground `git push` / `gh pr checks` for 15 minutes.
    await manager.reportDelivery(workId, {
      summary: 'Ready to push',
      checks: [{ name: 'Tests', ok: true, count: 5 }],
      checksMs: 1_000,
      rule: 'Push and open PR',
      steps: [{ kind: 'push', state: 'running' }],
    })
    harness.activities.set(workId, {
      running: true,
      lastActivityAt: Date.now(),
      segmentEntryId: 'u-1',
      hasFinalReply: false,
      hasActiveForegroundTool: true,
      hasBlockingWait: false,
      waitingBackground: false,
      lingeringBackgroundTasks: [],
    })
    manager.onLocalSessionActivity(workId, 'activity')
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    expect(harness.sentMessages.length).toBe(beforeMessages)
    expect(harness.stopped).toEqual([])
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('running')
  })

  it('enforces inactivityLimitMinutes guardrail alongside total timeLimitMinutes without killing active tasks', async () => {
    const harness = createBridgeHarness(() => Date.now())
    const manager = makeManager(harness)
    await manager.load()
    const bot = await createBotWithMainChat(manager, {
      timeLimitMinutes: 30,
      inactivityLimitMinutes: 10,
    })

    // 1. Stalled post-reply session: notice at 5m, stopped by inactivity guardrail at 10m with reply preserved.
    const stalledReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Stalled fix',
      prompt: 'Fix it',
    })
    const stalledWorkId = stalledReq.sessionId!
    harness.replies.set(stalledWorkId, 'Committed fix on dev branch.')
    harness.activities.set(stalledWorkId, {
      running: true,
      lastActivityAt: Date.now(),
      segmentEntryId: 'u-1',
      hasFinalReply: true,
      hasActiveForegroundTool: false,
      hasBlockingWait: false,
      waitingBackground: true,
      lingeringBackgroundTasks: ['Stuck daemon-false cmd'],
    })
    manager.onLocalSessionActivity(stalledWorkId, 'activity')
    const baseMessages = harness.sentMessages.length

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(harness.sentMessages.length).toBe(baseMessages + 1)
    expect(harness.stopped).toEqual([])

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(harness.stopped).toEqual([stalledWorkId])
    const settled = (await manager.workOf(bot.id)).find((r) => r.id === stalledReq.id)!
    expect(settled.status).toBe('failed')
    expect(settled.error).toContain('10 minutes of inactivity')
    expect(settled.summary).toBe('Committed fix on dev branch.')

    // Wait for async finishRequest disk write to schedule the debounced report timer, then fire it.
    await waitForReportFlush(() =>
      Boolean(harness.sentMessages.at(-1)?.text.includes('[Bot work report')),
    )
    expect(harness.sentMessages.at(-1)!.text).toContain('[Bot work report')
    expect(harness.sentMessages.at(-1)!.text).toContain('10 minutes of inactivity')

    // 2. Active triggered task producing activity every 4m survives past 10m inactivityLimitMinutes
    // and is instead capped by total 30m timeLimitMinutes.
    const activeReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Active triggered work',
      prompt: 'Long active run',
      source: { kind: 'channel', channelKey: 'plugin:chat:main', chatId: 'room-1' },
    })
    const activeWorkId = activeReq.sessionId!
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(4 * 60_000)
      harness.activities.set(activeWorkId, {
        ...harness.activities.get(activeWorkId)!,
        lastActivityAt: Date.now(),
      })
      manager.onLocalSessionActivity(activeWorkId, 'activity')
    }
    // 24 minutes elapsed (> 10m inactivityLimitMinutes) -> still running!
    expect((await manager.workOf(bot.id)).find((r) => r.id === activeReq.id)?.status).toBe(
      'running',
    )

    // Crosses total 30m timeLimitMinutes -> stopped by total timeLimitMinutes!
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    const timeLimited = (await manager.workOf(bot.id)).find((r) => r.id === activeReq.id)!
    expect(timeLimited.status).toBe('failed')
    expect(timeLimited.error).toMatch(/30-minute time limit/)
    expect(harness.stopped).toContain(activeWorkId)
  })

  it('re-arms or clears inactivity timers immediately when Bot limits are updated live', async () => {
    const harness = createBridgeHarness(() => Date.now())
    const manager = makeManager(harness)
    await manager.load()
    const bot = await createBotWithMainChat(manager)

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Live limit update',
      prompt: 'Do task',
    })
    const workId = req.sessionId!

    // No inactivity limit initially -> silent for 12 minutes does not stop.
    await vi.advanceTimersByTimeAsync(12 * 60_000)
    expect(harness.stopped).toEqual([])

    // Enable 15m limit, then clear back to null before it fires -> still never stops.
    await manager.update(bot.id, { limits: { inactivityLimitMinutes: 15 } })
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    await manager.update(bot.id, { limits: { inactivityLimitMinutes: null } })
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(harness.stopped).toEqual([])

    // Enable a tight 2m limit on the stalled session -> stops immediately once elapsed >= 2m.
    await manager.update(bot.id, { limits: { inactivityLimitMinutes: 2 } })
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.stopped).toEqual([workId])
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('failed')
  })

  it('cleans up stall and inactivity timers cleanly on turn end, cancel, archive, and host dispose', async () => {
    const harness = createBridgeHarness(() => Date.now())
    const manager = makeManager(harness)
    await manager.load()
    const bot = await createBotWithMainChat(manager, {
      inactivityLimitMinutes: 10,
    })

    const armPostReply = async (title: string) => {
      const req = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title,
        prompt: title,
      })
      const workId = req.sessionId!
      harness.replies.set(workId, `${title} finished`)
      harness.activities.set(workId, {
        running: true,
        lastActivityAt: Date.now(),
        segmentEntryId: 'u-1',
        hasFinalReply: true,
        hasActiveForegroundTool: false,
        hasBlockingWait: false,
        waitingBackground: true,
        lingeringBackgroundTasks: [],
      })
      manager.onLocalSessionActivity(workId, 'activity')
      return req
    }

    // 1. Normal turn end (delivered).
    const rDone = await armPostReply('Normal end')
    harness.activities.set(rDone.sessionId!, {
      ...harness.activities.get(rDone.sessionId!)!,
      running: false,
    })
    await manager.onLocalSessionUpdate({
      sessionId: rDone.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: Date.now(),
      lastTurnReason: 'end_turn',
    })

    // 2. Cancelled work request.
    const rCancel = await armPostReply('Cancelled work')
    await manager.cancelRequest(rCancel.id)

    // 3. Archived work session.
    const rArchive = await armPostReply('Archived work')
    await manager.onLocalSessionUpdate({
      sessionId: rArchive.sessionId!,
      status: 'running',
      permissionCount: 0,
      archivedAt: Date.now(),
    })

    // Flush the debounced report for rDone before checking post-cleanup silence.
    await vi.advanceTimersByTimeAsync(200)
    const msgCountAfterCleanup = harness.sentMessages.length
    const stopCountAfterCleanup = harness.stopped.length

    // Advance far past both 5m notice and 10m inactivity limits: ZERO stale timers fire!
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(harness.sentMessages.length).toBe(msgCountAfterCleanup)
    expect(harness.stopped.length).toBe(stopCountAfterCleanup)

    // 4. Host stop (dispose) while a stalled work request still has active timers.
    await armPostReply('Active at host stop')
    await manager.dispose()
    const msgCountAfterDispose = harness.sentMessages.length
    const stopCountAfterDispose = harness.stopped.length
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(harness.sentMessages.length).toBe(msgCountAfterDispose)
    expect(harness.stopped.length).toBe(stopCountAfterDispose)
  })

  it('routes stall notices to parent folder work, falls back from archived sibling chats, and respects routine reportPolicy', async () => {
    const policies = new Map<string, RoutineReportPolicy>()
    const harness = createBridgeHarness(() => Date.now())
    const manager = makeManager(harness, {
      routineReportPolicy: (routineId) => policies.get(routineId) ?? null,
    })
    await manager.load()
    const bot = await createBotWithMainChat(manager)

    // 1. Nested folder work sub-session notifies its active parent folder work session via deliverReport.
    const parentReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      title: 'Parent workspace job',
      prompt: 'Coordinate child work',
      workspace: true,
    })
    const childReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Child repo fix',
      prompt: 'Fix repo',
      parentSessionId: parentReq.sessionId!,
    })
    harness.activities.set(childReq.sessionId!, {
      running: true,
      lastActivityAt: Date.now(),
      segmentEntryId: 'u-1',
      hasFinalReply: true,
      hasActiveForegroundTool: false,
      hasBlockingWait: false,
      waitingBackground: true,
      lingeringBackgroundTasks: ['Child bg task'],
    })
    manager.onLocalSessionActivity(childReq.sessionId!, 'activity')
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(harness.deliveredReports).toHaveLength(1)
    expect(harness.deliveredReports[0]?.sessionId).toBe(parentReq.sessionId)
    expect(harness.deliveredReports[0]?.text).toContain('Child repo fix')
    expect(harness.deliveredReports[0]?.text).toContain('Child bg task')

    // Parent itself must NOT false-alarm while its child request is still open!
    expect(
      harness.sentMessages.filter((m) => m.text.includes('Parent workspace job')),
    ).toHaveLength(0)

    // 2. Routine with reportPolicy: 'never' suppresses stall notice; 'on_error' delivers it.
    policies.set('routine-never', 'never')
    policies.set('routine-on-error', 'on_error')
    const rNever = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Silent routine task',
      prompt: 'Run quietly',
      source: { kind: 'routine', routineId: 'routine-never', reportPolicy: 'never' },
    })
    const rOnError = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Alert routine task',
      prompt: 'Alert on stall',
      source: { kind: 'routine', routineId: 'routine-on-error', reportPolicy: 'on_error' },
    })
    for (const r of [rNever, rOnError]) {
      harness.activities.set(r.sessionId!, {
        running: true,
        lastActivityAt: Date.now(),
        segmentEntryId: 'u-1',
        hasFinalReply: true,
        hasActiveForegroundTool: false,
        hasBlockingWait: false,
        waitingBackground: true,
        lingeringBackgroundTasks: [],
      })
      manager.onLocalSessionActivity(r.sessionId!, 'activity')
    }
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(harness.sentMessages.some((m) => m.text.includes('Silent routine task'))).toBe(false)
    expect(harness.sentMessages.some((m) => m.text.includes('Alert routine task'))).toBe(true)

    // 3. Archived sibling chat falls back to Bot main chat with redirection context.
    const sibling = await manager.openSiblingChat({
      callerSessionId: bot.mainSessionId!,
      title: 'Topic chat',
      brief: 'Follow up topic',
    })
    const siblingReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Sibling stalled task',
      prompt: 'Run from sibling',
      source: { kind: 'main', sessionId: sibling.sessionId },
    })
    harness.archivedChats.add(sibling.sessionId)
    harness.activities.set(siblingReq.sessionId!, {
      running: true,
      lastActivityAt: Date.now(),
      segmentEntryId: 'u-1',
      hasFinalReply: true,
      hasActiveForegroundTool: false,
      hasBlockingWait: false,
      waitingBackground: true,
      lingeringBackgroundTasks: [],
    })
    manager.onLocalSessionActivity(siblingReq.sessionId!, 'activity')
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    const redirected = harness.sentMessages.find((m) => m.text.includes('Sibling stalled task'))
    expect(redirected?.sessionId).toBe(bot.mainSessionId)
    expect(redirected?.text).toContain('Topic chat')
  })
})

// End-to-end Bot-chat triage for stuck rule-based worktree deliveries.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { botDeliveryCanAct, botDeliveryStuck, botDeliveryWaits } from '@shared/bot-delivery'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { FromSession, UserContent } from '@shared/thread'
import { BotManager } from './manager'
import type { BotSessionBridge } from './manager-deps'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

function makeHarness(options?: {
  sendFail?: () => boolean
  reportDebounceMs?: number
  userDataPath?: string
}) {
  let clock = 100_000
  let seq = 0
  const running = new Set<string>()
  const sent: Array<{ sessionId: string; text: string; kettu?: boolean; from?: FromSession }> = []
  const notices: Array<{ kind: string; title: string; body: string }> = []
  const worktrees = new Set<string>()

  const bridge: BotSessionBridge = {
    createMainSession: vi.fn(async () => ({ sessionId: `main-${++seq}` })),
    createWorkSession: vi.fn(async () => {
      const sessionId = `work-${++seq}`
      worktrees.add(sessionId)
      return { sessionId, branch: `kettu/task-${seq}`, worktree: true, baseBranch: 'dev' }
    }),
    sendMessage: vi.fn(async (sessionId: string, content: UserContent[], opts) => {
      const text = content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
      if (options?.sendFail?.()) throw new Error('Main chat unavailable')
      sent.push({ sessionId, text, kettu: opts?.kettu, from: opts?.from })
    }),
    readLatestReply: vi.fn(async () => 'PR #13067 blocked by upstream dev lint.'),
    isSessionRunning: (sessionId: string) => running.has(sessionId),
    archiveSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    deleteBotSessions: vi.fn(async () => []),
    releaseBotSessions: vi.fn(async () => []),
    countBotWorkSessions: () => 0,
    upsertReceiptJob: vi.fn(() => {}),
    addHandoffEntry: vi.fn(() => null),
    updateHandoffEntry: vi.fn(() => {}),
    addNotice: vi.fn(async () => {}),
    chatSessionState: () => 'active',
    worktreeState: (sessionId: string) => (worktrees.has(sessionId) ? 'active' : 'none'),
    botWorkChange: vi.fn(async () => ({
      base: 'dev',
      added: 45,
      removed: 8,
      files: 4,
      uncommitted: 0,
    })),
    removeBotWorktree: vi.fn(async () => 'kept' as const),
    upsertRequestCard: vi.fn(async () => {}),
  }

  const agent: AgentStatus = {
    id: 'codex',
    name: 'Codex',
    harnessId: 'codex',
    harnessName: 'Codex',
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
    launchCommand: 'codex',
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

  const hostSettings: HostSettings = {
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

  const startManager = async (userDataPath: string) => {
    const mgr = new BotManager({
      userDataPath,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => ({ ...hostSettings }),
      projects: () => [{ path: '/local/repo', name: 'KettuAI', missing: false, lastOpenedAt: 0 }],
      agents: () => [agent],
      sessions: bridge,
      reportDebounceMs: options?.reportDebounceMs ?? 10,
      now: () => clock,
      emit: () => {},
      notify: (event) => {
        notices.push({
          kind: 'waiting',
          title: event.title,
          body: event.body,
        })
      },
      log: () => {},
    })
    cleanups.push(() => mgr.dispose())
    await mgr.load()
    return mgr
  }

  return {
    bridge,
    running,
    sent,
    notices,
    tick: (ms = 1_000) => {
      clock += ms
      return clock
    },
    startManager,
  }
}

const STUCK_CI_REPORT = {
  summary: 'Fix sync dotfiles (#12422)',
  checks: [{ name: 'Tests', ok: true, count: 82 }],
  checksMs: 32_000,
  rule: 'Open a --base dev PR and squash-merge into dev once all required checks pass green.',
  steps: [
    { kind: 'push' as const, state: 'done' as const },
    { kind: 'pr' as const, state: 'done' as const, pr: 13067 },
    { kind: 'ci' as const, state: 'failed' as const, passed: 8, total: 10 },
    { kind: 'merge' as const, state: 'todo' as const, into: 'dev' },
  ],
}

describe('Bot-first triage for stuck rule-based deliveries', () => {
  it('keeps stuck rule-based delivery out of Waiting for you while Bot main chat handles it, then settles as handled in chat', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-delivery-triage-ok-'))
    cleanups.push(() => rm(tmp, { recursive: true, force: true }))
    const h = makeHarness()
    const mgr = await h.startManager(tmp)

    const bot = await mgr.create({
      name: 'Github Issue',
      handle: 'github-issue',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/local/repo', level: 'full' }],
    })
    const mainSessionId = await mgr.ensureMainSession(bot.id)
    const work = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'Fix Kettu#12422',
      prompt: 'Fix #12422',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })

    // While still running, reporting ci: failed does not count as Waiting for you or notify.
    await mgr.reportDelivery(work.sessionId!, STUCK_CI_REPORT)
    expect((await mgr.get(bot.id)).needsYouCount).toBe(0)
    expect(h.notices).toHaveLength(0)

    // Work session finishes: enters triaging (no Waiting for you, no stuck notification).
    const endedAt = h.tick()
    await mgr.onLocalSessionUpdate({
      sessionId: work.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: endedAt,
      lastTurnReason: 'end_turn',
    })
    const triagingReq = (await mgr.workOf(bot.id)).find((r) => r.id === work.id)!
    expect(triagingReq.status).toBe('delivered')
    expect(triagingReq.delivery?.triaging).toBe(true)
    expect(botDeliveryStuck(triagingReq.delivery)).toBeNull()
    expect(botDeliveryWaits(triagingReq.delivery)).toBe(false)
    expect((await mgr.get(bot.id)).needsYouCount).toBe(0)
    expect(h.notices).toHaveLength(0)

    // Report flushes to Bot main chat with triage guidance.
    await vi.waitFor(() =>
      expect(
        h.sent.some((m) => m.sessionId === mainSessionId && m.text.includes('[Bot work report')),
      ).toBe(true),
    )
    expect(h.sent.at(-1)?.text).toContain('Delivery stopped at ci (failed)')
    expect((await mgr.get(bot.id)).needsYouCount).toBe(0)

    // Bot main chat finishes handling the report normally -> delivery settles to passedAt.
    h.tick()
    await mgr.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    const settledReq = (await mgr.workOf(bot.id)).find((r) => r.id === work.id)!
    expect(settledReq.delivery?.triaging).toBeUndefined()
    expect(settledReq.delivery?.passedAt).toBeDefined()
    expect(botDeliveryWaits(settledReq.delivery)).toBe(false)
    expect((await mgr.get(bot.id)).needsYouCount).toBe(0)
    expect(h.notices).toHaveLength(0)
  })

  it('escalates stuck delivery to Waiting for you when the Bot chat turn fails, is cancelled, or Bot is paused', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-delivery-triage-fallback-'))
    cleanups.push(() => rm(tmp, { recursive: true, force: true }))
    const h = makeHarness()
    const mgr = await h.startManager(tmp)

    const bot = await mgr.create({
      name: 'Github Issue',
      handle: 'github-issue',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/local/repo', level: 'full' }],
    })
    const mainSessionId = await mgr.ensureMainSession(bot.id)

    // 1. Bot chat turn fails -> stuck delivery falls back to Waiting for you and notifies once.
    const work1 = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'Fix Kettu#12422',
      prompt: 'Fix #12422',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await mgr.reportDelivery(work1.sessionId!, STUCK_CI_REPORT)
    await mgr.onLocalSessionUpdate({
      sessionId: work1.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect((await mgr.get(bot.id)).needsYouCount).toBe(0)

    await mgr.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'failed',
      permissionCount: 0,
      error: 'Model quota exceeded',
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'failed',
    })
    const escalated1 = (await mgr.workOf(bot.id)).find((r) => r.id === work1.id)!
    expect(escalated1.delivery?.triaging).toBeUndefined()
    expect(escalated1.delivery?.passedAt).toBeUndefined()
    expect(botDeliveryStuck(escalated1.delivery)).not.toBeNull()
    expect((await mgr.get(bot.id)).needsYouCount).toBe(1)
    expect(h.notices).toHaveLength(1)

    // 2. Bot paused while work is running -> when work finishes, cannot triage and immediately waits + notifies.
    const work2 = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'Fix Kettu#12423',
      prompt: 'Fix #12423',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await mgr.reportDelivery(work2.sessionId!, STUCK_CI_REPORT)
    await mgr.update(bot.id, { paused: true })
    await mgr.onLocalSessionUpdate({
      sessionId: work2.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    const escalated2 = (await mgr.workOf(bot.id)).find((r) => r.id === work2.id)!
    expect(escalated2.delivery?.triaging).toBeUndefined()
    expect(botDeliveryStuck(escalated2.delivery)).not.toBeNull()
    expect((await mgr.get(bot.id)).needsYouCount).toBe(2)
    expect(h.notices).toHaveLength(2)

    // 3. Bot chat turn cancelled -> escalates too.
    await mgr.update(bot.id, { paused: false })
    const work3 = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'Fix Kettu#12424',
      prompt: 'Fix #12424',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await mgr.reportDelivery(work3.sessionId!, STUCK_CI_REPORT)
    await mgr.onLocalSessionUpdate({
      sessionId: work3.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() => expect(h.sent).toHaveLength(2))
    await mgr.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'cancelled',
    })
    const escalated3 = (await mgr.workOf(bot.id)).find((r) => r.id === work3.id)!
    expect(escalated3.delivery?.triaging).toBeUndefined()
    expect(botDeliveryStuck(escalated3.delivery)).not.toBeNull()
    expect((await mgr.get(bot.id)).needsYouCount).toBe(3)
    expect(h.notices).toHaveLength(3)
  })

  it('escalates when report delivery to Bot chat throws or reaches maxUnattendedRounds', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-delivery-triage-sendfail-'))
    cleanups.push(() => rm(tmp, { recursive: true, force: true }))
    let shouldFail = true
    const h = makeHarness({ sendFail: () => shouldFail })
    const mgr = await h.startManager(tmp)

    const bot = await mgr.create({
      name: 'Github Issue',
      handle: 'github-issue',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/local/repo', level: 'full' }],
      limits: { maxUnattendedRounds: 1 },
    })
    const mainSessionId = await mgr.ensureMainSession(bot.id)

    // 1. sendMessage throws -> rollback escalates to Waiting for you.
    const work1 = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'Send failure task',
      prompt: 'Fix',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await mgr.reportDelivery(work1.sessionId!, STUCK_CI_REPORT)
    await mgr.onLocalSessionUpdate({
      sessionId: work1.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(async () => {
      const req = (await mgr.workOf(bot.id)).find((r) => r.id === work1.id)!
      expect(req.delivery?.triaging).toBeUndefined()
      expect(botDeliveryStuck(req.delivery)).not.toBeNull()
    })
    expect((await mgr.get(bot.id)).needsYouCount).toBe(1)

    // 2. First succeeding report consumes the 1 unattended round; second hits the cap and escalates.
    shouldFail = false
    const workOk = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'Round 1 task',
      prompt: 'Fix',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await mgr.reportDelivery(workOk.sessionId!, STUCK_CI_REPORT)
    await mgr.onLocalSessionUpdate({
      sessionId: workOk.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    await mgr.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })

    const workCap = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'Round 2 capped task',
      prompt: 'Fix',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await mgr.reportDelivery(workCap.sessionId!, STUCK_CI_REPORT)
    await mgr.onLocalSessionUpdate({
      sessionId: workCap.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(async () => {
      const req = (await mgr.workOf(bot.id)).find((r) => r.id === workCap.id)!
      expect(req.delivery?.triaging).toBeUndefined()
      expect(botDeliveryStuck(req.delivery)).not.toBeNull()
    })
    expect((await mgr.get(bot.id)).needsYouCount).toBe(2)
  })

  it('waits for the queued report turn when main chat is already busy, clears orphaned triage on restart, and leaves no-rule deliveries unchanged', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-delivery-triage-queue-'))
    cleanups.push(() => rm(tmp, { recursive: true, force: true }))
    const h = makeHarness()
    const mgr = await h.startManager(tmp)

    const bot = await mgr.create({
      name: 'Github Issue',
      handle: 'github-issue',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/local/repo', level: 'full' }],
    })
    const mainSessionId = await mgr.ensureMainSession(bot.id)

    // 1. Main chat is already running Turn 1 when stuck delivery report is queued as Turn 2.
    h.running.add(mainSessionId)
    const workQueued = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'Queued triage task',
      prompt: 'Fix',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await mgr.reportDelivery(workQueued.sessionId!, STUCK_CI_REPORT)
    await mgr.onLocalSessionUpdate({
      sessionId: workQueued.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))

    // Turn 1 ends -> must NOT settle workQueued yet (Turn 2 hasn't run).
    await mgr.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    const afterTurn1 = (await mgr.workOf(bot.id)).find((r) => r.id === workQueued.id)!
    expect(afterTurn1.delivery?.triaging).toBe(true)
    expect(afterTurn1.delivery?.passedAt).toBeUndefined()

    // Turn 2 ends -> now workQueued settles as handled in chat.
    h.running.delete(mainSessionId)
    await mgr.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    const afterTurn2 = (await mgr.workOf(bot.id)).find((r) => r.id === workQueued.id)!
    expect(afterTurn2.delivery?.triaging).toBeUndefined()
    expect(afterTurn2.delivery?.passedAt).toBeDefined()

    // 2. No-rule delivery (rule: null) is NOT auto-triaged and stays in Waiting for you even after main chat replies.
    const workNoRule = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'No rule task',
      prompt: 'Edit README',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await mgr.reportDelivery(workNoRule.sessionId!, {
      summary: 'Updated README',
      checks: [{ name: 'Lint', ok: true }],
      checksMs: 1_000,
      rule: null,
      steps: [],
    })
    await mgr.onLocalSessionUpdate({
      sessionId: workNoRule.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() => expect(h.sent).toHaveLength(2))
    await mgr.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    const noRuleReq = (await mgr.workOf(bot.id)).find((r) => r.id === workNoRule.id)!
    expect(noRuleReq.delivery?.triaging).toBeUndefined()
    expect(noRuleReq.delivery?.passedAt).toBeUndefined()
    expect(botDeliveryWaits(noRuleReq.delivery)).toBe(true)
    expect((await mgr.get(bot.id)).needsYouCount).toBe(1)

    // 3. Restart recovery clears orphaned triaging flags when the in-flight chat turn did not survive.
    const workOrphan = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'Orphaned triage task',
      prompt: 'Fix',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await mgr.reportDelivery(workOrphan.sessionId!, STUCK_CI_REPORT)
    await mgr.onLocalSessionUpdate({
      sessionId: workOrphan.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() => expect(h.sent).toHaveLength(3))
    await mgr.dispose()

    const reloaded = await h.startManager(tmp)
    const recovered = (await reloaded.workOf(bot.id)).find((r) => r.id === workOrphan.id)!
    expect(recovered.delivery?.triaging).toBeUndefined()
    expect(botDeliveryStuck(recovered.delivery)).not.toBeNull()
    expect((await reloaded.get(bot.id)).needsYouCount).toBe(2)
  })

  it('keeps merge and discard actions executable after a follow-up message in Bot chat, until the work session is reworked (#13184)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'kettu-delivery-13184-'))
    cleanups.push(() => rm(tmp, { recursive: true, force: true }))
    const h = makeHarness()
    const mgr = await h.startManager(tmp)

    const bot = await mgr.create({
      name: 'Coder',
      handle: 'coder',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/local/repo', level: 'full' }],
    })
    const mainSessionId = await mgr.ensureMainSession(bot.id)

    const work = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'Add feature',
      prompt: 'Edit code in worktree',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await mgr.reportDelivery(work.sessionId!, {
      summary: 'Implemented feature',
      checks: [{ name: 'Tests', ok: true }],
      checksMs: 1_000,
      rule: null,
      steps: [],
    })
    await mgr.onLocalSessionUpdate({
      sessionId: work.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    expect((await mgr.get(bot.id)).needsYouCount).toBe(1)

    // User sends a follow-up message in the Bot chat without clicking Merge yet.
    h.tick()
    mgr.onMainUserMessage(mainSessionId)
    await vi.waitFor(async () => expect((await mgr.get(bot.id)).needsYouCount).toBe(0))

    const afterChatMsg = (await mgr.workOf(bot.id)).find((r) => r.id === work.id)!
    expect(afterChatMsg.delivery?.passedAt).toBeDefined()
    expect(afterChatMsg.delivery?.passedInChat).toBe(true)
    expect(botDeliveryWaits(afterChatMsg.delivery)).toBe(false)
    expect(botDeliveryCanAct(afterChatMsg.delivery)).toBe(true)

    // Clicking Merge on the original delivery card STILL succeeds and sends merge instructions.
    const mergedReq = await mgr.deliveryAction(work.id, 'merge')
    expect(mergedReq.delivery?.choice).toBe('merge')
    expect(mergedReq.delivery?.passedAt).toBeUndefined()
    expect(mergedReq.delivery?.passedInChat).toBeUndefined()
    expect(h.sent.some((m) => m.sessionId === work.sessionId && m.text.includes('merge'))).toBe(
      true,
    )

    // A second delivery whose work session is directly reworked refuses stale card actions.
    const work2 = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/local/repo',
      title: 'Second change',
      prompt: 'Edit second file',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await mgr.reportDelivery(work2.sessionId!, {
      summary: 'Second change done',
      checks: [{ name: 'Tests', ok: true }],
      checksMs: 1_000,
      rule: null,
      steps: [],
    })
    await mgr.onLocalSessionUpdate({
      sessionId: work2.sessionId!,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.tick(),
      lastTurnReason: 'end_turn',
    })
    h.tick()
    mgr.onMainUserMessage(mainSessionId)
    await vi.waitFor(async () => {
      const latest = (await mgr.workOf(bot.id)).find((r) => r.id === work2.id)!
      expect(latest.delivery?.passedInChat).toBe(true)
    })
    // Now user or Bot reworks the work session itself -> passedInChat clears and card refuses.
    h.tick()
    mgr.onMainUserMessage(work2.sessionId!)
    await vi.waitFor(async () => {
      const latest = (await mgr.workOf(bot.id)).find((r) => r.id === work2.id)!
      expect(latest.delivery?.passedInChat).toBeUndefined()
    })
    await expect(mgr.deliveryAction(work2.id, 'merge')).rejects.toMatchObject({ why: 'reworked' })
  })
})

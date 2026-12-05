// Work a session or another Bot hands to a Bot through the tools: each job runs in a session of its
// own in the receiving Bot's space, never in its main chat, keeps the chain and level rules, and
// only its result goes back. Also covers how Kettu marks the messages it sends to a Bot's sessions
// on its own: the wake for a work session's request and the resume prompts.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { BotWorkSessionState } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { FromSession, UserContent } from '@shared/thread'
import type { BotWorkPermissionSnapshot } from '../sessions'
import { BotManager, type BotSessionBridge } from './manager'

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

function fakeAgent(): AgentStatus {
  return {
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
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: 'claude',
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

interface Sent {
  sessionId: string
  text: string
  kettu?: true
  from?: FromSession
}

describe('Hand-offs a Bot takes through the tools', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-handoff-intake-'))
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function harness() {
    let seq = 1
    const sent: Sent[] = []
    const reports: { sessionId: string; text: string; from: FromSession }[] = []
    const replies = new Map<string, string>()
    const workStates = new Map<string, BotWorkSessionState>()
    const cards: { sessionId: string; entryId: string; status: string; summary: string | null }[] =
      []
    const textOf = (content: UserContent[]) =>
      content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
    const bridge: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
      createWorkSession: vi.fn(async () => ({ sessionId: `work-${seq++}`, branch: null })),
      sendMessage: vi.fn(async (sessionId, content, options) => {
        sent.push({
          sessionId,
          text: textOf(content),
          ...(options?.kettu ? { kettu: options.kettu } : {}),
          ...(options?.from ? { from: options.from } : {}),
        })
      }),
      deliverReport: vi.fn(async (sessionId, text, from) => {
        reports.push({ sessionId, text, from })
      }),
      readLatestReply: vi.fn(async (sessionId) => replies.get(sessionId) ?? null),
      workState: (sessionId) => workStates.get(sessionId) ?? null,
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      stopSession: vi.fn(async () => {}),
      countBotWorkSessions: () => 0,
      countBotMainSessions: () => 1,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      isSessionInFront: () => false,
      markRead: vi.fn(),
      upsertReceiptJob: vi.fn(),
      addHandoffEntry: vi.fn((sessionId: string) => {
        const entryId = `handoff-${seq++}`
        cards.push({ sessionId, entryId, status: 'sent', summary: null })
        return entryId
      }),
      updateHandoffEntry: vi.fn((sessionId: string, entryId: string, changes) => {
        const card = cards.find((c) => c.sessionId === sessionId && c.entryId === entryId)
        if (card) {
          card.status = changes.status
          card.summary = changes.summary
        }
      }),
    }
    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent()],
      sessions: bridge,
      emit: () => {},
      reportDebounceMs: 10,
      log: () => {},
    })
    managers.push(manager)

    async function setup() {
      await manager.load()
      const grants = [
        {
          kind: 'project' as const,
          hostId: null,
          path: '/Users/dev/app',
          level: 'commands' as const,
        },
      ]
      const dev = await manager.create({
        name: 'Dev',
        handle: 'dev',
        agentId: 'claude-code',
        grants,
      })
      const reviewer = await manager.create({
        name: 'Reviewer',
        handle: 'reviewer',
        agentId: 'claude-code',
        grants,
      })
      const devMain = await manager.ensureMainSession(dev.id)
      const reviewerMain = await manager.ensureMainSession(reviewer.id)
      return { dev, reviewer, devMain, reviewerMain }
    }

    async function endTurn(sessionId: string, reply: string) {
      replies.set(sessionId, reply)
      await manager.onLocalSessionUpdate({ sessionId, status: 'ready', permissionCount: 0 })
    }

    return { manager, bridge, sent, reports, replies, workStates, cards, setup, endTurn }
  }

  it('runs each hand-off in a session of its own, never the receiving main chat', async () => {
    const h = harness()
    const { dev, reviewer, devMain, reviewerMain } = await h.setup()

    const job = await h.manager.handoff({
      botId: reviewer.id,
      sessionId: devMain,
      text: 'Review the add strings change in app and say if it is safe to merge.',
      title: 'Review add strings',
    })

    // Its own work session in Reviewer's space, started for this job and titled for it.
    expect(h.bridge.createWorkSession).toHaveBeenCalledTimes(1)
    const created = vi.mocked(h.bridge.createWorkSession).mock.calls[0]![0]
    expect(created).toMatchObject({
      title: 'Review add strings',
      registerProject: false,
      bot: { botId: reviewer.id, role: 'work', sourceKind: 'handoff' },
    })
    expect(created.prompt).toContain('[Handed to you by Bot "Dev" (@dev)')
    expect(created.prompt).toContain('Review the add strings change')
    expect(job.botSessionId).not.toBe(reviewerMain)

    // Reviewer's main chat is neither sent the job nor answering a hand-off.
    expect(h.sent.filter((m) => m.sessionId === reviewerMain)).toEqual([])
    expect(h.manager.isHandoffMainTurn(reviewerMain)).toBe(false)

    // Reviewer's Tasks list it as work handed in by Dev.
    const [request] = await h.manager.workOf(reviewer.id)
    expect(request).toMatchObject({
      title: 'Review add strings',
      status: 'running',
      workspace: true,
      sessionId: job.botSessionId,
      source: { kind: 'handoff', sessionId: devMain },
      handoffChain: [dev.id, reviewer.id],
    })
    expect(h.manager.handoffTrailOf(job.botSessionId!)).toEqual({
      origin: 'owner',
      chain: [dev.id, reviewer.id],
      botId: reviewer.id,
    })

    // Dev keeps its ticket; the result comes back to Dev's chat, never to Reviewer's main chat.
    expect(h.cards).toEqual([
      expect.objectContaining({ sessionId: devMain, entryId: job.entryId, status: 'sent' }),
    ])
    await h.endTurn(job.botSessionId!, 'Safe to merge.')
    await vi.waitFor(() =>
      expect(h.cards[0]).toMatchObject({ status: 'completed', summary: 'Safe to merge.' }),
    )
    const report = h.reports.find((r) => r.sessionId === devMain)
    expect(report?.from.handoff).toMatchObject({
      botId: reviewer.id,
      title: 'Review add strings',
      status: 'completed',
      result: 'Safe to merge.',
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(h.sent.filter((m) => m.sessionId === reviewerMain)).toEqual([])
    expect(h.reports.filter((r) => r.sessionId === reviewerMain)).toEqual([])
    expect((await h.manager.workOf(reviewer.id))[0]?.status).toBe('delivered')
    const done = (await h.manager.get(dev.id)).handoffs?.[0]
    expect(done).toMatchObject({ fromBotId: dev.id, toBotId: reviewer.id, status: 'completed' })

    // A second hand-off opens a second session.
    const again = await h.manager.handoff({
      botId: reviewer.id,
      sessionId: devMain,
      text: 'Review the retry change too.',
      title: 'Review retry',
    })
    expect(again.botSessionId).not.toBe(job.botSessionId)
    expect(h.bridge.createWorkSession).toHaveBeenCalledTimes(2)
    expect(h.sent.filter((m) => m.sessionId === reviewerMain)).toEqual([])
  })

  it('sends follow-ups for a job to its session while it works, from its sender only', async () => {
    const h = harness()
    const { reviewer, devMain } = await h.setup()
    const job = await h.manager.handoff({
      botId: reviewer.id,
      sessionId: devMain,
      text: 'Review the add strings change.',
      title: 'Review add strings',
    })
    const work = job.botSessionId!

    await expect(h.manager.handoffFollowUp('user-sess-1', work, 'Look at tests')).resolves.toBe(
      null,
    )
    await expect(h.manager.handoffFollowUp(devMain, work, 'Also check the tests.')).resolves.toBe(
      true,
    )
    const followUp = h.sent.find((m) => m.sessionId === work)
    expect(followUp?.text).toBe('Also check the tests.')
    expect(followUp?.from).toMatchObject({ sessionId: devMain, report: false })

    // Once the job came back, a follow-up is a new hand-off.
    await h.endTurn(work, 'Safe to merge.')
    await vi.waitFor(async () =>
      expect((await h.manager.workOf(reviewer.id))[0]?.status).toBe('delivered'),
    )
    await expect(h.manager.handoffFollowUp(devMain, work, 'One more thing')).rejects.toThrow(
      /hand it off again/,
    )
  })

  it('keeps the chain, the caller’s level and the receiving Bot’s switches', async () => {
    const h = harness()
    const { dev, reviewer, devMain } = await h.setup()
    const job = await h.manager.handoff({
      botId: reviewer.id,
      sessionId: devMain,
      text: 'Review it',
    })
    // Dev's chat runs at full access; Reviewer's space goes no wider than read-write + commands.
    expect((await h.manager.workOf(reviewer.id))[0]?.level).toBe('commands')

    // Never back along the chain, from the hand-off's session.
    await expect(
      h.manager.handoff({ botId: dev.id, sessionId: job.botSessionId!, text: 'Back to Dev' }),
    ).rejects.toThrow("Dev is already on this job's chain (Dev → Reviewer)")

    // A user session that asks before every change hands over read-only work.
    const fromUser = await h.manager.handoff({
      botId: dev.id,
      sessionId: 'user-sess-1',
      text: 'Look into the failing build',
    })
    const userJob = (await h.manager.workOf(dev.id)).find(
      (r) => r.sessionId === fromUser.botSessionId,
    )
    expect(userJob).toMatchObject({ level: 'read', source: { kind: 'handoff' } })

    // A paused Bot takes no hand-off and leaves no work behind.
    await h.manager.setPaused(reviewer.id, true)
    await expect(
      h.manager.handoff({ botId: reviewer.id, sessionId: devMain, text: 'Another review' }),
    ).rejects.toThrow(/paused/)
    expect(await h.manager.workOf(reviewer.id)).toHaveLength(1)
  })

  it('tells the sender when the work could not start, leaving no job open', async () => {
    const h = harness()
    const { reviewer, devMain } = await h.setup()
    vi.mocked(h.bridge.createWorkSession).mockRejectedValueOnce(new Error('agent missing'))
    await expect(
      h.manager.handoff({ botId: reviewer.id, sessionId: devMain, text: 'Review it' }),
    ).rejects.toThrow('agent missing')
    expect(h.cards[0]).toMatchObject({ status: 'failed' })
    expect(h.reports).toEqual([])
    expect((await h.manager.get(reviewer.id)).handoffs?.[0]).toMatchObject({ status: 'failed' })
  })
})

describe('Messages Kettu sends to a Bot’s sessions on its own', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-kettu-msgs-'))
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function harness() {
    let seq = 1
    const sent: Sent[] = []
    const reports: { sessionId: string; text: string; from: FromSession }[] = []
    const workStates = new Map<string, BotWorkSessionState>()
    const bridge: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
      createWorkSession: vi.fn(async () => ({ sessionId: `work-${seq++}`, branch: 'kettu/x' })),
      sendMessage: vi.fn(async (sessionId, content, options) => {
        sent.push({
          sessionId,
          text: content.map((c: UserContent) => (c.type === 'text' ? c.text : '')).join('\n'),
          ...(options?.kettu ? { kettu: options.kettu } : {}),
          ...(options?.from ? { from: options.from } : {}),
        })
      }),
      deliverReport: vi.fn(async (sessionId, text, from) => {
        reports.push({ sessionId, text, from })
      }),
      readLatestReply: vi.fn(async () => 'Done'),
      workState: (sessionId) => workStates.get(sessionId) ?? null,
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      stopSession: vi.fn(async () => {}),
      countBotWorkSessions: () => 0,
      countBotMainSessions: () => 1,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      isSessionInFront: () => false,
      markRead: vi.fn(),
      upsertReceiptJob: vi.fn(),
      addHandoffEntry: vi.fn(() => `handoff-${seq++}`),
      updateHandoffEntry: vi.fn(),
    }
    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent()],
      sessions: bridge,
      emit: () => {},
      reportDebounceMs: 10,
      log: () => {},
    })
    managers.push(manager)
    async function setup() {
      await manager.load()
      const bot = await manager.create({
        name: 'Dev',
        handle: 'dev',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      })
      const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Start' })
      const work = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Fix login retry',
        prompt: 'Fix login retry',
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
      return { bot, mainId, work }
    }
    return { manager, sent, reports, workStates, setup }
  }

  it('wakes the chat for a work session’s request with an event, not a message from it', async () => {
    const h = harness()
    const { bot, mainId, work } = await h.setup()
    const snapshot: BotWorkPermissionSnapshot = {
      workSessionId: work.sessionId!,
      botId: bot.id,
      requestId: 'perm-1',
      toolEntryId: 'tool-1',
      toolTitle: 'Run pnpm test auth',
      toolKind: 'execute',
      agentId: 'claude-code',
      hostId: null,
      hostName: null,
      projectPath: '/Users/dev/app',
      locations: [],
      permission: {
        requestId: 'perm-1',
        options: [
          { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { id: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
      reason: 'other',
      requiresUser: false,
    }
    await h.manager.onWorkPermissionRequested(snapshot)
    const wake = h.reports.find((r) => r.sessionId === mainId)
    // The agent still gets the whole request.
    expect(wake?.text).toContain('[Work session request] "Fix login retry"')
    expect(wake?.from).toMatchObject({
      sessionId: work.sessionId,
      title: 'Fix login retry',
      report: false,
      event: { kind: 'work_asks', ask: 'permission', label: 'Run pnpm test auth' },
    })
  })

  it('marks the prompt that resumes cut-off work as Kettu’s, never the user’s', async () => {
    const h = harness()
    const { work } = await h.setup()
    await h.manager.power('suspend')
    h.workStates.set(work.sessionId!, {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
    })
    await h.manager.power('resume')
    const resumed = h.sent.filter((m) => m.sessionId === work.sessionId)
    expect(resumed).toHaveLength(1)
    expect(resumed[0]!.text).toContain('continue the task from where you left off')
    expect(resumed[0]).toMatchObject({
      kettu: true,
      from: { report: false, event: { kind: 'resumed', reason: 'cut' } },
    })
  })
})

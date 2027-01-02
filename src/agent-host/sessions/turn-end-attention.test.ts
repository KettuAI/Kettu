// Tests for mid-wait turn-ended notification suppression (#13519):
// ordinary sessions and Bot chats stay quiet on `turn-ended` while waiting for reporting work
// they handed out, while user-started turns that hand nothing out, the last report turn,
// failures, approvals, questions, non-`end_turn` stops, and sidebar unread dots keep behaving as today.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { Bot, BotRequest } from '@shared/bots'
import { messageContent, type HostBridgeCall, type HostBridgeTarget } from '@shared/host-dispatch'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, StopReason, ToolEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import { BotManager } from '../bots/manager'
import { hasOpenBotWorkFrom, type BotOpenWorkHost } from '../bots/open-work'
import type { BotHandoffRecord } from '../bots/storage'
import { workStateOf } from '../bots/work-state'
import type { PermissionRequest, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionDispatcher } from '../session-dispatcher'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents, SessionManagerDeps } from './deps'
import { runningSessionsFile } from './running-file'
import { delegatedWorkCallerOf } from './turn-end-attention'

interface AttentionCall {
  sessionId: string
  kind: 'permission' | 'turn-ended' | 'error'
  title: string
  body: string
}

interface PendingPrompt {
  acpSessionId: string
  resolve: (result: { stopReason: StopReason; tokens: null; models: [] }) => void
  reject: (error: Error) => void
}

let dir = ''
let repo = ''
const stops: (() => Promise<void>)[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-turn-end-attention-'))
  repo = path.join(dir, 'repo')
  await mkdir(repo)
})

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  await rm(dir, { recursive: true, force: true })
})

async function createHarness(options?: {
  hasOpenReportingDispatchFrom?: (sessionId: string) => boolean
  hasOpenReportingBotWorkFrom?: (sessionId: string) => boolean
  steering?: boolean
  useRunningFile?: boolean
  extraDeps?: Partial<SessionManagerDeps>
}) {
  const targets = new Map<string, SessionTarget>()
  const activePrompts = new Map<string, PendingPrompt>()
  const attentions: AttentionCall[] = []
  let acpSeq = 0
  let nowMs = 1_700_000_000_000

  const acpModes = new Map<string, string>()
  const configOf = (acpId: string) => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      value: acpModes.get(acpId) ?? 'auto',
      choices: [
        { value: 'read-only', name: 'Read only' },
        { value: 'workspace-write', name: 'Workspace write' },
        { value: 'auto', name: 'Auto' },
        { value: 'full-access', name: 'Full access' },
      ],
    },
  ]
  let msgSeq = 0

  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: (id: string, target: SessionTarget) => targets.set(id, target),
    unregister: (id: string) => targets.delete(id),
    newSession: async () => {
      const sessionId = `acp-${++acpSeq}`
      acpModes.set(sessionId, 'auto')
      return { sessionId, config: configOf(sessionId), commands: [] }
    },
    resumeSession: async (acpId: string) => ({ config: configOf(acpId), commands: [] }),
    setConfigOption: async (acpId: string, optionId: string, value: string | boolean) => {
      if (optionId === 'mode' && typeof value === 'string') acpModes.set(acpId, value)
      return configOf(acpId)
    },
    reopen: () => {},
    closeSession: async () => {},
    cancel: async (acpSessionId: string) => {
      const pending = activePrompts.get(acpSessionId)
      if (!pending) return
      activePrompts.delete(acpSessionId)
      pending.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
    },
    steer: async () => 'injected' as const,
    prompt: (acpSessionId: string) =>
      new Promise<{ stopReason: StopReason; tokens: null; models: [] }>((resolve, reject) => {
        activePrompts.set(acpSessionId, { acpSessionId, resolve, reject })
      }),
  }

  const runtime = {
    agentId: 'codex' as AgentId,
    init: {
      capabilities: {
        resumeSession: true,
        closeSession: true,
        steering: options?.steering === true,
      },
      agentInfo: null,
    },
    connection,
  }

  const agents = {
    has: () => true,
    name: () => 'Codex',
    isDisabled: () => false,
    assertEnabled: () => {},
    signedIn: () => {},
    status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
    runtime: () => runtime,
    ensureReady: async () => runtime,
    whileOpening: (_id: string, start: Promise<unknown>) => start,
    runningConfig: () => null,
    environmentConfig: () => null,
    sessionsChanged: () => {},
    sessionActivityChanged: () => {},
    restoreConfig: (_id: string, config: unknown) => config,
    context: () => false,
    contextEstimates: () => false,
    usesRouter: () => false,
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager

  const log = () => {}
  const project = { path: repo, name: 'repo', addedAt: 1, lastOpenedAt: 1 }
  const events = new Proxy({} as SessionEvents, {
    get: (_target, name) => {
      if (name === 'attention') {
        return (
          sessionId: string,
          kind: 'permission' | 'turn-ended' | 'error',
          title: string,
          body: string,
        ) => {
          attentions.push({ sessionId, kind, title, body })
        }
      }
      return () => {}
    },
  })

  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [project],
      find: () => project,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, log),
    ...(options?.useRunningFile ? { runningSessions: runningSessionsFile(dir, log) } : {}),
    returned: returnedFile(dir, log),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events,
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
    now: () => {
      nowMs += 10
      return nowMs
    },
    ...(options?.hasOpenReportingDispatchFrom
      ? { hasOpenReportingDispatchFrom: options.hasOpenReportingDispatchFrom }
      : {}),
    ...(options?.hasOpenReportingBotWorkFrom
      ? { hasOpenReportingBotWorkFrom: options.hasOpenReportingBotWorkFrom }
      : {}),
    ...options?.extraDeps,
  })
  await sessions.load()

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    for (const pending of [...activePrompts.values()]) {
      activePrompts.delete(pending.acpSessionId)
      pending.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
    }
    sessions.shutdown()
    await sessions.flush()
  }
  stops.push(stop)

  const acpOf = (sessionId: string): string => {
    const rec = sessions.toolRecord(sessionId)
    if (!rec?.acpSessionId) throw new Error(`No acpSessionId for ${sessionId}`)
    return rec.acpSessionId
  }

  const waitRunning = async (sessionId: string): Promise<string> => {
    await expect
      .poll(() => {
        const rec = sessions.toolRecord(sessionId)
        return rec?.acpSessionId ? activePrompts.has(rec.acpSessionId) : false
      })
      .toBe(true)
    return acpOf(sessionId)
  }

  const emitReply = (sessionId: string, text: string) => {
    const target = targets.get(acpOf(sessionId))
    if (!target) throw new Error(`No target for ${sessionId}`)
    target.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: `agent-${++msgSeq}`,
            markdown: text,
            attachments: [],
            streaming: false,
          },
        },
      ],
      effects: [],
    })
  }

  const setWaiting = (sessionId: string, waiting: boolean) => {
    const target = targets.get(acpOf(sessionId))
    if (!target) throw new Error(`No target for ${sessionId}`)
    target.apply({ patches: [], effects: [{ kind: 'waitingBackground', waiting }] })
  }

  const finishTurn = async (
    sessionId: string,
    reply = 'Done.',
    stopReason: StopReason = 'end_turn',
  ) => {
    const acpId = await waitRunning(sessionId)
    if (reply) emitReply(sessionId, reply)
    const pending = activePrompts.get(acpId)!
    activePrompts.delete(acpId)
    pending.resolve({ stopReason, tokens: null, models: [] })
    await expect
      .poll(() => sessions.summary(sessionId).status !== 'running' || activePrompts.has(acpId))
      .toBe(true)
  }

  const failTurn = async (sessionId: string, message = 'Agent crashed') => {
    const acpId = await waitRunning(sessionId)
    const pending = activePrompts.get(acpId)!
    activePrompts.delete(acpId)
    pending.reject(new Error(message))
    await expect
      .poll(
        () =>
          sessions.summary(sessionId).status !== 'running' &&
          (sessions.summary(sessionId).lastTurn?.reason === 'failed' ||
            sessions.summary(sessionId).attention === 'error'),
      )
      .toBe(true)
  }

  const turnEndedFor = (sessionId: string) =>
    attentions.filter((a) => a.sessionId === sessionId && a.kind === 'turn-ended')

  return {
    sessions,
    targets,
    activePrompts,
    attentions,
    acpOf,
    waitRunning,
    emitReply,
    setWaiting,
    finishTurn,
    failTurn,
    turnEndedFor,
    stop,
  }
}

function makeBot(id: string, mainSessionId: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    name: `Bot ${id}`,
    handle: id,
    description: '',
    avatar: { kind: 'monogram', text: 'B', palette: 'indigo' },
    agentId: 'codex',
    model: null,
    effort: null,
    grants: [],
    limits: {
      maxConcurrent: 4,
      maxDaily: null,
      timeLimitMinutes: null,
      inactivityLimitMinutes: null,
      maxUnattendedRounds: 10,
    },
    paused: false,
    mainSessionId,
    chats: [
      {
        id: 'main',
        kind: 'main',
        title: 'Main',
        sessionId: mainSessionId,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function makeBotRequest(
  id: string,
  botId: string,
  sourceSessionId: string,
  overrides: Partial<BotRequest> = {},
): BotRequest {
  return {
    id,
    botId,
    title: `Job ${id}`,
    prompt: 'Do work',
    source: { kind: 'main', sessionId: sourceSessionId, hostId: null },
    targetHostId: null,
    targetHostName: 'local',
    targetPlatform: 'darwin',
    projectPath: '/tmp/repo',
    projectName: 'repo',
    agentId: 'codex',
    model: null,
    scope: { level: 'commands', web: false },
    visibility: 'bot_private',
    worktree: false,
    branch: null,
    sessionId: `work-${id}`,
    status: 'running',
    summary: null,
    error: null,
    dedupKey: null,
    createdAt: 1,
    updatedAt: 1,
    startedAt: 1,
    endedAt: null,
    archivedAt: null,
    ...overrides,
  }
}

describe('turn-end attention suppression while waiting on delegated work (#13519)', () => {
  it('stays quiet across 3 sub-sessions and sends one turn-ended notification after the 3rd report, keeping unread dot unchanged', async () => {
    const h = await createHarness()
    const parent = await h.sessions.create({ agentId: 'codex', projectPath: repo })

    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Run 3 sub-tasks' }])
    await h.waitRunning(parent.id)

    const c1 = await h.sessions.startFromTool(parent.id, {
      prompt: 'Task 1',
      report: true,
      options: {},
    })
    const c2 = await h.sessions.startFromTool(parent.id, {
      prompt: 'Task 2',
      report: true,
      options: {},
    })
    const c3 = await h.sessions.startFromTool(parent.id, {
      prompt: 'Task 3',
      report: true,
      options: {},
    })
    await Promise.all([h.waitRunning(c1), h.waitRunning(c2), h.waitRunning(c3)])

    // Turn 1 handed work out while 3 children run -> no turn-ended notification, unread dot still set.
    await h.finishTurn(parent.id, 'Started 3 sub-sessions.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(0)
    expect(h.sessions.summary(parent.id).attention).toBe('unread')

    // Child 1 finishes -> wakes Turn 2 while c2 and c3 still run -> Turn 2 stays quiet.
    await h.finishTurn(c1, 'Result 1')
    await h.waitRunning(parent.id)
    await h.finishTurn(parent.id, 'Got result 1, waiting for 2 and 3.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(0)
    expect(h.sessions.summary(parent.id).attention).toBe('unread')

    // Child 2 finishes -> wakes Turn 3 while c3 still runs -> Turn 3 stays quiet.
    await h.finishTurn(c2, 'Result 2')
    await h.waitRunning(parent.id)
    await h.finishTurn(parent.id, 'Got result 2, waiting for 3.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(0)

    // Child 3 (last) finishes -> wakes Turn 4 -> no open work left -> notifies once.
    await h.finishTurn(c3, 'Result 3')
    await h.waitRunning(parent.id)
    await h.finishTurn(parent.id, 'All 3 results are in.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)
    expect(h.turnEndedFor(parent.id)[0]!.body).toContain('All 3 results are in.')
  })

  it('always notifies on a user-started turn that hands nothing out while older work still runs', async () => {
    const h = await createHarness()
    const parent = await h.sessions.create({ agentId: 'codex', projectPath: repo })

    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Start background child' }])
    await h.waitRunning(parent.id)
    const child = await h.sessions.startFromTool(parent.id, {
      prompt: 'Long job',
      report: true,
      options: {},
    })
    await h.waitRunning(child)

    await h.finishTurn(parent.id, 'Dispatched long job.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(0)

    // User asks a question in between; turn hands nothing out -> notifies immediately.
    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Quick question?' }])
    await h.waitRunning(parent.id)
    await h.finishTurn(parent.id, 'Here is your quick answer.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)
    expect(h.turnEndedFor(parent.id)[0]!.body).toContain('Here is your quick answer.')

    // When the older child finishes later, the final report turn also notifies.
    await h.finishTurn(child, 'Long job done')
    await h.waitRunning(parent.id)
    await h.finishTurn(parent.id, 'Long job summary.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(2)
  })

  it('does not hold back the final notification when a sibling sub-session is stopped, archived, or fails', async () => {
    const h = await createHarness()
    const parent = await h.sessions.create({ agentId: 'codex', projectPath: repo })

    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Start 3 jobs' }])
    await h.waitRunning(parent.id)
    const cStop = await h.sessions.startFromTool(parent.id, {
      prompt: 'Stop me',
      report: true,
      options: {},
    })
    const cArch = await h.sessions.startFromTool(parent.id, {
      prompt: 'Archive me',
      report: true,
      options: {},
    })
    const cKeep = await h.sessions.startFromTool(parent.id, {
      prompt: 'Finish me',
      report: true,
      options: {},
    })
    await Promise.all([h.waitRunning(cStop), h.waitRunning(cArch), h.waitRunning(cKeep)])

    await h.finishTurn(parent.id, 'Dispatched all 3.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(0)

    // Stop one child via stopFromTool and archive another -> neither counts as open.
    await h.sessions.stopFromTool(cStop, true)
    await h.sessions.archive(cArch, true)

    // When the remaining child reports back, the summary turn notifies (not stuck quiet forever).
    await h.finishTurn(cKeep, 'Completed kept task')
    await h.waitRunning(parent.id)
    await h.finishTurn(parent.id, 'Kept task done.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)

    // Failed sub-session: delivers failure report, clears open state, and parent summary notifies.
    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Start failing job' }])
    await h.waitRunning(parent.id)
    const cFail = await h.sessions.startFromTool(parent.id, {
      prompt: 'Fail',
      report: true,
      options: {},
    })
    await h.waitRunning(cFail)
    await h.finishTurn(parent.id, 'Started failing job.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)

    await h.failTurn(cFail, 'Boom')
    await h.waitRunning(parent.id)
    await h.finishTurn(parent.id, 'Noted the failure.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(2)
  })

  it('never counts work started or messaged with report: false', async () => {
    const h = await createHarness()
    const parent = await h.sessions.create({ agentId: 'codex', projectPath: repo })

    // Only a report: false sub-session -> Turn 1 notifies immediately.
    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Fire and forget' }])
    await h.waitRunning(parent.id)
    const quietChild = await h.sessions.startFromTool(parent.id, {
      prompt: 'Background no-report',
      report: false,
      options: {},
    })
    await h.waitRunning(quietChild)
    await h.finishTurn(parent.id, 'Started no-report child.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)

    // One report: true child alongside the still-running report: false child -> Turn 2 stays quiet
    // until the report: true child reports back, then notifies even while report: false still runs.
    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Start tracked child' }])
    await h.waitRunning(parent.id)
    const trackedChild = await h.sessions.startFromTool(parent.id, {
      prompt: 'Tracked job',
      report: true,
      options: {},
    })
    await h.waitRunning(trackedChild)
    await h.finishTurn(parent.id, 'Started tracked child.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)

    await h.finishTurn(trackedChild, 'Tracked done')
    await h.waitRunning(parent.id)
    await h.finishTurn(parent.id, 'Tracked child finished.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(2)
  })

  it('tracks sendFromTool to an existing non-child local session when report is true and skips report: false', async () => {
    const h = await createHarness()
    const caller = await h.sessions.create({ agentId: 'codex', projectPath: repo })
    const peer = await h.sessions.create({ agentId: 'codex', projectPath: repo })

    // send_message with report: false does not suppress.
    void h.sessions.queue(caller.id, [{ type: 'text', text: 'Ping peer quietly' }])
    await h.waitRunning(caller.id)
    await h.sessions.sendFromTool(
      peer.id,
      'FYI no report',
      { sessionId: caller.id, title: 'Caller', report: false },
      false,
    )
    await h.waitRunning(peer.id)
    await h.finishTurn(caller.id, 'Sent FYI.')
    expect(h.turnEndedFor(caller.id)).toHaveLength(1)
    await h.finishTurn(peer.id, 'Ack')

    // send_message with report: true marks caller turn and counts non-descendant peer as open.
    void h.sessions.queue(caller.id, [{ type: 'text', text: 'Ask peer with report' }])
    await h.waitRunning(caller.id)
    await h.sessions.sendFromTool(
      peer.id,
      'Please check build',
      { sessionId: caller.id, title: 'Caller' },
      false,
    )
    await h.waitRunning(peer.id)
    await h.finishTurn(caller.id, 'Waiting for peer.')
    expect(h.turnEndedFor(caller.id)).toHaveLength(1)

    await h.finishTurn(peer.id, 'Build is green')
    await h.waitRunning(caller.id)
    await h.finishTurn(caller.id, 'Peer confirmed build is green.')
    expect(h.turnEndedFor(caller.id)).toHaveLength(2)
  })

  it('gives one notification when two completion reports arrive together or while a report turn is running', async () => {
    const h = await createHarness()
    const parent = await h.sessions.create({ agentId: 'codex', projectPath: repo })

    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Start 2 jobs' }])
    await h.waitRunning(parent.id)
    const c1 = await h.sessions.startFromTool(parent.id, {
      prompt: 'Job A',
      report: true,
      options: {},
    })
    const c2 = await h.sessions.startFromTool(parent.id, {
      prompt: 'Job B',
      report: true,
      options: {},
    })
    await Promise.all([h.waitRunning(c1), h.waitRunning(c2)])
    await h.finishTurn(parent.id, 'Dispatched A and B.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(0)

    // Both finish in the same tick -> coalesced into one turn -> one notification.
    const acp1 = h.acpOf(c1)
    const acp2 = h.acpOf(c2)
    h.emitReply(c1, 'Done A')
    h.emitReply(c2, 'Done B')
    const p1 = h.activePrompts.get(acp1)!
    const p2 = h.activePrompts.get(acp2)!
    h.activePrompts.delete(acp1)
    h.activePrompts.delete(acp2)
    p1.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    p2.resolve({ stopReason: 'end_turn', tokens: null, models: [] })

    await h.waitRunning(parent.id)
    await h.finishTurn(parent.id, 'Both A and B finished.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)

    // Now test Report 2 arriving in pendingInterSession BEFORE Turn 2 (for Report 1) finishes:
    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Start 2 more' }])
    await h.waitRunning(parent.id)
    const c3 = await h.sessions.startFromTool(parent.id, {
      prompt: 'Job C',
      report: true,
      options: {},
    })
    const c4 = await h.sessions.startFromTool(parent.id, {
      prompt: 'Job D',
      report: true,
      options: {},
    })
    await Promise.all([h.waitRunning(c3), h.waitRunning(c4)])
    await h.finishTurn(parent.id, 'Dispatched C and D.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)

    // C finishes -> wakes parent Turn 2. While Turn 2 runs, D finishes and queues its report.
    await h.finishTurn(c3, 'Done C')
    await h.waitRunning(parent.id)
    await h.finishTurn(c4, 'Done D')
    await expect.poll(() => h.sessions.pendingInterSessionOf(parent.id).length).toBe(1)

    // Turn 2 ends while D's report is queued in pendingInterSession -> suppressed.
    await h.finishTurn(parent.id, 'Got C.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)

    // Turn 3 drains D's queued report -> notifies once.
    await h.waitRunning(parent.id)
    await h.finishTurn(parent.id, 'Got D too.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(2)
  })

  it('notifies immediately on non-end_turn stops, failures, approvals, and questions even while open work runs', async () => {
    const h = await createHarness()
    const parent = await h.sessions.create({ agentId: 'codex', projectPath: repo })

    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Start child' }])
    await h.waitRunning(parent.id)
    const child = await h.sessions.startFromTool(parent.id, {
      prompt: 'Worker',
      report: true,
      options: {},
    })
    await h.waitRunning(child)

    // Permission / approval request notifies immediately while child is open.
    const target = h.targets.get(h.acpOf(parent.id))!
    const toolEntry: ToolEntry = {
      kind: 'tool',
      id: 'tool-perm-1',
      title: 'Run deploy',
      toolKind: 'execute',
      status: 'pending',
      content: [],
      locations: [],
      rawInput: 'deploy',
      permission: null,
      permissionResult: null,
    }
    const permPromise = target.requestPermission(
      {
        toolCallId: 'call-perm-1',
        toolEntryId: toolEntry.id,
        options: [{ id: 'allow', name: 'Allow', kind: 'allow_once' }],
        output: { patches: [{ op: 'entry.add', entry: toolEntry }], effects: [] },
      } as unknown as PermissionRequest,
      new AbortController().signal,
    )
    expect(
      h.attentions.filter((a) => a.sessionId === parent.id && a.kind === 'permission'),
    ).toHaveLength(1)
    const opened = await h.sessions.open(parent.id)
    const permEntry = opened.entries.find((e) => e.id === toolEntry.id) as ToolEntry
    h.sessions.respond(parent.id, permEntry.permission!.requestId, { optionId: 'allow' })
    await permPromise

    // Non-end_turn stop (`max_tokens`) notifies immediately even though turn handed work out.
    await h.finishTurn(parent.id, 'Truncated reply', 'max_tokens')
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)

    // Failed turn notifies with `'error'` immediately while child is open.
    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Start another child and fail' }])
    await h.waitRunning(parent.id)
    h.sessions.noteTurnDelegatedWork(parent.id)
    await h.failTurn(parent.id, 'Provider timeout')
    expect(
      h.attentions.filter((a) => a.sessionId === parent.id && a.kind === 'error'),
    ).toHaveLength(1)
  })

  it('suppresses setWaitingBackground turn-ended attention while waiting on delegated work, but notifies on steered user answer or final report', async () => {
    const h = await createHarness({ steering: true })
    const parent = await h.sessions.create({ agentId: 'codex', projectPath: repo })

    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Start child and wait' }])
    await h.waitRunning(parent.id)
    const child = await h.sessions.startFromTool(parent.id, {
      prompt: 'Child job',
      report: true,
      options: {},
    })
    await h.waitRunning(child)

    // Emit reply and enter waitingBackground -> unread is set, but turn-ended attention is suppressed.
    h.emitReply(parent.id, 'Started child job, waiting.')
    h.setWaiting(parent.id, true)
    expect(h.sessions.summary(parent.id).attention).toBe('unread')
    expect(h.turnEndedFor(parent.id)).toHaveLength(0)

    // User asks a question into the waiting turn -> resetWaitSegment clears delegatedWork -> notifies!
    await h.sessions.queue(parent.id, [{ type: 'text', text: 'Quick status?' }])
    h.emitReply(parent.id, 'Still running.')
    h.setWaiting(parent.id, true)
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)
    expect(h.turnEndedFor(parent.id)[0]!.body).toContain('Still running.')

    // Child finishes -> steers report into the waiting turn -> no more open work -> notifies!
    await h.finishTurn(child, 'Child completed')
    await expect
      .poll(async () => (await h.sessions.open(parent.id)).session.waitingBackground)
      .not.toBe(true)
    h.emitReply(parent.id, 'Child finished cleanly.')
    h.setWaiting(parent.id, true)
    expect(h.turnEndedFor(parent.id)).toHaveLength(2)
  })

  it('notifies when the user steers a direct question into a running report turn without new delegation', async () => {
    const h = await createHarness({ steering: true })
    const parent = await h.sessions.create({ agentId: 'codex', projectPath: repo })

    void h.sessions.queue(parent.id, [{ type: 'text', text: 'Start 2 jobs' }])
    await h.waitRunning(parent.id)
    const c1 = await h.sessions.startFromTool(parent.id, {
      prompt: 'Job 1',
      report: true,
      options: {},
    })
    const c2 = await h.sessions.startFromTool(parent.id, {
      prompt: 'Job 2',
      report: true,
      options: {},
    })
    await Promise.all([h.waitRunning(c1), h.waitRunning(c2)])
    await h.finishTurn(parent.id, 'Started both.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(0)

    // Report 1 starts Turn 2 while Job 2 still runs.
    await h.finishTurn(c1, 'Job 1 done')
    await h.waitRunning(parent.id)

    // User directly steers a question into running Turn 2 via queue + sendNow.
    const queued = await h.sessions.queue(parent.id, [{ type: 'text', text: 'What is 2+2?' }])
    await h.sessions.sendNow(parent.id, queued.itemId!)

    // Turn 2 answers without delegating new work -> notifies immediately!
    await h.finishTurn(parent.id, '4.')
    expect(h.turnEndedFor(parent.id)).toHaveLength(1)
  })

  it('preserves mid-wait suppression across a Kettu restart for delegated/report turns, while user turns still notify', async () => {
    let remoteOpen = true
    const h1 = await createHarness({
      useRunningFile: true,
      hasOpenReportingDispatchFrom: () => remoteOpen,
    })

    // Session A: handed work out mid-turn before restart.
    const sDelegated = await h1.sessions.create({ agentId: 'codex', projectPath: repo })
    void h1.sessions.queue(sDelegated.id, [{ type: 'text', text: 'Dispatch remote work' }])
    await h1.waitRunning(sDelegated.id)
    h1.sessions.noteTurnDelegatedWork(sDelegated.id)

    // Session B: plain user turn (handed nothing out) interrupted while older remote work runs.
    const sUser = await h1.sessions.create({ agentId: 'codex', projectPath: repo })
    void h1.sessions.queue(sUser.id, [{ type: 'text', text: 'Just answer me' }])
    await h1.waitRunning(sUser.id)

    // Graceful shutdown persists running-sessions.json with quietWhileWaiting only on sDelegated.
    await h1.stop()

    // Restart Kettu with a fresh SessionManager on the same data directory.
    const h2 = await createHarness({
      useRunningFile: true,
      hasOpenReportingDispatchFrom: () => remoteOpen,
    })
    await h2.sessions.reconcileInterruptedOnStartup()
    expect(h2.sessions.toolRecord(sDelegated.id)?.interruptedQuietWhileWaiting).toBe(true)
    expect(h2.sessions.toolRecord(sUser.id)?.interruptedQuietWhileWaiting).toBeUndefined()

    // Resume sDelegated: even though it calls no tool again, remote work is still open -> quiet!
    await h2.sessions.resumeInterrupted(sDelegated.id)
    await h2.waitRunning(sDelegated.id)
    await h2.finishTurn(sDelegated.id, 'Still waiting for remote work.')
    expect(h2.turnEndedFor(sDelegated.id)).toHaveLength(0)

    // Resume sUser: plain user turn still notifies even though older remote work is open!
    await h2.sessions.resumeInterrupted(sUser.id)
    await h2.waitRunning(sUser.id)
    await h2.finishTurn(sUser.id, 'Here is your answer.')
    expect(h2.turnEndedFor(sUser.id)).toHaveLength(1)

    // Once remote work finishes and delivers its report after restart, sDelegated notifies.
    remoteOpen = false
    await h2.sessions.deliverCrossHostReport({
      originSessionId: sDelegated.id,
      targetHostId: 'peer-1',
      targetHostName: 'Peer',
      targetSessionId: 'remote-1',
      targetTitle: 'Remote job',
      targetAgentName: 'Codex',
      stopReason: 'end_turn',
      round: 1,
    })
    await h2.waitRunning(sDelegated.id)
    await h2.finishTurn(sDelegated.id, 'Remote work complete.')
    expect(h2.turnEndedFor(sDelegated.id)).toHaveLength(1)

    // Report turn interrupted mid-turn while another remote dispatch stays open also persists quiet state.
    remoteOpen = true
    await h2.sessions.deliverCrossHostReport({
      originSessionId: sDelegated.id,
      targetHostId: 'peer-1',
      targetHostName: 'Peer',
      targetSessionId: 'remote-2',
      targetTitle: 'Remote job 2',
      targetAgentName: 'Codex',
      stopReason: 'end_turn',
      round: 1,
    })
    await h2.waitRunning(sDelegated.id)
    await h2.stop()

    const h3 = await createHarness({
      useRunningFile: true,
      hasOpenReportingDispatchFrom: () => remoteOpen,
    })
    await h3.sessions.reconcileInterruptedOnStartup()
    expect(h3.sessions.toolRecord(sDelegated.id)?.interruptedQuietWhileWaiting).toBe(true)
    await h3.sessions.resumeInterrupted(sDelegated.id)
    await h3.waitRunning(sDelegated.id)
    await h3.finishTurn(sDelegated.id, 'Still waiting on remote job 3.')
    expect(h3.turnEndedFor(sDelegated.id)).toHaveLength(0)
  })

  it('tracks remote dispatches via SessionDispatcher.hasOpenDispatchFrom({ reportingOnly: true }) including restart and report: false', async () => {
    const remoteHost: HostBridgeTarget = {
      hostId: 'peer-host',
      name: 'Peer',
      platform: 'darwin',
      online: true,
      self: false,
      projects: [{ path: '/remote/repo', name: 'repo' }],
      agents: [],
      load: { cpuPct: null, memPct: null, workingSessions: 0 },
    }
    let createdCount = 0
    let releaseInspect: (() => void) | null = null
    const delegatedIds: string[] = []
    const deliveredReports: string[] = []

    const makeDispatcher = (bridgeImpl: (call: HostBridgeCall) => Promise<unknown>) =>
      new SessionDispatcher({
        userDataPath: dir,
        platform: 'darwin',
        hostId: () => 'local-host',
        hostName: () => 'Local',
        projects: () => [],
        agents: () => [],
        localWorkingSessions: () => 0,
        bridge: async (call) => ({ ok: true, data: await bridgeImpl(call) }),
        sessionTitle: () => 'Origin',
        onWorkDelegated: (sessionId) => delegatedIds.push(sessionId),
        recordDelegation: async () => ({ entryId: 'e-del' }),
        deliverRemoteReport: async ({ targetSessionId }) => {
          deliveredReports.push(targetSessionId)
        },
        createLocalSession: async () => {
          throw new Error('unused')
        },
        log: () => {},
      })

    const bridge = async (call: HostBridgeCall): Promise<unknown> => {
      if (call.kind === 'create_session') {
        const id = `rem-${++createdCount}`
        return {
          id,
          agentId: 'codex',
          projectPath: '/remote/repo',
          title: `Remote ${id}`,
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
        } satisfies Partial<SessionSummary>
      }
      if (call.kind === 'inspect_session') {
        await new Promise<void>((resolve) => {
          releaseInspect = resolve
        })
        return {
          summary: {
            id: call.sessionId,
            agentId: 'codex',
            projectPath: '/remote/repo',
            title: 'Remote',
            status: 'ready',
            createdAt: 1,
            updatedAt: 2,
            lastTurn: { reason: 'end_turn', endedAt: 2 },
          },
          lastReply: 'Remote reply',
        }
      }
      if (call.kind === 'stop_session') {
        return { stoppedSessions: [] }
      }
      return null
    }

    const d1 = makeDispatcher(bridge)
    await d1.load()

    // report: false does NOT call onWorkDelegated and does NOT count as reportingOnly open work.
    await d1.startRemoteFromTool({
      originSessionId: 'origin-1',
      targetHost: remoteHost,
      targetProjectPath: '/remote/repo',
      targetProjectName: 'repo',
      agentId: 'codex',
      agentName: 'Codex',
      prompt: 'Quiet remote',
      report: false,
    })
    expect(delegatedIds).toEqual([])
    expect(d1.hasOpenDispatchFrom('origin-1')).toBe(true)
    expect(d1.hasOpenDispatchFrom('origin-1', { reportingOnly: true })).toBe(false)

    // report: true calls onWorkDelegated and counts as reportingOnly open work.
    const started = await d1.startRemoteFromTool({
      originSessionId: 'origin-1',
      targetHost: remoteHost,
      targetProjectPath: '/remote/repo',
      targetProjectName: 'repo',
      agentId: 'codex',
      agentName: 'Codex',
      prompt: 'Tracked remote',
      report: true,
    })
    expect(delegatedIds).toEqual(['origin-1'])
    expect(d1.hasOpenDispatchFrom('origin-1', { reportingOnly: true })).toBe(true)
    await d1.flush()

    // Across a restart, a new SessionDispatcher loads dispatches.json and returns the exact same answer.
    const d2 = makeDispatcher(bridge)
    await d2.load()
    expect(d2.hasOpenDispatchFrom('origin-1', { reportingOnly: true })).toBe(true)

    // While notifySettledDispatch is awaiting inspectRemoteSession, reportingOnly stays true (no race).
    const settling = d2.onHostBridgeEvent({
      kind: 'session_update',
      hostId: 'peer-host',
      summary: {
        id: started.summary.id,
        agentId: 'codex',
        projectPath: '/remote/repo',
        title: 'Remote',
        status: 'ready',
        createdAt: 1,
        updatedAt: 2,
        lastTurn: { reason: 'end_turn', endedAt: 2 },
      } as SessionSummary,
    })
    await expect.poll(() => releaseInspect !== null).toBe(true)
    expect(d2.hasOpenDispatchFrom('origin-1', { reportingOnly: true })).toBe(true)
    releaseInspect!()
    await settling
    expect(deliveredReports).toEqual([started.summary.id])
    expect(d2.hasOpenDispatchFrom('origin-1', { reportingOnly: true })).toBe(false)
    await d2.flush()
  })

  it('evaluates Bot work, report: false, pending reports, delivery cards, stops, and handoffs accurately', () => {
    const mainId = 'bot-main-1'
    const siblingId = 'bot-sib-1'
    const bot = makeBot('bot-1', mainId, {
      chats: [
        {
          id: 'main',
          kind: 'main',
          title: 'Main',
          sessionId: mainId,
          archived: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'sib',
          kind: 'user',
          title: 'Sibling',
          sessionId: siblingId,
          archived: false,
          createdAt: 2,
          updatedAt: 2,
        },
      ],
    })
    const requests = new Map<string, BotRequest>()
    const handoffs = new Map<string, BotHandoffRecord>()
    const settlingHandoffs = new Map<string, BotHandoffRecord>()
    const pendingReports = new Map<string, BotRequest[]>()
    const flushingReportIds = new Set<string>()
    const readingWorkReply = new Set<string>()
    const unattendedRounds = new Map<string, number>()
    let remoteOutbound = false

    const host: BotOpenWorkHost = {
      bots: new Map([[bot.id, bot]]),
      requests,
      handoffs,
      settlingHandoffs,
      remoteHandoffs: { hasOpenOutboundForSession: (sid) => remoteOutbound && sid === mainId },
      pendingReports,
      flushingReports: new Map(),
      flushingReportIds,
      reportTimers: new Map(),
      readingWorkReply,
      unattendedRounds,
      botIdOfChat: (sid) => (sid === mainId || sid === siblingId ? bot.id : null),
      chatSessionOfRequest: (_b, req) => req.source.sessionId ?? mainId,
      canFlushReport: (req) =>
        req.archivedAt === null && !req.supersededBy && req.status !== 'cancelled',
      routineReportPolicyOf: (req) => req.source.reportPolicy ?? 'always',
    }

    // 1. Running reporting job on main chat suppresses main chat, NOT sibling chat.
    const r1 = makeBotRequest('r1', bot.id, mainId, { status: 'running' })
    requests.set(r1.id, r1)
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(true)
    expect(hasOpenBotWorkFrom(host, siblingId, { reportingOnly: true })).toBe(false)

    // 2. report: false (`reportPolicy: 'on_error'`) never counts as open work.
    r1.source = { ...r1.source, reportPolicy: 'on_error' }
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(false)
    r1.source = { kind: 'main', sessionId: mainId, hostId: null }

    // 3. Stopped (`cancelled` / `paused`), archived, or `waiting_host` do not hold notifications back.
    for (const status of ['cancelled', 'paused', 'waiting_host', 'approval_timeout'] as const) {
      r1.status = status
      expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(false)
    }

    // 4. Delivered job with pending worktree delivery card: keeps `hasOpenWorkFrom` true (in-use)
    //    but `reportingOnly: true` is FALSE so the Bot's final summary still chimes.
    r1.status = 'delivered'
    r1.delivery = {
      branch: 'bot/fix',
      baseBranch: 'dev',
      held: true,
      steps: [{ kind: 'merge', label: 'Merge', state: 'pending' }],
      summary: 'Fixed bug',
      recordedAt: 10,
    } as unknown as BotRequest['delivery']
    expect(hasOpenBotWorkFrom(host, mainId)).toBe(true)
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(false)

    // 5. Delivered job waiting in pendingReports, flushingReportIds, or readingWorkReply counts as open.
    pendingReports.set(bot.id, [r1])
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(true)
    pendingReports.clear()
    flushingReportIds.add(r1.id)
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(true)
    flushingReportIds.delete(r1.id)
    readingWorkReply.add(r1.id)
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(true)
    readingWorkReply.delete(r1.id)

    // 6. Paused Bot or Bot at maxUnattendedRounds does not hold its chat quiet forever.
    r1.status = 'running'
    bot.paused = true
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(false)
    bot.paused = false
    unattendedRounds.set(bot.id, 10)
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(false)
    unattendedRounds.clear()
    r1.status = 'delivered'

    // 7. Outgoing local/settling/remote handoffs count as open until settled.
    const ho = { id: 'ho-1', sourceSessionId: mainId } as BotHandoffRecord
    handoffs.set(ho.id, ho)
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(true)
    handoffs.clear()
    settlingHandoffs.set(ho.id, ho)
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(true)
    settlingHandoffs.clear()
    remoteOutbound = true
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(true)
    remoteOutbound = false
    expect(hasOpenBotWorkFrom(host, mainId, { reportingOnly: true })).toBe(false)
  })

  it('keeps Bot chat completion reports owed across queue revival until the report turn opens', async () => {
    let botWorkOpen = true
    const h = await createHarness({
      hasOpenReportingBotWorkFrom: () => botWorkOpen,
    })
    const botChat = await h.sessions.createBotMainSession({
      bot: makeBot('bot-1', 'pending-main'),
      workspaceDir: repo,
      workspaceScoped: false,
      title: 'Bot Main',
    })

    // Turn 1 hands out 2 Bot jobs -> quiet.
    void h.sessions.queue(botChat.sessionId, [{ type: 'text', text: 'Run two Bot jobs' }])
    await h.waitRunning(botChat.sessionId)
    h.sessions.noteTurnDelegatedWork(botChat.sessionId)
    await h.finishTurn(botChat.sessionId, 'Started both jobs.')
    expect(h.turnEndedFor(botChat.sessionId)).toHaveLength(0)

    // Report 1 wakes Bot chat via `sessions.queue(..., { kettu: true, from: { ended } })` while job 2 runs.
    await h.sessions.queue(
      botChat.sessionId,
      [{ type: 'text', text: 'Job 1 done' }],
      undefined,
      undefined,
      undefined,
      {
        kettu: true,
        from: {
          sessionId: 'work-1',
          title: 'Job 1',
          ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: 100 },
        },
      },
    )
    await h.waitRunning(botChat.sessionId)
    await h.finishTurn(botChat.sessionId, 'Job 1 received, still waiting on Job 2.')
    expect(h.turnEndedFor(botChat.sessionId)).toHaveLength(0)

    // Report 2 arrives as the last job -> botWorkOpen flips false before Turn 3 ends -> notifies once!
    botWorkOpen = false
    await h.sessions.queue(
      botChat.sessionId,
      [{ type: 'text', text: 'Job 2 done' }],
      undefined,
      undefined,
      undefined,
      {
        kettu: true,
        from: {
          sessionId: 'work-2',
          title: 'Job 2',
          ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: 200 },
        },
      },
    )
    await h.waitRunning(botChat.sessionId)
    await h.finishTurn(botChat.sessionId, 'Both Bot jobs complete.')
    expect(h.turnEndedFor(botChat.sessionId)).toHaveLength(1)
  })

  it('wires real BotManager dispatch, debounce reports, and report: false into SessionManager end-to-end', async () => {
    const repo2 = path.join(dir, 'repo-2')
    await mkdir(repo2, { recursive: true })
    let botsRef: BotManager | null = null
    const h = await createHarness({
      hasOpenReportingBotWorkFrom: (sid) =>
        botsRef?.hasOpenWorkFrom(sid, { reportingOnly: true }) ?? false,
    })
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
      defaultAgent: 'codex',
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const bots = new BotManager({
      userDataPath: dir,
      platform: 'darwin',
      homeDir: dir,
      hostName: () => 'Test Mac',
      settings: () => hostSettings,
      projects: () => [
        { path: repo, name: 'repo', missing: false, lastOpenedAt: 1 },
        { path: repo2, name: 'repo-2', missing: false, lastOpenedAt: 1 },
      ],
      agents: () => [
        {
          id: 'codex',
          name: 'Codex',
          harnessId: 'codex',
          harnessName: 'Codex',
          state: 'ready',
          kettuServer: { runs: true },
          capabilities: { resumeSession: true, closeSession: true, mcpHttp: true },
          limits: [],
        } as never,
      ],
      sessions: {
        createMainSession: (params) => h.sessions.createBotMainSession(params),
        createWorkSession: async ({ bot, agentId, projectPath, prompt, title, from }) => {
          const created = await h.sessions.create({
            agentId,
            projectPath,
            title,
            prompt: messageContent(prompt),
            bot,
            from,
          })
          return { sessionId: created.id, branch: null }
        },
        archiveSession: (sessionId) => h.sessions.archive(sessionId),
        deleteSession: (sessionId) => h.sessions.delete(sessionId),
        countBotWorkSessions: () => 0,
        noteWorkDelegated: (sessionId) => h.sessions.noteTurnDelegatedWork(sessionId),
        sendMessage: async (sessionId, content, options) => {
          const { portId, device, ...rest } = options ?? {}
          await h.sessions.queue(
            sessionId,
            content,
            portId,
            device,
            undefined,
            Object.keys(rest).length > 0 ? rest : undefined,
          )
        },
        readLatestReply: (sessionId) => h.sessions.lastReply(sessionId),
        sessionTitle: (sessionId) =>
          h.sessions.has(sessionId) ? h.sessions.summary(sessionId).title : null,
        isSessionRunning: (sessionId) =>
          h.sessions.has(sessionId) && h.sessions.summary(sessionId).status === 'running',
        upsertReceiptJob: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
        addBotWorkRequestEntry: async () => 'card-1',
        settleBotWorkRequestEntry: () => true,
        respondWorkPermission: async () => ({ optionId: 'allow', kind: 'allow_once' }),
        shownChanged: () => {},
        botRefOf: (sessionId) => h.sessions.botRefOf(sessionId),
      },
      emit: () => {},
      log: () => {},
      sshAccessChanged: () => {},
      reportDebounceMs: 5,
    })
    botsRef = bots
    stops.push(async () => {
      await bots.dispose()
    })
    await bots.load()

    const bot = await bots.create({
      name: 'Ops',
      handle: 'ops',
      description: 'Test bot',
      agentId: 'codex',
      grants: [
        { kind: 'project', hostId: null, path: repo, name: 'repo', level: 'commands' },
        { kind: 'project', hostId: null, path: repo2, name: 'repo-2', level: 'commands' },
      ],
    })
    const mainSessionId = await bots.ensureMainSession(bot.id)

    const notifyBotOfSummary = async (sessionId: string) => {
      const summary = h.sessions.summary(sessionId)
      await bots.onLocalSessionUpdate({
        sessionId,
        ...workStateOf(summary),
        branch: summary.branch,
        archivedAt: summary.archivedAt,
        origin: summary.origin,
      })
    }

    // Turn 1: Bot main chat dispatches two concurrent work jobs -> Turn 1 stays quiet!
    void h.sessions.queue(mainSessionId, [{ type: 'text', text: 'Run two project jobs' }])
    await h.waitRunning(mainSessionId)
    const req1 = await bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Job 1',
      prompt: 'Do job 1',
      worktree: false,
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    const req2 = await bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo2,
      title: 'Job 2',
      prompt: 'Do job 2',
      worktree: false,
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await Promise.all([h.waitRunning(req1.sessionId!), h.waitRunning(req2.sessionId!)])
    await h.finishTurn(mainSessionId, 'Dispatched Job 1 and Job 2.')
    expect(h.turnEndedFor(mainSessionId)).toHaveLength(0)

    // Job 1 finishes -> BotManager debounces and wakes Turn 2 while Job 2 still runs -> Turn 2 stays quiet!
    await h.finishTurn(req1.sessionId!, 'Job 1 result')
    await notifyBotOfSummary(req1.sessionId!)
    await h.waitRunning(mainSessionId)
    await h.finishTurn(mainSessionId, 'Received Job 1, waiting for Job 2.')
    expect(h.turnEndedFor(mainSessionId)).toHaveLength(0)

    // User asks a question while Job 2 is still running -> notifies right away!
    void h.sessions.queue(mainSessionId, [{ type: 'text', text: 'Status check?' }])
    await h.waitRunning(mainSessionId)
    await h.finishTurn(mainSessionId, 'Job 1 is done, Job 2 is still running.')
    expect(h.turnEndedFor(mainSessionId)).toHaveLength(1)

    // Job 2 finishes -> BotManager wakes Turn 4 (last report) -> notifies once more!
    await h.finishTurn(req2.sessionId!, 'Job 2 result')
    await notifyBotOfSummary(req2.sessionId!)
    await h.waitRunning(mainSessionId)
    await h.finishTurn(mainSessionId, 'Both jobs finished.')
    expect(h.turnEndedFor(mainSessionId)).toHaveLength(2)

    // report: false Bot job never marks turn as delegating and never suppresses Turn 5.
    void h.sessions.queue(mainSessionId, [{ type: 'text', text: 'Run silent job' }])
    await h.waitRunning(mainSessionId)
    const reqQuiet = await bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Quiet job',
      prompt: 'Do quiet job',
      worktree: false,
      report: false,
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    await h.waitRunning(reqQuiet.sessionId!)
    await h.finishTurn(mainSessionId, 'Started quiet job.')
    expect(h.turnEndedFor(mainSessionId)).toHaveLength(3)
  })

  it('delegatedWorkCallerOf accepts local reporting callers and rejects report: false, events, reports, cross-host, and self', () => {
    expect(delegatedWorkCallerOf({ sessionId: 'caller-1', title: 'Caller' }, 'target-1')).toBe(
      'caller-1',
    )
    expect(
      delegatedWorkCallerOf({ sessionId: 'caller-1', title: 'Caller', report: false }, 'target-1'),
    ).toBeNull()
    expect(
      delegatedWorkCallerOf(
        {
          sessionId: 'caller-1',
          title: 'Caller',
          ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: 1 },
        },
        'target-1',
      ),
    ).toBeNull()
    expect(
      delegatedWorkCallerOf(
        { sessionId: 'caller-1', title: 'Caller', hostId: 'peer-1' },
        'target-1',
      ),
    ).toBeNull()
    expect(
      delegatedWorkCallerOf(
        { sessionId: 'caller-1', title: 'Caller', event: { kind: 'resumed', reason: 'restart' } },
        'target-1',
      ),
    ).toBeNull()
    expect(delegatedWorkCallerOf({ sessionId: 'target-1', title: 'Self' }, 'target-1')).toBeNull()
    expect(
      delegatedWorkCallerOf({ sessionId: 'external:mcp', title: 'Ext' }, 'target-1'),
    ).toBeNull()
  })
})

// Regression tests for cross-host Bot handoff lifecycle, target-host restart reconciliation,
// and parent-request cancel/retry attempt isolation (#13215, #13178, #13179).

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, HostEvent } from '@shared/agent-host'
import {
  DEFAULT_BOT_LIMITS,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotWorkSessionState,
} from '@shared/bots'
import type { RemoteHostBots } from '@shared/bot-remote-handoff'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { FromSession } from '@shared/thread'
import { matchesRequestAttempt, resolveParentWorkRequest } from './handoff-delivery'
import { BotManager } from './manager'
import type { BotSessionBridge } from './manager-deps'

function fakeAgent(id: 'codex' | 'claude-code', name: string): AgentStatus {
  return {
    id,
    name,
    state: 'ready',
    disabled: false,
    uninstalled: false,
    kettuServer: { runs: true },
    capabilities: { mcpHttp: true },
  } as unknown as AgentStatus
}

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
    defaultAgent: 'claude-code',
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

interface TrackedHandoffEntry {
  sessionId: string
  entryId: string
  botId: string
  status: 'sent' | 'completed' | 'failed'
  summary: string | null
  endedAt?: number
}

function createFakeBridge(prefix: string) {
  let seq = 1
  const mainSessions = new Map<string, { botId: string; nonEmpty: boolean }>()
  const workStates = new Map<string, BotWorkSessionState>()
  const runningSessions = new Set<string>()
  const repliesBySession = new Map<string, string | null>()
  const botRefs = new Map<string, { botId: string; role: 'work'; requestId: string }>()
  const reports: Array<{ sessionId: string; text: string; from: FromSession }> = []
  const shownReports: Array<{ sessionId: string; text: string; from: FromSession }> = []
  const handoffEntries: TrackedHandoffEntry[] = []
  const createdWork: Array<{ sessionId: string; title: string; prompt: string }> = []
  const stopped: string[] = []

  const bridge: BotSessionBridge = {
    createMainSession: vi.fn(async ({ bot }) => {
      const sessionId = `${prefix}-main-${seq++}`
      mainSessions.set(sessionId, { botId: bot.id, nonEmpty: false })
      return { sessionId }
    }),
    createWorkSession: vi.fn(async (params) => {
      const sessionId = `${prefix}-work-${seq++}`
      runningSessions.add(sessionId)
      workStates.set(sessionId, {
        status: 'running',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: null,
        workPending: false,
      })
      botRefs.set(sessionId, {
        botId: params.bot.botId,
        role: 'work',
        requestId: params.bot.requestId ?? '',
      })
      createdWork.push({ sessionId, title: params.title, prompt: params.prompt })
      return { sessionId, branch: null }
    }),
    sendMessage: vi.fn(async (sessionId) => {
      const main = mainSessions.get(sessionId)
      if (main) main.nonEmpty = true
    }),
    sendFromTool: vi.fn(async () => ({ delivered: 'sent' as const })),
    deliverReport: vi.fn(async (sessionId, text, from) => {
      reports.push({ sessionId, text, from })
      return true
    }),
    showReport: vi.fn(async (sessionId, text, from) => {
      shownReports.push({ sessionId, text, from })
    }),
    readLatestReply: vi.fn(async (sessionId) =>
      repliesBySession.has(sessionId) ? repliesBySession.get(sessionId)! : null,
    ),
    archiveSession: vi.fn(async (sessionId) => {
      runningSessions.delete(sessionId)
    }),
    deleteSession: vi.fn(async () => {}),
    stopSession: vi.fn(async (sessionId) => {
      stopped.push(sessionId)
      runningSessions.delete(sessionId)
    }),
    refreshRelease: vi.fn(() => {}),
    isSessionRunning: vi.fn((sessionId) => runningSessions.has(sessionId)),
    isSessionWaiting: vi.fn(() => false),
    workState: vi.fn((sessionId) => workStates.get(sessionId) ?? null),
    botRefOf: vi.fn((sessionId) => {
      const ref = botRefs.get(sessionId)
      if (!ref) return null
      return {
        ...ref,
        homeHostId: null,
        botName: 'Bot',
        botHandle: 'bot',
        sourceKind: 'handoff' as const,
      }
    }),
    hasActiveMainSession: vi.fn((sessionId, botId) => mainSessions.get(sessionId)?.botId === botId),
    isBotMainNonEmpty: vi.fn((sessionId) => mainSessions.get(sessionId)?.nonEmpty ?? false),
    countBotWorkSessions: vi.fn(() => 0),
    countBotMainSessions: vi.fn(() => 1),
    countWorkingSessions: vi.fn(() => runningSessions.size),
    starterRank: vi.fn(() => 4 as const),
    sessionTitle: vi.fn(() => `${prefix} Session`),
    upsertReceiptJob: vi.fn(() => {}),
    upsertRequestCard: vi.fn(async () => {}),
    addHandoffEntry: vi.fn((sessionId, entry) => {
      const entryId = `${prefix}-ho-entry-${seq++}`
      handoffEntries.push({
        sessionId,
        entryId,
        botId: entry.botId,
        status: 'sent',
        summary: null,
      })
      return entryId
    }),
    updateHandoffEntry: vi.fn((sessionId, entryId, changes) => {
      const target = handoffEntries.find(
        (item) => item.sessionId === sessionId && item.entryId === entryId,
      )
      if (!target) return
      target.status = changes.status
      target.summary = changes.summary
      if (changes.endedAt !== undefined) target.endedAt = changes.endedAt
    }),
    deleteBotSessions: vi.fn(async () => []),
  }

  return {
    bridge,
    mainSessions,
    workStates,
    runningSessions,
    repliesBySession,
    reports,
    shownReports,
    handoffEntries,
    createdWork,
    stopped,
  }
}

describe('Cross-host Bot handoff lifecycle, restart reconciliation, and cancel/retry isolation (#13215, #13178, #13179)', () => {
  let tmpA: string
  let tmpB: string
  let clock: number
  let fakeA: ReturnType<typeof createFakeBridge>
  let fakeB: ReturnType<typeof createFakeBridge>
  let eventsB: HostEvent[]
  let currentMgrB: BotManager
  const managers: BotManager[] = []

  function makeManagerB(): BotManager {
    const mgr = new BotManager({
      userDataPath: tmpB,
      platform: 'darwin',
      hostId: () => 'host-b',
      hostName: () => 'Host B',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: fakeB.bridge,
      emit: (event) => eventsB.push(event),
      log: () => {},
      now: () => clock,
      reportDebounceMs: 10,
    })
    managers.push(mgr)
    return mgr
  }

  function makeManagerA(getTargetB: () => BotManager): BotManager {
    const remote = async (call: BotRemoteCall): Promise<BotRemoteAnswer> => {
      const targetB = getTargetB()
      if (call.kind === 'list_remote_bots') {
        const list = await targetB.list()
        return {
          ok: true,
          data: [
            {
              hostId: 'host-b',
              hostName: 'Host B',
              platform: 'darwin',
              online: true,
              bots: list.bots,
            } satisfies RemoteHostBots,
          ],
        }
      }
      if (call.kind === 'agent_handoff' && call.hostId === 'host-b') {
        return { ok: true, data: await targetB.acceptRemoteAgentHandoff(call.payload) }
      }
      if (call.kind === 'read_remote_handoff' && call.hostId === 'host-b') {
        return { ok: true, data: await targetB.readRemoteAgentHandoffResult(call.handoffId) }
      }
      if (call.kind === 'agent_handoff_follow_up' && call.hostId === 'host-b') {
        return { ok: true, data: await targetB.followUpRemoteAgentHandoff(call.payload) }
      }
      return { ok: true, data: [] }
    }

    const mgr = new BotManager({
      userDataPath: tmpA,
      platform: 'darwin',
      hostId: () => 'host-a',
      hostName: () => 'Host A',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 0 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: fakeA.bridge,
      remote,
      emit: () => {},
      log: () => {},
      now: () => clock,
      reportDebounceMs: 10,
    })
    managers.push(mgr)
    return mgr
  }

  async function loadAndRecover(manager: BotManager): Promise<void> {
    const recovery = vi.spyOn(
      manager as unknown as { runStartupRecovery(): Promise<void> },
      'runStartupRecovery',
    )
    await manager.load()
    expect(recovery).toHaveBeenCalledTimes(1)
    await recovery.mock.results[0]!.value
  }

  async function finishWorkTurn(
    manager: BotManager,
    fake: ReturnType<typeof createFakeBridge>,
    sessionId: string,
    reply: string,
  ): Promise<number> {
    clock += 1_000
    const endedAt = clock
    fake.runningSessions.delete(sessionId)
    fake.repliesBySession.set(sessionId, reply)
    const state: BotWorkSessionState = {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: endedAt,
      lastTurnReason: 'end_turn',
      workPending: false,
    }
    fake.workStates.set(sessionId, state)
    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: endedAt,
      lastTurnReason: 'end_turn',
      workPending: false,
    })
    return endedAt
  }

  async function failWorkTurn(
    manager: BotManager,
    fake: ReturnType<typeof createFakeBridge>,
    sessionId: string,
    error: string,
  ): Promise<number> {
    clock += 1_000
    const endedAt = clock
    fake.runningSessions.delete(sessionId)
    const state: BotWorkSessionState = {
      status: 'failed',
      permissionCount: 0,
      error,
      lastTurnEndedAt: endedAt,
      lastTurnReason: 'failed',
      workPending: false,
    }
    fake.workStates.set(sessionId, state)
    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'failed',
      permissionCount: 0,
      error,
      lastTurnEndedAt: endedAt,
      lastTurnReason: 'failed',
      workPending: false,
    })
    return endedAt
  }

  async function forwardLatestSettledEvent(mgrA: BotManager): Promise<void> {
    const settled = [...eventsB]
      .reverse()
      .find(
        (event): event is Extract<HostEvent, { type: 'bot.handoffSettled' }> =>
          event.type === 'bot.handoffSettled',
      )
    expect(settled).toBeDefined()
    await mgrA.onRemoteEvent({
      kind: 'handoff_settled',
      hostId: 'host-b',
      handoffId: settled!.handoffId,
      botId: settled!.botId,
      botName: settled!.botName,
      botHandle: settled!.botHandle,
      status: settled!.status,
      summary: settled!.summary,
      endedAt: settled!.endedAt,
      ...(settled!.files ? { files: settled!.files } : {}),
    })
  }

  beforeEach(async () => {
    tmpA = await mkdtemp(path.join(os.tmpdir(), 'kettu-cross-lifecycle-a-'))
    tmpB = await mkdtemp(path.join(os.tmpdir(), 'kettu-cross-lifecycle-b-'))
    clock = Date.UTC(2026, 11, 29, 2, 0, 0)
    fakeA = createFakeBridge('a')
    fakeB = createFakeBridge('b')
    eventsB = []
  })

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      await manager.dispose()
    }
    await Promise.all([
      rm(tmpA, { recursive: true, force: true }),
      rm(tmpB, { recursive: true, force: true }),
    ])
  })

  describe('#13215: Bot main-session cross-host child handoff transitions to awaiting_summary and queues summary', () => {
    it('transitions waiting_requests parent handoff to awaiting_summary, queues summary turn, and settles root handoff', async () => {
      currentMgrB = makeManagerB()
      const mgrA = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botA = await mgrA.create({
        name: 'Coordinator A',
        handle: 'coord-a',
        agentId: 'claude-code',
        chatLevel: 'full',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'full' }],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })

      // 1. User hands off to Bot A's main chat (H1).
      const h1 = await mgrA.handoff({
        byUser: true,
        botId: botA.id,
        sessionId: 'user-root-13215',
        text: 'Collect remote diagnostics from Host B',
        title: 'Remote diagnostics',
      })
      const mainA = h1.botSessionId!

      // 2. During Bot A's initial main turn, Bot A hands off cross-host to Worker B on Host B.
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!
      await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: mainA,
        text: 'Inspect Host B health metrics',
        title: 'Host B health',
      })

      // 3. Bot A finishes its initial main turn -> H1 moves to waiting_requests without prematurely settling.
      fakeA.repliesBySession.set(mainA, 'Handed off diagnostics to Worker B on Host B.')
      await mgrA.onLocalSessionUpdate({
        sessionId: mainA,
        status: 'ready',
        permissionCount: 0,
      })
      expect(fakeA.handoffEntries.find((e) => e.entryId === h1.entryId)).toMatchObject({
        status: 'sent',
        summary: null,
      })
      expect(fakeA.reports.filter((r) => r.sessionId === 'user-root-13215')).toHaveLength(0)

      // 4. Worker B finishes on Host B -> settled event arrives on Host A.
      const workSessionB = fakeB.createdWork[0]!.sessionId
      await finishWorkTurn(currentMgrB, fakeB, workSessionB, 'Host B CPU 18%, memory 42%, healthy.')
      await forwardLatestSettledEvent(mgrA)

      // Verify H1 transitioned to awaiting_summary on disk, mainA received the report, and root waits for summary.
      const ledgerAfterChild = JSON.parse(
        await readFile(path.join(tmpA, 'state', 'bots-handoffs.json'), 'utf8'),
      ) as { handoffs: Array<{ id: string; phase: string; childHandoffs?: unknown[] }> }
      expect(ledgerAfterChild.handoffs).toHaveLength(1)
      expect(ledgerAfterChild.handoffs[0]!.phase).toBe('awaiting_summary')
      expect(ledgerAfterChild.handoffs[0]!.childHandoffs).toHaveLength(1)
      expect(fakeA.reports.filter((r) => r.sessionId === mainA)).toHaveLength(1)
      expect(fakeA.reports.filter((r) => r.sessionId === 'user-root-13215')).toHaveLength(0)

      // 5. Bot A completes its woken summary turn -> H1 completes and delivers final summary to user.
      fakeA.repliesBySession.set(
        mainA,
        'Diagnostics complete: Host B is healthy (CPU 18%, memory 42%).',
      )
      await mgrA.onLocalSessionUpdate({
        sessionId: mainA,
        status: 'ready',
        permissionCount: 0,
      })
      expect(fakeA.handoffEntries.find((e) => e.entryId === h1.entryId)).toMatchObject({
        status: 'completed',
        summary: 'Diagnostics complete: Host B is healthy (CPU 18%, memory 42%).',
      })
      const rootReports = fakeA.reports.filter((r) => r.sessionId === 'user-root-13215')
      expect(rootReports).toHaveLength(1)
      expect(rootReports[0]!.from.handoff).toMatchObject({
        botId: botA.id,
        status: 'completed',
        result: 'Diagnostics complete: Host B is healthy (CPU 18%, memory 42%).',
      })
    })

    it('waits for parallel cross-host children, propagates child failure, and settles cleanly if main report delivery is dropped', async () => {
      currentMgrB = makeManagerB()
      const mgrA = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botA = await mgrA.create({
        name: 'Coordinator A',
        handle: 'coord-a',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      // Case A: two parallel cross-host children -> awaiting_summary only after the second settles.
      const hParallel = await mgrA.handoff({
        byUser: true,
        botId: botA.id,
        sessionId: 'user-parallel-13215',
        text: 'Run two remote checks',
        title: 'Two checks',
      })
      const mainA = hParallel.botSessionId!
      await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: mainA,
        text: 'Check 1',
      })
      await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: mainA,
        text: 'Check 2',
      })
      fakeA.repliesBySession.set(mainA, 'Dispatched both checks.')
      await mgrA.onLocalSessionUpdate({ sessionId: mainA, status: 'ready', permissionCount: 0 })

      // First child completes -> parent stays waiting_requests; main turn processes it as 'other'.
      await finishWorkTurn(currentMgrB, fakeB, fakeB.createdWork[0]!.sessionId, 'Check 1 ok')
      await forwardLatestSettledEvent(mgrA)
      fakeA.repliesBySession.set(mainA, 'Got check 1; waiting on check 2.')
      await mgrA.onLocalSessionUpdate({ sessionId: mainA, status: 'ready', permissionCount: 0 })
      expect(fakeA.reports.filter((r) => r.sessionId === 'user-parallel-13215')).toHaveLength(0)

      // Second child completes -> transitions to awaiting_summary -> main summarizes -> root completes.
      await finishWorkTurn(currentMgrB, fakeB, fakeB.createdWork[1]!.sessionId, 'Check 2 ok')
      await forwardLatestSettledEvent(mgrA)
      fakeA.repliesBySession.set(mainA, 'Both remote checks passed.')
      await mgrA.onLocalSessionUpdate({ sessionId: mainA, status: 'ready', permissionCount: 0 })
      expect(
        fakeA.reports.find((r) => r.sessionId === 'user-parallel-13215')?.from.handoff,
      ).toMatchObject({
        status: 'completed',
        result: 'Both remote checks passed.',
      })

      // Case B: deliverReport to mainA returns false -> rolls back awaiting_summary and settles from child outcome.
      const hDropped = await mgrA.handoff({
        byUser: true,
        botId: botA.id,
        sessionId: 'user-dropped-13215',
        text: 'Fetch remote version',
        title: 'Remote version',
      })
      await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: mainA,
        text: 'Read version on Host B',
      })
      fakeA.repliesBySession.set(mainA, 'Delegated version check.')
      await mgrA.onLocalSessionUpdate({ sessionId: mainA, status: 'ready', permissionCount: 0 })

      vi.mocked(fakeA.bridge.deliverReport!).mockImplementationOnce(async () => false)
      await finishWorkTurn(currentMgrB, fakeB, fakeB.createdWork[2]!.sessionId, 'v2.4.1')
      await forwardLatestSettledEvent(mgrA)

      expect(fakeA.shownReports.filter((r) => r.sessionId === mainA)).toHaveLength(1)
      expect(fakeA.handoffEntries.find((e) => e.entryId === hDropped.entryId)).toMatchObject({
        status: 'completed',
        summary: 'v2.4.1',
      })
      expect(
        fakeA.reports.find((r) => r.sessionId === 'user-dropped-13215')?.from.handoff,
      ).toMatchObject({
        status: 'completed',
        result: 'v2.4.1',
      })

      // Case C: failed cross-host child handoff -> awaiting_summary -> main summarizes -> root fails.
      const hFail = await mgrA.handoff({
        byUser: true,
        botId: botA.id,
        sessionId: 'user-fail-13215',
        text: 'Deploy on Host B',
        title: 'Deploy Host B',
      })
      await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: mainA,
        text: 'Run deploy script on Host B',
      })
      fakeA.repliesBySession.set(mainA, 'Handed deploy to Worker B.')
      await mgrA.onLocalSessionUpdate({ sessionId: mainA, status: 'ready', permissionCount: 0 })

      await failWorkTurn(
        currentMgrB,
        fakeB,
        fakeB.createdWork[3]!.sessionId,
        'Deploy script exited 1',
      )
      await forwardLatestSettledEvent(mgrA)

      fakeA.repliesBySession.set(mainA, 'Deploy failed on Host B: script exited 1.')
      await mgrA.onLocalSessionUpdate({ sessionId: mainA, status: 'ready', permissionCount: 0 })

      expect(fakeA.handoffEntries.find((e) => e.entryId === hFail.entryId)).toMatchObject({
        status: 'failed',
        summary: 'Deploy failed on Host B: script exited 1.',
      })
      expect(
        fakeA.reports.find((r) => r.sessionId === 'user-fail-13215')?.from.handoff,
      ).toMatchObject({
        status: 'failed',
        result: 'Deploy failed on Host B: script exited 1.',
      })
    })
  })

  describe('#13178: Cross-host reconnect reconciliation preserves completed results after target host restarts', () => {
    it('recovers completed summary and files after Host B restarts and keeps follow-up conflict error', async () => {
      currentMgrB = makeManagerB()
      const mgrA = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      const started = await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: 'user-restart-13178',
        text: 'Generate build artifact summary',
        title: 'Build summary',
      })
      expect(started.botSessionId).toBeTruthy()
      const workSessionB = fakeB.createdWork[0]!.sessionId

      // Save an output file into the receiving handoff's files directory before completion.
      const diskB = JSON.parse(
        await readFile(path.join(tmpB, 'state', 'bots-handoffs.json'), 'utf8'),
      ) as { handoffs: Array<{ id: string }> }
      const handoffId = diskB.handoffs[0]!.id
      const filesDir = path.join(tmpB, 'bots', botB.id, 'workspace', 'notes', 'handoffs', handoffId)
      const expectedFilePath = `notes/handoffs/${handoffId}/report.txt`
      await mkdir(filesDir, { recursive: true })
      await writeFile(path.join(filesDir, 'report.txt'), 'release-ok\n', 'utf8')

      // Host B finishes while Host A is offline (do NOT forward bot.handoffSettled).
      await finishWorkTurn(
        currentMgrB,
        fakeB,
        workSessionB,
        'Build succeeded cleanly with zero warnings.',
      )

      // Host B restarts completely with a fresh BotManager reading the same userDataPath.
      await currentMgrB.dispose()
      currentMgrB = makeManagerB()
      await loadAndRecover(currentMgrB)

      // Direct inbound read after Host B restart returns the persisted completed result & files.
      const polled = await currentMgrB.readRemoteAgentHandoffResult(handoffId)
      expect(polled).toMatchObject({
        found: true,
        status: 'completed',
        summary: 'Build succeeded cleanly with zero warnings.',
        files: [{ name: 'report.txt', path: expectedFilePath, bytes: 11 }],
      })

      // Follow-up after Host B restart must still report conflict, not not_found.
      await expect(
        currentMgrB.followUpRemoteAgentHandoff({
          handoffId,
          sourceSessionId: 'user-restart-13178',
          text: 'One more check',
        }),
      ).rejects.toMatchObject({
        code: 'conflict',
        message: expect.stringMatching(/already sent this job's answer back/i),
      })

      // Host A reconnects -> host_online reconciles outbound and delivers completed summary + files.
      await mgrA.onRemoteEvent({ kind: 'host_online', hostId: 'host-b', hostName: 'Host B' })

      expect(fakeA.handoffEntries.find((e) => e.entryId === started.entryId)).toMatchObject({
        status: 'completed',
        summary: 'Build succeeded cleanly with zero warnings.',
      })
      const reports = fakeA.reports.filter((r) => r.sessionId === 'user-restart-13178')
      expect(reports).toHaveLength(1)
      expect(reports[0]!.text).toContain('Build succeeded cleanly with zero warnings.')
      expect(reports[0]!.text).toContain('report.txt')
      expect(reports[0]!.from.handoff).toMatchObject({
        status: 'completed',
        result: 'Build succeeded cleanly with zero warnings.',
        files: [{ name: 'report.txt', path: expectedFilePath, bytes: 11 }],
      })
    })

    it('falls back to persisted handoffHistory when settledInbound is absent, and reconciles main-chat parents across Host B restart', async () => {
      currentMgrB = makeManagerB()
      const mgrA = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botA = await mgrA.create({
        name: 'Coordinator A',
        handle: 'coord-a',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      // Combined #13178 + #13215: Bot A main chat hands off to Host B, Host B completes & restarts,
      // and settledInbound is cleared on disk to also prove handoffHistory fallback avoids false failure.
      const h1 = await mgrA.handoff({
        byUser: true,
        botId: botA.id,
        sessionId: 'user-combo-13178-13215',
        text: 'Verify Host B migration',
        title: 'Verify migration',
      })
      const mainA = h1.botSessionId!
      await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: mainA,
        text: 'Run migration verification on Host B',
      })
      fakeA.repliesBySession.set(mainA, 'Handed off migration check to Host B.')
      await mgrA.onLocalSessionUpdate({ sessionId: mainA, status: 'ready', permissionCount: 0 })

      const diskB = JSON.parse(
        await readFile(path.join(tmpB, 'state', 'bots-handoffs.json'), 'utf8'),
      ) as { handoffs: Array<{ id: string }> }
      const handoffId = diskB.handoffs[0]!.id
      await finishWorkTurn(currentMgrB, fakeB, fakeB.createdWork[0]!.sessionId, 'Migration passed.')

      await currentMgrB.dispose()
      // Simulate upgrading from an older Host B that did not persist settledInbound yet.
      await rm(path.join(tmpB, 'state', 'bots-remote-handoffs.json'), { force: true })
      currentMgrB = makeManagerB()
      await loadAndRecover(currentMgrB)

      expect(await currentMgrB.readRemoteAgentHandoffResult(handoffId)).toMatchObject({
        found: true,
        status: 'completed',
      })
      await expect(
        currentMgrB.followUpRemoteAgentHandoff({
          handoffId,
          sourceSessionId: mainA,
          text: 'Late follow-up',
        }),
      ).rejects.toMatchObject({ code: 'conflict' })

      // Host A reconnects -> completes child -> wakes mainA for awaiting_summary -> root completes.
      await mgrA.onRemoteEvent({ kind: 'host_online', hostId: 'host-b', hostName: 'Host B' })
      fakeA.repliesBySession.set(mainA, 'Host B migration verified successfully.')
      await mgrA.onLocalSessionUpdate({ sessionId: mainA, status: 'ready', permissionCount: 0 })

      expect(
        fakeA.reports.find((r) => r.sessionId === 'user-combo-13178-13215')?.from.handoff,
      ).toMatchObject({
        status: 'completed',
        result: 'Host B migration verified successfully.',
      })
    })

    it('keeps mid-settlement inbound handoffs visible as running during async file reads and still fails truly unknown handoffs', async () => {
      currentMgrB = makeManagerB()
      const mgrA = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: 'user-midsettle-13178',
        text: 'Complete with slow file scan',
      })
      const diskB = JSON.parse(
        await readFile(path.join(tmpB, 'state', 'bots-handoffs.json'), 'utf8'),
      ) as { handoffs: Array<{ id: string }> }
      const handoffId = diskB.handoffs[0]!.id
      const workSessionB = fakeB.createdWork[0]!.sessionId

      // Pause Host B's settleHandoff inside storage.listHandoffFiles before noteSettledInbound runs.
      const storageB = (
        currentMgrB as unknown as {
          storage: { listHandoffFiles: (...args: unknown[]) => Promise<unknown[]> }
        }
      ).storage
      let releaseFiles!: () => void
      const filesGate = new Promise<void>((resolve) => {
        releaseFiles = resolve
      })
      let enteredFiles!: () => void
      const enteredFilesPromise = new Promise<void>((resolve) => {
        enteredFiles = resolve
      })
      const origListFiles = storageB.listHandoffFiles.bind(storageB)
      vi.spyOn(storageB, 'listHandoffFiles').mockImplementationOnce(async (...args: unknown[]) => {
        enteredFiles()
        await filesGate
        return origListFiles(...args)
      })

      const finishingB = finishWorkTurn(currentMgrB, fakeB, workSessionB, 'Mid-settlement done.')
      await enteredFilesPromise

      // Polling during the settleHandoff async gap must see running (never found: false).
      expect(await currentMgrB.readRemoteAgentHandoffResult(handoffId)).toMatchObject({
        found: true,
        status: 'running',
      })
      // Host A reconnecting during that gap must NOT prematurely fail the outbound handoff.
      await mgrA.onRemoteEvent({ kind: 'host_online', hostId: 'host-b', hostName: 'Host B' })
      expect(fakeA.reports.filter((r) => r.sessionId === 'user-midsettle-13178')).toHaveLength(0)

      releaseFiles()
      await finishingB

      // Subsequent reconnect reconciles the completed result cleanly.
      await mgrA.onRemoteEvent({ kind: 'host_online', hostId: 'host-b', hostName: 'Host B' })
      expect(
        fakeA.reports.find((r) => r.sessionId === 'user-midsettle-13178')?.from.handoff,
      ).toMatchObject({
        status: 'completed',
        result: 'Mid-settlement done.',
      })

      // Truly unknown handoff IDs still return found: false.
      expect(await currentMgrB.readRemoteAgentHandoffResult('ho-never-existed')).toEqual({
        found: false,
        status: 'failed',
      })
    })
  })

  describe('#13179: Stale cross-host child failure after cancel and retry cannot overwrite the new retry', () => {
    it('detaches old outbound handoff on cancelRequest so late remote failure cannot overwrite retried S2 success', async () => {
      currentMgrB = makeManagerB()
      const mgrA = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botA = await mgrA.create({
        name: 'Bot A',
        handle: 'bot-a',
        agentId: 'claude-code',
        chatLevel: 'full',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'full' }],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      // 1. Start parent work request p in session S1 and spawn a cross-host child handoff on Host B.
      const parentReq = await mgrA.dispatch({
        botId: botA.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Run release verification',
        prompt: 'Verify release',
      })
      const s1 = parentReq.sessionId!
      const startedRemote = await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: s1,
        text: 'Run remote check on Host B',
      })
      const workSessionB = fakeB.createdWork[0]!.sessionId

      // 2. Cancel parent request p (old outbound handoff is detached and marked cancelled on S1).
      await mgrA.cancelRequest(parentReq.id)
      expect(fakeA.handoffEntries.find((e) => e.entryId === startedRemote.entryId)).toMatchObject({
        status: 'failed',
        summary: 'Parent task was cancelled.',
      })

      // 3. Immediately retry parent request p -> launches new work session S2.
      const retried = await mgrA.retryPending(parentReq.id)
      const s2 = retried.sessionId!
      expect(retried.status).toBe('running')
      expect(s2).not.toBe(s1)

      // 4. Old remote handoff fails late on Host B and emits handoff_settled(failed) to Host A.
      await failWorkTurn(currentMgrB, fakeB, workSessionB, 'Host B check failed')
      await forwardLatestSettledEvent(mgrA)

      expect(fakeA.reports.filter((r) => r.sessionId === s1)).toHaveLength(0)
      expect(fakeA.reports.filter((r) => r.sessionId === s2)).toHaveLength(0)

      // 5. S2 finishes independently with 'new success' -> parent request p MUST be delivered, not failed.
      await finishWorkTurn(mgrA, fakeA, s2, 'new success')

      const finalReq = (await mgrA.workOf(botA.id)).find((r) => r.id === parentReq.id)!
      expect(finalReq.status).toBe('delivered')
      expect(finalReq.summary).toBe('new success')
      expect(finalReq.error).toBeNull()
    })

    it('blocks an in-flight settleOutbound race when cancelRequest and retryPending run mid-settlement', async () => {
      currentMgrB = makeManagerB()
      const mgrA = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botA = await mgrA.create({
        name: 'Bot A',
        handle: 'bot-a',
        agentId: 'claude-code',
        chatLevel: 'full',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'full' }],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      const parentReq = await mgrA.dispatch({
        botId: botA.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Race-guarded task',
        prompt: 'Run guarded work',
      })
      const s1 = parentReq.sessionId!
      await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: s1,
        text: 'Remote work that fails right during cancel/retry',
      })
      const workSessionB = fakeB.createdWork[0]!.sessionId
      await failWorkTurn(currentMgrB, fakeB, workSessionB, 'Stale remote failure')

      // Hold settleOutbound mid-flight inside updateHandoffEntry while cancel + retry run.
      let releaseGate!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve
      })
      let enteredGate!: () => void
      const entered = new Promise<void>((resolve) => {
        enteredGate = resolve
      })
      const origUpdate = vi.mocked(fakeA.bridge.updateHandoffEntry).getMockImplementation()!
      vi.mocked(fakeA.bridge.updateHandoffEntry).mockImplementationOnce(async (sid, eid, ch) => {
        origUpdate(sid, eid, ch)
        enteredGate()
        await gate
      })

      const lateSettlement = forwardLatestSettledEvent(mgrA)
      await entered

      // Cancel p and retry into S2 while old settleOutbound is mid-flight.
      await mgrA.cancelRequest(parentReq.id)
      const retried = await mgrA.retryPending(parentReq.id)
      const s2 = retried.sessionId!
      expect(s2).not.toBe(s1)

      // Release the stale in-flight settlement: generation/session guard must reject it completely.
      releaseGate()
      await lateSettlement

      expect(fakeA.reports.filter((r) => r.sessionId === s1)).toHaveLength(0)
      expect(fakeA.reports.filter((r) => r.sessionId === s2)).toHaveLength(0)

      // S2 finishes normally -> delivered cleanly with 'new success'.
      await finishWorkTurn(mgrA, fakeA, s2, 'new success')
      const finalReq = (await mgrA.workOf(botA.id)).find((r) => r.id === parentReq.id)!
      expect(finalReq.status).toBe('delivered')
      expect(finalReq.summary).toBe('new success')
      expect(finalReq.error).toBeNull()
    })

    it('isolates stale child handoffs when S1 fails without cancel and retryPending S2 starts a fresh cross-host child', async () => {
      currentMgrB = makeManagerB()
      const mgrA = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botA = await mgrA.create({
        name: 'Bot A',
        handle: 'bot-a',
        agentId: 'claude-code',
        chatLevel: 'full',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'full' }],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      const parentReq = await mgrA.dispatch({
        botId: botA.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Retry after S1 failure',
        prompt: 'Verify retry isolation',
      })
      const s1 = parentReq.sessionId!
      await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: s1,
        text: 'Old child from failed S1',
      })
      const oldWorkB = fakeB.createdWork[0]!.sessionId

      // S1 fails on its own (without cancelRequest), then user retries into S2.
      await failWorkTurn(mgrA, fakeA, s1, 'S1 crashed')
      const retried = await mgrA.retryPending(parentReq.id)
      const s2 = retried.sessionId!
      expect(s2).not.toBe(s1)

      // S2 launches its own legitimate cross-host child handoff H_new.
      await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: s2,
        text: 'New child from S2',
      })
      const newWorkB = fakeB.createdWork[1]!.sessionId

      // Old child from S1 fails late -> ignored completely.
      await failWorkTurn(currentMgrB, fakeB, oldWorkB, 'Old S1 child failed')
      await forwardLatestSettledEvent(mgrA)

      // S2 ends turn 1 while H_new is still running -> S2 stays running waiting for H_new.
      await finishWorkTurn(mgrA, fakeA, s2, 'Waiting for H_new on Host B.')
      expect((await mgrA.workOf(botA.id)).find((r) => r.id === parentReq.id)?.status).toBe(
        'running',
      )

      // H_new completes -> wakes S2 -> S2 completes as delivered.
      await finishWorkTurn(currentMgrB, fakeB, newWorkB, 'H_new succeeded')
      await forwardLatestSettledEvent(mgrA)
      expect(fakeA.reports.filter((r) => r.sessionId === s2)).toHaveLength(1)

      await finishWorkTurn(mgrA, fakeA, s2, 'Retry S2 succeeded using H_new.')
      const finalReq = (await mgrA.workOf(botA.id)).find((r) => r.id === parentReq.id)!
      expect(finalReq.status).toBe('delivered')
      expect(finalReq.summary).toBe('Retry S2 succeeded using H_new.')
      expect(finalReq.error).toBeNull()
    })

    it('rejects mismatched session, attempt, or runtime generation in pure parent-request matchers', () => {
      const baseReq = {
        id: 'req-1',
        status: 'running' as const,
        sessionId: 'sess-2',
        targetHostId: null,
        archivedAt: null,
        attempt: 2,
      } as Parameters<typeof matchesRequestAttempt>[1]

      // Exact match passes.
      expect(
        matchesRequestAttempt(
          {
            sourceRequestId: 'req-1',
            sourceSessionId: 'sess-2',
            sourceRequestAttempt: 2,
            sourceRequestGeneration: 3,
          },
          baseReq,
          3,
        ),
      ).toBe(true)

      // Stale sessionId rejected.
      expect(
        matchesRequestAttempt(
          {
            sourceRequestId: 'req-1',
            sourceSessionId: 'sess-1',
            sourceRequestAttempt: 2,
            sourceRequestGeneration: 3,
          },
          baseReq,
          3,
        ),
      ).toBe(false)

      // Stale attempt rejected even if sessionId matches.
      expect(
        matchesRequestAttempt(
          {
            sourceRequestId: 'req-1',
            sourceSessionId: 'sess-2',
            sourceRequestAttempt: 1,
            sourceRequestGeneration: 3,
          },
          baseReq,
          3,
        ),
      ).toBe(false)

      // Stale runtime generation rejected even on same-session rework.
      expect(
        matchesRequestAttempt(
          {
            sourceRequestId: 'req-1',
            sourceSessionId: 'sess-2',
            sourceRequestAttempt: 2,
            sourceRequestGeneration: 2,
          },
          baseReq,
          3,
        ),
      ).toBe(false)

      // resolveParentWorkRequest classifies stale attempt as stale_or_stopped (never active or none).
      const resolved = resolveParentWorkRequest(
        {
          sourceRequestId: 'req-1',
          sourceSessionId: 'sess-1',
          sourceRequestAttempt: 1,
          sourceRequestGeneration: 0,
        },
        {
          requests: new Map([['req-1', baseReq]]),
          requestGenerationOf: () => 3,
          botIdOfChat: () => null,
          findRequestBySession: () => undefined,
          isStoppingSession: () => false,
        },
      )
      expect(resolved.kind).toBe('stale_or_stopped')
    })

    it('detaches outbound remote handoffs on cascaded finishSessionStop so retried work succeeds', async () => {
      currentMgrB = makeManagerB()
      const mgrA = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botA = await mgrA.create({
        name: 'Bot A',
        handle: 'bot-a',
        agentId: 'claude-code',
        chatLevel: 'full',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'full' }],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      const parentReq = await mgrA.dispatch({
        botId: botA.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Cascaded stop retry task',
        prompt: 'Run task',
      })
      const s1 = parentReq.sessionId!
      await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: s1,
        text: 'Remote child before stop_session',
      })
      const workSessionB = fakeB.createdWork[0]!.sessionId

      const stopId = mgrA.beginSessionStop({
        callerSessionId: 'user-owner',
        targetHostId: null,
        sessionId: s1,
        cascade: true,
      })
      await mgrA.finishSessionStop({
        stopId,
        callerSessionId: 'user-owner',
        targetHostId: null,
        sessionIds: [s1],
        cascade: true,
      })

      const retried = await mgrA.retryPending(parentReq.id)
      const s2 = retried.sessionId!
      expect(s2).not.toBe(s1)

      await failWorkTurn(currentMgrB, fakeB, workSessionB, 'Late failure after stop_session')
      await forwardLatestSettledEvent(mgrA)

      await finishWorkTurn(mgrA, fakeA, s2, 'succeeded after cascaded stop')
      const finalReq = (await mgrA.workOf(botA.id)).find((r) => r.id === parentReq.id)!
      expect(finalReq.status).toBe('delivered')
      expect(finalReq.summary).toBe('succeeded after cascaded stop')
      expect(finalReq.error).toBeNull()
    })
  })

  describe('#13931: Outbound remote handoff startup and remote-session fallback reconciliation', () => {
    it('reconciles persisted outbound handoffs on caller startup without waiting for host_online', async () => {
      currentMgrB = makeManagerB()
      const mgrA1 = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA1), loadAndRecover(currentMgrB)])

      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA1.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      const started = await mgrA1.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: 'user-startup-13931',
        text: 'Translate article while Host A restarts',
        title: 'Translate article',
      })
      const workSessionB = fakeB.createdWork[0]!.sessionId

      // Simulate Host A restarting while Host B finishes and bot.handoffSettled is lost.
      await mgrA1.dispose()
      await finishWorkTurn(currentMgrB, fakeB, workSessionB, 'Translated article ready.')

      const mgrA2 = makeManagerA(() => currentMgrB)
      const startupSpy = vi.spyOn(mgrA2.remoteHandoffs, 'reconcileOutboundOnStartup')
      await loadAndRecover(mgrA2)
      expect(startupSpy).toHaveBeenCalledTimes(1)
      await startupSpy.mock.results[0]!.value

      expect(fakeA.handoffEntries.find((e) => e.entryId === started.entryId)).toMatchObject({
        status: 'completed',
        summary: 'Translated article ready.',
      })
      const reports = fakeA.reports.filter((r) => r.sessionId === 'user-startup-13931')
      expect(reports).toHaveLength(1)
      expect(reports[0]!.text).toContain('Translated article ready.')
      expect(mgrA2.remoteHandoffs.hasActiveOutbound()).toBe(false)
    })

    it('does not block runStartupRecovery while remote startup probes are pending', async () => {
      currentMgrB = makeManagerB()
      const mgrA1 = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA1), loadAndRecover(currentMgrB)])

      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA1.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      const started = await mgrA1.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: 'user-nonblocking-startup-13931',
        text: 'Probe blocked on startup',
        title: 'Non-blocking startup probe',
      })
      const workSessionB = fakeB.createdWork[0]!.sessionId

      await mgrA1.dispose()
      await finishWorkTurn(
        currentMgrB,
        fakeB,
        workSessionB,
        'Completed while startup probe waited.',
      )

      let unblockProbe: (() => void) | null = null
      const probeGate = new Promise<void>((resolve) => {
        unblockProbe = resolve
      })
      const mgrA2 = new BotManager({
        userDataPath: tmpA,
        platform: 'darwin',
        hostId: () => 'host-a',
        hostName: () => 'Host A',
        settings: () => makeHostSettings(),
        projects: () => [],
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        sessions: fakeA.bridge,
        remote: async (call): Promise<BotRemoteAnswer> => {
          if (call.kind === 'read_remote_handoff' && call.hostId === 'host-b') {
            await probeGate
            return {
              ok: true,
              data: await currentMgrB.readRemoteAgentHandoffResult(call.handoffId),
            }
          }
          return { ok: true, data: [] }
        },
        emit: () => {},
        log: () => {},
        now: () => clock,
        reportDebounceMs: 10,
      })
      managers.push(mgrA2)
      const startupSpy = vi.spyOn(mgrA2.remoteHandoffs, 'reconcileOutboundOnStartup')

      // Startup recovery returns without awaiting the stalled remote probe.
      await loadAndRecover(mgrA2)
      expect(startupSpy).toHaveBeenCalledTimes(1)
      expect(mgrA2.remoteHandoffs.hasActiveOutbound()).toBe(true)

      unblockProbe!()
      await startupSpy.mock.results[0]!.value
      expect(fakeA.handoffEntries.find((e) => e.entryId === started.entryId)).toMatchObject({
        status: 'completed',
        summary: 'Completed while startup probe waited.',
      })
      expect(mgrA2.remoteHandoffs.hasActiveOutbound()).toBe(false)
    })

    it('reconciles outbound handoff on non-running session_update or session_removed while skipping active updates', async () => {
      currentMgrB = makeManagerB()
      let readCalls = 0
      const baseRemote = async (call: BotRemoteCall): Promise<BotRemoteAnswer> => {
        if (call.kind === 'list_remote_bots') {
          const list = await currentMgrB.list()
          return {
            ok: true,
            data: [
              {
                hostId: 'host-b',
                hostName: 'Host B',
                platform: 'darwin',
                online: true,
                bots: list.bots,
              } satisfies RemoteHostBots,
            ],
          }
        }
        if (call.kind === 'agent_handoff' && call.hostId === 'host-b') {
          return { ok: true, data: await currentMgrB.acceptRemoteAgentHandoff(call.payload) }
        }
        if (call.kind === 'read_remote_handoff' && call.hostId === 'host-b') {
          readCalls++
          return { ok: true, data: await currentMgrB.readRemoteAgentHandoffResult(call.handoffId) }
        }
        return { ok: true, data: [] }
      }
      const mgrA = new BotManager({
        userDataPath: tmpA,
        platform: 'darwin',
        hostId: () => 'host-a',
        hostName: () => 'Host A',
        settings: () => makeHostSettings(),
        projects: () => [],
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        sessions: fakeA.bridge,
        remote: baseRemote,
        emit: () => {},
        log: () => {},
        now: () => clock,
        reportDebounceMs: 10,
      })
      managers.push(mgrA)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      // Case 1: active or workPending session_update is ignored; ready session_update settles.
      const started1 = await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: 'user-session-update-13931',
        text: 'Job recovered via session_update',
        title: 'Session update fallback',
      })
      const work1 = fakeB.createdWork[0]!.sessionId

      await mgrA.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-b',
        sessionId: work1,
        status: 'running',
        permissionCount: 0,
      })
      await mgrA.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-b',
        sessionId: work1,
        status: 'ready',
        permissionCount: 0,
        workPending: true,
      })
      expect(readCalls).toBe(0)

      await finishWorkTurn(currentMgrB, fakeB, work1, 'Done via session_update fallback.')
      await mgrA.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-b',
        sessionId: work1,
        status: 'ready',
        permissionCount: 0,
        workPending: false,
      })
      expect(readCalls).toBe(1)
      expect(fakeA.handoffEntries.find((e) => e.entryId === started1.entryId)).toMatchObject({
        status: 'completed',
        summary: 'Done via session_update fallback.',
      })

      // Case 2: session_removed also triggers fallback reconciliation.
      const started2 = await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: 'user-session-removed-13931',
        text: 'Job recovered via session_removed',
        title: 'Session removed fallback',
      })
      const work2 = fakeB.createdWork[1]!.sessionId
      await finishWorkTurn(currentMgrB, fakeB, work2, 'Done before session removal.')

      await mgrA.onRemoteEvent({
        kind: 'session_removed',
        hostId: 'host-b',
        sessionId: work2,
      })
      expect(readCalls).toBe(2)
      expect(fakeA.handoffEntries.find((e) => e.entryId === started2.entryId)).toMatchObject({
        status: 'completed',
        summary: 'Done before session removal.',
      })
    })

    it('coalesces concurrent reconcileOutboundForHost calls and executes one trailing rerun', async () => {
      currentMgrB = makeManagerB()
      let readCalls = 0
      let releaseFirstRead: (() => void) | null = null
      const firstReadStarted = new Promise<void>((resolve) => {
        // Resolved once the first read_remote_handoff enters the gate.
        releaseFirstRead = resolve
      })
      let unblockFirstRead: (() => void) | null = null
      const firstReadGate = new Promise<void>((resolve) => {
        unblockFirstRead = resolve
      })

      const mgrA = new BotManager({
        userDataPath: tmpA,
        platform: 'darwin',
        hostId: () => 'host-a',
        hostName: () => 'Host A',
        settings: () => makeHostSettings(),
        projects: () => [],
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        sessions: fakeA.bridge,
        remote: async (call): Promise<BotRemoteAnswer> => {
          if (call.kind === 'list_remote_bots') {
            const list = await currentMgrB.list()
            return {
              ok: true,
              data: [
                {
                  hostId: 'host-b',
                  hostName: 'Host B',
                  platform: 'darwin',
                  online: true,
                  bots: list.bots,
                } satisfies RemoteHostBots,
              ],
            }
          }
          if (call.kind === 'agent_handoff' && call.hostId === 'host-b') {
            return { ok: true, data: await currentMgrB.acceptRemoteAgentHandoff(call.payload) }
          }
          if (call.kind === 'read_remote_handoff' && call.hostId === 'host-b') {
            readCalls++
            if (readCalls === 1) {
              releaseFirstRead?.()
              await firstReadGate
            }
            return {
              ok: true,
              data: await currentMgrB.readRemoteAgentHandoffResult(call.handoffId),
            }
          }
          return { ok: true, data: [] }
        },
        emit: () => {},
        log: () => {},
        now: () => clock,
        reportDebounceMs: 10,
      })
      managers.push(mgrA)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      const started = await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: 'user-trailing-13931',
        text: 'Verify single-flight trailing rerun',
        title: 'Trailing rerun',
      })
      const workSessionB = fakeB.createdWork[0]!.sessionId

      const first = mgrA.remoteHandoffs.reconcileOutboundForHost('host-b')
      await firstReadStarted

      // While first read is in flight (will observe running), enqueue two concurrent triggers.
      const second = mgrA.remoteHandoffs.reconcileOutboundForHost('host-b')
      const third = mgrA.remoteHandoffs.reconcileOutboundForHost('host-b')
      expect(second).toBe(first)
      expect(third).toBe(first)
      expect(readCalls).toBe(1)

      // Release first read while Host B is still running; then Host B completes before trailing pass.
      const origRead = currentMgrB.readRemoteAgentHandoffResult.bind(currentMgrB)
      let firstObservedRunning = false
      vi.spyOn(currentMgrB, 'readRemoteAgentHandoffResult').mockImplementation(
        async (handoffId) => {
          if (!firstObservedRunning) {
            firstObservedRunning = true
            const running = await origRead(handoffId)
            await finishWorkTurn(currentMgrB, fakeB, workSessionB, 'Settled on trailing rerun.')
            return running
          }
          return origRead(handoffId)
        },
      )

      unblockFirstRead!()
      await first

      expect(readCalls).toBe(2)
      expect(fakeA.handoffEntries.find((e) => e.entryId === started.entryId)).toMatchObject({
        status: 'completed',
        summary: 'Settled on trailing rerun.',
      })
      expect(mgrA.remoteHandoffs.hasActiveOutbound()).toBe(false)
    })

    it('logs transient pass errors, still runs queued trailing reruns, and does not abort host_online', async () => {
      currentMgrB = makeManagerB()
      let readCalls = 0
      const warnings: string[] = []
      let releaseFirstRead: (() => void) | null = null
      const firstReadStarted = new Promise<void>((resolve) => {
        releaseFirstRead = resolve
      })
      let unblockFirstRead: (() => void) | null = null
      const firstReadGate = new Promise<void>((resolve) => {
        unblockFirstRead = resolve
      })

      const mgrA = new BotManager({
        userDataPath: tmpA,
        platform: 'darwin',
        hostId: () => 'host-a',
        hostName: () => 'Host A',
        settings: () => makeHostSettings(),
        projects: () => [],
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        sessions: fakeA.bridge,
        remote: async (call): Promise<BotRemoteAnswer> => {
          if (call.kind === 'list_remote_bots') {
            const list = await currentMgrB.list()
            return {
              ok: true,
              data: [
                {
                  hostId: 'host-b',
                  hostName: 'Host B',
                  platform: 'darwin',
                  online: true,
                  bots: list.bots,
                } satisfies RemoteHostBots,
              ],
            }
          }
          if (call.kind === 'agent_handoff' && call.hostId === 'host-b') {
            return { ok: true, data: await currentMgrB.acceptRemoteAgentHandoff(call.payload) }
          }
          if (call.kind === 'read_remote_handoff' && call.hostId === 'host-b') {
            readCalls++
            if (readCalls === 1) {
              releaseFirstRead?.()
              await firstReadGate
              return {
                ok: true,
                data: { found: true, status: 'running', botSessionId: 'b-updated-session' },
              }
            }
            return {
              ok: true,
              data: await currentMgrB.readRemoteAgentHandoffResult(call.handoffId),
            }
          }
          return { ok: true, data: [] }
        },
        emit: () => {},
        log: (level, msg) => {
          if (level === 'warn') warnings.push(msg)
        },
        now: () => clock,
        reportDebounceMs: 10,
      })
      managers.push(mgrA)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      const started = await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: 'user-failed-pass-rerun-13931',
        text: 'Verify failed pass still runs queued rerun without breaking host_online',
        title: 'Failed pass rerun',
      })
      const workSessionB = fakeB.createdWork[0]!.sessionId
      await finishWorkTurn(currentMgrB, fakeB, workSessionB, 'Recovered on queued rerun.')

      vi.spyOn(
        mgrA.remoteHandoffs as unknown as { persist(): Promise<void> },
        'persist',
      ).mockRejectedValueOnce(new Error('transient persist failure'))

      const first = mgrA.remoteHandoffs.reconcileOutboundForHost('host-b')
      await firstReadStarted
      const hostOnline = mgrA.onRemoteEvent({
        kind: 'host_online',
        hostId: 'host-b',
        hostName: 'Host B',
      })

      unblockFirstRead!()
      await expect(Promise.all([first, hostOnline])).resolves.toBeDefined()
      expect(readCalls).toBe(2)
      expect(warnings.some((w) => w.includes('transient persist failure'))).toBe(true)
      expect(fakeA.handoffEntries.find((e) => e.entryId === started.entryId)).toMatchObject({
        status: 'completed',
        summary: 'Recovered on queued rerun.',
      })
      expect(mgrA.remoteHandoffs.hasActiveOutbound()).toBe(false)
    })

    it('schedules a bounded retry when a terminal session event reads running while target is still settling', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        currentMgrB = makeManagerB()
        const mgrA = makeManagerA(() => currentMgrB)
        await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

        const botB = await currentMgrB.create({
          name: 'Worker B',
          handle: 'worker-b',
          agentId: 'claude-code',
          chatLevel: 'full',
          limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
        })
        const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
        const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

        const started = await mgrA.remoteHandoffs.startRemoteHandoff({
          target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
          sessionId: 'user-terminal-retry-13931',
          text: 'Race between session_update and target settling',
          title: 'Terminal retry',
        })
        const workSessionB = fakeB.createdWork[0]!.sessionId

        // First read sees target still settling (status: 'running'); target finishes shortly after.
        const origRead = currentMgrB.readRemoteAgentHandoffResult.bind(currentMgrB)
        let readCount = 0
        vi.spyOn(currentMgrB, 'readRemoteAgentHandoffResult').mockImplementation(
          async (handoffId) => {
            readCount++
            if (readCount === 1) {
              return { found: true, status: 'running', botSessionId: workSessionB }
            }
            return origRead(handoffId)
          },
        )

        await mgrA.onRemoteEvent({
          kind: 'session_update',
          hostId: 'host-b',
          sessionId: workSessionB,
          status: 'ready',
          permissionCount: 0,
          workPending: false,
        })
        expect(readCount).toBe(1)
        expect(mgrA.remoteHandoffs.hasActiveOutbound()).toBe(true)

        await finishWorkTurn(currentMgrB, fakeB, workSessionB, 'Settled on bounded retry.')
        await vi.advanceTimersByTimeAsync(1_000)
        const activeReconcile = (
          mgrA.remoteHandoffs as unknown as { outboundReconciles: Map<string, Promise<void>> }
        ).outboundReconciles.get('host-b')
        if (activeReconcile) await activeReconcile

        expect(readCount).toBe(2)
        expect(fakeA.handoffEntries.find((e) => e.entryId === started.entryId)).toMatchObject({
          status: 'completed',
          summary: 'Settled on bounded retry.',
        })
        expect(mgrA.remoteHandoffs.hasActiveOutbound()).toBe(false)
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not settle or erase persisted outbound handoff when an in-flight read resolves after dispose', async () => {
      currentMgrB = makeManagerB()
      let releaseProbeStarted: (() => void) | null = null
      const probeStarted = new Promise<void>((resolve) => {
        releaseProbeStarted = resolve
      })
      let unblockProbe: (() => void) | null = null
      const probeGate = new Promise<void>((resolve) => {
        unblockProbe = resolve
      })

      const mgrA1 = new BotManager({
        userDataPath: tmpA,
        platform: 'darwin',
        hostId: () => 'host-a',
        hostName: () => 'Host A',
        settings: () => makeHostSettings(),
        projects: () => [],
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        sessions: fakeA.bridge,
        remote: async (call): Promise<BotRemoteAnswer> => {
          if (call.kind === 'list_remote_bots') {
            const list = await currentMgrB.list()
            return {
              ok: true,
              data: [
                {
                  hostId: 'host-b',
                  hostName: 'Host B',
                  platform: 'darwin',
                  online: true,
                  bots: list.bots,
                } satisfies RemoteHostBots,
              ],
            }
          }
          if (call.kind === 'agent_handoff' && call.hostId === 'host-b') {
            return { ok: true, data: await currentMgrB.acceptRemoteAgentHandoff(call.payload) }
          }
          if (call.kind === 'read_remote_handoff' && call.hostId === 'host-b') {
            releaseProbeStarted?.()
            await probeGate
            return {
              ok: true,
              data: await currentMgrB.readRemoteAgentHandoffResult(call.handoffId),
            }
          }
          return { ok: true, data: [] }
        },
        emit: () => {},
        log: () => {},
        now: () => clock,
        reportDebounceMs: 10,
      })
      managers.push(mgrA1)
      await Promise.all([loadAndRecover(mgrA1), loadAndRecover(currentMgrB)])

      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA1.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      const started = await mgrA1.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: 'user-dispose-guard-13931',
        text: 'Finish during Host A shutdown',
        title: 'Dispose guard',
      })
      const workSessionB = fakeB.createdWork[0]!.sessionId
      await finishWorkTurn(currentMgrB, fakeB, workSessionB, 'Must survive shutdown and recover.')

      // Start reconcile read, dispose Host A while it is in flight, then let the read resolve.
      const inFlight = mgrA1.remoteHandoffs.reconcileOutboundForHost('host-b')
      await probeStarted
      await mgrA1.dispose()
      unblockProbe!()
      await inFlight

      // Must NOT settle or remove the persisted record on disk during shutdown.
      expect(fakeA.reports.filter((r) => r.sessionId === 'user-dispose-guard-13931')).toHaveLength(
        0,
      )
      const persisted = JSON.parse(
        await readFile(path.join(tmpA, 'state', 'bots-remote-handoffs.json'), 'utf8'),
      ) as { outbound: Array<{ entryId: string }> }
      expect(persisted.outbound).toHaveLength(1)
      expect(persisted.outbound[0]!.entryId).toBe(started.entryId)

      // Next startup recovers and delivers the preserved record cleanly.
      const mgrA2 = makeManagerA(() => currentMgrB)
      const startupSpy = vi.spyOn(mgrA2.remoteHandoffs, 'reconcileOutboundOnStartup')
      await loadAndRecover(mgrA2)
      await startupSpy.mock.results[0]!.value
      expect(fakeA.handoffEntries.find((e) => e.entryId === started.entryId)).toMatchObject({
        status: 'completed',
        summary: 'Must survive shutdown and recover.',
      })
    })

    it('schedules bounded retry when initial session_update reconciliation hits a transient error', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        currentMgrB = makeManagerB()
        const mgrA = makeManagerA(() => currentMgrB)
        await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

        const botB = await currentMgrB.create({
          name: 'Worker B',
          handle: 'worker-b',
          agentId: 'claude-code',
          chatLevel: 'full',
          limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
        })
        const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
        const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

        const started = await mgrA.remoteHandoffs.startRemoteHandoff({
          target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
          sessionId: 'user-reject-retry-13931',
          text: 'Initial persist fails then retry succeeds',
          title: 'Reject then retry',
        })
        const workSessionB = fakeB.createdWork[0]!.sessionId

        const origRead = currentMgrB.readRemoteAgentHandoffResult.bind(currentMgrB)
        let readCount = 0
        vi.spyOn(currentMgrB, 'readRemoteAgentHandoffResult').mockImplementation(
          async (handoffId) => {
            readCount++
            if (readCount === 1) {
              return { found: true, status: 'running', botSessionId: 'b-new-session-id' }
            }
            return origRead(handoffId)
          },
        )
        vi.spyOn(
          mgrA.remoteHandoffs as unknown as { persist(): Promise<void> },
          'persist',
        ).mockRejectedValueOnce(new Error('persist failed on first read'))

        await mgrA.onRemoteEvent({
          kind: 'session_update',
          hostId: 'host-b',
          sessionId: workSessionB,
          status: 'ready',
          permissionCount: 0,
          workPending: false,
        })
        expect(readCount).toBe(1)

        await finishWorkTurn(currentMgrB, fakeB, workSessionB, 'Recovered after initial error.')
        await vi.advanceTimersByTimeAsync(1_000)
        const activeReconcile = (
          mgrA.remoteHandoffs as unknown as { outboundReconciles: Map<string, Promise<void>> }
        ).outboundReconciles.get('host-b')
        if (activeReconcile) await activeReconcile

        expect(readCount).toBe(2)
        expect(fakeA.handoffEntries.find((e) => e.entryId === started.entryId)).toMatchObject({
          status: 'completed',
          summary: 'Recovered after initial error.',
        })
        expect(mgrA.remoteHandoffs.hasActiveOutbound()).toBe(false)
      } finally {
        vi.useRealTimers()
      }
    })

    it('matches botRequestId even when botSessionId changed and backfills null botSessionId on active update', async () => {
      currentMgrB = makeManagerB()
      const mgrA = makeManagerA(() => currentMgrB)
      await Promise.all([loadAndRecover(mgrA), loadAndRecover(currentMgrB)])

      const botB = await currentMgrB.create({
        name: 'Worker B',
        handle: 'worker-b',
        agentId: 'claude-code',
        chatLevel: 'full',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
      })
      const remoteBots = await mgrA.remoteHandoffs.listRemoteBots()
      const targetB = remoteBots[0]!.bots.find((b) => b.id === botB.id)!

      // Case 1: target restarted under a new sessionId while keeping the same botRequestId.
      const started1 = await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: 'user-reqid-match-13931',
        text: 'Verify botRequestId fallback when sessionId changes',
        title: 'botRequestId fallback',
      })
      const work1 = fakeB.createdWork[0]!.sessionId
      await finishWorkTurn(currentMgrB, fakeB, work1, 'Matched via botRequestId.')

      await mgrA.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-b',
        sessionId: 'b-retried-new-session',
        botRequestId: started1.requestId,
        status: 'ready',
        permissionCount: 0,
        workPending: false,
      })
      expect(fakeA.handoffEntries.find((e) => e.entryId === started1.entryId)).toMatchObject({
        status: 'completed',
        summary: 'Matched via botRequestId.',
      })

      // Case 2: queued handoff with botSessionId=null learns sessionId on active update, then settles on session_removed.
      const started2 = await mgrA.remoteHandoffs.startRemoteHandoff({
        target: { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', bot: targetB },
        sessionId: 'user-backfill-13931',
        text: 'Verify active backfill enables session_removed match',
        title: 'Active backfill',
      })
      const work2 = fakeB.createdWork[1]!.sessionId
      const outboundMap = (
        mgrA.remoteHandoffs as unknown as {
          outbound: Map<string, { botSessionId: string | null; requestId?: string }>
        }
      ).outbound
      const rec2 = [...outboundMap.values()].find((r) => r.requestId === started2.requestId)!
      rec2.botSessionId = null

      await mgrA.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-b',
        sessionId: work2,
        botRequestId: started2.requestId,
        status: 'running',
        permissionCount: 0,
      })
      expect(rec2.botSessionId).toBe(work2)

      await finishWorkTurn(currentMgrB, fakeB, work2, 'Settled via session_removed after backfill.')
      await mgrA.onRemoteEvent({
        kind: 'session_removed',
        hostId: 'host-b',
        sessionId: work2,
      })
      expect(fakeA.handoffEntries.find((e) => e.entryId === started2.entryId)).toMatchObject({
        status: 'completed',
        summary: 'Settled via session_removed after backfill.',
      })
    })
  })
})

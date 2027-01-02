// Targeted tests for Bot work lifecycle fixes (#12284, #12665, #12653):
// - Per-model service tier resolution during Bot work-session launch (#12284)
// - Clearing waiting_user / escalation state and settling pending permissions across archive,
//   close, and detach paths (#12665)
// - Resumable paused state on stop_session(cascade: false) and in-place permission elevation
//   under an existing full Bot grant (#12653)

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentOptions } from '@shared/agent-host'
import { effectiveBotRequestLevel } from '@shared/bot-grants'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import type { BotWorkPermissionSnapshot } from '../sessions/deps'
import { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import {
  nextVisibilitySeq,
  remoteEventWorkState,
  syncRequestVisibility,
  tagVis,
} from './work-lifecycle'

let tmpDir: string
let workspaceDir: string
let manager: BotManager
let clock: number
let nextSessionSeq: number
let createdWorkSessions: Parameters<BotSessionBridge['createWorkSession']>[0][]
let settledEntries: { mainSessionId: string; requestId: string; result: unknown }[]
let autoInboxResolved: string[][]
let loweredWorkCalls: { sessionId: string; level: string }[]
let cachedAgentOptions: Partial<Record<AgentId, AgentOptions>>
let runningSessionIds: Set<string>
let waitingSessionIds: Set<string>
let registeredProjects: {
  path: string
  name: string
  missing: boolean
  lastOpenedAt: number
  pinnedAt: null
  archivedAt: null
  order: null
}[]

function makePermissionSnapshot(
  botId: string,
  botRequestId: string,
  workSessionId: string,
  requestId: string,
): BotWorkPermissionSnapshot {
  return {
    botId,
    botRequestId,
    workSessionId,
    agentId: 'codex',
    hostId: null,
    hostName: null,
    projectPath: '/repo/app',
    toolEntryId: `tool-${requestId}`,
    toolTitle: 'Edit file',
    toolKind: 'edit',
    locations: [{ path: '/repo/app/index.ts' }],
    reason: 'outside_scope',
    requiresUser: true,
    requestId,
    permission: {
      requestId,
      options: [
        { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
      ],
    },
  }
}

beforeEach(async () => {
  tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-work-lifecycle-')))
  const userDataPath = path.join(tmpDir, 'user-data')
  workspaceDir = path.join(tmpDir, 'workspace')
  await mkdir(userDataPath, { recursive: true })
  await mkdir(workspaceDir, { recursive: true })
  clock = 1_700_000_000_000
  nextSessionSeq = 0
  createdWorkSessions = []
  settledEntries = []
  autoInboxResolved = []
  loweredWorkCalls = []
  cachedAgentOptions = {}
  runningSessionIds = new Set()
  waitingSessionIds = new Set()
  registeredProjects = [
    {
      path: '/repo/app',
      name: 'app',
      missing: false,
      lastOpenedAt: 1,
      pinnedAt: null,
      archivedAt: null,
      order: null,
    },
  ]

  const bridge: BotSessionBridge = {
    createMainSession: vi.fn(async () => ({ sessionId: `main-${++nextSessionSeq}` })),
    createWorkSession: vi.fn(async (params) => {
      createdWorkSessions.push(params)
      return { sessionId: `work-${++nextSessionSeq}`, branch: null }
    }),
    sendMessage: vi.fn(async () => {}),
    deliverReport: vi.fn(async () => true),
    readLatestReply: vi.fn(async () => 'Completed cleanly.'),
    archiveSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    stopSession: vi.fn(async () => {}),
    detachSession: vi.fn(async () => true),
    lowerBotWork: vi.fn(async (sessionId, level) => {
      loweredWorkCalls.push({ sessionId, level })
      return true
    }),
    addBotWorkRequestEntry: vi.fn(
      async (_mainId, entry) => `esc-entry-${entry.permission?.requestId ?? '1'}`,
    ),
    settleBotWorkRequestEntry: vi.fn((mainSessionId, requestId, result) => {
      settledEntries.push({ mainSessionId, requestId, result })
      return true
    }),
    resolveWorkAutoInbox: vi.fn((sessionIds) => {
      autoInboxResolved.push([...sessionIds])
    }),
    countBotWorkSessions: () => 0,
    isSessionRunning: (sessionId) => runningSessionIds.has(sessionId),
    isSessionWaiting: (sessionId) => waitingSessionIds.has(sessionId),
    upsertReceiptJob: vi.fn(),
    refreshRelease: vi.fn(),
    addHandoffEntry: vi.fn(() => 'handoff-1'),
    updateHandoffEntry: vi.fn(),
  }

  manager = new BotManager({
    userDataPath,
    platform: 'darwin',
    hostName: () => 'Desk',
    settings: () => DEFAULT_SETTINGS,
    projects: () => registeredProjects,
    agents: () => [
      {
        id: 'codex',
        name: 'Codex',
        harnessId: 'codex',
        harnessName: 'Codex',
        registered: true,
        disabled: false,
        found: true,
        state: 'ready',
        kettuServer: { runs: true },
        signIn: 'signed-in',
        capabilities: { mcp: true, resumeSession: true },
        limits: [],
      },
    ],
    agentOptions: (agentId: AgentId) => cachedAgentOptions[agentId] ?? null,
    sessions: bridge,
    emit: () => {},
    log: () => {},
    now: () => clock,
    reportDebounceMs: 10,
  } as unknown as BotManagerDeps)
  await manager.load()
})

afterEach(async () => {
  await manager.dispose()
  await rm(tmpDir, { recursive: true, force: true, maxRetries: 5 })
})

describe('Bot work-session launch per-model serviceTier (#12284)', () => {
  it('passes request.model into offeredServiceTierMeta so fast-mode applies even when default model lacks Fast', async () => {
    cachedAgentOptions.codex = {
      agentId: 'codex',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'gpt-6.3-astra',
          choices: [
            { value: 'gpt-6.3-astra', name: '6.3 Astra' },
            { value: 'gpt-6.2-sol', name: '6.2 Sol' },
          ],
        },
      ],
      levels: {},
      speeds: {
        'gpt-6.2-sol': {
          id: 'fast-mode',
          name: 'Fast mode',
          category: 'model_config',
          type: 'boolean',
          value: false,
        },
      },
      noSpeeds: ['gpt-6.3-astra'],
      remembered: {},
      observedAt: clock,
    }

    const bot = await manager.create({
      name: 'FastBot',
      handle: 'fastbot',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/repo/app', level: 'full' }],
    })
    await manager.sendMain({ botId: bot.id, text: 'Dispatch fast work' })

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/repo/app',
      title: 'Fast job',
      prompt: 'Run fast',
      agentId: 'codex',
      model: 'gpt-6.2-sol',
      serviceTier: 'fast',
    })
    expect(req.status).toBe('running')
    expect(createdWorkSessions.at(-1)?.options).toEqual({ 'fast-mode': true })
  })
})

describe('Bot work archive, close, and detach permission cleanup (#12665)', () => {
  async function createWaitingWork() {
    const n = ++nextSessionSeq
    const bot = await manager.create({
      name: `ReviewBot ${n}`,
      handle: `reviewbot-${n}`,
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/repo/app', level: 'read' }],
    })
    const { sessionId: mainSessionId } = await manager.sendMain({
      botId: bot.id,
      text: 'Start work',
    })
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/repo/app',
      title: 'Approval task',
      prompt: 'Edit file',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    const snap = makePermissionSnapshot(bot.id, req.id, req.sessionId!, `perm-${req.id}`)
    await manager.onWorkPermissionRequested(snap)
    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: req.sessionId!,
      requestId: snap.requestId,
      title: 'Needs approval',
    })
    const waiting = (await manager.workOf(bot.id, req.id))[0]!
    expect(waiting.status).toBe('waiting_user')
    expect(waiting.escalatedEntryId).toBeTruthy()
    expect(waiting.escalatedSessionId).toBe(mainSessionId)
    return { bot, mainSessionId, req: waiting, requestId: snap.requestId }
  }

  it('settles pending permissions and clears waiting_user/escalation on archiveRequest', async () => {
    const { bot, mainSessionId, req, requestId } = await createWaitingWork()

    const archived = await manager.archiveRequest(req.id)
    expect(archived.archivedAt).not.toBeNull()
    expect(archived.status).toBe('cancelled')
    expect(archived.escalatedEntryId).toBeNull()
    expect(archived.escalatedSessionId).toBeNull()
    expect(archived.waitingTitle).toBeNull()
    expect(settledEntries).toContainEqual({
      mainSessionId,
      requestId,
      result: 'cancelled',
    })
    expect(autoInboxResolved).toContainEqual([req.sessionId!])
    expect((await manager.get(bot.id)).needsYouCount).toBe(0)

    await expect(
      manager.answerEscalatedWorkRequest(mainSessionId, requestId, { optionId: 'allow-once' }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('settles pending permissions and clears waiting_user/escalation on detachSession and external detach', async () => {
    const first = await createWaitingWork()
    await manager.detachSession(first.req.sessionId!)
    const detached = (await manager.workOf(first.bot.id, first.req.id))[0]!
    expect(detached.archivedAt).not.toBeNull()
    expect(detached.status).toBe('cancelled')
    expect(detached.escalatedEntryId).toBeNull()
    expect(detached.escalatedSessionId).toBeNull()
    expect(detached.waitingTitle).toBeNull()
    expect(settledEntries).toContainEqual({
      mainSessionId: first.mainSessionId,
      requestId: first.requestId,
      result: 'withdrawn',
    })

    // External detach reported via session update (`origin: 'user'`) also settles cleanly.
    const second = await createWaitingWork()
    await manager.onLocalSessionUpdate({
      sessionId: second.req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      origin: 'user',
    })
    const extDetached = (await manager.workOf(second.bot.id, second.req.id))[0]!
    expect(extDetached.archivedAt).not.toBeNull()
    expect(extDetached.status).toBe('cancelled')
    expect(extDetached.escalatedEntryId).toBeNull()
    expect(extDetached.escalatedSessionId).toBeNull()
  })

  it('clears waiting_user and escalation on passive archive and clean session close updates', async () => {
    const first = await createWaitingWork()
    await manager.onLocalSessionUpdate({
      sessionId: first.req.sessionId!,
      status: 'closed',
      permissionCount: 0,
      archivedAt: clock + 1_000,
    })
    const archivedViaUpdate = (await manager.workOf(first.bot.id, first.req.id))[0]!
    expect(archivedViaUpdate.archivedAt).toBe(clock + 1_000)
    expect(archivedViaUpdate.status).toBe('cancelled')
    expect(archivedViaUpdate.escalatedEntryId).toBeNull()
    expect(archivedViaUpdate.escalatedSessionId).toBeNull()

    const second = await createWaitingWork()
    await manager.onLocalSessionUpdate({
      sessionId: second.req.sessionId!,
      status: 'closed',
      permissionCount: 0,
      lastTurnEndedAt: null,
      interrupted: null,
    })
    const closedCleanly = (await manager.workOf(second.bot.id, second.req.id))[0]!
    expect(closedCleanly.status).toBe('failed')
    expect(closedCleanly.escalatedEntryId).toBeNull()
    expect(closedCleanly.escalatedSessionId).toBeNull()
  })
})

describe('Resumable stop_session(cascade: false) and in-place full-grant elevation (#12653)', () => {
  it('marks stop_session(cascade: false) as resumable paused rather than cancelled and resumes via rearmForRework', async () => {
    const bot = await manager.create({
      name: 'DevBot',
      handle: 'devbot',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/repo/app', level: 'full' }],
    })
    const { sessionId: mainSessionId } = await manager.sendMain({
      botId: bot.id,
      text: 'Start work',
    })
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/repo/app',
      title: 'Pauseable task',
      prompt: 'Inspect first',
      mode: 'read-only',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    const workSessionId = req.sessionId!

    const stopId = manager.beginSessionStop({
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionId: workSessionId,
      cascade: false,
    })
    await manager.finishSessionStop({
      stopId,
      callerSessionId: mainSessionId,
      targetHostId: null,
      sessionIds: [workSessionId],
      cascade: false,
    })

    const paused = (await manager.workOf(bot.id, req.id))[0]!
    expect(paused.status).toBe('paused')
    expect(paused.endedAt).toBeNull()

    // Passive ready/cancelled session updates while paused must keep it paused.
    await manager.onLocalSessionUpdate({
      sessionId: workSessionId,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'cancelled',
    })
    expect((await manager.workOf(bot.id, req.id))[0]?.status).toBe('paused')

    // Rollback on rearmForRework restores paused cleanly.
    const handle1 = await manager.rearmForRework(null, workSessionId)
    expect(handle1).not.toBeNull()
    expect((await manager.workOf(bot.id, req.id))[0]?.status).toBe('running')
    await handle1!.rollback()
    expect((await manager.workOf(bot.id, req.id))[0]?.status).toBe('paused')

    // Re-arming and finishing a resumed turn delivers cleanly.
    clock += 1_000
    const handle2 = await manager.rearmForRework(null, workSessionId)
    expect(handle2).not.toBeNull()
    await manager.onLocalSessionUpdate({
      sessionId: workSessionId,
      status: 'running',
      permissionCount: 0,
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: workSessionId,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    expect((await manager.workOf(bot.id, req.id))[0]?.status).toBe('delivered')
  })

  it('elevates an in-flight read-only work order in place only when Bot holds an existing full grant', async () => {
    const fullBot = await manager.create({
      name: 'FullBot',
      handle: 'fullbot',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/repo/app', level: 'full' }],
    })
    const { sessionId: fullMainId } = await manager.sendMain({
      botId: fullBot.id,
      text: 'Start read-only audit',
    })
    const fullReq = await manager.dispatch({
      botId: fullBot.id,
      targetHostId: null,
      projectPath: '/repo/app',
      title: 'Audit then fix',
      prompt: 'Inspect first',
      mode: 'read-only',
      source: { kind: 'main', sessionId: fullMainId, hostId: null },
    })
    expect(effectiveBotRequestLevel(fullReq)).toBe('read')
    expect(fullReq.requestedMode).toBe('read-only')

    // Pause with cascade: false and elevate in place.
    await manager.finishSessionStop({
      callerSessionId: fullMainId,
      targetHostId: null,
      sessionIds: [fullReq.sessionId!],
      cascade: false,
    })
    expect(manager.canElevateWorkPermission(fullMainId, null, fullReq.sessionId!)).toBe(true)

    const elevated = await manager.elevateWorkPermission({
      callerSessionId: fullMainId,
      targetHostId: null,
      sessionId: fullReq.sessionId!,
      agentId: 'codex',
      mode: 'agent-full-access',
    })
    expect(elevated).toBe(true)
    const after = (await manager.workOf(fullBot.id, fullReq.id))[0]!
    expect(after.status).toBe('paused')
    expect(after.level).toBe('full')
    expect(after.scope.level).toBe('commands')
    expect(after.requestedMode).toBeUndefined()
    expect(effectiveBotRequestLevel(after)).toBe('full')
    expect(manager.workPermissionForSession(null, fullReq.sessionId!)).toEqual({
      level: 'full',
      scopeLevel: 'commands',
    })
    expect(loweredWorkCalls).toContainEqual({ sessionId: fullReq.sessionId!, level: 'full' })

    // A Bot with only a `read` grant cannot elevate a read-only work order.
    const readBot = await manager.create({
      name: 'ReadBot',
      handle: 'readbot',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/repo/app', level: 'read' }],
    })
    const { sessionId: readMainId } = await manager.sendMain({
      botId: readBot.id,
      text: 'Start read-only audit',
    })
    const readReq = await manager.dispatch({
      botId: readBot.id,
      targetHostId: null,
      projectPath: '/repo/app',
      title: 'Read-only check',
      prompt: 'Inspect',
      mode: 'read-only',
      source: { kind: 'main', sessionId: readMainId, hostId: null },
    })
    expect(manager.canElevateWorkPermission(readMainId, null, readReq.sessionId!)).toBe(false)
    expect(
      await manager.elevateWorkPermission({
        callerSessionId: readMainId,
        targetHostId: null,
        sessionId: readReq.sessionId!,
        agentId: 'codex',
        mode: 'agent-full-access',
      }),
    ).toBe(false)
    expect(effectiveBotRequestLevel((await manager.workOf(readBot.id, readReq.id))[0]!)).toBe(
      'read',
    )
  })

  it('orders visibility updates with numeric sequences, advances watermark on same value, and preserves clone sequences (#13808)', () => {
    const req = {
      id: 'req-vis-seq',
      workspace: false,
      visibility: 'bot_private',
    } as unknown as Parameters<typeof syncRequestVisibility>[0]

    expect(syncRequestVisibility(req, 'project', 2)).toBe(true)
    expect(req.visibility).toBe('project')
    // Lower sequence is ignored.
    expect(syncRequestVisibility(req, 'bot_private', 1)).toBe(false)
    expect(req.visibility).toBe('project')
    // Higher sequence applies.
    expect(syncRequestVisibility(req, 'bot_private', 3)).toBe(true)
    expect(req.visibility).toBe('bot_private')
    // Same-value update returns false but advances watermark to 5, blocking stale 4.
    expect(syncRequestVisibility(req, 'bot_private', 5)).toBe(false)
    expect(syncRequestVisibility(req, 'project', 4)).toBe(false)
    expect(req.visibility).toBe('bot_private')

    // Shallow clone tagged via tagVis retains the original object's sequence watermark.
    const olderState = tagVis({ archivedAt: 1000 }, 4)
    const clonedState = tagVis({ ...olderState, archivedAt: null }, olderState)
    expect(syncRequestVisibility(req, 'project', clonedState)).toBe(false)
    expect(req.visibility).toBe('bot_private')
    const newerState = tagVis({ archivedAt: 2000 }, 6)
    const newerClone = tagVis({ ...newerState, archivedAt: null }, newerState)
    expect(syncRequestVisibility(req, 'project', newerClone)).toBe(true)
    expect(req.visibility).toBe('project')

    // nextVisibilitySeq() advances monotonically and remoteEventWorkState inherits the event tag.
    // Use a fresh request so this block does not depend on prior hardcoded sequence numbers.
    const eventReq = {
      id: 'req-vis-event-seq',
      workspace: false,
      visibility: 'bot_private',
    } as unknown as Parameters<typeof syncRequestVisibility>[0]
    const olderEvent = {
      kind: 'session_update' as const,
      hostId: 'remote-box',
      sessionId: 'sess-1',
      status: 'running',
      permissionCount: 0,
      visibility: 'bot_private' as const,
    }
    tagVis(olderEvent)
    const newerSeq = nextVisibilitySeq()
    expect(syncRequestVisibility(eventReq, 'project', newerSeq)).toBe(true)
    expect(syncRequestVisibility(eventReq, 'bot_private', remoteEventWorkState(olderEvent))).toBe(
      false,
    )
    expect(eventReq.visibility).toBe('project')

    const freshEvent = { ...olderEvent, visibility: 'bot_private' as const }
    const freshState = remoteEventWorkState(freshEvent)
    expect(freshState.visibility).toBe('bot_private')
    expect(syncRequestVisibility(eventReq, freshState.visibility, freshState)).toBe(true)
    expect(eventReq.visibility).toBe('bot_private')
  })
})

describe('Extra-folder userSessionLevel and delivered work elevation boundaries (#13887)', () => {
  it('resolves userSessionLevel by true target source (project vs extra_folder) without widening existing grants', async () => {
    const repoDir = path.join(workspaceDir, 'repo-app')
    const worktreesDir = path.join(repoDir, '.worktrees')
    const nestedWtDir = path.join(worktreesDir, 'feature-a')
    const notesDir = path.join(workspaceDir, 'notes')
    const secretDir = path.join(workspaceDir, 'secret')
    await mkdir(nestedWtDir, { recursive: true })
    await mkdir(notesDir, { recursive: true })
    await mkdir(secretDir, { recursive: true })
    registeredProjects.push({
      path: repoDir,
      name: 'repo-app',
      missing: false,
      lastOpenedAt: 1,
      pinnedAt: null,
      archivedAt: null,
      order: null,
    })

    const bot = await manager.create({
      name: 'WorktreeBot',
      handle: 'worktreebot',
      agentId: 'codex',
      grants: [
        { kind: 'project', hostId: null, path: repoDir, level: 'read' },
        { kind: 'folder', hostId: null, path: worktreesDir, level: 'full' },
        { kind: 'folder', hostId: null, path: notesDir, level: 'full' },
      ],
    })
    const { sessionId: mainId } = await manager.sendMain({
      botId: bot.id,
      text: 'Inspect grants',
    })

    // Registered project keeps its own 'read' grant and is not widened by child folder grants.
    expect(
      manager.userSessionLevel(bot.id, mainId, null, {
        hostId: null,
        projectPath: repoDir,
      }),
    ).toBe('read')

    // Extra folder and nested worktree path resolve the 'full' extra_folder grant.
    expect(
      manager.userSessionLevel(bot.id, mainId, null, {
        hostId: null,
        projectPath: worktreesDir,
      }),
    ).toBe('full')
    expect(
      manager.userSessionLevel(bot.id, mainId, null, {
        hostId: null,
        projectPath: nestedWtDir,
      }),
    ).toBe('full')
    expect(
      manager.userSessionLevel(bot.id, mainId, null, {
        hostId: null,
        projectPath: notesDir,
      }),
    ).toBe('full')

    // Unregistered path outside grants and parent traversal remain denied.
    expect(
      manager.userSessionLevel(bot.id, mainId, null, {
        hostId: null,
        projectPath: secretDir,
      }),
    ).toBeNull()
    expect(
      manager.userSessionLevel(bot.id, mainId, null, {
        hostId: null,
        projectPath: path.join(worktreesDir, '..', '..', 'secret'),
      }),
    ).toBeNull()

    // Computer grant covers registered projects but does not widen to arbitrary unregistered folders.
    const computerBot = await manager.create({
      name: 'ComputerBot',
      handle: 'computerbot',
      agentId: 'codex',
      grants: [{ kind: 'computer', hostId: null, level: 'full' }],
    })
    const { sessionId: compMainId } = await manager.sendMain({
      botId: computerBot.id,
      text: 'Check computer scope',
    })
    expect(
      manager.userSessionLevel(computerBot.id, compMainId, null, {
        hostId: null,
        projectPath: repoDir,
      }),
    ).toBe('full')
    expect(
      manager.userSessionLevel(computerBot.id, compMainId, null, {
        hostId: null,
        projectPath: secretDir,
      }),
    ).toBeNull()

    // Remote extra_folder grant resolves even before remoteTargetsCache is populated, while
    // remote computer grant still falls back safely for a non-traversal path on cold cache.
    const remoteBot = await manager.create({
      name: 'RemoteGrantBot',
      handle: 'remotegrantbot',
      agentId: 'codex',
      grants: [
        { kind: 'project', hostId: 'host-linux', path: '/srv/app', level: 'read' },
        { kind: 'folder', hostId: 'host-linux', path: '/srv/app/.worktrees', level: 'full' },
      ],
    })
    const { sessionId: remoteMainId } = await manager.sendMain({
      botId: remoteBot.id,
      text: 'Check remote grants',
    })
    expect(
      manager.userSessionLevel(remoteBot.id, remoteMainId, null, {
        hostId: 'host-linux',
        projectPath: '/srv/app',
        platform: 'linux',
      }),
    ).toBe('read')
    expect(
      manager.userSessionLevel(remoteBot.id, remoteMainId, null, {
        hostId: 'host-linux',
        projectPath: '/srv/app/.worktrees/wt-1',
        platform: 'linux',
      }),
    ).toBe('full')
    expect(
      manager.userSessionLevel(remoteBot.id, remoteMainId, null, {
        hostId: 'host-linux',
        projectPath: '/srv/ungranted',
        platform: 'linux',
      }),
    ).toBeNull()

    const remoteComputerBot = await manager.create({
      name: 'RemoteComputerBot',
      handle: 'remotecomputerbot',
      agentId: 'codex',
      grants: [{ kind: 'computer', hostId: 'host-linux', level: 'full' }],
    })
    const { sessionId: remoteCompMainId } = await manager.sendMain({
      botId: remoteComputerBot.id,
      text: 'Check remote computer cold cache',
    })
    expect(
      manager.userSessionLevel(remoteComputerBot.id, remoteCompMainId, null, {
        hostId: 'host-linux',
        projectPath: '/srv/app',
        platform: 'linux',
      }),
    ).toBe('full')
    expect(
      manager.userSessionLevel(remoteComputerBot.id, remoteCompMainId, null, {
        hostId: 'host-linux',
        projectPath: '/srv/app/../../etc',
        platform: 'linux',
      }),
    ).toBeNull()
  })

  it('allows owner-direct Bot with full grant to elevate idle unarchived delivered work while rejecting restricted states and origins', async () => {
    const repoDir = path.join(workspaceDir, 'elevate-app')
    const worktreesDir = path.join(repoDir, '.worktrees')
    await mkdir(worktreesDir, { recursive: true })
    registeredProjects.push({
      path: repoDir,
      name: 'elevate-app',
      missing: false,
      lastOpenedAt: 1,
      pinnedAt: null,
      archivedAt: null,
      order: null,
    })

    const bot = await manager.create({
      name: 'ElevateBot',
      handle: 'elevatebot',
      agentId: 'codex',
      grants: [
        { kind: 'project', hostId: null, path: repoDir, level: 'read' },
        { kind: 'folder', hostId: null, path: worktreesDir, level: 'full' },
      ],
    })
    const { sessionId: mainId } = await manager.sendMain({
      botId: bot.id,
      text: 'Dispatch work',
    })

    // 1. Extra-folder work request that finishes cleanly (`delivered`) can be elevated while idle & unarchived.
    const deliveredReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: worktreesDir,
      title: 'Delivered extra-folder task',
      prompt: 'Audit worktree',
      mode: 'read-only',
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: deliveredReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    expect((await manager.workOf(bot.id, deliveredReq.id))[0]?.status).toBe('delivered')

    // Non-idle delivered session (running or waiting) must be rejected.
    runningSessionIds.add(deliveredReq.sessionId!)
    expect(manager.canElevateWorkPermission(mainId, null, deliveredReq.sessionId!)).toBe(false)
    runningSessionIds.delete(deliveredReq.sessionId!)

    waitingSessionIds.add(deliveredReq.sessionId!)
    expect(manager.canElevateWorkPermission(mainId, null, deliveredReq.sessionId!)).toBe(false)
    waitingSessionIds.delete(deliveredReq.sessionId!)

    // Idle & unarchived delivered session with valid full extra_folder grant succeeds.
    expect(manager.canElevateWorkPermission(mainId, null, deliveredReq.sessionId!)).toBe(true)
    const elevated = await manager.elevateWorkPermission({
      callerSessionId: mainId,
      targetHostId: null,
      sessionId: deliveredReq.sessionId!,
      agentId: 'codex',
      mode: 'agent-full-access',
    })
    expect(elevated).toBe(true)
    expect(effectiveBotRequestLevel((await manager.workOf(bot.id, deliveredReq.id))[0]!)).toBe(
      'full',
    )

    // Archived delivered session must be rejected.
    await manager.archiveRequest(deliveredReq.id)
    expect(manager.canElevateWorkPermission(mainId, null, deliveredReq.sessionId!)).toBe(false)

    // 2. Cancelled work request remains strictly rejected even with full grant.
    const cancelledReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: worktreesDir,
      title: 'Cancelled task',
      prompt: 'Audit',
      mode: 'read-only',
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    await manager.finishSessionStop({
      callerSessionId: mainId,
      targetHostId: null,
      sessionIds: [cancelledReq.sessionId!],
      cascade: true,
    })
    expect((await manager.workOf(bot.id, cancelledReq.id))[0]?.status).toBe('cancelled')
    expect(manager.canElevateWorkPermission(mainId, null, cancelledReq.sessionId!)).toBe(false)

    // 3. Project with only `read` grant cannot elevate delivered work.
    const projectOnlyReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repoDir,
      title: 'Read-only project task',
      prompt: 'Audit',
      mode: 'read-only',
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: projectOnlyReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    expect((await manager.workOf(bot.id, projectOnlyReq.id))[0]?.status).toBe('delivered')
    expect(manager.canElevateWorkPermission(mainId, null, projectOnlyReq.sessionId!)).toBe(false)

    // 4. Workspace, routine, and outside (channel) delivered work remain strictly rejected.
    const workspaceReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'Workspace task',
      prompt: 'Notes',
      mode: 'read-only',
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: workspaceReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    expect(manager.canElevateWorkPermission(mainId, null, workspaceReq.sessionId!)).toBe(false)

    const routineReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: worktreesDir,
      title: 'Routine task',
      prompt: 'Scheduled audit',
      mode: 'read-only',
      source: { kind: 'routine', routineId: 'rt-1', runId: 'run-1' },
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: routineReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    expect(manager.canElevateWorkPermission(mainId, null, routineReq.sessionId!)).toBe(false)

    const outsideReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: worktreesDir,
      title: 'Channel task',
      prompt: 'External audit',
      mode: 'read-only',
      source: { kind: 'channel', channelKey: 'slack', channelTitle: 'Slack' },
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: outsideReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    expect(manager.canElevateWorkPermission(mainId, null, outsideReq.sessionId!)).toBe(false)
  })
})

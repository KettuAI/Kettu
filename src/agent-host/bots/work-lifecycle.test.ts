// Targeted tests for Bot work lifecycle fixes (#12284, #12665, #12653):
// - Per-model service tier resolution during Bot work-session launch (#12284)
// - Clearing waiting_user / escalation state and settling pending permissions across archive,
//   close, and detach paths (#12665)
// - Resumable paused state on stop_session(cascade: false) and in-place permission elevation
//   under an existing full Bot grant (#12653)

import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentOptions } from '@shared/agent-host'
import { effectiveBotRequestLevel } from '@shared/bot-grants'
import type { BotGrant, BotGrantLevel, BotRequest } from '@shared/bots'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import type { BotWorkPermissionSnapshot } from '../sessions/deps'
import { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import { canElevateBotWorkRequest } from './work-lifecycle'

let tmpDir: string
let manager: BotManager
let clock: number
let nextSessionSeq: number
let createdWorkSessions: Parameters<BotSessionBridge['createWorkSession']>[0][]
let settledEntries: { mainSessionId: string; requestId: string; result: unknown }[]
let autoInboxResolved: string[][]
let loweredWorkCalls: { sessionId: string; level: string }[]
/** Whether a session can be put at the level it is asked to. */
let sessionFollows: boolean
/** What happens while a raise looks whether the project has a repository. */
let whileLooking: (() => Promise<unknown>) | undefined
let cachedAgentOptions: Partial<Record<AgentId, AgentOptions>>
let platform: Platform
let projectPaths: string[]
let remote: BotManagerDeps['remote']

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
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-work-lifecycle-'))
  clock = 1_700_000_000_000
  nextSessionSeq = 0
  createdWorkSessions = []
  settledEntries = []
  autoInboxResolved = []
  loweredWorkCalls = []
  sessionFollows = true
  whileLooking = undefined
  cachedAgentOptions = {}
  platform = 'darwin'
  projectPaths = ['/repo/app']
  remote = undefined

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
    hasRepository: async () => {
      await whileLooking?.()
      return false
    },
    lowerBotWork: vi.fn(async (sessionId, level) => {
      loweredWorkCalls.push({ sessionId, level })
      return sessionFollows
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
    isSessionRunning: () => false,
    upsertReceiptJob: vi.fn(),
    refreshRelease: vi.fn(),
    addHandoffEntry: vi.fn(() => 'handoff-1'),
    updateHandoffEntry: vi.fn(),
  }

  manager = new BotManager({
    userDataPath: tmpDir,
    get platform() {
      return platform
    },
    hostName: () => 'Desk',
    settings: () => DEFAULT_SETTINGS,
    projects: () =>
      projectPaths.map((projectPath) => ({
        path: projectPath,
        name: path.basename(projectPath),
        missing: false,
        lastOpenedAt: 1,
        pinnedAt: null,
        archivedAt: null,
        order: null,
      })),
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
      },
    ],
    agentOptions: (agentId: AgentId) => cachedAgentOptions[agentId] ?? null,
    sessions: bridge,
    get remote() {
      return remote
    },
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
    expect(await manager.canElevateWorkPermission(fullMainId, null, fullReq.sessionId!)).toBe(true)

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
    expect(await manager.canElevateWorkPermission(readMainId, null, readReq.sessionId!)).toBe(false)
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
})

describe('Permission of delivered work in a switch (#13887)', () => {
  let root: string

  beforeEach(async () => {
    platform = process.platform as Platform
    // Apart from the app's own data, which no Bot may be granted.
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-work-folders-')))
    projectPaths = []
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const grant = (kind: 'folder' | 'project', at: string, level: BotGrantLevel) =>
    ({ kind, hostId: null, path: at, level }) as BotGrant

  /** Work in `at` that has reported back, with the chat that asked for it. */
  async function delivered(grants: BotGrant[], at: string, mode: string) {
    const bot = await manager.create({ name: 'Dev', handle: 'dev', agentId: 'codex', grants })
    const mainId = await manager.ensureMainSession(bot.id)
    const order = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: at,
      title: 'Job',
      prompt: 'Start',
      mode,
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    const workId = order.sessionId!
    const update = { sessionId: workId, permissionCount: 0 }
    await manager.onLocalSessionUpdate({ ...update, status: 'running' })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      ...update,
      status: 'ready',
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    const now = async () => (await manager.workOf(bot.id, order.id))[0]!
    expect((await now()).status).toBe('delivered')
    return {
      bot,
      workId,
      now,
      canElevate: () => manager.canElevateWorkPermission(mainId, null, workId),
      switchLevel: () => manager.workSwitchLevel(mainId, null, workId),
      raise: () =>
        manager.elevateWorkPermission({
          callerSessionId: mainId,
          targetHostId: null,
          sessionId: workId,
          agentId: 'codex',
          mode: 'agent-full-access',
        }),
    }
  }

  it('reads the folder grant and raises the order, until the grant is gone', async () => {
    const job = path.join(root, 'worktrees', 'job')
    await mkdir(job, { recursive: true })
    const work = await delivered([grant('folder', path.dirname(job), 'full')], job, 'read-only')
    expect((await work.now()).extraFolder).toBe(true)
    // Raising is asked for; the order's own level holds until then.
    expect(await work.switchLevel()).toBe('read')
    expect(await work.canElevate()).toBe(true)
    expect(await work.raise()).toBe(true)
    expect(await work.switchLevel()).toBe('full')

    await manager.update(work.bot.id, { grants: [grant('folder', path.dirname(job), 'read')] })
    expect(await work.canElevate()).toBe(false)
    expect(await work.switchLevel()).toBe('read')

    await manager.update(work.bot.id, { grants: [] })
    expect(await work.canElevate()).toBe(false)
    expect(await work.switchLevel()).not.toBe('full')
  })

  it('leaves the order as it is when its session cannot follow', async () => {
    const job = path.join(root, 'job')
    await mkdir(job)
    const work = await delivered([grant('folder', job, 'full')], job, 'read-only')
    const before = { ...(await work.now()) }
    sessionFollows = false
    expect(await work.raise()).toBe(false)
    expect(await work.now()).toEqual(before)

    sessionFollows = true
    const store = manager as unknown as { persistRequests(): Promise<void> }
    const saving = vi.spyOn(store, 'persistRequests').mockRejectedValue(new Error('disk full'))
    loweredWorkCalls = []
    await expect(work.raise()).rejects.toThrow('disk full')
    expect(loweredWorkCalls).toEqual([])
    saving.mockRestore()
    expect(await work.now()).toEqual(before)

    expect(await work.raise()).toBe(true)
    // It had no copy of its own, so it now changes the folder itself.
    expect(await work.now()).toMatchObject({ level: 'full', worktree: false, inPlace: true })
    // Asked again, there is nothing left to raise, which is no refusal.
    expect(await work.raise()).toBe(true)
  })

  it('does not raise under a grant that was lowered while the raise was looked at', async () => {
    const app = path.join(root, 'app')
    await mkdir(app)
    projectPaths = [app]
    const work = await delivered([grant('project', app, 'full')], app, 'read-only')
    whileLooking = () => manager.update(work.bot.id, { grants: [grant('project', app, 'read')] })
    expect(await work.raise()).toBe(false)
    expect(await work.now()).toMatchObject({ level: 'read', worktree: false })
    expect((await work.now()).inPlace).toBeUndefined()
    expect(loweredWorkCalls).toEqual([])
  })

  it('lets only one of two raises at once change the folder', async () => {
    const app = path.join(root, 'app')
    await mkdir(app)
    projectPaths = [app]
    const grants = [grant('project', app, 'full')]
    const bot = await manager.create({ name: 'Dev', handle: 'dev', agentId: 'codex', grants })
    const mainId = await manager.ensureMainSession(bot.id)
    const look = (title: string) =>
      manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: app,
        title,
        prompt: 'Look',
        mode: 'read-only',
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
    const works = [await look('One'), await look('Two')]
    // Both have found the folder free by the time either goes on.
    let looking = 0
    let bothLook!: () => void
    const both = new Promise<void>((resolve) => (bothLook = resolve))
    whileLooking = () => {
      looking += 1
      if (looking === works.length) bothLook()
      return both
    }
    const raises = works.map(({ sessionId }) =>
      manager.elevateWorkPermission({
        callerSessionId: mainId,
        targetHostId: null,
        sessionId: sessionId!,
        agentId: 'codex',
        mode: 'agent-full-access',
      }),
    )
    const outcomes = await Promise.allSettled(raises)
    expect(outcomes).toContainEqual({ status: 'fulfilled', value: true })
    expect(outcomes).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'busy' }),
    })
    const orders = await manager.workOf(bot.id)
    const levels = works.map(({ id }) => orders.find((order) => order.id === id)!.level)
    expect(levels.sort()).toEqual(['full', 'read'])
  })

  it('does not take the wider grant of a project around the one the folder is in', async () => {
    const outer = path.join(root, 'outer')
    const inner = path.join(outer, 'inner')
    const job = path.join(inner, 'job')
    await mkdir(job, { recursive: true })
    projectPaths = [outer, inner]
    const grants = [grant('project', outer, 'full'), grant('project', inner, 'read')]
    const work = await delivered(grants, job, 'read-only')
    expect(await work.canElevate()).toBe(false)
    expect(await work.raise()).toBe(false)
    expect(await work.switchLevel()).toBe('read')
  })

  it('holds work on another computer to its level, and does not raise it once delivered', async () => {
    const host = { hostId: 'far', name: 'Far', platform: 'linux', online: true, self: false }
    const codex = { id: 'codex', name: 'Codex', ready: true, mcp: true }
    const target = { ...host, projects: [{ path: '/srv/app', name: 'app' }], agents: [codex] }
    remote = async (call) => {
      if (call.kind === 'list_targets') return { ok: true, data: [target] }
      if (call.kind !== 'dispatch_session') return { ok: true, data: null }
      return { ok: true, data: { sessionId: 'far-1', branch: null, worktree: false } }
    }
    const grants = [{ ...grant('project', '/srv/app', 'full'), hostId: 'far' }] as BotGrant[]
    const bot = await manager.create({ name: 'Dev', handle: 'dev', agentId: 'codex', grants })
    const mainId = await manager.ensureMainSession(bot.id)
    const order = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'far',
      projectPath: '/srv/app',
      title: 'Job',
      prompt: 'Start',
      mode: 'read-only',
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    const update = { kind: 'session_update', hostId: 'far', sessionId: 'far-1' } as const
    const state = { permissionCount: 0, error: null, branch: null }
    await manager.onRemoteEvent({ ...update, ...state, status: 'running' })
    clock += 1_000
    await manager.onRemoteEvent({
      ...update,
      ...state,
      status: 'ready',
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    const now = async () => (await manager.workOf(bot.id, order.id))[0]!
    expect((await now()).status).toBe('delivered')
    expect(await manager.workSwitchLevel(mainId, 'far', 'far-1')).toBe('read')
    expect(await manager.canElevateWorkPermission(mainId, 'far', 'far-1')).toBe(false)

    // Work in the Bot's own folder, left there when the Bot moved here.
    manager['requests'].get(order.id)!.workspace = true
    expect(await manager.workSwitchLevel(mainId, 'far', 'far-1')).toBe('read')
  })

  it('refuses a folder that has become a link out of the granted one', async () => {
    const job = path.join(root, 'worktrees', 'job')
    const outside = path.join(root, 'outside')
    await mkdir(job, { recursive: true })
    await mkdir(outside)
    const work = await delivered([grant('folder', path.dirname(job), 'full')], job, 'read-only')
    await rename(job, path.join(root, 'moved'))
    await symlink(outside, job, process.platform === 'win32' ? 'junction' : 'dir')
    expect(await work.canElevate()).toBe(false)
    expect(await work.switchLevel()).toBe('read')
  })

  it('raises only open work and delivered work of its own on this computer', async () => {
    const job = path.join(root, 'job')
    await mkdir(job)
    const work = await delivered([grant('folder', job, 'full')], job, 'read-only')
    const allows = (
      changes: Partial<BotRequest>,
      params: Partial<Parameters<typeof canElevateBotWorkRequest>[0]> = {},
    ) =>
      canElevateBotWorkRequest({
        bot: work.bot,
        request: { ...order, ...changes },
        grant: 'full',
        isOwnerDirectChat: true,
        isFromOutside: false,
        ...params,
      })
    const order = await work.now()
    expect(allows({})).toBe(true)
    for (const status of ['running', 'paused'] as const) expect(allows({ status })).toBe(true)
    for (const status of ['cancelled', 'failed', 'expired'] as const) {
      expect(allows({ status })).toBe(false)
    }
    expect(allows({ archivedAt: 1 })).toBe(false)
    expect(allows({ supersededBy: 'req_next' })).toBe(false)
    expect(allows({ targetHostId: 'far' })).toBe(false)
    expect(allows({ targetHostId: 'far', status: 'paused' })).toBe(true)
    expect(allows({ workspace: true })).toBe(false)
    expect(allows({ handoffOrigin: 'outside' })).toBe(false)
    expect(allows({ handoffOrigin: 'routine' })).toBe(false)
    expect(allows({ source: { kind: 'routine' } })).toBe(false)
    expect(allows({ botId: 'other' })).toBe(false)
    expect(allows({}, { isFromOutside: true })).toBe(false)
    expect(allows({}, { isOwnerDirectChat: false })).toBe(false)
    expect(allows({}, { grant: 'commands' })).toBe(false)
    expect(allows({}, { grant: null })).toBe(false)
  })
})

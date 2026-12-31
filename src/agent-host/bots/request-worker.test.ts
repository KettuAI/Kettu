// A work request names the agent, model and level its session runs on now (#10743): real sessions
// and Bots together, with stand-in agents.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { effectiveBotRequestLevel } from '@shared/bot-grants'
import { workerOfSummary } from '@shared/bot-worker'
import type { BotRemoteCall, BotRequest, BotWorkSessionState } from '@shared/bots'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentManager } from '../agents'
import { AgentRequestError, type AgentConnection } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import {
  elevateWorkPermission,
  noteWorker,
  RequestWorkers,
  workPermissionCeiling,
} from './request-worker'
import { BotStorage } from './storage'

const MODELS: Partial<Record<AgentId, string[]>> = {
  'claude-code': ['opus', 'sonnet'],
  codex: ['gpt-a', 'gpt-b'],
}
const REMOTE = 'host-b'

let dir: string
let stops: (() => Promise<void>)[]

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-request-worker-'))
  await mkdir(path.join(dir, 'app'))
  stops = []
})

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

const stateOf = (summary: SessionSummary): BotWorkSessionState => ({
  status: summary.status,
  permissionCount: summary.permissionCount,
  error: null,
  lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
  lastTurnReason: summary.lastTurn?.reason ?? null,
  workPending: false,
  ...workerOfSummary(summary),
})

async function start(over: { remote?: (call: BotRemoteCall) => unknown } = {}) {
  const chosen = new Map<string, Record<string, string>>()
  let failNext = false
  let seq = 0
  const configOf = (agentId: AgentId, id: string): ConfigOption[] => {
    const models = MODELS[agentId]!
    const picks = chosen.get(id) ?? {}
    const option = (
      name: string,
      category: ConfigOption['category'],
      values: string[],
    ): ConfigOption => ({
      id: name,
      name,
      category,
      type: 'select',
      value: picks[name] ?? values[0]!,
      choices: values.map((value) => ({ value, name: value })),
    })
    return [option('model', 'model', models), option('effort', 'thought_level', ['high', 'low'])]
  }
  const runtimes = new Map(
    (Object.keys(MODELS) as AgentId[]).map((agentId) => {
      const connection: Partial<AgentConnection> = {
        isClosed: false,
        newSession: async () => {
          const sessionId = `${agentId}-${++seq}`
          return { sessionId, config: configOf(agentId, sessionId) }
        },
        resumeSession: async (sessionId) => ({ sessionId, config: configOf(agentId, sessionId) }),
        setConfigOption: async (sessionId, id, value) => {
          chosen.set(sessionId, { ...chosen.get(sessionId), [id]: String(value) })
          return configOf(agentId, sessionId)
        },
        prompt: async () => {
          if (failNext) {
            failNext = false
            throw new AgentRequestError('agent_error', 'The agent stopped')
          }
          return { stopReason: 'end_turn', tokens: null, models: [] }
        },
        cancel: async () => {},
        register: () => {},
        unregister: () => {},
        reopen: () => {},
        closeSession: async () => {},
      }
      const init = { capabilities: { resumeSession: true, closeSession: true } }
      return [agentId, { init, connection }] as const
    }),
  )
  let bots: BotManager | null = null
  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => runtimes.has(id),
      name: (id: AgentId) => id,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: { steering: false }, signIn: 'signed-in', limits: [] }),
      whileOpening: (_agentId: string, opening: Promise<unknown>) => opening,
      runtime: (id: AgentId) => runtimes.get(id),
      ensureReady: async (id: AgentId) => runtimes.get(id)!,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false, create: async () => dir } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy(
      {
        summary: (summary: SessionSummary) =>
          void bots?.onLocalSessionUpdate({
            sessionId: summary.id,
            ...stateOf(summary),
            worker: workerOfSummary(summary),
          }),
      },
      { get: (own, key) => Reflect.get(own, key) ?? (() => {}) },
    ) as unknown as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  stops.push(async () => {
    sessions.shutdown()
    await sessions.flush()
  })
  await sessions.load()

  const bridge: Partial<BotSessionBridge> = {
    createMainSession: async () => ({ sessionId: 'main' }),
    createWorkSession: async ({ agentId, model, effort, prompt }) => {
      const { id } = await sessions.create({
        agentId,
        projectPath: path.join(dir, 'app'),
        prompt: [{ type: 'text', text: prompt }],
        options: { ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
      })
      return { sessionId: id, branch: null }
    },
    workState: (id) => (sessions.has(id) ? stateOf(sessions.summary(id)) : null),
    isSessionRunning: () => false,
    readLatestReply: async () => 'Done.',
    sendMessage: async () => {},
    deliverReport: async () => true,
    countBotWorkSessions: () => 0,
    upsertReceiptJob: vi.fn(),
    refreshRelease: () => {},
  }
  const shown: BotRequest[] = []
  bots = new BotManager({
    userDataPath: dir,
    platform: 'darwin',
    hostName: () => 'Desk',
    settings: () => DEFAULT_SETTINGS,
    projects: () => [{ path: path.join(dir, 'app'), name: 'app', missing: false, lastOpenedAt: 1 }],
    agents: () =>
      [...runtimes.keys()].map((id) => ({
        id,
        name: id,
        registered: true,
        disabled: false,
        found: true,
        state: 'ready',
        kettuServer: { runs: true },
        signIn: 'signed-in',
        capabilities: { mcp: true, resumeSession: true },
      })),
    sessions: bridge,
    emit: (event: { type: string; request?: BotRequest }) => {
      if (event.type === 'bot.request') shown.push(structuredClone(event.request!))
    },
    log: () => {},
    now: () => Date.now(),
    remote: async (call: BotRemoteCall) => {
      const data = over.remote?.(call)
      return data
        ? { ok: true, data }
        : { ok: false, code: 'offline', message: 'That computer is offline.' }
    },
  } as unknown as BotManagerDeps)
  const made = bots
  stops.push(() => made.dispose())
  await made.load()
  const settled = (id: string, agentId: AgentId) =>
    vi.waitFor(() => {
      expect(sessions.summary(id)).toMatchObject({ agentId, status: 'ready' })
      expect(sessions.summary(id).lastTurn).toBeTruthy()
    })
  return { bots: made, sessions, shown, settled, fail: () => (failNext = true) }
}

async function handOut(h: Awaited<ReturnType<typeof start>>) {
  const bot = await h.bots.create({
    name: 'Helper',
    handle: 'helper',
    agentId: 'claude-code',
    grants: [{ kind: 'project', hostId: null, path: path.join(dir, 'app'), level: 'commands' }],
  })
  const { id } = await h.bots.dispatch({
    botId: bot.id,
    targetHostId: null,
    projectPath: path.join(dir, 'app'),
    title: 'Tidy the notes',
    prompt: 'Tidy the notes',
    model: 'opus',
    effort: 'high',
  })
  const sessionId = await vi.waitFor(async () => {
    const work = (await h.bots.workOf(bot.id)).find((r) => r.id === id)
    expect(work?.sessionId).toBeTruthy()
    return work!.sessionId!
  })
  await h.settled(sessionId, 'claude-code')
  const read = async () => (await h.bots.workOf(bot.id, id)).find((r) => r.id === id)!
  return { botId: bot.id, id, sessionId, read }
}

const stored = (over: Partial<BotRequest>): BotRequest => ({
  id: 'req_old',
  botId: 'bot',
  title: 'Older work',
  prompt: 'Work',
  source: { kind: 'main' },
  targetHostId: null,
  targetHostName: 'Desk',
  targetPlatform: 'darwin',
  projectPath: '/work/app',
  projectName: 'app',
  agentId: 'claude-code',
  model: 'opus',
  effort: 'high',
  scope: { level: 'commands', web: true },
  worktree: false,
  branch: null,
  sessionId: 'gone',
  status: 'delivered',
  summary: 'Done.',
  error: null,
  dedupKey: null,
  createdAt: 1_000,
  updatedAt: 1_000,
  startedAt: 1_000,
  endedAt: 1_000,
  archivedAt: null,
  ...over,
})

it('follows a switch by hand', async () => {
  const h = await start()
  const { sessionId, id, read } = await handOut(h)
  expect(await read()).toMatchObject({ agentId: 'claude-code', model: 'opus', effort: 'high' })
  await h.sessions.switchAgent({
    sessionId,
    agentId: 'codex',
    options: { model: 'gpt-b', effort: 'low' },
    content: [{ type: 'text', text: 'Go on' }],
  })
  await h.settled(sessionId, 'codex')
  await vi.waitFor(async () =>
    expect(await read()).toMatchObject({ agentId: 'codex', model: 'gpt-b', effort: 'low' }),
  )
  // No client was ever told of the new agent beside the old one's model.
  const told = h.shown.filter((request) => request.id === id && request.agentId === 'codex')
  expect(told.length).toBeGreaterThan(0)
  expect(told.every((request) => request.model !== 'opus')).toBe(true)
})

it('follows a retry with another agent', async () => {
  const h = await start()
  const { sessionId, read } = await handOut(h)
  h.fail()
  await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Once more' }]).catch(() => {})
  await vi.waitFor(() => expect(h.sessions.summary(sessionId).lastTurn?.reason).toBe('failed'))
  await h.sessions.retry(sessionId, undefined, {
    agentId: 'codex',
    options: { model: 'gpt-a', effort: 'low' },
    provider: null,
  })
  await h.settled(sessionId, 'codex')
  await vi.waitFor(async () =>
    expect(await read()).toMatchObject({ agentId: 'codex', model: 'gpt-a', effort: 'low' }),
  )
})

it('follows a change of the model alone', async () => {
  const h = await start()
  const { sessionId, read } = await handOut(h)
  await h.sessions.setConfigOption(sessionId, 'model', 'sonnet')
  await vi.waitFor(async () =>
    expect(await read()).toMatchObject({ agentId: 'claude-code', model: 'sonnet' }),
  )
})

it('follows a switch to a stand-in account, while its turn runs already', () => {
  const request = stored({ requestedMode: 'acceptEdits', serviceTier: 'fast' })
  const seen = { agentId: 'claude-code~2' as AgentId, model: 'opus', effort: null }
  expect(noteWorker(request, { ...seen, lastTurnEndedAt: null })).toBe(true)
  expect(request).toMatchObject({ agentId: 'claude-code~2', model: 'opus' })
  expect(request.effort).toBeUndefined()
  // Another account of the same agent knows the same modes and speeds.
  expect(request).toMatchObject({ requestedMode: 'acceptEdits', serviceTier: 'fast' })
})

it('keeps what was asked for until the first turn ends', () => {
  const request = stored({ status: 'running' })
  const agentId: AgentId = 'claude-code'
  expect(noteWorker(request, { agentId, model: 'sonnet', effort: null })).toBe(false)
  expect(request).toMatchObject({ model: 'opus', effort: 'high' })
  expect(noteWorker(request, { agentId, model: 'sonnet', lastTurnEndedAt: 2 })).toBe(true)
  expect(request.model).toBe('sonnet')
})

it('never lets work go further because its agent changed', () => {
  for (const requestedMode of ['plan', 'acceptEdits', 'auto', 'dontAsk', 'manual', 'something']) {
    for (const agentId of ['codex', 'pi', 'antigravity'] as const) {
      const request = stored({ level: 'commands', requestedMode, serviceTier: 'fast' })
      const before = effectiveBotRequestLevel(request)
      noteWorker(request, { agentId, model: null })
      expect(effectiveBotRequestLevel(request)).toBe(before)
      expect(request.requestedMode).toBeUndefined()
      expect(request.serviceTier).toBeUndefined()
    }
  }
})

it('puts older records right that were switched before', async () => {
  const first = await start()
  const { sessionId, botId, id } = await handOut(first)
  await first.sessions.switchAgent({
    sessionId,
    agentId: 'codex',
    options: { model: 'gpt-b', effort: 'low' },
    content: [{ type: 'text', text: 'Go on' }],
  })
  await first.settled(sessionId, 'codex')
  for (const stop of stops.splice(0).reverse()) await stop()
  const old = stored({ id, botId, sessionId, projectPath: path.join(dir, 'app') })
  await new BotStorage(dir, () => {}).saveRequests([old])

  const second = await start()
  const now = { agentId: 'codex', model: 'gpt-b', effort: 'low' }
  const { requests } = await second.bots.list()
  expect(requests.find((r) => r.id === id)).toMatchObject(now)
  expect((await second.bots.workOf(botId)).find((r) => r.id === id)).toMatchObject(now)
})

it('follows work on another computer, and asks it about older records', async () => {
  const worker = { agentId: 'codex' as AgentId, model: 'gpt-b', effort: 'low' }
  const state = { status: 'ready', permissionCount: 0, error: null, workPending: false }
  const h = await start({
    remote: (call) =>
      call.kind === 'session_state' && { ...state, ...worker, lastTurnEndedAt: 1_000 },
  })
  const bot = await h.bots.create({
    name: 'Helper',
    handle: 'helper',
    agentId: 'claude-code',
    grants: [],
  })
  const elsewhere = { botId: bot.id, targetHostId: REMOTE, targetHostName: 'Laptop' }
  for (const stop of stops.splice(0).reverse()) await stop()
  await new BotStorage(dir, () => {}).saveRequests([
    stored({ ...elsewhere, id: 'req_asked', sessionId: 'far-1' }),
    stored({ ...elsewhere, id: 'req_told', sessionId: 'far-2' }),
  ])

  const offline = await start()
  await offline.bots.onRemoteEvent({
    kind: 'session_update',
    hostId: REMOTE,
    sessionId: 'far-2',
    ...state,
    ...worker,
    lastTurnEndedAt: 1_000,
  })
  const kept = await offline.bots.workOf(bot.id)
  expect(kept.find((r) => r.id === 'req_told')).toMatchObject(worker)
  expect(kept.find((r) => r.id === 'req_asked')).toMatchObject({ agentId: 'claude-code' })
  for (const stop of stops.splice(0).reverse()) await stop()

  const online = await start({
    remote: (call) =>
      call.kind === 'session_state' && { ...state, ...worker, lastTurnEndedAt: 1_000 },
  })
  const asked = await online.bots.workOf(bot.id, 'req_asked')
  expect(asked.find((r) => r.id === 'req_asked')).toMatchObject(worker)
})

it('asks another computer once about a session it no longer has, and again when it was away', async () => {
  const gone = stored({ id: 'req_gone', targetHostId: REMOTE })
  const away = stored({ id: 'req_away', targetHostId: REMOTE })
  const asked: string[] = []
  const workers = new RequestWorkers({
    requests: new Map([gone, away].map((request) => [request.id, request])),
    localState: () => null,
    remoteState: async (request) => {
      asked.push(request.id)
      return request === gone ? 'gone' : null
    },
    changed: () => {},
  })
  await workers.catchUpRemote([gone, away])
  await workers.catchUpRemote([gone, away])
  expect(asked).toEqual(['req_gone', 'req_away', 'req_away'])
  expect(gone).toMatchObject({ agentId: 'claude-code', model: 'opus' })
})

it('elevates a read-only work order permission ceiling in place without narrowing (#12653)', () => {
  const req = stored({
    agentId: 'codex',
    level: 'read',
    scope: { level: 'read', web: true },
    requestedMode: 'read-only',
    status: 'paused',
  })
  expect(workPermissionCeiling(req)).toBe('read')

  // Elevate to commands (agent): raises level & scope and records new mode.
  expect(elevateWorkPermission(req, { agentId: 'codex', mode: 'agent', maxLevel: 'full' })).toBe(
    true,
  )
  expect(req.level).toBe('commands')
  expect(req.scope.level).toBe('commands')
  expect(req.requestedMode).toBe('agent')
  expect(workPermissionCeiling(req)).toBe('commands')

  // Attempting to "elevate" to a narrower mode is a no-op.
  expect(
    elevateWorkPermission(req, { agentId: 'codex', mode: 'read-only', maxLevel: 'full' }),
  ).toBe(false)
  expect(workPermissionCeiling(req)).toBe('commands')

  // Elevate to full-access: raises level to full and clears requestedMode.
  expect(
    elevateWorkPermission(req, { agentId: 'codex', mode: 'agent-full-access', maxLevel: 'full' }),
  ).toBe(true)
  expect(req.level).toBe('full')
  expect(req.scope.level).toBe('commands')
  expect(req.requestedMode).toBeUndefined()
  expect(workPermissionCeiling(req)).toBe('full')
  expect(effectiveBotRequestLevel(req)).toBe('full')
})

it('raises a read-only order for the mode an unranked agent works freely in (#13887)', () => {
  const order = () => stored({ agentId: 'opencode', level: 'read', requestedMode: 'plan' })
  const raised = order()
  expect(elevateWorkPermission(raised, { agentId: 'opencode', mode: 'build' })).toBe(true)
  expect(raised.level).toBe('full')
  expect(raised.requestedMode).toBeUndefined()
  // Matched to the offered mode in any case, so the order counts it alike.
  expect(elevateWorkPermission(order(), { agentId: 'opencode', mode: 'Build' })).toBe(true)
  // The same id is a narrower mode on ZCode.
  expect(elevateWorkPermission(order(), { agentId: 'zcode', mode: 'build' })).toBe(false)
  expect(elevateWorkPermission(order(), { agentId: 'opencode', mode: 'plan' })).toBe(false)
})

it('keeps the full level of work an unranked agent began in its widest mode (#13887)', () => {
  const ceiling = (agentId: AgentId, requestedMode: string) =>
    workPermissionCeiling(stored({ agentId, level: 'full', requestedMode }))
  expect(ceiling('opencode', 'build')).toBe('full')
  expect(ceiling('cline', 'act')).toBe('full')
  expect(ceiling('zcode', 'build')).toBe('commands')
  const levelAfter = (requestedMode: string) => {
    const request = stored({ agentId: 'opencode', level: 'full', requestedMode })
    expect(noteWorker(request, { agentId: 'claude-code', model: 'opus' })).toBe(true)
    expect(request.requestedMode).toBeUndefined()
    return request.level
  }
  expect(levelAfter('build')).toBe('full')
  expect(levelAfter('plan')).toBe('read')
  expect(levelAfter('docs')).toBe('commands')
})

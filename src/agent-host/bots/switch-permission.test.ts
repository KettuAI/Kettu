// What `switch_session_agent` leaves a Bot's own work with, with real sessions, Bots and tools
// together: finished work in a granted folder keeps its full access from agent to agent, and
// read-only work goes further only when the call asks for it (#13887).

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentStatus, SessionSummary } from '@shared/agent-host'
import { effectiveBotRequestLevel } from '@shared/bot-grants'
import type { BotGrant, BotGrantLevel, BotRequest } from '@shared/bots'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { DEFAULT_STARTED_LIMITS } from '@shared/started-sessions'
import type { AgentId, ConfigOption } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import { AgentRequestError, type AgentConnection, type SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError } from '../errors'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps } from '../session-tools/types'
import { inThreadWorker } from '../testing/thread-worker'
import { ThreadStore } from '../threads/store'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import type { Live } from '../sessions/live'
import { returnedFile, sessionsFile } from '../storage'
import { BotManager } from './manager'
import { BotWorkUserSends } from './user-send'
import { setWorkLevel } from './work-levels'
import { workStateOf } from './work-state'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'

const PLATFORM = process.platform as Platform
/** How long an answer to a decision card can be taken back before it is sent. */
const UNDO_MS = 200
const MODES: Partial<Record<AgentId, string[]>> = {
  'claude-code': ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'],
  opencode: ['build', 'plan'],
  kimi: ['default', 'auto', 'yolo'],
  // Its permission modes are off, so it has none to choose from.
  pi: [],
}
const AGENTS = Object.keys(MODES) as AgentId[]
type SessionsFileStore = ReturnType<typeof sessionsFile>
type LiveField = 'thread' | 'routineScope' | 'routineMode' | 'record' | 'taskPermission'

let dir: string
let folder: string
let stop: (() => Promise<void>) | null = null
/** Where threads are kept, for a test that has a session come back with its own. */
let threads: ThreadStore | null = null
/** The mode of each agent's own session, which outlives a restart of the host. */
let modeOf: Map<string, string>
let acp = 0

beforeEach(async () => {
  modeOf = new Map()
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-switch-permission-')))
  folder = path.join(dir, 'worktrees', 'job')
  await mkdir(folder, { recursive: true })
})

afterEach(async () => {
  await stop?.()
  stop = null
  await threads?.close()
  threads = null
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

type Host = Awaited<ReturnType<typeof startHost>>

async function startHost() {
  const config = (agentId: AgentId, id = ''): ConfigOption[] => {
    const modes = MODES[agentId]!
    if (modes.length === 0) return []
    return [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: modeOf.get(id) ?? modes[0]!,
        choices: modes.map((value) => ({ value, name: value })),
      },
    ]
  }
  /** The prompts the agents got, with their mode and what the work order said by then. */
  const seen: { text: string; mode: string; level: string | undefined }[] = []
  let clock = 0
  let cancels = 0
  const runtimeOf = (agentId: AgentId) => ({
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection: {
      isClosed: false,
      newSession: async () => {
        await hooks.opens?.()
        const sessionId = `${agentId}-${++acp}`
        return { sessionId, config: config(agentId, sessionId) }
      },
      resumeSession: async (sessionId) => ({ sessionId, config: config(agentId, sessionId) }),
      setConfigOption: async (id, option, value) => {
        if (option === 'mode' && hooks.keepsMode) throw new Error('The agent keeps its mode')
        if (option === 'mode') modeOf.set(id, String(value))
        return config(agentId, id)
      },
      prompt: async (id, blocks) => {
        const text = blocks.map((block) => ('text' in block ? block.text : '')).join('')
        const level = workId ? bots.workPermissionForSession(null, workId)?.level : undefined
        seen.push({ text, mode: modeOf.get(id) ?? MODES[agentId]![0]!, level })
        hooks.runs?.(text)
        const before = cancels
        await hooks.works?.(text)
        const stopReason = cancels > before ? 'cancelled' : 'end_turn'
        return { stopReason, tokens: null, models: [] }
      },
      cancel: async () => {
        cancels += 1
        hooks.stopped?.()
      },
      steer: async () => hooks.steers?.() ?? 'steered',
      register: (_id, target) => void (hooks.target = target),
      unregister: () => {},
      reopen: () => {},
      closeSession: async () => {},
    } as Partial<AgentConnection>,
  })
  const runtimes = new Map(AGENTS.map((id) => [id, runtimeOf(id)]))
  const statuses = AGENTS.map((id) => ({
    id,
    name: id,
    harnessId: id,
    harnessName: id,
    state: 'ready',
    signIn: 'signed-in',
    capabilities: {},
    kettuServer: { runs: true },
  })) as unknown as AgentStatus[]
  const options = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await options.load()
  for (const id of AGENTS) options.started(id, config(id))

  const stateOf = (summary: SessionSummary) => ({
    ...workStateOf(summary),
    agentId: summary.agentId,
  })
  const events = {
    summary: (summary: SessionSummary) =>
      void bots.onLocalSessionUpdate({
        sessionId: summary.id,
        ...stateOf(summary),
        branch: summary.branch,
        archivedAt: summary.archivedAt,
        origin: summary.origin,
      }),
  }
  const sessions: SessionManager = new SessionManager({
    platform: PLATFORM,
    agents: {
      has: (id: AgentId) => runtimes.has(id),
      name: (id: AgentId) => id,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_id: string, value: unknown[]) => value,
      offersFullAccess: () => true,
      status: () => ({
        capabilities: { steering: hooks.steers !== undefined },
        signIn: 'signed-in',
        limits: [],
      }),
      whileOpening: (_id: string, start: Promise<unknown>) => start,
      runtime: (id: AgentId) => runtimes.get(id),
      ensureReady: async (id: AgentId) => runtimes.get(id),
      authRequired: () => {},
      signedIn: () => {},
      refreshLimits: async () => {},
    } as unknown as AgentManager,
    options,
    projects: {
      list: () => [],
      find: () => undefined,
      findPrimary: () => undefined,
      resolveDirectory: async (target: string) => target,
      add: async () => {},
      worktreeSettings: () => ({}),
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy(events, {
      get: (target, key) => target[key as keyof typeof target] ?? (() => {}),
    }) as unknown as SessionEvents,
    settings: () => ({ startModes: {}, startedSessions: DEFAULT_STARTED_LIMITS }) as never,
    botChatLevel: (botId, sessionId) => bots.chatLevel(botId, sessionId),
    botWorkSend: (id, send) => new BotWorkUserSends(sessions, bots).run(id, send),
    botWorkHeldUp: (...args) => bots.workHeldUp(...args),
    timings: { decisionUndoGraceMs: UNDO_MS, concurrencyRetryBackoffMs: UNDO_MS },
  } as ConstructorParameters<typeof SessionManager>[0])

  const bots: BotManager = new BotManager({
    userDataPath: path.join(dir, 'data'),
    platform: PLATFORM,
    homeDir: dir,
    hostName: () => 'Test',
    settings: () => DEFAULT_SETTINGS,
    projects: () => [],
    agents: () => statuses,
    sessions: {
      createMainSession: (params) => sessions.createBotMainSession(params),
      createWorkSession: (params) => sessions.createBotWorkSession(params),
      lowerBotWork: (...args) => sessions.lowerBotWork(...args),
      botRefOf: (id) => sessions.botRefOf(id),
      starterRank: (id) => (sessions.has(id) ? sessions.starterRank(id) : null),
      workState: (id) => (sessions.has(id) ? stateOf(sessions.summary(id)) : null),
      isSessionRunning: (id) => sessions.isSessionWorking(id),
      readLatestReply: async () => 'Done.',
      sendMessage: async () => {},
      deliverReport: async () => true,
      archiveSession: (id) => sessions.archive(id),
      deleteSession: async () => {},
      stopSession: async (id) => void (await sessions.stopFromTool(id)),
      countBotWorkSessions: () => 0,
      upsertReceiptJob: () => {},
      addHandoffEntry: () => null,
      updateHandoffEntry: () => {},
    } as BotSessionBridge,
    emit: () => {},
    log: () => {},
    reportDebounceMs: 1,
    // No two moments are the same, as undoing a change goes by its time.
    now: () => (clock = Math.max(clock + 1, Date.now())),
  } as unknown as BotManagerDeps)
  await sessions.load()
  await bots.load()
  stop = async () => {
    await bots.dispose()
    sessions.shutdown()
    await sessions.flush()
  }

  const deps: Partial<SessionToolsDeps> = {
    info: (id) => sessions.sessionInfo(id),
    agentOptions: (id) => options.get(id),
    optionsStale: async () => hooks.readsModes !== undefined,
    readOptions: async () => void (await hooks.readsModes?.()),
    choices: (id) => sessions.toolChoices(id),
    switchAgent: (id, params) => sessions.switchAgentFromTool(id, params),
    limits: () => DEFAULT_STARTED_LIMITS,
    name: (id) => sessions.toolName(id),
    agentLabel: (id) => id,
    agents: () => statuses,
    mode: (id) => sessions.toolMode(id),
    starterRank: (id) => sessions.starterRank(id),
    inheritanceScope: (id, target) => sessions.inheritanceScope(id, target),
    offersFullAccess: () => true,
    startMode: () => undefined,
    botIdOfSession: (id) => bots.botIdOfMainSession(id) ?? sessions.botIdOfSession(id),
    isOwnerDirectBot: (id) => sessions.isOwnerDirectBotMain(id),
    botFolderWork: (id) => bots.isFolderWorkSession(id),
    botFolderWorkLevel: (id, botId) => bots.folderWorkLevel(id, botId),
    botCanElevateWork: (...args) => bots.canElevateWorkPermission(...args),
    botWorkSwitchLevel: (...args) => bots.workSwitchLevel(...args),
    startBotWorkRaise: (params) => bots.startWorkRaise(params),
    elevateBotWorkPermission: async (params) => {
      await hooks.beforeRaise?.()
      return bots.elevateWorkPermission(params)
    },
    holdBotWork: async (params) => !hooks.stopsHere && bots.holdWorkPermission(params),
    botUserSessionLevel: (callerId, target) =>
      bots.userSessionLevel(
        bots.botIdOfMainSession(callerId)!,
        callerId,
        sessions.botRefOf(callerId),
        target,
      ),
    stopsOf: (_hostId, id) => sessions.reportStopEpoch.get(id) ?? 0,
    rearmBotWork: (hostId, id) => bots.rearmForRework(hostId, id),
  }
  const tools = new SessionTools(deps as SessionToolsDeps)

  let workId: string | null = null
  const hooks: {
    beforeRaise?: () => Promise<unknown>
    /** A switch reads the modes of its new agent again, as after an update of that. */
    readsModes?: () => Promise<unknown>
    /** An agent starts a session. */
    opens?: () => Promise<unknown>
    /** An agent runs a turn. */
    runs?: (text: string) => void
    /** An agent works on a turn, until this is done. */
    works?: (text: string) => Promise<unknown>
    /** An agent is told to stop its turn. */
    stopped?: () => void
    /** An agent that takes messages into a running turn gets one. */
    steers?: () => Promise<'steered' | 'promptRequired'>
    /** What the last agent session tells its changes to. */
    target?: SessionTarget
    /** The agents refuse to change their mode. */
    keepsMode?: boolean
    /** The host stops before a session whose raise was refused is put back. */
    stopsHere?: boolean
  } = {}
  /** Work in the granted folder that has run its first turn and reported back. */
  const deliver = async (level: BotGrantLevel, mode: string, agentId: AgentId = 'claude-code') => {
    const bot = await bots.create({
      name: 'Dev',
      handle: 'dev',
      agentId,
      grants: [{ kind: 'folder', hostId: null, path: path.dirname(folder), level } as BotGrant],
    })
    const mainId = await bots.ensureMainSession(bot.id)
    const order = await bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: folder,
      title: 'Job',
      prompt: 'Start',
      mode,
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    const id = order.sessionId!
    const work = workIn(bot.id, order.id, mainId, id)
    await vi.waitFor(async () => expect((await work.orderNow()).status).toBe('delivered'), 10_000)
    return { ...work, bot, orderId: order.id }
  }
  const workIn = (botId: string, orderId: string, mainId: string, id: string) => {
    workId = id
    const orderNow = async () =>
      (await bots.workOf(botId, orderId)).find((order) => order.id === orderId)!
    return {
      mainId,
      id,
      orderNow,
      /** How far the order lets the work go. */
      level: async () => effectiveBotRequestLevel(await orderNow()),
      change: (args: object) =>
        tools.call({ sessionId: mainId, project: '' }, 'switch_session_agent', { id, ...args }),
    }
  }
  /** Stops the host and starts another on the same files, with the same work. */
  const liveOf = (id: string) =>
    (sessions as unknown as { live: Map<string, Pick<Live, LiveField>> }).live.get(id)!
  /** Fails what hands the agent its message, once everything before it is done. */
  const failSend = () => {
    const inner = sessions as unknown as Record<'sendPrompt' | 'sendFromTool', () => unknown>
    for (const method of ['sendPrompt', 'sendFromTool'] as const) {
      vi.spyOn(inner, method).mockImplementation(() => {
        throw new HostError('busy', 'The session is busy')
      })
    }
  }
  return { bots, sessions, options, seen, deliver, workIn, liveOf, failSend, hooks }
}

/** Stops the host and starts another on the same files, with the same work. */
async function restart(work: Awaited<ReturnType<Host['deliver']>>) {
  await stop?.()
  const host = await startHost()
  return { ...host, work: host.workIn(work.bot.id, work.orderId, work.mainId, work.id) }
}

/** The Bots' work orders as they are, which reading them through the manager would settle. */
const requestsOf = (h: Host) =>
  (h.bots as unknown as { requests: Map<string, BotRequest> }).requests

/** Dispatches more work to the same folder. */
const dispatchHere = (h: Host, work: Awaited<ReturnType<Host['deliver']>>, title: string) =>
  h.bots.dispatch({
    botId: work.bot.id,
    targetHostId: null,
    projectPath: folder,
    title,
    prompt: 'Start',
    source: { kind: 'main', sessionId: work.mainId, hostId: null },
  })

/** Other work that changes the same folder; the answer sets whether it still does. */
async function otherWork(h: Host, work: Awaited<ReturnType<Host['deliver']>>) {
  const other = await dispatchHere(h, work, 'Other')
  const requests = requestsOf(h)
  await vi.waitFor(() => expect(requests.get(other.id)!.status).toBe('delivered'), 10_000)
  return (status: BotRequest['status'], archivedAt: number | null = null) => {
    Object.assign(requests.get(other.id)!, { status, archivedAt })
  }
}

it('keeps the full access of delivered folder work from agent to agent', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'full-access')
  // The chat itself has less, so only the grant can carry full access over.
  expect(h.sessions.starterRank(work.mainId)).toBe(3)
  expect((await work.orderNow()).extraFolder).toBe(true)

  const there = await work.change({ agent: 'opencode' })
  expect(there.structuredContent).toMatchObject({ agent: 'opencode', mode: { id: 'build' } })
  expect(there.structuredContent).not.toHaveProperty('mode_lowered')

  const back = await work.change({ agent: 'claude-code' })
  expect(back.structuredContent).toMatchObject({ mode: { id: 'bypassPermissions' } })
  expect(back.structuredContent).not.toHaveProperty('mode_lowered')
})

it('keeps read-only work read-only unless the switch names a mode', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')

  const there = await work.change({ agent: 'opencode' })
  expect(there.structuredContent).toMatchObject({ mode: { id: 'plan' } })
  expect(there.structuredContent).not.toHaveProperty('mode_lowered')
  expect((await work.orderNow()).level).toBe('read')

  const wider = await work.change({ mode: 'full-access', text: 'Now fix it' })
  expect(wider.isError).toBeUndefined()
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('Now fix it'))).toBe(true))
  // Its first turn has the new mode and the raised order.
  expect(h.seen.find((item) => item.text.includes('Now fix it'))).toMatchObject({
    mode: 'build',
    level: 'full',
  })
  const live = h.liveOf(work.id)
  expect(live).toMatchObject({ routineScope: null, routineMode: null })
  expect(live.record).toMatchObject({ permissionPolicy: { level: 'full-access' } })
})

it('raises read-only work with the message that switches its agent', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  const out = await work.change({ agent: 'opencode', mode: 'full-access', text: 'Fix it there' })
  expect(out.isError).toBeUndefined()
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Fix it there'))).toMatchObject({
      mode: 'build',
      level: 'full',
    }),
  )
})

it('keeps full access given after a restart', async () => {
  const first = await startHost()
  const { work, ...h } = await restart(await first.deliver('full', 'auto'))
  expect((await work.change({ mode: 'full-access' })).isError).toBeUndefined()
  expect(h.liveOf(work.id).taskPermission).toMatchObject({ level: 'full-access' })
  const there = await work.change({ agent: 'opencode' })
  expect(there.structuredContent).toMatchObject({ mode: { id: 'build' } })
})

it('keeps full access when the host restarts before the new agent had a message', async () => {
  const first = await startHost()
  const before = await first.deliver('full', 'full-access')
  await before.change({ agent: 'opencode' })
  await before.change({ agent: 'claude-code' })
  const { work, sessions } = await restart(before)
  expect(sessions.starterRank(work.id)).toBe(4)
  const there = await work.change({ agent: 'opencode' })
  expect(there.structuredContent).toMatchObject({ mode: { id: 'build' } })
  expect(there.structuredContent).not.toHaveProperty('mode_lowered')
})

it('keeps full access where the user last used the other agent in plan', async () => {
  const h = await startHost()
  const [mode] = h.options.get('opencode')!.config
  h.options.chose('opencode', mode!, 'plan', [{ ...mode!, value: 'plan' }])
  const work = await h.deliver('full', 'full-access')
  const there = await work.change({ agent: 'opencode' })
  expect(there.structuredContent).toMatchObject({ mode: { id: 'build' } })
  expect(there.structuredContent).not.toHaveProperty('mode_lowered')
  // It was carried over, not chosen.
  expect(h.options.rememberedOf('opencode').mode).toBe('plan')
})

it('does not go back to full access from a mode that asks', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'full-access')
  const asking = await work.change({ agent: 'kimi', mode: 'default' })
  expect(asking.structuredContent).toMatchObject({ mode: { id: 'default' } })
  const back = await work.change({ agent: 'claude-code' })
  expect(back.structuredContent).toMatchObject({ mode: { id: 'default' } })
})

it('puts work that may run commands in a mode that asks when its raise is refused', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'auto')
  h.hooks.beforeRaise = () => h.bots.update(work.bot.id, { grants: [] })
  const out = await work.change({ agent: 'opencode', mode: 'full-access', text: 'Fix it' })
  expect(out.isError).toBe(true)
  expect(await work.level()).toBe('commands')
  // OpenCode has no mode between asking and full access.
  expect(await h.sessions.toolMode(work.id)).toMatchObject({ id: 'plan' })
  expect(h.seen.some((item) => item.text.includes('Fix it'))).toBe(false)
})

it('raises the session along with the order to a level below full, for good', async () => {
  const first = await startHost()
  const before = await first.deliver('full', 'plan')
  expect((await before.change({ mode: 'auto' })).isError).toBeUndefined()
  expect(await before.orderNow()).toMatchObject({ level: 'commands', inPlace: true })
  const raised = { permissionPolicy: { level: 'auto' }, botWorkPermission: { level: 'commands' } }
  const live = first.liveOf(before.id)
  expect(live).toMatchObject({ routineScope: null, routineMode: null, record: raised })

  const { work, ...h } = await restart(before)
  expect(h.sessions.starterRank(work.id)).toBe(3)
  await work.change({ agent: 'claude-code', text: 'Go on' })
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('Go on'))).toBe(true))
  expect(h.liveOf(work.id)).toMatchObject({ routineScope: null, record: raised })
})

it.each([
  { to: 'claude-code', text: 'Fix it' },
  { to: 'opencode', text: 'Fix it' },
  { to: 'opencode', text: undefined },
])(
  'sends nothing and raises nothing when the grant goes before the raise ($to, $text)',
  async ({ to, text }) => {
    const h = await startHost()
    const work = await h.deliver('full', 'plan')
    const { summary } = await work.orderNow()
    h.hooks.beforeRaise = () => h.bots.update(work.bot.id, { grants: [] })
    const out = await work.change({ agent: to, mode: 'full-access', ...(text ? { text } : {}) })
    expect(out.isError).toBe(true)
    expect(await work.orderNow()).toMatchObject({ status: 'delivered', summary })
    expect(await work.level()).toBe('read')
    expect(await h.sessions.toolMode(work.id)).toMatchObject({
      id: to === 'opencode' ? 'plan' : 'default',
    })

    // The next message runs no wider either.
    expect((await work.change({ agent: to, text: 'Look again' })).isError).toBeUndefined()
    await vi.waitFor(() =>
      expect(h.seen.find((item) => item.text.includes('Look again'))).toMatchObject({
        mode: to === 'opencode' ? 'plan' : 'default',
        level: 'read',
      }),
    )
    expect(h.seen.some((item) => item.text.includes('Fix it'))).toBe(false)
  },
)

it('does not raise work in a folder that other work is changing', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  const setOther = await otherWork(h, work)
  setOther('running')

  const asked = { agent: 'opencode', mode: 'full-access', text: 'Fix it' }
  const out = await work.change(asked)
  expect(out.structuredContent).toMatchObject({ code: 'busy' })
  // It was refused before anything changed.
  expect(h.sessions.sessionInfo(work.id)).toMatchObject({ agentId: 'claude-code' })
  expect(await work.orderNow()).toMatchObject({ status: 'delivered' })
  expect(await work.level()).toBe('read')

  setOther('delivered')
  expect((await work.change(asked)).isError).toBeUndefined()
  expect(await work.orderNow()).toMatchObject({ level: 'full', inPlace: true })
})

it.each([
  { to: 'claude-code', mode: 'bypassPermissions' },
  { to: 'opencode', mode: 'build' },
])(
  'puts the order back when the message to $to fails after it was raised',
  async ({ to, mode }) => {
    const h = await startHost()
    const work = await h.deliver('full', 'plan')
    const { summary } = await work.orderNow()
    h.failSend()
    const out = await work.change({ agent: to, mode: 'full-access', text: 'Fix it' })
    expect(out.isError).toBe(true)
    // The session did switch, so the order keeps saying what it runs with.
    expect(await work.orderNow()).toMatchObject({ status: 'delivered', summary, level: 'full' })
    expect(await h.sessions.toolMode(work.id)).toMatchObject({ id: mode })
  },
)

it('says so when a narrower order leaves an unranked agent read-only', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'auto')
  expect((await work.orderNow()).level).toBe('commands')
  const out = await work.change({ agent: 'opencode' })
  expect(out.structuredContent).toMatchObject({ mode: { id: 'plan' }, mode_lowered: true })

  await h.bots.update(work.bot.id, { grants: [] })
  const refused = await work.change({ mode: 'full-access' })
  expect(refused.isError).toBe(true)
  expect((await work.orderNow()).level).toBe('commands')
})

it('sends nothing to ended work while other work is changing its folder', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  expect((await work.change({ mode: 'full-access' })).isError).toBeUndefined()
  const setOther = await otherWork(h, work)
  const { status, summary, level } = await work.orderNow()
  // Set last, as reading the order would settle it.
  setOther('running')

  const out = await work.change({ agent: 'claude-code', text: 'Go on' })
  expect(out.structuredContent).toMatchObject({ code: 'busy' })
  await expect(h.bots.sendToWorkSession(work.orderId, 'Go on')).rejects.toMatchObject({
    code: 'busy',
  })
  // The user's own message in the work session waits its turn as well.
  const send = vi.fn()
  const sends = new BotWorkUserSends(h.sessions, h.bots)
  await expect(sends.run(work.id, send)).rejects.toMatchObject({ code: 'busy' })
  expect(send).not.toHaveBeenCalled()
  // Nor does it reach work that stopped when nobody answered what it asked.
  const requests = requestsOf(h)
  requests.get(work.orderId)!.status = 'approval_timeout'
  await expect(sends.run(work.id, send)).rejects.toMatchObject({ code: 'busy' })
  requests.get(work.orderId)!.status = status
  expect(send).not.toHaveBeenCalled()
  expect(await work.orderNow()).toMatchObject({ status, summary, level })
  expect(h.seen.some((item) => item.text.includes('Go on'))).toBe(false)

  setOther('delivered')
  expect((await work.change({ agent: 'claude-code', text: 'Go on' })).isError).toBeUndefined()
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('Go on'))).toBe(true))
})

/** Waits until an answer given before would have been sent, and what it started would have run. */
const pastUndo = () => new Promise((resolve) => setTimeout(resolve, UNDO_MS + 150))

/** A card that asks the user to pick, shown in the work session without holding its turn. */
function askToPick(h: Host, id: string): string {
  const option = (name: string) => ({
    id: name,
    label: name,
    summary: name,
    then: name,
    preview: { kind: 'html' as const, htmlBlob: 'a'.repeat(64) },
  })
  return h.sessions.decisionCreated(id, {
    title: 'Which way?',
    context: 'Pick one.',
    options: [option('left'), option('right')],
    compare: 'side',
    blocking: false,
    fallbackMarkdown: 'Which way?',
    fallbackImages: [],
    blobs: [],
  } as never)!.entryId
}

/** Finished work that may change its folder, and what sets whether other work is changing it. */
async function twoWriters() {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  expect((await work.change({ mode: 'full-access' })).isError).toBeUndefined()
  const setOther = await otherWork(h, work)
  const got = (text: string) => h.seen.filter((item) => item.text.includes(text)).length
  const heldUp = () =>
    vi.waitFor(() =>
      expect(h.sessions.summary(work.id).error ?? 'none').toContain(
        'changing files in the same folder',
      ),
    )
  return { h, work, setOther, got, heldUp }
}

it('holds the answer to a card back when other work took the folder before it was sent', async () => {
  const { h, work, setOther, got, heldUp } = await twoWriters()
  const entryId = askToPick(h, work.id)
  await h.sessions.answerDecision({ sessionId: work.id, entryId, kind: 'pick', optionId: 'left' })
  setOther('running')
  await heldUp()
  expect(got('left')).toBe(0)

  // The answer is kept, so it can be sent again once the folder is free.
  const sends = new BotWorkUserSends(h.sessions, h.bots)
  const again = () => sends.run(work.id, () => h.sessions.retryBotWork(work.id))
  await expect(again()).rejects.toMatchObject({ code: 'busy' })
  setOther('delivered')
  await again()
  await vi.waitFor(() => expect(got('left')).toBe(1))
})

it('takes no answer to a card, nor one back, while other work is changing the folder', async () => {
  const { h, work, setOther, got } = await twoWriters()
  const entryId = askToPick(h, work.id)
  const card = () => h.liveOf(work.id).thread.byId[entryId]
  const params = { sessionId: work.id, entryId, kind: 'pick' as const, optionId: 'left' }
  setOther('running')
  await expect(h.sessions.answerDecision(params)).rejects.toMatchObject({ code: 'busy' })
  expect(card()).toMatchObject({ status: 'waiting', answer: null })

  setOther('delivered')
  const rearm = vi.spyOn(h.bots, 'rearmForRework')
  await h.sessions.answerDecision(params)
  await vi.waitFor(() => expect(got('left')).toBe(1))
  expect(rearm).toHaveBeenCalledWith(null, work.id, { byUser: true })
  await vi.waitFor(async () => expect((await work.orderNow()).status).toBe('delivered'))

  setOther('running')
  await expect(h.sessions.undoDecision(work.id, entryId)).rejects.toMatchObject({ code: 'busy' })
  expect(card()).toMatchObject({ status: 'answered' })
})

it('lets an answer be taken back before it was sent whatever happens in the folder', async () => {
  const { h, work, setOther, got } = await twoWriters()
  const entryId = askToPick(h, work.id)
  await h.sessions.answerDecision({ sessionId: work.id, entryId, kind: 'pick', optionId: 'left' })
  setOther('running')
  expect(await h.sessions.undoDecision(work.id, entryId)).toEqual({ dispatched: false })
  await pastUndo()
  expect(got('left')).toBe(0)
  expect(h.sessions.summary(work.id).error).toBeUndefined()
})

/** Work whose turn ended with a question to the user, and other work that waits for its folder. */
async function askedWithOneBehind() {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  expect((await work.change({ mode: 'full-access' })).isError).toBeUndefined()
  const requests = requestsOf(h)
  const order = requests.get(work.orderId)!
  let entryId = ''
  h.hooks.runs = (text) => {
    if (text.includes('Ask me')) entryId = askToPick(h, work.id)
  }
  await work.change({ agent: 'claude-code', text: 'Ask me' })
  await vi.waitFor(() => expect(order.status).toBe('waiting_user'))
  const { id } = await dispatchHere(h, work, 'Next')
  const next = requests.get(id)!
  expect(next).toMatchObject({ status: 'queued', waitsFor: work.orderId })
  const pick = { sessionId: work.id, entryId, kind: 'pick' as const, optionId: 'left' }
  return { h, work, order, next, pick }
}

/** Stops a work session as `stop_session` does, for good or only for now. */
async function stopWork(h: Host, work: { id: string; mainId: string }, cascade: boolean) {
  const params = { callerSessionId: work.mainId, targetHostId: null, cascade }
  const stopId = h.bots.beginSessionStop({ ...params, sessionId: work.id })
  await h.sessions.stopFromTool(work.id, cascade)
  await h.bots.finishSessionStop({ ...params, stopId, sessionIds: [work.id] })
}

it.each([
  { how: 'cancelled', status: 'cancelled' },
  { how: 'stopped', status: 'cancelled' },
  { how: 'paused', status: 'paused' },
])('drops the answer to a card once its work is $how', async ({ how, status }) => {
  const { h, work, order, next, pick } = await askedWithOneBehind()
  await h.sessions.answerDecision(pick)
  if (how === 'cancelled') await h.bots.cancelRequest(work.orderId)
  else await stopWork(h, work, how === 'stopped')
  await pastUndo()
  expect(order.status).toBe(status)
  expect(h.seen.some((item) => item.text.includes('left'))).toBe(false)
  expect(h.liveOf(work.id).thread.byId[pick.entryId]).toMatchObject({
    status: 'waiting',
    answer: null,
  })
  // The folder went to the work behind it.
  await vi.waitFor(() => expect(next.status).toBe('delivered'))

  // Answered again, it goes on.
  await h.sessions.answerDecision(pick)
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('left'))).toBe(true))
  await vi.waitFor(() => expect(order.status).toBe('delivered'))
})

it('keeps paused work with an open card paused while other work has its folder', async () => {
  const { h, work, order, next, pick } = await askedWithOneBehind()
  let end!: () => void
  h.hooks.opens = () => new Promise<void>((resolve) => (end = resolve))
  await h.sessions.answerDecision(pick)
  await stopWork(h, work, false)
  await vi.waitFor(() => expect(end).toBeDefined())
  // Any change of the session tells the Bot of its open card again.
  await h.sessions.rename(work.id, 'Renamed')
  await pastUndo()
  expect(order.status).toBe('paused')
  await expect(h.sessions.answerDecision(pick)).rejects.toMatchObject({ code: 'busy' })
  end()
  await vi.waitFor(() => expect(next.status).toBe('delivered'))
  await h.sessions.answerDecision(pick)
  await vi.waitFor(() => expect(order.status).toBe('delivered'))
})

it('drops an answer that is being sent when its work is cancelled', async () => {
  const { h, work, order, pick } = await askedWithOneBehind()
  const rearm = h.bots.rearmForRework.bind(h.bots)
  let go!: () => void
  const held = new Promise<void>((resolve) => (go = resolve))
  const sending = vi.spyOn(h.bots, 'rearmForRework').mockImplementation(async (...args) => {
    await held
    return rearm(...args)
  })
  await h.sessions.answerDecision(pick)
  await vi.waitFor(() => expect(sending).toHaveBeenCalled())
  await h.bots.cancelRequest(work.orderId)
  go()
  await vi.waitFor(() =>
    expect(h.liveOf(work.id).thread.byId[pick.entryId]).toMatchObject({ status: 'waiting' }),
  )
  await vi.waitFor(() => expect(order.status).toBe('cancelled'))
  expect(h.seen.some((item) => item.text.includes('left'))).toBe(false)

  // What the user writes after that still sends the work on.
  const sends = new BotWorkUserSends(h.sessions, h.bots)
  await sends.run(work.id, () => h.sessions.queue(work.id, [{ type: 'text', text: 'Go on' }]))
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('Go on'))).toBe(true))
  await vi.waitFor(() => expect(order.status).toBe('delivered'))
})

it('takes no answer whose session was still being opened when its work was cancelled', async () => {
  const { h, work, order, pick } = await askedWithOneBehind()
  // As after a restart, when the card is answered from the inbox.
  const inner = h.sessions as unknown as { revive(id: string): Promise<Live> }
  const revive = inner.revive.bind(h.sessions)
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  const opening = vi.spyOn(inner, 'revive').mockImplementationOnce(async (id) => {
    await opened
    return revive(id)
  })
  const answered = h.sessions.answerDecision(pick)
  expect(opening).toHaveBeenCalled()
  await h.bots.cancelRequest(work.orderId)
  open()
  await expect(answered).rejects.toMatchObject({ code: 'conflict' })
  await pastUndo()
  expect(order.status).toBe('cancelled')
  expect(h.liveOf(work.id).thread.byId[pick.entryId]).toMatchObject({ status: 'waiting' })

  // Answered after that, it goes on.
  await h.sessions.answerDecision(pick)
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('left'))).toBe(true))
  await vi.waitFor(() => expect(order.status).toBe('delivered'))
})

/** Work in the middle of a turn that shows a card; the turn ends when its agent is told to stop. */
async function workingWithCard() {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  expect((await work.change({ mode: 'full-access' })).isError).toBeUndefined()
  h.hooks.works = async (text) => {
    if (text.includes('Go on')) await new Promise<void>((resolve) => (h.hooks.stopped = resolve))
  }
  await work.change({ agent: 'claude-code', text: 'Go on' })
  await vi.waitFor(() => expect(h.hooks.stopped).toBeDefined())
  const entryId = askToPick(h, work.id)
  const pick = { sessionId: work.id, entryId, kind: 'pick' as const, optionId: 'left' }
  return { h, work, order: requestsOf(h).get(work.orderId)!, entryId, pick }
}

/** The same, with its agent waiting for background work and just being told the answer. */
async function answeredInBackground() {
  const { h, pick, ...rest } = await workingWithCard()
  let answer!: (outcome: 'promptRequired' | Error) => void
  const steers = vi.fn(
    () =>
      new Promise<'promptRequired'>((resolve, reject) => {
        answer = (outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome))
      }),
  )
  h.hooks.steers = steers
  h.hooks.target!.apply({ patches: [], effects: [{ kind: 'waitingBackground', waiting: true }] })
  await h.sessions.answerDecision(pick)
  await vi.waitFor(() => expect(steers).toHaveBeenCalled())
  return { h, ...rest, answer: (outcome: 'promptRequired' | Error) => answer(outcome) }
}

it.each([
  { how: 'cancelled', outcome: 'promptRequired' as const, status: 'cancelled' },
  { how: 'paused', outcome: 'promptRequired' as const, status: 'paused' },
  { how: 'cancelled', outcome: new Error('The turn is over'), status: 'cancelled' },
])('drops an answer the agent had not taken when its work was $how ($outcome)', async (given) => {
  const { h, work, order, entryId, answer } = await answeredInBackground()
  if (given.how === 'cancelled') await h.bots.cancelRequest(work.orderId)
  else await stopWork(h, work, false)
  answer(given.outcome)
  await pastUndo()
  expect(order.status).toBe(given.status)
  expect(h.seen.some((item) => item.text.includes('left'))).toBe(false)
  expect(h.liveOf(work.id).thread).toMatchObject({
    session: { queue: [], status: 'ready' },
    byId: { [entryId]: { status: 'waiting', answer: null } },
  })
})

it('sends an answer the agent did not take in a turn of its own when nothing was stopped', async () => {
  const { h, order, answer } = await answeredInBackground()
  h.hooks.stopped!()
  answer('promptRequired')
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('left'))).toBe(true))
  await vi.waitFor(() => expect(order.status).toBe('delivered'))
})

/** Holds the turns of a work session back right before their agent gets them. */
function holdTurns(h: Host) {
  let go!: () => void
  const held = new Promise<void>((resolve) => (go = resolve))
  const ask = h.bots.workHeldUp.bind(h.bots)
  const starting = vi.fn()
  vi.spyOn(h.bots, 'workHeldUp').mockImplementation(async (id, starts) => {
    if (starts) {
      starting()
      await held
    }
    return ask(id, starts)
  })
  return { go, starting }
}

it('takes the answer to a card again when its work was stopped before the agent got it', async () => {
  const { h, work, order, pick } = await askedWithOneBehind()
  const { go, starting } = holdTurns(h)
  await h.sessions.answerDecision(pick)
  await vi.waitFor(() => expect(starting).toHaveBeenCalled())
  await h.bots.cancelRequest(work.orderId)
  go()
  await pastUndo()
  expect(order.status).toBe('cancelled')
  expect(h.seen.some((item) => item.text.includes('left'))).toBe(false)
  expect(h.liveOf(work.id).thread.byId[pick.entryId]).toMatchObject({ status: 'waiting' })
})

/** Has `send` start a turn that takes its time to stop; what is returned ends it. */
async function slowTurn(h: Host, send: (text: string) => Promise<unknown>) {
  let end!: () => void
  h.hooks.works = async (text) => {
    if (text.includes('Slow')) await new Promise<void>((resolve) => (end = resolve))
  }
  await send('Slow')
  await vi.waitFor(() => expect(end).toBeDefined())
  return end
}

/** The same in a session that the work started. */
const slowChild = (h: Host, work: { id: string }) =>
  slowTurn(h, (text) => startChild(h, work, text))

const startChild = (h: Host, work: { id: string }, prompt: string) =>
  h.sessions.startFromTool(work.id, { prompt, options: {}, report: false })

/** Lets go of what was held back while a stop still waits for a turn, which `end` ends then. */
async function whileStopping(stopping: Promise<unknown>, end: () => void, go?: () => void) {
  let done = false
  void stopping.then(() => (done = true))
  go?.()
  await pastUndo()
  expect(done).toBe(false)
  end()
  await stopping
}

it.each(['an answer', 'a message'])(
  'sends $0 no more while sessions of its cancelled work are being stopped',
  async (what) => {
    const { h, work, order, pick } = await askedWithOneBehind()
    const end = await slowChild(h, work)
    const { go, starting } = holdTurns(h)
    if (what === 'an answer') await h.sessions.answerDecision(pick)
    else await h.sessions.queue(work.id, [{ type: 'text', text: 'Go left' }])
    await vi.waitFor(() => expect(starting).toHaveBeenCalled())
    await whileStopping(h.bots.cancelRequest(work.orderId), end, go)
    expect(order.status).toBe('cancelled')
    expect(h.seen.some((item) => item.text.includes('left'))).toBe(false)
    // A message, unlike an answer, has withdrawn the card.
    const status = what === 'an answer' ? 'waiting' : 'withdrawn'
    expect(h.liveOf(work.id).thread.byId[pick.entryId]).toMatchObject({ status })
  },
)

it('sends nothing again that its agent was too busy for once its work is being stopped', async () => {
  const { h, work } = await askedWithOneBehind()
  const end = await slowChild(h, work)
  h.hooks.works = async (text) => {
    if (text.includes('Go left')) {
      throw new AgentRequestError('agent_error', 'Error 429: Too many concurrent requests')
    }
  }
  const sent = () => h.seen.filter((item) => item.text.includes('Go left')).length
  await h.sessions.queue(work.id, [{ type: 'text', text: 'Go left' }])
  await vi.waitFor(() => expect(h.liveOf(work.id).thread.session.modelWait).toBeTruthy())
  expect(sent()).toBe(1)
  await whileStopping(h.bots.cancelRequest(work.orderId), end)
  expect(sent()).toBe(1)
})

it('plans nothing for when a limit resets that its work hit while being stopped', async () => {
  const { h, work } = await askedWithOneBehind()
  const end = await slowChild(h, work)
  let refuse: ((error: Error) => void) | undefined
  h.hooks.works = async (text) => {
    if (text.includes('Go left')) await new Promise((_, reject) => (refuse = reject))
  }
  await h.sessions.queue(work.id, [{ type: 'text', text: 'Go left' }])
  await vi.waitFor(() => expect(refuse).toBeDefined())
  await whileStopping(h.bots.cancelRequest(work.orderId), end, () =>
    refuse!(new AgentRequestError('agent_error', "You've hit your limit. It resets 5pm")),
  )
  const { lastTurn } = h.liveOf(work.id).record
  expect(lastTurn).toMatchObject({ reason: 'cancelled' })
  expect(lastTurn?.continuesAt ?? null).toBeNull()
})

it('runs nothing by itself in cancelled work until it is sent on', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  await h.bots.rearmForRework(null, work.id)
  await h.bots.cancelRequest(work.orderId)
  // As when a usage limit resets.
  await h.sessions.sendFromKettu(work.id, 'Carry on', () => true)
  await vi.waitFor(() => expect(h.sessions.summary(work.id).error).toContain('stopped'))
  expect(h.seen.some((item) => item.text.includes('Carry on'))).toBe(false)
  expect((await work.orderNow()).status).toBe('cancelled')

  await work.change({ agent: 'claude-code', text: 'Go on' })
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('Go on'))).toBe(true))
})

it('does not send cancelled work on with what came of a card later', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  const got = (text: string) => h.seen.some((item) => item.text.includes(text))
  await h.sessions.sendCardAnswer(work.id, 'The first command ended', true)
  await vi.waitFor(() => expect(got('The first command ended')).toBe(true))
  await vi.waitFor(async () => expect((await work.orderNow()).status).toBe('delivered'))

  await h.bots.rearmForRework(null, work.id)
  await h.bots.cancelRequest(work.orderId)
  // As when an approved SSH command ends after that.
  await h.sessions.sendCardAnswer(work.id, 'The second command ended', true)
  await vi.waitFor(() => expect(h.sessions.summary(work.id).error).toContain('stopped'))
  expect(got('The second command ended')).toBe(false)
  expect((await work.orderNow()).status).toBe('cancelled')

  // The user can still send it on.
  await new BotWorkUserSends(h.sessions, h.bots).run(work.id, () =>
    h.sessions.retryBotWork(work.id),
  )
  await vi.waitFor(() => expect(got('The second command ended')).toBe(true))
  await vi.waitFor(async () => expect((await work.orderNow()).status).toBe('delivered'))
})

it.each([
  { when: 'being got ready', how: 'cancelled' },
  { when: 'being got ready', how: 'stopped' },
  { when: 'sending its work on', how: 'cancelled' },
  { when: 'sending its work on', how: 'stopped' },
])('sends nothing with a switch whose work is $how while it is $when', async ({ when, how }) => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  await h.bots.rearmForRework(null, work.id)
  let go!: () => void
  const held = new Promise<void>((resolve) => (go = resolve))
  const waiting = vi.fn(() => held)
  if (when === 'being got ready') {
    h.hooks.readsModes = waiting
  } else {
    const rearm = h.bots.rearmForRework.bind(h.bots)
    vi.spyOn(h.bots, 'rearmForRework').mockImplementationOnce(async (...args) => {
      await waiting()
      return rearm(...args)
    })
  }
  const switched = work.change({ agent: 'opencode', text: 'Go on' })
  await vi.waitFor(() => expect(waiting).toHaveBeenCalled())
  if (how === 'cancelled') await h.bots.cancelRequest(work.orderId)
  else await stopWork(h, work, true)
  go()
  expect(await switched).toMatchObject({ isError: true })
  expect(h.seen.some((item) => item.text.includes('Go on'))).toBe(false)
  expect((await work.orderNow()).status).toBe('cancelled')

  // Asked for after that, it goes on.
  expect((await work.change({ agent: 'opencode', text: 'Go on' })).isError).toBeUndefined()
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('Go on'))).toBe(true))
  await vi.waitFor(async () => expect((await work.orderNow()).status).toBe('delivered'))
})

it('counts each stop of work whose session is on another computer', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  Object.assign(requestsOf(h).get(work.orderId)!, { targetHostId: 'far', status: 'running' })
  const far = { callerSessionId: work.mainId, targetHostId: 'far', sessionId: work.id }
  h.bots.cancelSessionStop(h.bots.beginSessionStop({ ...far, cascade: true }))
  const stops = h.bots.stops.of('far', work.id)
  expect(stops).toBeGreaterThan(0)
  await h.bots.cancelRequest(work.orderId)
  expect(h.bots.stops.of('far', work.id)).toBeGreaterThan(stops)
  expect(h.bots.stops.of(null, work.id)).toBe(0)
})

it.each([
  { cascade: true, status: 'cancelled' },
  { cascade: false, status: 'paused' },
])('starts nothing with what came of a card while its work is being $status', async (given) => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  await h.bots.rearmForRework(null, work.id)
  const end = given.cascade ? await slowChild(h, work) : () => {}
  // As when an approved SSH command ends now.
  const outcome = () => h.sessions.sendCardAnswer(work.id, 'The command ended', true)
  if (given.cascade) {
    await whileStopping(stopWork(h, work, true), end, () => void outcome())
  } else {
    // Its session has stopped, and its order is about to say so.
    const params = { callerSessionId: work.mainId, targetHostId: null, cascade: false }
    const stopId = h.bots.beginSessionStop({ ...params, sessionId: work.id })
    await h.sessions.stopFromTool(work.id, false)
    await outcome()
    await vi.waitFor(() => expect(h.sessions.summary(work.id).error).toContain('stopped'))
    await h.bots.finishSessionStop({ ...params, stopId, sessionIds: [work.id] })
  }
  const got = () => h.seen.some((item) => item.text.includes('The command ended'))
  expect(got()).toBe(false)
  expect(h.sessions.summary(work.id).error).toContain('stopped')
  expect(requestsOf(h).get(work.orderId)!.status).toBe(given.status)

  // It is in the thread for the user to send on.
  await new BotWorkUserSends(h.sessions, h.bots).run(work.id, () =>
    h.sessions.retryBotWork(work.id),
  )
  await vi.waitFor(() => expect(got()).toBe(true))
  await vi.waitFor(async () => expect((await work.orderNow()).status).toBe('delivered'))
})

it('keeps what came of a card from the turn that is being stopped', async () => {
  const { h, work, order } = await workingWithCard()
  const end = h.hooks.stopped!
  h.hooks.stopped = undefined
  h.hooks.steers = vi.fn(async () => 'steered' as const)
  h.hooks.target!.apply({ patches: [], effects: [{ kind: 'waitingBackground', waiting: true }] })
  const stopping = stopWork(h, work, true)
  await h.sessions.sendCardAnswer(work.id, 'The command ended', true)
  await whileStopping(stopping, end)
  await pastUndo()
  expect(order.status).toBe('cancelled')
  expect(h.hooks.steers).not.toHaveBeenCalled()
  expect(h.seen.some((item) => item.text.includes('The command ended'))).toBe(false)
  // It waits there until the user sends it.
  expect(h.liveOf(work.id).thread.session).toMatchObject({
    status: 'ready',
    queuePaused: true,
    queue: [{ content: [{ type: 'text', text: 'The command ended' }] }],
  })
})

it.each([
  { how: "another session's message", bot: false, user: false },
  { how: "its Bot's message", bot: true, user: false },
  { how: "the user's message sent now", bot: false, user: true },
])('keeps $how from the turn that is being stopped', async ({ bot, user }) => {
  const { h, work, order } = await workingWithCard()
  const endTurn = h.hooks.stopped!
  h.hooks.stopped = undefined
  h.hooks.steers = vi.fn(async () => 'steered' as const)
  const endChild = await slowChild(h, work)
  const from = { sessionId: work.mainId, title: 'Dev', report: false as const }
  const byBot = {
    ...from,
    bot: { id: h.liveOf(work.id).record.bot!.botId, name: 'Dev', level: 'full' as const },
  }
  const send = async (text: string) => {
    if (bot) return h.sessions.sendFromBot(work.id, text, byBot, { now: true })
    if (!user) return h.sessions.sendFromTool(work.id, text, from, true)
    const { itemId } = await h.sessions.queue(work.id, [{ type: 'text', text }])
    if (itemId) await h.sessions.sendNow(work.id, itemId)
  }
  const stopping = stopWork(h, work, true)
  const sent = send('Now this')
  if (user) await sent
  else await expect(sent).rejects.toMatchObject({ code: 'conflict' })
  await whileStopping(stopping, () => {
    endChild()
    endTurn()
  })
  await pastUndo()
  expect(h.hooks.steers).not.toHaveBeenCalled()
  expect(h.seen.some((item) => item.text.includes('Now this'))).toBe(false)
  expect(order.status).toBe('cancelled')

  // Sent after the stop, it goes on as any rework does.
  await h.bots.rearmForRework(null, work.id)
  await send('Then that')
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('Then that'))).toBe(true))
})

it('sends no message to work stopped while its session is being opened for it', async () => {
  const { h, work, order } = await askedWithOneBehind()
  const inner = h.sessions as unknown as { revive(id: string): Promise<Live> }
  const revive = inner.revive.bind(h.sessions)
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  const opening = vi.spyOn(inner, 'revive').mockImplementationOnce(async (id) => {
    await opened
    return revive(id)
  })
  const from = { sessionId: work.mainId, title: 'Dev', report: false as const }
  const sent = h.sessions.sendFromTool(work.id, 'Go left', from, false)
  await vi.waitFor(() => expect(opening).toHaveBeenCalled())
  await stopWork(h, work, false)
  open()
  await expect(sent).rejects.toMatchObject({ code: 'conflict' })
  await pastUndo()
  expect(order.status).toBe('paused')
  expect(h.seen.some((item) => item.text.includes('Go left'))).toBe(false)
})

/** Has a work session wait for its usage limit to reset because the user asked for that. */
function waitForLimit(h: Host, id: string) {
  const at = Date.now()
  const lastTurn = { reason: 'limit', endedAt: at, workedMs: 1, continuesAt: at }
  Object.assign(h.liveOf(id).record, { lastTurn, manualContinue: true })
}

it('goes on in cancelled work once a limit resets when the user asked for it', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  await h.bots.rearmForRework(null, work.id)
  await h.bots.cancelRequest(work.orderId)
  waitForLimit(h, work.id)
  const before = h.seen.length
  await h.sessions.continueSession(work.id)
  await vi.waitFor(() => expect(h.seen.length).toBe(before + 1))
  await vi.waitFor(async () => expect((await work.orderNow()).status).toBe('delivered'))
})

it('says that other work has the folder when a limit resets that the user waited for', async () => {
  const { h, work, setOther, heldUp } = await twoWriters()
  waitForLimit(h, work.id)
  setOther('running')
  const before = h.seen.length
  await h.sessions.continueSession(work.id)
  await heldUp()
  expect(h.seen.length).toBe(before)
})

it('forgets that the user waited for a limit once the work is cancelled', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  await h.bots.rearmForRework(null, work.id)
  // A turn since then left nothing planned.
  h.liveOf(work.id).record.manualContinue = true
  await h.bots.cancelRequest(work.orderId)
  expect(h.liveOf(work.id).record).not.toHaveProperty('manualContinue')
})

it('starts no work in a session still being opened when its parent is stopped', async () => {
  const { h, work } = await askedWithOneBehind()
  const end = await slowChild(h, work)
  let open!: () => void
  h.hooks.opens = () => new Promise<void>((resolve) => (open = resolve))
  const started = startChild(h, work, 'Second').catch(() => {})
  await vi.waitFor(() => expect(open).toBeDefined())
  await whileStopping(h.bots.cancelRequest(work.orderId), end, open)
  await started
  expect(h.seen.some((item) => item.text.includes('Second'))).toBe(false)
})

it.each(['the Bot', 'the user'])(
  'sends nothing after a switch by $0 when the work was cancelled during it',
  async (by) => {
    const h = await startHost()
    const work = await h.deliver('full', 'plan')
    const inner = h.sessions as unknown as { handOver(...args: unknown[]): Promise<unknown> }
    const handOver = inner.handOver.bind(h.sessions)
    vi.spyOn(inner, 'handOver').mockImplementation(async (...args) => {
      await handOver(...args)
      await h.bots.cancelRequest(work.orderId)
    })
    if (by === 'the Bot') {
      const out = await work.change({ agent: 'opencode', text: 'Go on' })
      expect(out.isError).toBe(true)
    } else {
      const content = [{ type: 'text' as const, text: 'Go on' }]
      const sends = new BotWorkUserSends(h.sessions, h.bots)
      const params = { sessionId: work.id, agentId: 'opencode' as AgentId, content }
      const sent = sends.run(work.id, () => h.sessions.switchAgent(params))
      await expect(sent).rejects.toMatchObject({ code: 'conflict' })
    }
    await pastUndo()
    expect(h.seen.some((item) => item.text.includes('Go on'))).toBe(false)
    expect((await work.orderNow()).status).toBe('cancelled')
  },
)

it('sends no answer to work of a deleted Bot while its other work is being stopped', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  const { id, sessionId } = await dispatchHere(h, work, 'Next')
  const next = sessionId!
  await vi.waitFor(() => expect(requestsOf(h).get(id)!.status).toBe('delivered'))
  const end = await slowTurn(h, (text) => work.change({ agent: 'claude-code', text }))
  const { go, starting } = holdTurns(h)
  const entryId = askToPick(h, next)
  await h.sessions.answerDecision({ sessionId: next, entryId, kind: 'pick', optionId: 'left' })
  await vi.waitFor(() => expect(starting).toHaveBeenCalled())
  await whileStopping(h.bots.delete(work.bot.id), end, go)
  expect(h.seen.some((item) => item.text.includes('left'))).toBe(false)
})

it.each(['restarted', 'sent something else'])(
  'takes the answer to a card again when its session is $0 before the agent got it',
  async (how) => {
    const { h, work, pick } = await askedWithOneBehind()
    const { go, starting } = holdTurns(h)
    await h.sessions.answerDecision(pick)
    await vi.waitFor(() => expect(starting).toHaveBeenCalled())
    const from = { sessionId: work.mainId, title: 'Chat', report: false as const }
    if (how === 'restarted') await h.sessions.restart(work.id, 'now')
    else await h.sessions.sendFromTool(work.id, 'This first', from, true)
    go()
    await pastUndo()
    expect(h.seen.some((item) => item.text.includes('left'))).toBe(false)
    expect(h.liveOf(work.id).thread.byId[pick.entryId]).toMatchObject({ status: 'waiting' })
    await h.sessions.answerDecision(pick)
    await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('left'))).toBe(true))
  },
)

it('takes the answer to a card again when its work was cancelled while Kettu had it closed', async () => {
  threads = new ThreadStore({
    file: path.join(dir, 'threads.db'),
    createWorker: (data) => inThreadWorker(data),
    log: () => {},
  })
  await threads.ready
  const first = await workingWithCard()
  await first.h.sessions.answerDecision(first.pick)
  await vi.waitFor(() => expect(first.h.liveOf(first.work.id).thread.session.queue).toHaveLength(1))
  const { work, ...h } = await restart(first.work)
  const stored = (h.sessions as unknown as { records: Map<string, Live['record']> }).records
  expect(h.liveOf(work.id)).toBeUndefined()
  expect(stored.get(work.id)!.queue).toHaveLength(1)
  await stopWork(h, work, true)
  expect(stored.get(work.id)!.queue).toBeUndefined()
  const { thread } = await h.sessions.open(work.id).then(() => h.liveOf(work.id))
  expect(thread).toMatchObject({
    session: { queue: [] },
    byId: { [first.entryId]: { status: 'waiting', answer: null } },
  })
  expect(h.seen.some((item) => item.text.includes('left'))).toBe(false)
})

it('takes the answer to a card again when stopping its work dropped it from the queue', async () => {
  const { h, work, order, entryId, pick } = await workingWithCard()
  await h.sessions.answerDecision(pick)
  await vi.waitFor(() => expect(h.liveOf(work.id).thread.session.queue).toHaveLength(1))
  await stopWork(h, work, false)
  await pastUndo()
  expect(order.status).toBe('paused')
  expect(h.liveOf(work.id).thread.byId[entryId]).toMatchObject({ status: 'waiting', answer: null })
})

it('leaves an answer in the queue when only the turn before it is stopped', async () => {
  const { h, work, pick } = await workingWithCard()
  await h.sessions.answerDecision(pick)
  await vi.waitFor(() => expect(h.liveOf(work.id).thread.session.queue).toHaveLength(1))
  await h.sessions.cancel(work.id)
  await pastUndo()
  // It waits there as any other message does after a stop.
  expect(h.liveOf(work.id).thread).toMatchObject({
    session: { queue: [{ kettu: true }], queuePaused: true },
    byId: { [pick.entryId]: { status: 'answered' } },
  })
})

it('still sends an answer when its turn is stopped only for a message that must go now', async () => {
  const { h, work, pick } = await workingWithCard()
  await h.sessions.answerDecision(pick)
  const from = { sessionId: work.mainId, title: 'Chat', report: false as const }
  await h.sessions.sendFromTool(work.id, 'This first', from, true)
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('left'))).toBe(true))
  expect(h.seen.some((item) => item.text.includes('This first'))).toBe(true)
})

it('still sends an answer when its turn is stopped only to restart the agent', async () => {
  const { h, work, pick } = await workingWithCard()
  await h.sessions.answerDecision(pick)
  await h.sessions.restart(work.id, 'now')
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('left'))).toBe(true))
})

it('still sends an answer in a session of the user that was stopped meanwhile', async () => {
  const { h, work, pick } = await workingWithCard()
  h.sessions.detachSession(work.id)
  await h.sessions.answerDecision(pick)
  await h.sessions.cancel(work.id)
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('left'))).toBe(true))
})

it('does not run an answer that found the folder taken, also once it is free', async () => {
  const { h, work, setOther, got, heldUp } = await twoWriters()
  const entryId = askToPick(h, work.id)
  await h.sessions.answerDecision({ sessionId: work.id, entryId, kind: 'pick', optionId: 'left' })
  setOther('running')
  // The other work ends while the answer is on its way to the agent.
  const queue = h.sessions.queue.bind(h.sessions)
  vi.spyOn(h.sessions, 'queue').mockImplementationOnce((...args) => {
    setOther('delivered')
    return queue(...args)
  })
  await heldUp()
  expect(got('left')).toBe(0)

  // A third work gets the folder, and the answer goes only after it.
  let end!: () => void
  h.hooks.opens = () => new Promise<void>((resolve) => (end = resolve))
  const third = dispatchHere(h, work, 'Third')
  await vi.waitFor(() => expect(end).toBeDefined())
  const sends = new BotWorkUserSends(h.sessions, h.bots)
  const again = () => sends.run(work.id, () => h.sessions.retryBotWork(work.id))
  await expect(again()).rejects.toMatchObject({ code: 'busy' })
  end()
  const { id } = await third
  const requests = requestsOf(h)
  await vi.waitFor(() => expect(requests.get(id)!.status).toBe('delivered'))
  await again()
  await vi.waitFor(() => expect(got('left')).toBe(1))
})

it('takes the answer to a card again when it could not be sent', async () => {
  const { h, work, order, pick } = await askedWithOneBehind()
  h.failSend()
  await h.sessions.answerDecision(pick)
  await pastUndo()
  expect(h.liveOf(work.id).thread.byId[pick.entryId]).toMatchObject({
    status: 'waiting',
    answer: null,
  })
  await vi.waitFor(() => expect(order.status).toBe('waiting_user'))
})

it('takes an answer in a session the user took over whatever happens in its folder', async () => {
  const { h, work, setOther, got } = await twoWriters()
  const entryId = askToPick(h, work.id)
  h.sessions.detachSession(work.id)
  setOther('running')
  await h.sessions.answerDecision({ sessionId: work.id, entryId, kind: 'pick', optionId: 'left' })
  await vi.waitFor(() => expect(got('left')).toBe(1))
})

it('keeps the folder from the answer to a card until its turn is done', async () => {
  const { h, work, order, next, pick } = await askedWithOneBehind()
  const statuses: string[] = []
  h.hooks.runs = (text) => {
    if (text.includes('left')) statuses.push(order.status, next.status)
  }
  await h.sessions.answerDecision(pick)
  // Nothing runs yet, but the work is not done either.
  await new Promise((resolve) => setTimeout(resolve, UNDO_MS / 2))
  expect([order.status, next.status]).toEqual(['running', 'queued'])
  // Taken back and given again, it is as before.
  await h.sessions.undoDecision(work.id, pick.entryId)
  await vi.waitFor(() => expect(order.status).toBe('waiting_user'))
  expect(next.status).toBe('queued')
  await h.sessions.answerDecision(pick)
  await vi.waitFor(() => expect(statuses).toEqual(['running', 'queued']))
  await vi.waitFor(() => expect([order.status, next.status]).toEqual(['delivered', 'delivered']))
})

it('counts work from the queue as changing the folder while its session starts', async () => {
  const { h, work, order, next, pick } = await askedWithOneBehind()
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  let opening = false
  h.hooks.opens = () => {
    opening = true
    return opened
  }
  await h.sessions.answerDecision(pick)
  await vi.waitFor(() => expect(opening).toBe(true))
  expect(order.status).toBe('delivered')
  const out = await work.change({ agent: 'claude-code', text: 'Go on' })
  expect(out.structuredContent).toMatchObject({ code: 'busy' })
  open()
  await vi.waitFor(() => expect(next.status).toBe('delivered'))
  expect((await work.change({ agent: 'claude-code', text: 'Go on' })).isError).toBeUndefined()
})

it('starts no turn while other work is changing the folder, whichever way it came in', async () => {
  const { h, work, setOther, got, heldUp } = await twoWriters()
  setOther('running')
  // Straight to the session, past everything that asks first.
  await h.sessions.queue(work.id, [{ type: 'text', text: 'Past the check' }])
  await heldUp()
  expect(got('Past the check')).toBe(0)
})

it('wakes paused work only while no other work has its folder, and takes it then', async () => {
  const { h, work, setOther, got, heldUp } = await twoWriters()
  const order = requestsOf(h).get(work.orderId)!
  order.status = 'paused'
  setOther('running')
  // As the report of a session it started does, which goes on while the work is paused.
  const wake = (text: string) => h.sessions.queue(work.id, [{ type: 'text', text }])
  await wake('Too early')
  await heldUp()
  expect(got('Too early')).toBe(0)
  expect(order.status).toBe('paused')

  // The other work ends once the turn has started, before the agent gets it.
  const statuses: string[] = []
  h.hooks.runs = () => statuses.push(order.status)
  const ask = h.bots.workHeldUp.bind(h.bots)
  vi.spyOn(h.bots, 'workHeldUp').mockImplementationOnce((...args) => {
    statuses.push(order.status)
    setOther('delivered')
    return ask(...args)
  })
  await wake('Now')
  await vi.waitFor(() => expect(got('Now')).toBe(1))
  expect(statuses).toEqual(['paused', 'running'])
  await vi.waitFor(() => expect(order.status).toBe('delivered'))
})

it.each(['delivered', 'paused'] as const)(
  'starts no turn for a card answered then, also of %s work',
  async (status) => {
    const { h, work, setOther, got, heldUp } = await twoWriters()
    const requests = requestsOf(h)
    requests.get(work.orderId)!.status = status
    setOther('running')
    await h.sessions.sendCardAnswer(work.id, 'Go on from the card')
    await heldUp()
    expect(got('Go on from the card')).toBe(0)
  },
)

it('does not run a raise that could not be saved in the end', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  const { file } = (h.sessions as unknown as { deps: { file: SessionsFileStore } }).deps
  let writing: { mockRestore(): void } | undefined
  h.hooks.beforeRaise = async () => {
    writing = vi.spyOn(file, 'flushWritten').mockResolvedValue(false)
  }
  const out = await work.change({ agent: 'claude-code', mode: 'full-access', text: 'Fix it' })
  expect(out.isError).toBe(true)
  expect(await work.level()).toBe('read')
  expect(h.liveOf(work.id).record).toMatchObject({ botWorkRaise: { level: 'read' } })
  // Neither while it still cannot be saved that the session was put back.
  await work.change({ agent: 'claude-code', text: 'Too early' })
  await vi.waitFor(() => expect(h.sessions.summary(work.id).error).toContain('permissions'))

  writing!.mockRestore()
  await work.change({ agent: 'claude-code', text: 'Look again' })
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Look again'))).toMatchObject({
      mode: 'default',
      level: 'read',
    }),
  )
  expect(h.liveOf(work.id).record).not.toHaveProperty('botWorkRaise')
  expect(h.seen.map((item) => item.text).join()).not.toMatch(/Fix it|Too early/)
})

it('lets read-only work go on while other work is changing its folder', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  const setOther = await otherWork(h, work)
  setOther('running')
  expect((await work.change({ agent: 'claude-code', text: 'Look on' })).isError).toBeUndefined()
})

it('runs nothing in a session that could not be put back, also after a restart', async () => {
  const first = await startHost()
  const before = await first.deliver('full', 'plan')
  first.hooks.beforeRaise = async () => {
    first.hooks.keepsMode = true
    await first.bots.update(before.bot.id, { grants: [] })
  }
  const out = await before.change({ agent: 'claude-code', mode: 'full-access', text: 'Fix it' })
  expect(out.isError).toBe(true)
  expect(JSON.stringify(out.content)).toContain('nor the session put back')
  expect(await before.level()).toBe('read')
  const failed = (h: Pick<Host, 'sessions'>) =>
    vi.waitFor(() => expect(h.sessions.summary(before.id).error).toContain('permissions'), 10_000)

  await before.change({ agent: 'claude-code', text: 'Still wide' })
  await failed(first)

  const { work, ...h } = await restart(before)
  h.hooks.keepsMode = true
  await work.change({ agent: 'claude-code', text: 'Wide after a restart' })
  await failed(h)
  expect([...first.seen, ...h.seen].map((item) => item.text).join()).not.toMatch(/Fix it|ide/)

  h.hooks.keepsMode = false
  await work.change({ agent: 'claude-code', text: 'Look again' })
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Look again'))).toMatchObject({
      mode: 'default',
      level: 'read',
    }),
  )
  expect(h.liveOf(work.id).record).not.toHaveProperty('botWorkRaise')
})

it('puts a session back with its next message when its new agent had told no modes', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  h.hooks.beforeRaise = async () => {
    h.liveOf(work.id).thread.session.config = []
    await h.bots.update(work.bot.id, { grants: [] })
  }
  const out = await work.change({ agent: 'opencode', mode: 'full-access', text: 'Fix it' })
  expect(JSON.stringify(out.content)).toContain('nor the session put back')

  await work.change({ agent: 'opencode', text: 'Look again' })
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Look again'))).toMatchObject({
      mode: 'plan',
      level: 'read',
    }),
  )
  expect(h.seen.some((item) => item.text.includes('Fix it'))).toBe(false)
})

it.each(['claude-code', 'opencode'])(
  'puts a session back when the host stopped in the middle of its raise (%s)',
  async (agent) => {
    const first = await startHost()
    const before = await first.deliver('full', 'plan')
    first.hooks.stopsHere = true
    first.hooks.beforeRaise = () => first.bots.update(before.bot.id, { grants: [] })
    await before.change({ agent, mode: 'full-access', text: 'Fix it' })

    const { work, seen } = await restart(before)
    await work.change({ agent, text: 'Look again' })
    await vi.waitFor(() =>
      expect(seen.find((item) => item.text.includes('Look again'))).toMatchObject({
        mode: agent === 'opencode' ? 'plan' : 'default',
        level: 'read',
      }),
    )
  },
)

it('leaves the session alone when its raise could not be noted first', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  const { file } = (h.sessions as unknown as { deps: { file: SessionsFileStore } }).deps
  const writing = vi.spyOn(file, 'flushWritten').mockResolvedValue(false)
  const out = await work.change({ agent: 'opencode', mode: 'full-access', text: 'Fix it' })
  writing.mockRestore()
  expect(out.isError).toBe(true)
  expect(h.sessions.sessionInfo(work.id)).toMatchObject({ agentId: 'claude-code' })
  expect(await h.sessions.toolMode(work.id)).toMatchObject({ id: 'plan' })
  expect(await work.level()).toBe('read')
})

it('goes on in a session without modes when the switch for its raise was never made', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan', 'pi')
  const inner = h.sessions as unknown as Record<'handOver', () => Promise<void>>
  const switching = vi.spyOn(inner, 'handOver').mockRejectedValue(new HostError('busy', 'Busy'))
  const out = await work.change({ agent: 'claude-code', mode: 'full-access', text: 'Fix it' })
  switching.mockRestore()
  expect(out.structuredContent).toMatchObject({ code: 'busy' })
  expect(h.liveOf(work.id).record).toMatchObject({ agentId: 'pi' })
  expect(h.liveOf(work.id).record).not.toHaveProperty('botWorkRaise')
  await work.change({ agent: 'pi', text: 'Look again' })
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('Look again'))).toBe(true))
})

it('raises the session when a stop had left only its order raised', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  expect((await work.change({ mode: 'full-access' })).isError).toBeUndefined()
  // As read back from disk where the order was saved last.
  const { record } = h.liveOf(work.id)
  record.botWorkRaise = { level: 'read', agentId: 'claude-code', mode: 'plan' }
  record.botWorkPermission = { level: 'read' }
  await work.change({ agent: 'claude-code', mode: 'full-access', text: 'Go on' })
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Go on'))).toMatchObject({
      mode: 'bypassPermissions',
      level: 'full',
    }),
  )
  expect(record).toMatchObject({ botWorkPermission: { level: 'full' } })
})

it('holds the answer to work whose folder other work took meanwhile', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  await work.change({ mode: 'full-access' })
  const setOther = await otherWork(h, work)
  setOther('running')
  const inner = h.bots as unknown as {
    requests: Map<string, BotRequest>
    workPermissions: Map<string, object>
    answerTrackedPermission(tracked: object, answer: object): Promise<unknown>
  }
  const order = inner.requests.get(work.orderId)!
  order.status = 'approval_timeout'
  const options = [{ id: 'yes', name: 'Yes', kind: 'allow_once' }]
  const snapshot = { requestId: 'ask-1', permission: { options } }
  const tracked = { botId: work.bot.id, botRequestId: work.orderId, snapshot, state: 'open' }
  expect(await inner.answerTrackedPermission(tracked, { optionId: 'yes' })).toMatchObject({
    optionId: 'yes',
  })
  expect(order.status).toBe('queued')

  // The Bot's own answer would send the work on at once.
  order.status = 'approval_timeout'
  Object.assign(tracked, { workSessionId: work.id, snapshot: { ...snapshot, requiresUser: false } })
  inner.workPermissions.set(`${work.id}:ask-1`, tracked)
  const answer = { optionId: 'yes' }
  const asked = { botId: work.bot.id, workSessionId: work.id, requestId: 'ask-1', answer }
  await expect(h.bots.answerWorkRequestFromBot(asked)).rejects.toMatchObject({ code: 'busy' })
  expect(order.status).toBe('approval_timeout')
})

it('waits with a message that lets work which only read so far change its folder', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  const setOther = await otherWork(h, work)
  setOther('running')
  const inner = h.bots as unknown as {
    requests: Map<string, BotRequest>
    channelInboundHost(): {
      waiting: { folderTaken(request: BotRequest, level: BotGrantLevel): boolean }
    }
  }
  const order = inner.requests.get(work.orderId)!
  // As a message that may only ask opened it.
  delete order.inPlace
  delete order.requestedMode
  const channel = inner.channelInboundHost()
  expect(channel.waiting.folderTaken(order, 'read')).toBe(false)
  expect(channel.waiting.folderTaken(order, 'commands')).toBe(true)
  setWorkLevel(order, 'commands')
  expect(order.inPlace).toBe(true)
})

it('settles an inbox item of archived work whatever happens in its folder', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  await work.change({ mode: 'full-access' })
  const setOther = await otherWork(h, work)
  setOther('running')
  const sends = new BotWorkUserSends(h.sessions, h.bots)
  const send = vi.fn(async () => false)
  await expect(sends.answer(work.id, {}, send)).rejects.toMatchObject({ code: 'busy' })
  await h.sessions.archive(work.id)
  expect(await sends.answer(work.id, {}, send)).toBe(false)
  await expect(sends.answer(work.id, { unarchive: true }, send)).rejects.toMatchObject({
    code: 'busy',
  })
})

it('does not wait for work whose session the user took over', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  await work.change({ mode: 'full-access' })
  const setOther = await otherWork(h, work)
  setOther('running', 1)
  expect((await work.change({ agent: 'claude-code', text: 'Go on' })).isError).toBeUndefined()
})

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
import type { AgentId, ConfigOption, FromSession } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import type { AgentConnection } from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError } from '../errors'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps } from '../session-tools/types'
import { SessionManager } from '../sessions'
import type { SessionEvents, SessionTimings } from '../sessions/deps'
import type { Live } from '../sessions/live'
import { returnedFile, sessionsFile } from '../storage'
import { BotManager } from './manager'
import { workStateOf } from './work-state'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'

const PLATFORM = process.platform as Platform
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
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

type Host = Awaited<ReturnType<typeof startHost>>

async function startHost(timings: Partial<SessionTimings> = {}) {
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
  const runtimeOf = (agentId: AgentId) => ({
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection: {
      isClosed: false,
      newSession: async () => {
        const sessionId = `${agentId}-${++acp}`
        if (hooks.opensIn) modeOf.set(sessionId, hooks.opensIn)
        return { sessionId, config: config(agentId, sessionId) }
      },
      resumeSession: async (sessionId) => ({ sessionId, config: config(agentId, sessionId) }),
      setConfigOption: async (id, option, value) => {
        if (option === 'mode' && hooks.keepsMode) throw new Error('The agent keeps its mode')
        if (option === 'mode') await hooks.beforeMode?.(String(value))
        if (option === 'mode') modeOf.set(id, String(value))
        return config(agentId, id)
      },
      prompt: async (id, blocks) => {
        const text = blocks.map((block) => ('text' in block ? block.text : '')).join('')
        const level = workId ? bots.workPermissionForSession(null, workId)?.level : undefined
        seen.push({ text, mode: modeOf.get(id) ?? MODES[agentId]![0]!, level })
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
      cancel: async () => {},
      register: () => {},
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
        capabilities: {},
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
    timings,
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy(events, {
      get: (target, key) => target[key as keyof typeof target] ?? (() => {}),
    }) as unknown as SessionEvents,
    settings: () => ({ startModes: {}, startedSessions: DEFAULT_STARTED_LIMITS }) as never,
    botChatLevel: (botId, sessionId) => bots.chatLevel(botId, sessionId),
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
    elevateBotWorkPermission: async (params) => {
      await hooks.beforeRaise?.()
      return bots.elevateWorkPermission(params)
    },
    keepBotWorkToOrder: async (step, params) =>
      !(step === 'undo' && hooks.stopsHere) && bots.keepWorkToOrder(step, params),
    holdBotWorkTurns: (id) => sessions.holdBotWorkTurns(id),
    botUserSessionLevel: (callerId, target) =>
      bots.userSessionLevel(
        bots.botIdOfMainSession(callerId)!,
        callerId,
        sessions.botRefOf(callerId),
        target,
      ),
    rearmBotWork: (hostId, id) => bots.rearmForRework(hostId, id),
  }
  const tools = new SessionTools(deps as SessionToolsDeps)

  let workId: string | null = null
  const hooks: {
    beforeRaise?: () => Promise<unknown>
    /** The mode the agents open a session in, as their own settings may say. */
    opensIn?: string
    /** Runs before an agent takes a mode. */
    beforeMode?: (mode: string) => Promise<unknown>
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
async function restart(
  work: Awaited<ReturnType<Host['deliver']>>,
  timings?: Partial<SessionTimings>,
) {
  await stop?.()
  const host = await startHost(timings)
  return { ...host, work: host.workIn(work.bot.id, work.orderId, work.mainId, work.id) }
}

/** Other work that changes the same folder; the answer sets whether it still does. */
async function otherWork(h: Host, work: Awaited<ReturnType<Host['deliver']>>) {
  const other = await h.bots.dispatch({
    botId: work.bot.id,
    targetHostId: null,
    projectPath: folder,
    title: 'Other',
    prompt: 'Start',
    source: { kind: 'main', sessionId: work.mainId, hostId: null },
  })
  // Reading the orders through the manager would settle them.
  const { requests } = h.bots as unknown as { requests: Map<string, BotRequest> }
  await vi.waitFor(() => expect(requests.get(other.id)!.status).toBe('delivered'), 10_000)
  return (status: BotRequest['status']) => void (requests.get(other.id)!.status = status)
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

it.each(['full-access', 'build'])(
  'starts work in %s on an agent that opens in plan',
  async (mode) => {
    const h = await startHost()
    h.hooks.opensIn = 'plan'
    const work = await h.deliver('full', mode, 'opencode')
    expect(h.seen[0]).toMatchObject({ mode: 'build' })
    expect(await h.sessions.toolMode(work.id)).toMatchObject({ id: 'build' })
    // As another computer asks for it.
    const far = await h.sessions.create({
      agentId: 'opencode',
      projectPath: folder,
      prompt: [{ type: 'text', text: 'From afar' }],
      title: 'Far job',
      scope: { level: 'commands', web: true },
      permissionMode: 'full-access',
      options: { mode },
      registerProject: false,
      bot: {
        botId: 'far-bot',
        role: 'work',
        requestId: 'far-1',
        homeHostId: 'far',
        sourceKind: 'main',
      },
    } as Parameters<typeof h.sessions.create>[0])
    await vi.waitFor(async () =>
      expect(await h.sessions.toolMode(far.id)).toMatchObject({ id: 'build' }),
    )
  },
)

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
  const raised = {
    permissionPolicy: { level: 'auto' },
    botWorkPermission: { level: 'commands', requestedMode: 'auto' },
  }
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
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Fix it'))).toMatchObject({
      mode: 'build',
      level: 'full',
    }),
  )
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

it.each(['claude-code', 'opencode'])(
  'raises work that may run commands to full (%s)',
  async (agent) => {
    const h = await startHost()
    const work = await h.deliver('full', 'auto')
    await work.change({ agent })
    expect(await work.level()).toBe('commands')
    const out = await work.change({ mode: 'full-access', text: 'Go on' })
    expect(out.isError, JSON.stringify(out.content)).toBeUndefined()
    await vi.waitFor(() =>
      expect(h.seen.find((item) => item.text.includes('Go on'))).toMatchObject({
        mode: agent === 'opencode' ? 'build' : 'bypassPermissions',
        level: 'full',
      }),
    )
  },
)

it('raises work that may edit to an unranked mode that runs commands', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'accept-edits')
  expect(await work.level()).toBe('write')
  const out = await work.change({ agent: 'kimi', mode: 'yolo', text: 'Go on' })
  expect(out.isError, JSON.stringify(out.content)).toBeUndefined()
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Go on'))).toMatchObject({
      mode: 'yolo',
      level: 'commands',
    }),
  )
})

it.each([
  { agent: 'claude-code', granted: true, mode: 'bypassPermissions', level: 'full' },
  { agent: 'claude-code', granted: false, mode: 'default', level: 'commands' },
  { agent: 'opencode', granted: false, mode: 'plan', level: 'commands' },
])(
  'goes by the mode set, not by what a cut turn was to put back ($agent, $granted)',
  async ({ agent, granted, mode, level }) => {
    const h = await startHost()
    const work = await h.deliver('full', 'auto')
    // As a turn at a lower level leaves it when the host stops in the middle of it.
    await h.sessions.setConfigOption(work.id, 'mode', 'default')
    const { record } = h.liveOf(work.id)
    record.botTurnRestore = { optionId: 'mode', value: 'auto', applied: 'default' }
    if (!granted) h.hooks.beforeRaise = () => h.bots.update(work.bot.id, { grants: [] })
    const out = await work.change({ agent, mode: 'full-access' })
    expect(out.isError, JSON.stringify(out.content)).toBe(granted ? undefined : true)
    expect(await h.sessions.toolMode(work.id)).toMatchObject({ id: mode })
    expect(await work.level()).toBe(level)
    expect(record).not.toHaveProperty('botTurnRestore')
    expect(record).not.toHaveProperty('botWorkRaise')
  },
)

it('puts an unranked agent back from a mode that runs commands', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'accept-edits')
  h.hooks.beforeRaise = () => h.bots.update(work.bot.id, { grants: [] })
  const out = await work.change({ agent: 'kimi', mode: 'yolo', text: 'Go on' })
  expect(out.isError).toBe(true)
  expect(await h.sessions.toolMode(work.id)).toMatchObject({ id: 'default' })
  expect(await work.level()).toBe('write')
  const { record } = h.liveOf(work.id)
  expect(record).toMatchObject({ botWorkPermission: { level: 'write' } })
  expect(record).not.toHaveProperty('botWorkRaise')
  expect(h.seen.some((item) => item.text.includes('Go on'))).toBe(false)
})

/** A message of other work of the same Bot that may only read. */
const fromReader = (botId: string): FromSession => ({
  sessionId: 'reader',
  title: 'Reader',
  bot: { id: botId, name: 'Dev', level: 'read' },
})

it.each([
  { granted: true, mode: 'bypassPermissions', level: 'full' },
  { granted: false, mode: 'default', level: 'read' },
])(
  "holds other work's message during a raise to what its sender may do (raised: $granted)",
  async ({ granted, mode, level }) => {
    const h = await startHost()
    const work = await h.deliver('full', 'plan')
    h.liveOf(work.id).record.bot!.visibility = 'project'
    let take: (() => void) | undefined
    h.hooks.beforeMode = () => new Promise<void>((resolve) => (take = resolve))
    if (!granted) h.hooks.beforeRaise = () => h.bots.update(work.bot.id, { grants: [] })
    const asked = work.change({ mode: 'full-access' })
    await vi.waitFor(() => expect(take).toBeDefined())
    const sent = await h.sessions.sendFromBot(work.id, 'Meanwhile', fromReader(work.bot.id))
    expect(sent.delivered).toBe('queued')
    h.hooks.beforeMode = undefined
    take!()
    expect((await asked).isError).toBe(granted ? undefined : true)
    await vi.waitFor(() =>
      expect(h.seen.find((item) => item.text.includes('Meanwhile'))).toMatchObject({
        mode: 'default',
      }),
    )
    // Only that message was held to it.
    await vi.waitFor(async () =>
      expect(await h.sessions.toolMode(work.id)).toMatchObject({ id: mode }),
    )
    expect(await work.level()).toBe(level)
  },
)

it("lowers the session again for other work's message when a raise comes in between", async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'auto')
  h.liveOf(work.id).record.bot!.visibility = 'project'
  let lower: (() => void) | undefined
  h.hooks.beforeMode = () => new Promise<void>((resolve) => (lower = resolve))
  await h.sessions.sendFromBot(work.id, 'Meanwhile', fromReader(work.bot.id))
  await vi.waitFor(() => expect(lower).toBeDefined())
  h.hooks.beforeMode = undefined
  const asked = work.change({ mode: 'full-access' })
  await new Promise((resolve) => setTimeout(resolve, 50))
  lower!()
  expect((await asked).isError).toBeUndefined()
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Meanwhile'))).toMatchObject({
      mode: 'default',
      level: 'full',
    }),
  )
  await vi.waitFor(async () =>
    expect(await h.sessions.toolMode(work.id)).toMatchObject({ id: 'bypassPermissions' }),
  )
})

it.each([
  { way: 'sent', granted: true },
  { way: 'sent', granted: false },
  { way: 'resumed', granted: true },
])(
  "fails the user's message during a raise that came as other work's was set up ($way, raised: $granted)",
  async ({ way, granted }) => {
    const h = await startHost({ raiseWaitMs: 100 })
    const work = await h.deliver('full', 'auto')
    h.liveOf(work.id).record.bot!.visibility = 'project'
    let lower: (() => void) | undefined
    h.hooks.beforeMode = () => new Promise<void>((resolve) => (lower = resolve))
    await h.sessions.sendFromBot(work.id, 'Meanwhile', fromReader(work.bot.id))
    await vi.waitFor(() => expect(lower).toBeDefined())
    let take: (() => void) | undefined
    h.hooks.beforeMode = () => new Promise<void>((resolve) => (take = resolve))
    if (!granted) h.hooks.beforeRaise = () => h.bots.update(work.bot.id, { grants: [] })
    const asked = work.change({ mode: 'full-access' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    lower!()
    await vi.waitFor(() => expect(take).toBeDefined())
    expect(h.liveOf(work.id).record.botTurnRestore).toMatchObject({ value: 'auto' })

    if (way === 'resumed') await h.sessions.resumeQueue(work.id)
    await h.sessions.queue(work.id, [{ type: 'text', text: 'Too early' }])
    await vi.waitFor(() => expect(h.sessions.summary(work.id).error).toContain('still changing'))

    h.hooks.beforeMode = undefined
    take!()
    expect((await asked).isError).toBe(granted ? undefined : true)
    await vi.waitFor(() =>
      expect(h.seen.find((item) => item.text.includes('Meanwhile'))).toMatchObject({
        mode: 'default',
      }),
    )
    // The mode from before the raise does not come back over it.
    await vi.waitFor(async () =>
      expect(await h.sessions.toolMode(work.id)).toMatchObject({
        id: granted ? 'bypassPermissions' : 'default',
      }),
    )
    expect(await work.level()).toBe(granted ? 'full' : 'commands')
    expect(h.seen.some((item) => item.text.includes('Too early'))).toBe(false)
  },
)

it('holds a message back while the agent is still taking the mode of a raise', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  let take: (() => void) | undefined
  h.hooks.beforeMode = () => new Promise<void>((resolve) => (take = resolve))
  h.hooks.beforeRaise = () => h.bots.update(work.bot.id, { grants: [] })
  const asked = work.change({ mode: 'full-access' })
  await vi.waitFor(() => expect(take).toBeDefined())
  await h.sessions.queue(work.id, [{ type: 'text', text: 'Meanwhile' }])
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(h.seen.some((item) => item.text.includes('Meanwhile'))).toBe(false)

  h.hooks.beforeMode = undefined
  take!()
  expect((await asked).isError).toBe(true)
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Meanwhile'))).toMatchObject({
      mode: 'default',
      level: 'read',
    }),
  )
  expect(await work.level()).toBe('read')
})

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

it.each([
  { agent: 'claude-code', mode: 'bypassPermissions' },
  { agent: 'opencode', mode: 'build' },
])('runs a message that comes meanwhile only once the work was raised ($agent)', async (to) => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  let sending: Promise<unknown> | undefined
  h.hooks.beforeRaise = async () => {
    sending = h.sessions.queue(work.id, [{ type: 'text', text: 'Meanwhile' }])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.seen.some((item) => item.text.includes('Meanwhile'))).toBe(false)
  }
  const out = await work.change({ agent: to.agent, mode: 'full-access' })
  expect(out.isError, JSON.stringify(out.content)).toBeUndefined()
  await sending
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Meanwhile'))).toMatchObject({
      mode: to.mode,
      level: 'full',
    }),
  )
  expect(h.liveOf(work.id).record).toMatchObject({ botWorkPermission: { level: 'full' } })
})

it.each([true, false])(
  'does not raise the order of a session that another switch is putting back (saved: %s)',
  async (saves) => {
    const h = await startHost()
    const work = await h.deliver('full', 'plan')
    const { file } = (h.sessions as unknown as { deps: { file: SessionsFileStore } }).deps
    const write = file.flushWritten.bind(file)
    let failed = 0
    let narrow: (() => void) | undefined
    let undone: Promise<boolean> | undefined
    h.hooks.beforeRaise = async () => {
      h.hooks.beforeMode = () => new Promise<void>((resolve) => (narrow = resolve))
      undone = h.bots.keepWorkToOrder('undo', {
        callerSessionId: work.mainId,
        targetHostId: null,
        sessionId: work.id,
        agentId: 'claude-code',
        mode: 'bypassPermissions',
      })
      await vi.waitFor(() => expect(narrow).toBeDefined())
    }
    const asked = work.change({ mode: 'full-access' })
    await vi.waitFor(() => expect(narrow).toBeDefined())
    // The order is saved by now, and the agent has not answered yet.
    await new Promise((resolve) => setTimeout(resolve, 100))
    h.hooks.beforeMode = undefined
    // Only what says that the session was put back cannot be saved.
    const writing = vi.spyOn(file, 'flushWritten').mockImplementation(async () => {
      const { botWorkRaise, botWorkPermission } = h.liveOf(work.id).record
      if (saves || botWorkRaise || botWorkPermission?.level !== 'read') return write()
      failed += 1
      return false
    })
    narrow!()
    expect((await asked).isError).toBe(true)
    expect(await undone).toBe(saves)
    writing.mockRestore()
    expect(failed > 0).toBe(!saves)
    expect(await work.level()).toBe('read')
    expect(await h.sessions.toolMode(work.id)).toMatchObject({ id: 'default' })
    expect(h.liveOf(work.id).record).toMatchObject({ botWorkPermission: { level: 'read' } })

    // Nothing of it stands in the way of the next raise.
    h.hooks.beforeRaise = undefined
    expect((await work.change({ mode: 'full-access' })).isError).toBeUndefined()
    expect(await work.level()).toBe('full')
    expect(await h.sessions.toolMode(work.id)).toMatchObject({ id: 'bypassPermissions' })
  },
)

it('puts a session back before the next step of a raise looks at it', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  expect(await h.sessions.lowerBotWork(work.id, 'read', 'start')).toBe(true)
  await h.sessions.switchAgentFromTool(work.id, {
    agentId: 'claude-code',
    mode: 'bypassPermissions',
  })
  const steps = [
    h.sessions.lowerBotWork(work.id, 'read', 'undo'),
    h.sessions.lowerBotWork(work.id, 'full', 'done'),
  ]
  expect(await Promise.all(steps)).toEqual([true, false])
  expect(h.liveOf(work.id).record).toMatchObject({ botWorkPermission: { level: 'read' } })
  expect(await h.sessions.toolMode(work.id)).toMatchObject({ id: 'default' })
})

it('holds a message back until the raise is saved, and runs it no wider when it cannot be', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  const { file } = (h.sessions as unknown as { deps: { file: SessionsFileStore } }).deps
  let saved!: (done: boolean) => void
  const writing = vi.spyOn(file, 'flushWritten')
  h.hooks.beforeRaise = async () => {
    writing.mockClear()
    writing.mockImplementationOnce(() => new Promise((resolve) => (saved = resolve)))
  }
  const asked = work.change({ mode: 'full-access' })
  await vi.waitFor(() => expect(saved).toBeDefined())
  await h.sessions.sendFromTool(work.id, 'Meanwhile', undefined, false)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(h.seen.some((item) => item.text.includes('Meanwhile'))).toBe(false)

  saved(false)
  expect((await asked).isError).toBe(true)
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Meanwhile'))).toMatchObject({
      mode: 'default',
      level: 'read',
    }),
  )
  expect(await work.level()).toBe('read')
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

it('fails a message that waits too long for an agent that hangs over the mode of a raise', async () => {
  const h = await startHost({ raiseWaitMs: 100 })
  const work = await h.deliver('full', 'plan')
  let take: (() => void) | undefined
  h.hooks.beforeMode = () => new Promise<void>((resolve) => (take = resolve))
  const asked = work.change({ mode: 'full-access' })
  await vi.waitFor(() => expect(take).toBeDefined())
  await h.sessions.queue(work.id, [{ type: 'text', text: 'Too early' }])
  await vi.waitFor(() => expect(h.sessions.summary(work.id).error).toContain('still changing'))
  expect(h.liveOf(work.id).thread.session.status).toBe('ready')
  expect(await work.level()).toBe('read')

  // The raise itself goes on once the agent answers after all.
  h.hooks.beforeMode = undefined
  take!()
  expect((await asked).isError).toBeUndefined()
  await h.sessions.queue(work.id, [{ type: 'text', text: 'Go on' }])
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Go on'))).toMatchObject({
      mode: 'bypassPermissions',
      level: 'full',
    }),
  )
  expect(h.seen.some((item) => item.text.includes('Too early'))).toBe(false)
})

it('fails a message that waits too long where the raise has to connect the agent first', async () => {
  const h = await startHost({ raiseWaitMs: 100 })
  const work = await h.deliver('full', 'plan')
  // As once it was idle for long enough.
  const live = h.liveOf(work.id) as Live
  const inner = h.sessions as unknown as { detachStale(live: Live): Promise<void> }
  await inner.detachStale(live)
  let take: (() => void) | undefined
  h.hooks.beforeMode = () => new Promise<void>((resolve) => (take = resolve))
  const asked = work.change({ mode: 'full-access' })
  await vi.waitFor(() => expect(take).toBeDefined())
  expect(live.connection).toBeNull()
  await h.sessions.queue(work.id, [{ type: 'text', text: 'Too early' }])
  await vi.waitFor(() => expect(h.sessions.summary(work.id).error).toContain('still changing'))

  h.hooks.beforeMode = undefined
  take!()
  expect((await asked).isError).toBeUndefined()
  await h.sessions.queue(work.id, [{ type: 'text', text: 'Go on' }])
  await vi.waitFor(() =>
    expect(h.seen.find((item) => item.text.includes('Go on'))).toMatchObject({
      mode: 'bypassPermissions',
      level: 'full',
    }),
  )
  expect(h.seen.some((item) => item.text.includes('Too early'))).toBe(false)
})

it('holds a message back for a raise that begins while its turn connects', async () => {
  const h = await startHost()
  const work = await h.deliver('full', 'plan')
  const inner = h.sessions as unknown as Record<'connect', (live: Live) => Promise<unknown>>
  const connect = inner.connect.bind(h.sessions)
  let release: (() => void) | undefined
  vi.spyOn(inner, 'connect').mockImplementationOnce((live) => {
    release = h.sessions.holdBotWorkTurns(work.id)
    return connect(live)
  })
  await h.sessions.queue(work.id, [{ type: 'text', text: 'Meanwhile' }])
  await vi.waitFor(() => expect(release).toBeDefined())
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(h.seen.some((item) => item.text.includes('Meanwhile'))).toBe(false)
  release!()
  await vi.waitFor(() => expect(h.seen.some((item) => item.text.includes('Meanwhile'))).toBe(true))
})

it("keeps another session's message queued however long a raise takes", async () => {
  const h = await startHost({ raiseWaitMs: 50 })
  const work = await h.deliver('full', 'plan')
  let take: (() => void) | undefined
  h.hooks.beforeMode = () => new Promise<void>((resolve) => (take = resolve))
  const asked = work.change({ mode: 'full-access' })
  await vi.waitFor(() => expect(take).toBeDefined())
  const from: FromSession = { sessionId: 'other', title: 'Other' }
  const sent = await h.sessions.sendFromTool(work.id, 'Meanwhile', from, false)
  expect(sent.delivered).toBe('queued')
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(h.sessions.summary(work.id).error).toBeFalsy()
  h.hooks.beforeMode = undefined
  take!()
  expect((await asked).isError).toBeUndefined()
  await vi.waitFor(() =>
    expect(h.seen.filter((item) => item.text.includes('Meanwhile'))).toMatchObject([
      { mode: 'bypassPermissions', level: 'full' },
    ]),
  )
})

it('fails a message whose agent hangs as it is put back after a raise cut short', async () => {
  const first = await startHost()
  const before = await first.deliver('full', 'plan')
  first.hooks.stopsHere = true
  first.hooks.beforeRaise = () => first.bots.update(before.bot.id, { grants: [] })
  await before.change({ mode: 'full-access' })

  const { work, seen, sessions, hooks, liveOf } = await restart(before, { raiseWaitMs: 100 })
  let take: (() => void) | undefined
  hooks.beforeMode = () => new Promise<void>((resolve) => (take = resolve))
  await sessions.queue(work.id, [{ type: 'text', text: 'Too early' }])
  await vi.waitFor(() => expect(sessions.summary(work.id).error).toContain('still changing'))
  hooks.beforeMode = undefined
  take!()
  await vi.waitFor(() => expect(liveOf(work.id).record).not.toHaveProperty('botWorkRaise'))
  await sessions.queue(work.id, [{ type: 'text', text: 'Look again' }])
  await vi.waitFor(() =>
    expect(seen.find((item) => item.text.includes('Look again'))).toMatchObject({
      mode: 'default',
      level: 'read',
    }),
  )
  expect(seen.some((item) => item.text.includes('Too early'))).toBe(false)
})

it.each([
  { saves: false, text: undefined },
  { saves: false, text: 'Fix it' },
  { saves: true, text: 'Fix it' },
])(
  'waits for a raise that is being saved before the next one (saves: $saves, text: $text)',
  async ({ saves, text }) => {
    const h = await startHost()
    const work = await h.deliver('full', 'plan')
    const inner = h.bots as unknown as Record<'persistRequests', () => Promise<void>>
    let finish: (() => void) | undefined
    vi.spyOn(inner, 'persistRequests').mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          finish = saves ? resolve : () => reject(new Error('The disk is full'))
        }),
    )
    const first = work.change({ mode: 'full-access' }).catch((error: Error) => error)
    await vi.waitFor(() => expect(finish).toBeDefined())
    let answered = false
    const readied = vi.spyOn(h.bots, 'keepWorkToOrder')
    const second = work.change({ mode: 'full-access', text }).finally(() => (answered = true))
    await vi.waitFor(() => expect(readied).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(answered).toBe(false)

    finish!()
    if (!saves) expect(await first).toMatchObject({ message: 'The disk is full' })
    expect((await second).isError).toBe(saves ? undefined : true)
    expect(await work.level()).toBe(saves ? 'full' : 'read')
    expect(await h.sessions.toolMode(work.id)).toMatchObject({
      id: saves ? 'bypassPermissions' : 'default',
    })
    // Without a message that runs, the order is as finished as before.
    if (!saves) expect((await work.orderNow()).status).toBe('delivered')
    if (saves) await vi.waitFor(() => expect(h.seen.at(-1)).toMatchObject({ level: 'full' }))
    expect(h.seen.some((item) => item.text.includes('Fix it'))).toBe(saves)
  },
)

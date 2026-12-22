// The level a webhook call runs at, with real sessions and Bots together: a call with a key joins
// the open work only while that work's session is as the webhook opened it, and work that waited
// its turn starts at the level the webhook has then.

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import {
  BOT_WEBHOOK_HTTP_STATUS,
  type BotGrant,
  type BotRemoteCall,
  type BotWebhookInput,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import { signWebhookBody, webhookAckFrame } from './webhooks'

const PLATFORM = process.platform as Platform
const MODES: Partial<Record<AgentId, string[]>> = {
  codex: ['read-only', 'agent', 'agent-full-access'],
  opencode: ['plan', 'build', 'yolo'],
}
const KEY = { 'x-kettu-key': 'deploy-7' }

let dir: string
let repo: string
const cleanups: (() => Promise<void>)[] = []

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-webhook-levels-')))
  repo = path.join(dir, 'app')
  await mkdir(repo)
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

interface FakeTurn {
  session: string
  text: string
  mode: string
  end: () => void
}

/** One run of the host on `dir`; a second one on the same folder is a restart. */
async function startHost(agentId: AgentId = 'codex') {
  const modes = [...MODES[agentId]!]
  const modeOf = new Map<string, string>()
  const targets = new Map<string, SessionTarget>()
  const turns: FakeTurn[] = []
  const seen: { text: string; mode: string }[] = []
  const config = (id: string): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: modeOf.get(id) ?? modes[1]!,
      choices: modes.map((value) => ({ value, name: value })),
    },
  ]
  let acp = 0
  const connection: Partial<AgentConnection> = {
    isClosed: false,
    systemPromptAppend: true,
    newSession: async () => {
      const sessionId = `acp-${Date.now()}-${++acp}`
      return { sessionId, config: config(sessionId) }
    },
    resumeSession: async (sessionId) => ({ sessionId, config: config(sessionId) }),
    setConfigOption: async (id, option, value) => {
      if (option === 'mode') modeOf.set(id, String(value))
      return config(id)
    },
    prompt: (session, blocks) =>
      new Promise<PromptResult>((resolve) => {
        const text = blocks.map((block) => ('text' in block ? block.text : '')).join('')
        const mode = modeOf.get(session) ?? modes[1]!
        seen.push({ text, mode })
        const turn: FakeTurn = {
          session,
          text,
          mode,
          end: () => {
            turns.splice(turns.indexOf(turn), 1)
            resolve({ stopReason: 'end_turn', tokens: null, models: [] })
          },
        }
        turns.push(turn)
      }),
    cancel: async (session) => {
      for (const turn of turns.filter((item) => item.session === session)) turn.end()
    },
    register: (id, target) => void targets.set(id, target),
    unregister: () => {},
    reopen: () => {},
    closeSession: async () => {},
  }
  const runtime = {
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection,
  }
  const stateOf = (summary: SessionSummary) => ({
    status: summary.status,
    permissionCount: summary.permissionCount,
    error: summary.error ?? null,
    lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
    lastTurnReason: summary.lastTurn?.reason ?? null,
    workPending: summary.workPending === true,
    interrupted: summary.interrupted ?? null,
    agentId: summary.agentId,
    ...(summary.botOutsideOnly ? { outsideOnly: true as const } : {}),
    ...(summary.botDroppedCalls ? { droppedCalls: summary.botDroppedCalls } : {}),
    ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
  })
  const events = {
    summary: (summary: SessionSummary) => {
      void bots.onLocalSessionUpdate({
        sessionId: summary.id,
        ...stateOf(summary),
        branch: summary.branch,
        archivedAt: summary.archivedAt,
        origin: summary.origin,
      })
    },
  }
  const project = { path: repo, name: 'app', kind: 'folder' as const }
  const projects = {
    list: () => [project],
    listScanned: async () => [project],
    resolveDirectory: async (folder: string) => folder,
    add: async () => project,
    find: (folder: string) => (folder === repo ? project : undefined),
    findPrimary: () => undefined,
    worktreeSettings: () => ({}),
  } as unknown as Projects
  const sessions: SessionManager = new SessionManager({
    platform: PLATFORM,
    agents: {
      has: (id: AgentId) => id === agentId,
      name: () => 'Agent',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_id: string, value: unknown[]) => value,
      offersFullAccess: () => true,
      status: () => ({ capabilities: {}, signIn: 'signed-in' }),
      whileOpening: (_id: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy(events, {
      get: (target, key) => target[key as keyof typeof target] ?? (() => {}),
    }) as unknown as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
    botWorkHasActiveRequest: (sessionId) => bots.hasActiveRequestForWorkSession(sessionId),
  } as ConstructorParameters<typeof SessionManager>[0])

  const secrets = new Map<string, string>()
  const remoteCalls: BotRemoteCall[] = []
  /** What the paired computer says of its sessions. */
  const far = {
    outsideOnly: true,
    dispatched: 0,
    offline: false,
    /** Runs while a session's state is being asked for. */
    onProbe: null as (() => Promise<unknown>) | null,
  }
  /** What reached the callback address. */
  const posts: { deliveryId: string; key: string | null; status: string; error: string }[] = []
  const bridge = {
    createMainSession: async () => ({ sessionId: 'main-1' }),
    createWorkSession: (params) => sessions.createBotWorkSession({ ...params, worktree: false }),
    sendMessage: async (id, content, options) => {
      if (sessions.has(id)) {
        await sessions.queue(id, content, undefined, undefined, undefined, { from: options?.from })
      }
    },
    addNotice: () => {},
    readLatestReply: async () => 'Done.',
    archiveSession: (id) => sessions.archive(id),
    stopSession: (id) => sessions.cancel(id),
    deleteSession: async () => {},
    countBotWorkSessions: () => 0,
    isBotMainNonEmpty: () => false,
    hasActiveMainSession: () => true,
    isSessionRunning: (id) => sessions.isSessionWorking(id),
    botRefOf: (id) => sessions.botRefOf(id),
    workState: (id) => (sessions.has(id) ? stateOf(sessions.summary(id)) : null),
    upsertReceiptJob: () => {},
    addHandoffEntry: () => null,
    updateHandoffEntry: () => {},
  } as BotSessionBridge
  const bots: BotManager = new BotManager({
    userDataPath: dir,
    platform: PLATFORM,
    homeDir: dir,
    hostName: () => 'Test',
    settings: () => ({ ...DEFAULT_SETTINGS, bots: { maxConcurrent: 6 } }) as never,
    projects: () => projects.list(),
    projectsScanned: async () => projects.list(),
    agents: () => [],
    sessions: bridge,
    emit: () => {},
    log: () => {},
    reportDebounceMs: 1,
    webhooks: {
      secret: (id: string) => secrets.get(id) ?? 'whsec_test',
      setSecret: async (id: string, secret: string | null) => {
        if (secret !== null) secrets.set(id, secret)
      },
      baseUrl: () => 'https://hooks.example.test/',
      changed: () => {},
      fetch: async (_url: string, init: { body: Uint8Array }) => {
        posts.push(JSON.parse(Buffer.from(init.body).toString('utf8')))
        return new Response(null, { status: 200 })
      },
    },
    remote: async (call: BotRemoteCall) => {
      remoteCalls.push(call)
      if (call.kind === 'list_targets') {
        const target = { hostId: 'far', name: 'Far', platform: 'linux', online: true, self: false }
        const projects = [{ path: '/srv/api', name: 'api' }]
        return { ok: true, data: [{ ...target, projects, agents: [], load: null }] }
      }
      if (call.kind === 'dispatch_session') {
        return { ok: true, data: { sessionId: `far-${++far.dispatched}`, branch: null } }
      }
      if (call.kind === 'session_state') {
        await far.onProbe?.()
        if (far.offline) return { ok: false, code: 'offline', message: 'Far is offline.' }
        const state = { status: 'running', permissionCount: 0, error: null, lastTurnEndedAt: null }
        const own = far.outsideOnly || call.sessionId !== 'far-1'
        return {
          ok: true,
          data: { ...state, workPending: true, agentId, ...(own ? { outsideOnly: true } : {}) },
        }
      }
      return { ok: true, data: null }
    },
  } as BotManagerDeps)
  await sessions.load()
  await bots.load()

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    bots.dispose()
    sessions.shutdown()
    await sessions.flush()
  }
  cleanups.push(stop)

  let calls = 0
  const call = (hookId: string, body: object, headers: Record<string, string> = {}) => {
    const raw = Buffer.from(JSON.stringify({ ...body, n: `${Date.now()}-${++calls}` }))
    const at = Math.floor(Date.now() / 1000)
    return bots.handleWebhookCall({
      deliveryId: `wh_${Date.now()}_${calls}`,
      entryId: hookId,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-kettu-timestamp': String(at),
        'x-kettu-signature': signWebhookBody(secrets.get(hookId) ?? 'whsec_test', at, raw),
        ...headers,
      },
      body: raw,
      receivedAt: Date.now(),
    })
  }
  /** The modes the agent was in for each prompt holding `text`. */
  const modesFor = (text: string) =>
    seen.filter((item) => item.text.includes(text)).map((item) => item.mode)
  const reached = (text: string) =>
    vi.waitFor(() => expect(modesFor(text)).toHaveLength(1), { timeout: 8000 })
  const endTurn = (text: string) => turns.find((turn) => turn.text.includes(text))!.end()
  const work = async (botId: string) =>
    (await bots.workOf(botId)).sort((a, b) => a.createdAt - b.createdAt)
  return {
    sessions,
    bots,
    call,
    modesFor,
    reached,
    endTurn,
    work,
    turns,
    targets,
    calls: async (botId: string) => (await bots.get(botId)).webhookDeliveries ?? [],
    modes,
    posts,
    remoteCalls,
    far,
    stop,
  }
}

type Host = Awaited<ReturnType<typeof startHost>>

const grant = (level: 'full' | 'read', hostId: string | null = null): BotGrant => ({
  kind: 'project',
  hostId,
  path: hostId === null ? repo : '/srv/api',
  level,
})
const inProject = () => ({ project: { hostId: null, path: repo, name: 'app' } })

async function botWithHook(
  h: Host,
  hook: Partial<BotWebhookInput> = {},
  more: { grants?: BotGrant[]; agentId?: AgentId; maxConcurrent?: number } = {},
) {
  const bot = await h.bots.create({
    name: 'Ops',
    handle: 'ops',
    agentId: more.agentId ?? 'codex',
    grants: more.grants ?? [grant('full')],
  })
  if (more.maxConcurrent !== undefined) {
    await h.bots.update(bot.id, { limits: { ...bot.limits, maxConcurrent: more.maxConcurrent } })
  }
  const { webhookId } = await h.bots.createWebhook(bot.id, {
    name: 'CI',
    instruction: 'Look into it.',
    maxLevel: 'read',
    ...hook,
  })
  if ((await h.bots.get(bot.id))?.grantHolds?.length) {
    await h.bots.confirmGrant(bot.id, { kind: 'webhook', webhookId })
  }
  return { botId: bot.id, webhookId }
}

/** What the owner does to change a work session's mode: it is shown in its project first. */
async function widen(h: Host, sessionId: string, mode = 'agent-full-access') {
  h.sessions.setBotWorkVisibility(sessionId, 'project')
  h.sessions.assertUserWritable(sessionId)
  await h.sessions.setConfigOption(sessionId, 'mode', mode)
}

/** A command the agent asks about in the running turn `text` started. */
function ask(h: Host, text: string) {
  const turn = h.turns.find((item) => item.text.includes(text))!
  const entry = {
    kind: 'tool',
    id: 'tool-1',
    at: Date.now(),
    title: 'make deploy',
    toolKind: 'execute',
    status: 'pending',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
  }
  const answer = h.targets.get(turn.session)!.requestPermission(
    {
      toolCallId: 'call-1',
      toolEntryId: 'tool-1',
      options: [
        { id: 'once', name: 'Allow', kind: 'allow_once' },
        { id: 'always', name: 'Always', kind: 'allow_always' },
        { id: 'no', name: 'Reject', kind: 'reject_once' },
      ],
      output: { patches: [{ op: 'entry.add', entry }], effects: [] },
    } as never,
    new AbortController().signal,
  )
  answer.catch(() => {})
}

const ONE = '"step":"one"'
const TWO = '"step":"two"'

describe('a later call with the key of open work', { timeout: 30_000 }, () => {
  /** A webhook in the project whose first call is being worked on. */
  async function working(h: Host, hook: Partial<BotWebhookInput> = {}, agentId?: AgentId) {
    const made = await botWithHook(h, { ...inProject(), ...hook }, agentId ? { agentId } : {})
    await h.call(made.webhookId, { step: 'one' }, KEY)
    await h.reached(ONE)
    const [first] = await h.work(made.botId)
    return { ...made, sessionId: first!.sessionId! }
  }

  it('joins the running session while it is as the webhook opened it', async () => {
    const h = await startHost()
    const { botId, webhookId } = await working(h)
    await h.call(webhookId, { step: 'two' }, KEY)
    expect(await h.work(botId)).toHaveLength(1)
    h.endTurn(ONE)
    await h.reached(TWO)
    expect(h.modesFor(TWO)).toEqual(['read-only'])
  })

  it.each([
    ['codex', 'agent-full-access', 'read-only'],
    ['codex', 'agent', 'read-only'],
    ['opencode', 'build', 'plan'],
  ] as const)(
    'runs in a session of its own once the owner put the running one in another mode (%s, %s)',
    async (agentId, mode, own) => {
      const h = await startHost(agentId)
      const { botId, webhookId, sessionId } = await working(h, {}, agentId)
      expect(h.modesFor(ONE)).toEqual([own])
      await widen(h, sessionId, mode)
      await h.call(webhookId, { step: 'two' }, KEY)
      h.endTurn(ONE)
      await h.reached(TWO)
      expect(h.modesFor(TWO)).toEqual([own])
      // The next one goes on in the new session, not in the owner's.
      await h.call(webhookId, { step: 'three' }, KEY)
      expect(await h.work(botId)).toHaveLength(2)
      // What the owner writes there still runs as they chose.
      await h.sessions.queue(sessionId, [{ type: 'text', text: 'my own message' }], 'port')
      await h.reached('my own message')
      expect(h.modesFor('my own message')).toEqual([mode])
    },
  )

  it.each([
    ['its mode is changed', 'mode', 2],
    ['something is allowed for good', 'always', 2],
    ['a command is allowed once', 'once', 1],
  ] as const)('asked for a permission: %s', async (_name, how, sessions) => {
    const h = await startHost()
    const { botId, webhookId, sessionId } = await working(h)
    ask(h, ONE)
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('awaiting_permission'))
    if (how === 'mode') await widen(h, sessionId)
    else {
      const entry = (await h.sessions.snapshot(sessionId)).entries.find((e) => e.id === 'tool-1')
      const { permission } = entry as { permission: { requestId: string } }
      await h.sessions.respond(sessionId, permission.requestId, { optionId: how })
    }
    await h.call(webhookId, { step: 'two' }, KEY)
    expect(await h.work(botId)).toHaveLength(sessions)
  })

  it('opens a session after the work ended, whatever its mode is now', async () => {
    const h = await startHost()
    const { botId, webhookId, sessionId } = await working(h)
    h.endTurn(ONE)
    await vi.waitFor(async () => expect((await h.work(botId))[0]!.status).toBe('delivered'))
    await widen(h, sessionId)
    await h.call(webhookId, { step: 'two' }, KEY)
    await h.reached(TWO)
    expect(h.modesFor(TWO)).toEqual(['read-only'])
  })

  it('keeps its own level when the owner changes the session while it waits there', async () => {
    const h = await startHost()
    const { webhookId, sessionId } = await working(h)
    await h.call(webhookId, { step: 'two' }, KEY)
    await widen(h, sessionId)
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'my own message' }], 'port')
    h.endTurn(ONE)
    await h.reached(TWO)
    expect(h.modesFor(TWO)).toEqual(['read-only'])
    h.endTurn(TWO)
    await h.reached('my own message')
    expect(h.modesFor('my own message')).toEqual(['agent-full-access'])
  })

  it.each([
    [true, 1],
    [false, 2],
  ])('on a paired computer, joins only a session told to be unchanged: %s', async (own, count) => {
    const h = await startHost()
    const { webhookId } = await botWithHook(
      h,
      { project: { hostId: 'far', path: '/srv/api', name: 'api' } },
      { grants: [grant('full', 'far')] },
    )
    await h.call(webhookId, { step: 'one' }, KEY)
    expect(h.far.dispatched).toBe(1)
    h.far.outsideOnly = own
    await h.call(webhookId, { step: 'two' }, KEY)
    expect(h.far.dispatched).toBe(count)
  })

  it.each(['running', 'idle'])(
    'sent from a paired computer to a changed session, %s, keeps its own level',
    async (when) => {
      const h = await startHost()
      const { botId, sessionId } = await working(h)
      await widen(h, sessionId)
      const bot = { id: botId, name: 'Ops', level: 'read' as const }
      const from = {
        sessionId: '',
        title: 'Ops',
        report: false as const,
        outside: true as const,
        bot,
      }
      if (when === 'idle') {
        h.endTurn(ONE)
        await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('ready'))
      }
      await h.sessions.sendFromTool(sessionId, 'from afar', from, false)
      if (when === 'running') h.endTurn(ONE)
      await h.reached('from afar')
      expect(h.modesFor('from afar')).toEqual(['read-only'])
    },
  )

  it.each(['grant', 'webhook'])('opens a session once the %s is lowered', async (what) => {
    const h = await startHost()
    const { botId, webhookId } = await working(h, { maxLevel: 'full' })
    if (what === 'grant') await h.bots.update(botId, { grants: [grant('read')] })
    else await h.bots.updateWebhook(botId, webhookId, { maxLevel: 'read' })
    await h.call(webhookId, { step: 'two' }, KEY)
    expect((await h.work(botId)).map((item) => item.level)).toEqual(['full', 'read'])
  })

  it('opens a session once the open one holds a one-time grant', async () => {
    const h = await startHost()
    const { botId, webhookId, sessionId } = await working(h)
    await h.bots.applyTargetAccessGrant({
      botId,
      sessionId,
      hostId: 'far',
      decision: 'allow_once',
      projectMode: 'selected_projects',
      projectPaths: ['/srv/api'],
      level: 'full',
    } as never)
    expect(h.bots.getTemporaryGrants(botId, sessionId)).toHaveLength(1)
    await h.call(webhookId, { step: 'two' }, KEY)
    expect(await h.work(botId)).toHaveLength(2)
  })

  it.each(['before', 'while waiting', 'after'])(
    'does the same with a sessionKey, changed %s',
    async (when) => {
      const h = await startHost()
      const { botId, webhookId } = await botWithHook(h, inProject())
      await h.call(webhookId, { step: 'one', sessionKey: 'k1' })
      await h.reached(ONE)
      const sessionId = (await h.work(botId))[0]!.sessionId!
      if (when === 'before') await widen(h, sessionId)
      if (when !== 'after') await h.call(webhookId, { step: 'two', sessionKey: 'k1' })
      if (when === 'while waiting') await widen(h, sessionId)
      h.endTurn(ONE)
      if (when === 'after') {
        await vi.waitFor(async () => expect((await h.work(botId))[0]!.status).toBe('delivered'))
        await widen(h, sessionId)
        await h.call(webhookId, { step: 'two', sessionKey: 'k1' })
      }
      await h.reached(TWO)
      expect(h.modesFor(TWO)).toEqual(['read-only'])
    },
  )
})

describe('a call waiting for its turn', { timeout: 30_000 }, () => {
  /** A webhook at Full access whose second call waits behind its first. */
  async function waiting(h: Host, hook: Partial<BotWebhookInput> = {}, body = {}) {
    const made = await botWithHook(h, { maxLevel: 'full', ...hook }, { maxConcurrent: 1 })
    await h.call(made.webhookId, { step: 'one' })
    await h.reached(ONE)
    await h.call(made.webhookId, { step: 'two', ...body })
    expect((await h.work(made.botId)).map((item) => item.status)).toEqual(['running', 'queued'])
    return made
  }
  /** What the second call runs at, and what its first message says of that. */
  const second = async (h: Host, botId: string) => {
    h.endTurn(ONE)
    await h.reached(TWO)
    const work = (await h.work(botId))[1]!
    const told = /level="([^"]*)"/.exec(work.prompt)?.[1]
    return { level: work.level, told, mode: h.modesFor(TWO)[0] }
  }
  const READ = { level: 'read', told: 'read-only', mode: 'read-only' }
  const FULL = { level: 'full', told: 'full access', mode: 'agent-full-access' }

  it.each([
    ['in the Bot folder', {}, {}],
    ['in a project', { project: true }, {}],
    ['with a sessionKey', {}, { sessionKey: 'a' }],
  ])('starts at the level the webhook was lowered to, %s', async (_name, where, body) => {
    const h = await startHost()
    const { botId, webhookId } = await waiting(h, 'project' in where ? inProject() : {}, body)
    await h.bots.updateWebhook(botId, webhookId, { maxLevel: 'read' })
    expect(await second(h, botId)).toEqual(READ)
  })

  it.each([{}, { sessionKey: 'a' }])(
    'starts read-only once the webhook is removed (%o)',
    async (body) => {
      const h = await startHost()
      const { botId, webhookId } = await waiting(h, {}, body)
      await h.bots.removeWebhook(botId, webhookId)
      expect(await second(h, botId)).toEqual(READ)
    },
  )

  it('starts at the level its project was lowered to', async () => {
    const h = await startHost()
    const { botId } = await waiting(h, inProject())
    await h.bots.update(botId, { grants: [grant('read')] })
    expect(await second(h, botId)).toEqual(READ)
  })

  it('keeps its level while the webhook does, even turned off', async () => {
    const h = await startHost()
    const { botId, webhookId } = await waiting(h)
    await h.bots.updateWebhook(botId, webhookId, { enabled: false })
    expect(await second(h, botId)).toEqual(FULL)
  })

  it('starts at the lowered level after a restart', async () => {
    const before = await startHost()
    const { botId, webhookId } = await waiting(before)
    await before.bots.updateWebhook(botId, webhookId, { maxLevel: 'read' })
    await before.stop()
    const h = await startHost()
    await h.bots.cancelRequest((await h.work(botId))[0]!.id)
    await h.reached(TWO)
    expect(h.modesFor(TWO)).toEqual(['read-only'])
  })

  it('starts at the lowered level when it is run again', async () => {
    const h = await startHost()
    const { botId, webhookId } = await botWithHook(h, { maxLevel: 'full' })
    await h.call(webhookId, { step: 'one' })
    await h.reached(ONE)
    const { id } = (await h.work(botId))[0]!
    await h.bots.cancelRequest(id)
    await h.bots.updateWebhook(botId, webhookId, { maxLevel: 'read' })
    await h.bots.retryPending(id)
    await vi.waitFor(() => expect(h.modesFor(ONE)).toEqual(['agent-full-access', 'read-only']))
  })
})

describe('a webhook that changes while the open session is looked at', { timeout: 30_000 }, () => {
  /** A call with the key of work that is open on a paired computer, during whose look `change` runs. */
  async function during(h: Host, change: (botId: string, webhookId: string) => Promise<unknown>) {
    const made = await botWithHook(
      h,
      { project: { hostId: 'far', path: '/srv/api', name: 'api' }, maxLevel: 'full' },
      { grants: [grant('full', 'far')] },
    )
    await h.call(made.webhookId, { step: 'one' }, KEY)
    h.far.onProbe = async () => {
      h.far.onProbe = null
      await change(made.botId, made.webhookId)
    }
    const answer = await h.call(made.webhookId, { step: 'two' }, KEY)
    expect(h.remoteCalls.some((call) => call.kind === 'send_session')).toBe(false)
    return { ...made, answer }
  }

  it('opens a session at the level it was lowered to', async () => {
    const h = await startHost()
    const { botId, answer } = await during(h, (bot, hook) =>
      h.bots.updateWebhook(bot, hook, { maxLevel: 'read' }),
    )
    expect(answer).toEqual({ status: 'accepted' })
    const work = await h.work(botId)
    expect(work.map((item) => item.level)).toEqual(['full', 'read'])
    expect(work[1]!.prompt).toContain('level="read-only"')
  })

  it('turns the call down once it is off', async () => {
    const h = await startHost()
    const { botId, answer } = await during(h, (bot, hook) =>
      h.bots.updateWebhook(bot, hook, { enabled: false }),
    )
    expect(answer).toMatchObject({ status: 'rejected' })
    expect((await h.calls(botId))[0]).toMatchObject({ status: 'rejected', cause: 'off' })
    expect(await h.work(botId)).toHaveLength(1)
  })

  it('turns the call down once it is removed', async () => {
    const h = await startHost()
    const { botId, answer } = await during(h, (bot, hook) => h.bots.removeWebhook(bot, hook))
    expect(answer).toMatchObject({ status: 'rejected' })
    expect(await h.work(botId)).toHaveLength(1)
  })
})

describe('a call that is not run', { timeout: 30_000 }, () => {
  const callbackUrl = 'https://ci.example.test/done'
  const onFar = {
    project: { hostId: 'far', path: '/srv/api', name: 'api' },
    callbackUrl,
  }
  const NOT_RUN = { status: 'accepted', cause: 'no_mode' }

  /** The owner changes the session, whose agent no longer has the webhook's mode. */
  async function widenPast(h: Host, sessionId: string) {
    h.modes.splice(0, 1)
    await widen(h, sessionId)
  }

  it('says so in the list and at the callback address, once', async () => {
    const h = await startHost()
    const { botId, webhookId } = await botWithHook(h, { ...inProject(), callbackUrl })
    await h.call(webhookId, { step: 'one' }, KEY)
    await h.reached(ONE)
    const sessionId = (await h.work(botId))[0]!.sessionId!
    await h.call(webhookId, { step: 'two' }, KEY)
    const [two, one] = await h.calls(botId)
    expect(two).toMatchObject({ status: 'accepted', outcome: 'joined' })
    await widenPast(h, sessionId)
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'my own message' }], 'port')
    h.endTurn(ONE)
    await h.reached('my own message')
    await vi.waitFor(async () =>
      expect((await h.calls(botId))[0]).toMatchObject({ ...NOT_RUN, callback: 'sent' }),
    )
    const [after, first] = await h.calls(botId)
    expect(after).not.toHaveProperty('outcome')
    expect(first).toMatchObject({ id: one!.id, outcome: 'opened' })
    h.endTurn('my own message')
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('ready'))
    await vi.waitFor(async () => expect((await h.work(botId))[0]!.status).toBe('delivered'))
    expect(h.modesFor(TWO)).toEqual([])
    await vi.waitFor(() => expect(h.posts).toHaveLength(2))
    expect(h.posts.filter((post) => post.deliveryId === two!.id)).toEqual([
      expect.objectContaining({
        status: 'failed',
        key: 'deploy-7',
        error: expect.stringContaining('no mode narrow enough'),
      }),
    ])
  })

  it('ends the work that waited for that very call as failed', async () => {
    const h = await startHost()
    const { botId, webhookId } = await botWithHook(h, { ...inProject(), callbackUrl })
    await h.call(webhookId, { step: 'one', sessionKey: 'k1' })
    await h.reached(ONE)
    h.endTurn(ONE)
    await vi.waitFor(async () => expect((await h.work(botId))[0]!.status).toBe('delivered'))
    await h.call(webhookId, { step: 'two', sessionKey: 'k1' })
    await h.reached(TWO)
    const [two, one] = await h.calls(botId)
    const { sessionId } = (await h.work(botId))[0]!
    await h.bots.onLocalSessionUpdate({
      sessionId: sessionId!,
      status: 'running',
      permissionCount: 0,
      workPending: true,
      droppedCalls: [two!.id],
    })
    expect((await h.work(botId)).map((item) => item.status)).toEqual(['failed'])
    await vi.waitFor(async () =>
      expect((await h.calls(botId))[0]).toMatchObject({ ...NOT_RUN, callback: 'sent' }),
    )
    expect(h.posts.map((post) => [post.deliveryId, post.status])).toEqual([
      [one!.id, 'done'],
      [two!.id, 'failed'],
    ])
  })

  it('says so when a paired computer tells of it', async () => {
    const h = await startHost()
    const { botId, webhookId } = await botWithHook(h, onFar, { grants: [grant('full', 'far')] })
    await h.call(webhookId, { step: 'one' }, KEY)
    await h.call(webhookId, { step: 'two' }, KEY)
    const two = (await h.calls(botId))[0]!
    const sent = h.remoteCalls.find((call) => call.kind === 'send_session')
    expect(sent).toMatchObject({ from: { webhookCall: two.id, outside: true } })
    const update = {
      kind: 'session_update' as const,
      hostId: 'far',
      sessionId: 'far-1',
      status: 'running',
      permissionCount: 0,
      workPending: true,
      droppedCalls: [two.id],
    }
    await h.bots.onRemoteEvent(update)
    await h.bots.onRemoteEvent(update)
    await vi.waitFor(async () =>
      expect((await h.calls(botId))[0]).toMatchObject({ ...NOT_RUN, callback: 'sent' }),
    )
    expect(h.posts.map((post) => post.deliveryId)).toEqual([two.id])
  })

  it.each(['running', 'idle'])(
    'is named by its session, or turned down at once, when sent from a paired computer: %s',
    async (when) => {
      const h = await startHost()
      const { botId, webhookId } = await botWithHook(h, inProject())
      await h.call(webhookId, { step: 'one' }, KEY)
      await h.reached(ONE)
      const sessionId = (await h.work(botId))[0]!.sessionId!
      await widenPast(h, sessionId)
      const from = {
        sessionId: '',
        title: 'Ops',
        report: false as const,
        outside: true as const,
        webhookCall: 'wh_far',
        bot: { id: botId, name: 'Ops', level: 'read' as const },
      }
      if (when === 'running') {
        await h.sessions.sendFromTool(sessionId, 'from afar', from, false)
        h.endTurn(ONE)
        await vi.waitFor(() =>
          expect(h.sessions.summary(sessionId).botDroppedCalls).toEqual(['wh_far']),
        )
      } else {
        h.endTurn(ONE)
        await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('ready'))
        await expect(
          h.sessions.sendFromTool(sessionId, 'from afar', from, false),
        ).rejects.toMatchObject({ code: 'conflict', data: { reason: 'no_mode' } })
        await expect(
          h.sessions.queue(
            sessionId,
            [{ type: 'text', text: 'from afar' }],
            undefined,
            undefined,
            undefined,
            { from },
          ),
        ).rejects.toMatchObject({ code: 'conflict' })
      }
      expect(h.modesFor('from afar')).toEqual([])
    },
  )

  it('asks the caller to try again while the computer of the open session is offline', async () => {
    const h = await startHost()
    const { botId, webhookId } = await botWithHook(h, onFar, { grants: [grant('full', 'far')] })
    await h.call(webhookId, { step: 'one' }, KEY)
    h.far.offline = true
    const answer = await h.call(webhookId, { step: 'two' }, KEY)
    // The connector answers this one with `Retry-After`; it takes no status it does not know.
    expect(JSON.parse(webhookAckFrame('wh_1', answer))).toEqual({
      type: 'webhook_ack',
      deliveryId: 'wh_1',
      status: 'rate_limited',
    })
    expect(BOT_WEBHOOK_HTTP_STATUS[answer.status]).toBe(429)
    expect((await h.calls(botId))[0]).toMatchObject({
      status: 'rate_limited',
      cause: 'host_offline',
    })
    expect(await h.work(botId)).toHaveLength(1)
    expect(h.posts).toEqual([])
    h.far.offline = false
    expect(await h.call(webhookId, { step: 'two' }, KEY)).toEqual({ status: 'accepted' })
    expect((await h.calls(botId))[0]).toMatchObject({ outcome: 'joined' })
  })

  it('says so when that is known only after the caller had its answer', async () => {
    const h = await startHost()
    const { botId, webhookId } = await botWithHook(h, onFar, { grants: [grant('full', 'far')] })
    await h.call(webhookId, { step: 'one' }, KEY)
    let known = () => {}
    const looked = vi.fn()
    h.far.onProbe = () => {
      looked()
      return new Promise<void>((resolve) => (known = resolve))
    }
    h.far.offline = true
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const answer = h.call(webhookId, { step: 'two' }, KEY)
      while (looked.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve))
      await vi.advanceTimersByTimeAsync(7_000)
      expect(await answer).toEqual({ status: 'accepted' })
    } finally {
      vi.useRealTimers()
    }
    known()
    await vi.waitFor(async () =>
      expect((await h.calls(botId))[0]).toMatchObject({
        status: 'accepted',
        cause: 'host_offline',
        callback: 'sent',
      }),
    )
    expect(h.posts).toEqual([
      expect.objectContaining({ status: 'failed', error: 'Far is offline.' }),
    ])
  })
})

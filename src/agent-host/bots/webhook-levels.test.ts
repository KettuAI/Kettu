// The level that what comes from outside runs at, with real sessions and Bots together: a webhook
// call with a key goes on in its session at the level its webhook has then, whatever the owner made
// of that session, and work of a webhook or a channel that waited, was cut off or goes on runs at
// the level its entry has then.

import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { ANTIGRAVITY_FULL_ACCESS } from '@shared/agents'
import {
  botChats,
  type Bot,
  type BotGrant,
  type BotRemoteCall,
  type BotRequest,
  type BotWebhookInput,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { InstalledBotChannel } from '../plugins/service'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { BotManager } from './manager'
import type { InboundAnswer } from './channel-inbound'
import type { ChannelInboundMessage } from './channels/types'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import { signWebhookBody, webhookAckFrame } from './webhooks'

const PLATFORM = process.platform as Platform
const MODES: Partial<Record<AgentId, string[]>> = {
  codex: ['read-only', 'agent', 'agent-full-access'],
  opencode: ['plan', 'build', 'yolo'],
  antigravity: ['default', 'accept-edits', 'auto', 'plan', ANTIGRAVITY_FULL_ACCESS],
}
const CHANNEL = 'plugin:chat:main'
const FROM_MEMBER = { kind: 'channel', channelKey: CHANNEL, role: 'member', access: 'act' } as const
/** A channel where people who are not the owner are members. */
const CHAT_CHANNEL: InstalledBotChannel = {
  channelKey: CHANNEL,
  pluginId: 'chat',
  pluginName: 'chat-bot',
  pluginTitle: 'Chat',
  pluginIcon: null,
  channel: {
    id: 'main',
    title: { en: 'Chat' },
    capabilities: { sharedApp: true, direct: true, group: true, pairing: true },
    roles: [
      { id: 'member', title: { en: 'Member' }, default: 'ask' },
      { id: 'lead', title: { en: 'Lead' }, default: 'act' },
    ],
  },
  permissions: ['bots.bridge'],
  missingRequiredSettings: [],
}
const OUTDATED = 'Nothing was sent. Update Kettu on Far to 0.1.43 or later.'
const TOLD_OUTDATED = 'Kettu on the other computer is too old, so the message was not delivered.'
/** What only Kettu shows: the computer's name, its version and its folders. */
const PRIVATE = /\bFar\b|0\.1\.\d+|\/srv/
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

interface ChannelAnswer {
  messageId: string
  payload: { body: string }
}

interface FakeTurn {
  session: string
  text: string
  mode: string
  end: () => void
}

/** One run of the host on `dir`; a second one on the same folder is a restart. */
async function startHost(agentId: AgentId = 'codex', steering = false) {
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
    steer: async (session, blocks) => {
      const text = blocks.map((block) => ('text' in block ? block.text : '')).join('')
      seen.push({ text, mode: modeOf.get(session) ?? modes[1]! })
      return 'injected'
    },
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
    outsideTurns: true as const,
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
      status: () => ({ capabilities: { steering }, signIn: 'signed-in' }),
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
    botChatLevel: (botId, sessionId) => bots.chatLevel(botId, sessionId),
    botChatCeiling: (botId, sessionId) => bots.chatCeiling(botId, sessionId),
    botTurnCeiling: (sessionId, sender) => bots.turnCeiling(sessionId, sender),
  } as ConstructorParameters<typeof SessionManager>[0])

  const secrets = new Map<string, string>()
  const remoteCalls: BotRemoteCall[] = []
  /** What the paired computer says of its sessions. */
  const far = {
    outsideOnly: true,
    dispatched: 0,
    offline: false,
    /** Whether its Kettu runs each turn at its message's own level. */
    outsideTurns: true,
    /** Its Kettu cannot take who a message comes from. */
    outdated: false,
    /** Its session has nothing left to do. */
    idle: false,
    /** Runs while a session's state is being asked for. */
    onProbe: null as (() => Promise<unknown>) | null,
  }
  /** What reached the callback address. */
  const posts: { deliveryId: string; key: string | null; status: string; error: string }[] = []
  /** What went back to the channel. */
  const answers: ChannelAnswer[] = []
  /** Kettu's own lines in the chats. */
  const notices: { sessionId: string; description?: string }[] = []
  const bridge = {
    createMainSession: (params) => sessions.createBotMainSession(params),
    setBotChatLevel: (id, level) => sessions.setBotChatLevel(id, level),
    capBotChat: (id) => sessions.capBotChat(id),
    restoreBotChat: (id) => sessions.restoreBotChat(id),
    lowerBotWork: (id, level) => sessions.lowerBotWork(id, level),
    createWorkSession: (params) => sessions.createBotWorkSession({ ...params, worktree: false }),
    sendMessage: async (id, content, options) => {
      if (sessions.has(id)) {
        const { portId, device, ...rest } = options ?? {}
        await sessions.queue(id, content, portId, device, undefined, rest)
      }
    },
    addNotice: (sessionId, notice) => void notices.push({ sessionId, ...notice }),
    readLatestReply: async () => 'Done.',
    archiveSession: (id) => sessions.archive(id),
    stopSession: (id) => sessions.cancel(id),
    deleteSession: async () => {},
    countBotWorkSessions: () => 0,
    isBotMainNonEmpty: () => true,
    hasActiveMainSession: () => true,
    isSessionRunning: (id) => sessions.isSessionWorking(id),
    botRefOf: (id) => sessions.botRefOf(id),
    starterRank: (id) => (sessions.has(id) ? sessions.starterRank(id) : null),
    turnLevel: (id) => sessions.turnLevel(id),
    turnRole: (id) => sessions.turnRole(id),
    chatTurn: (id) => sessions.chatTurn(id),
    respondWorkPermission: (id, requestId, answer, device) =>
      sessions.respondFromBot(id, requestId, answer, device),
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
    channelPlugins: {
      installedChannels: () => [CHAT_CHANNEL],
      deliver: async (_plugin, _trigger, _event, payload) => {
        const { messageId, payload: said } = payload as ChannelAnswer
        answers.push({ messageId, payload: { body: said.body } })
      },
      hook: async () => [],
    },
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
        const status = far.idle ? 'ready' : 'running'
        const state = { status, permissionCount: 0, error: null, lastTurnEndedAt: null }
        const own = far.outsideOnly || call.sessionId !== 'far-1'
        return {
          ok: true,
          data: {
            ...state,
            workPending: !far.idle,
            agentId,
            ...(own ? { outsideOnly: true } : {}),
            ...(far.outsideTurns ? { outsideTurns: true } : {}),
          },
        }
      }
      if (call.kind === 'send_session' && far.outdated) {
        return { ok: false, code: 'outdated', message: OUTDATED }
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
    await bots.dispose()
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
    vi.waitFor(() => expect(modesFor(text)).toHaveLength(1), { timeout: 10_000 })
  const endTurn = (text: string) => turns.find((turn) => turn.text.includes(text))!.end()
  const work = async (botId: string) =>
    (await bots.workOf(botId)).sort((a, b) => a.createdAt - b.createdAt)
  let messages = 0
  /** A message from someone in a channel: a group of the Bot's own, or a thread of a shared app. */
  const say = async (
    botId: string,
    text: string,
    place: 'group' | 'thread',
    role = 'member',
    messageId?: string,
  ) => {
    const inside = bots as unknown as {
      channels: { roleLevel(bot: Bot, channelKey: string, chatId: string, role: string): string }
      channelInbound: { take(m: ChannelInboundMessage): Promise<InboundAnswer> }
    }
    const level = inside.channels.roleLevel(await bots.get(botId), CHANNEL, 'room-1', role)
    const n = `${Date.now()}-${++messages}`
    const message: ChannelInboundMessage = {
      botId,
      channelKey: CHANNEL,
      connectionId: place === 'group' ? 'conn-1' : null,
      channelTitle: 'Chat',
      channelShortLabel: 'CH',
      capabilities: { direct: true, group: true },
      dedupId: n,
      chatId: 'room-1',
      threadId: place === 'group' ? null : 'topic-1',
      messageId: messageId ?? n,
      deliveryId: messageId ?? n,
      senderId: 'someone',
      senderLabel: 'Someone',
      role,
      access: level === 'full' ? 'act' : 'ask',
      isDirect: false,
      text,
      ...(place === 'thread' ? { scope: 'team/app' } : {}),
    }
    return inside.channelInbound.take(message)
  }
  return {
    sessions,
    bots,
    call,
    say,
    modesFor,
    reached,
    endTurn,
    work,
    turns,
    targets,
    calls: async (botId: string) => (await bots.get(botId)).webhookDeliveries ?? [],
    modes,
    posts,
    answers,
    notices,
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

/** The first session of the paired computer ends its turn. */
async function endFar(h: Host, botId: string) {
  h.far.idle = true
  await h.bots.onRemoteEvent({
    kind: 'session_update',
    hostId: 'far',
    sessionId: 'far-1',
    status: 'ready',
    permissionCount: 0,
    workPending: false,
    lastTurnEndedAt: Date.now(),
    lastTurnReason: 'end_turn',
  })
  await vi.waitFor(async () => expect((await h.work(botId))[0]!.status).toBe('delivered'))
}

/** A command the agent asks about in the running turn `text` started. */
function ask(h: Host, text: string, plan?: string) {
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
      ...(plan ? { plan } : {}),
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

describe('a later call with the same key', { timeout: 30_000 }, () => {
  /** A webhook in the project whose first call is being worked on. */
  async function working(h: Host, hook: Partial<BotWebhookInput> = {}, agentId?: AgentId) {
    const made = await botWithHook(h, { ...inProject(), ...hook }, agentId ? { agentId } : {})
    await h.call(made.webhookId, { step: 'one' }, KEY)
    await h.reached(ONE)
    const [first] = await h.work(made.botId)
    return { ...made, sessionId: first!.sessionId! }
  }

  it('goes on in the session after its turn', async () => {
    const h = await startHost()
    const { botId, webhookId } = await working(h)
    await h.call(webhookId, { step: 'two' }, KEY)
    h.endTurn(ONE)
    await h.reached(TWO)
    expect(await h.work(botId)).toHaveLength(1)
    expect(h.modesFor(TWO)).toEqual(['read-only'])
  })

  it.each([
    ['codex', 'agent-full-access', 'read-only'],
    ['codex', 'agent', 'read-only'],
    ['antigravity', ANTIGRAVITY_FULL_ACCESS, 'default'],
  ] as const)(
    'keeps its own level in the session the owner put in another mode (%s, %s)',
    async (agentId, mode, own) => {
      const h = await startHost(agentId)
      const { botId, webhookId, sessionId } = await working(h, {}, agentId)
      expect(h.modesFor(ONE)).toEqual([own])
      expect(h.sessions.summary(sessionId).botOutsideTurns).toBe(true)
      await widen(h, sessionId, mode)
      await h.call(webhookId, { step: 'two' }, KEY)
      h.endTurn(ONE)
      await h.reached(TWO)
      expect(h.modesFor(TWO)).toEqual([own])
      expect(await h.work(botId)).toHaveLength(1)
      h.endTurn(TWO)
      // What the owner writes there still runs as they chose.
      await h.sessions.queue(sessionId, [{ type: 'text', text: 'my own message' }], 'port')
      await h.reached('my own message')
      expect(h.modesFor('my own message')).toEqual([mode])
    },
  )

  it.each([
    ['its mode is changed', 'mode'],
    ['something is allowed for good', 'always'],
    ['a command is allowed once', 'once'],
  ] as const)('goes on in a session that asked for a permission: %s', async (_name, how) => {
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
    h.endTurn(ONE)
    await h.reached(TWO)
    expect(await h.work(botId)).toHaveLength(1)
    expect(h.modesFor(TWO)).toEqual(['read-only'])
  })

  it('goes on after the work ended, whatever mode the owner set since', async () => {
    const h = await startHost()
    const { botId, webhookId, sessionId } = await working(h)
    h.endTurn(ONE)
    await vi.waitFor(async () => expect((await h.work(botId))[0]!.status).toBe('delivered'))
    await widen(h, sessionId)
    await h.call(webhookId, { step: 'two' }, KEY)
    await h.reached(TWO)
    expect(await h.work(botId)).toHaveLength(1)
    expect(h.modesFor(TWO)).toEqual(['read-only'])
  })

  it.each([
    ['a changed session', true, false, 1],
    ['an unchanged session of an older Kettu', false, true, 1],
    ['a changed session of an older Kettu, which would run it wider', false, false, 2],
  ])('on a paired computer: %s', async (_name, outsideTurns, own, count) => {
    const h = await startHost()
    h.far.outsideTurns = outsideTurns
    const { botId, webhookId } = await botWithHook(
      h,
      { project: { hostId: 'far', path: '/srv/api', name: 'api' } },
      { grants: [grant('full', 'far')] },
    )
    await h.call(webhookId, { step: 'one' }, KEY)
    expect(h.far.dispatched).toBe(1)
    h.far.outsideOnly = own
    await endFar(h, botId)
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

  it.each(['grant', 'webhook'])('goes on lower once the %s is lowered', async (what) => {
    const h = await startHost()
    const { botId, webhookId } = await working(h, { maxLevel: 'full' })
    if (what === 'grant') await h.bots.update(botId, { grants: [grant('read')] })
    else await h.bots.updateWebhook(botId, webhookId, { maxLevel: 'read' })
    await h.call(webhookId, { step: 'two' }, KEY)
    await h.reached(TWO)
    expect((await h.work(botId)).map((item) => item.level)).toEqual(['read'])
    expect(h.modesFor(TWO)).toEqual(['read-only'])
  })

  it('takes back what was allowed just once before it goes on', async () => {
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
    h.endTurn(ONE)
    await h.reached(TWO)
    expect(await h.work(botId)).toHaveLength(1)
    expect(h.bots.getTemporaryGrants(botId, sessionId)).toEqual([])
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
      expect(await h.work(botId)).toHaveLength(1)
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
  const READ = {
    level: 'read',
    told: expect.stringContaining('waits for the owner') as string,
    mode: 'read-only',
  }
  const FULL = { level: 'full', told: 'acts without asking', mode: 'agent-full-access' }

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

describe('a webhook that changes while its session is looked at', { timeout: 30_000 }, () => {
  /** A call with the key of a session on a paired computer, during whose look `change` runs. */
  async function during(h: Host, change: (botId: string, webhookId: string) => Promise<unknown>) {
    const made = await botWithHook(
      h,
      { project: { hostId: 'far', path: '/srv/api', name: 'api' }, maxLevel: 'full' },
      { grants: [grant('full', 'far')] },
    )
    await h.call(made.webhookId, { step: 'one' }, KEY)
    await endFar(h, made.botId)
    h.far.onProbe = async () => {
      h.far.onProbe = null
      await change(made.botId, made.webhookId)
    }
    const answer = await h.call(made.webhookId, { step: 'two' }, KEY)
    return { ...made, answer, sent: h.remoteCalls.find((call) => call.kind === 'send_session') }
  }

  it('goes on at the level it was lowered to', async () => {
    const h = await startHost()
    const { botId, answer, sent } = await during(h, (bot, hook) =>
      h.bots.updateWebhook(bot, hook, { maxLevel: 'read' }),
    )
    expect(answer).toEqual({ status: 'accepted' })
    expect(sent).toMatchObject({ from: { outside: true, bot: { level: 'read' } } })
    expect((await h.work(botId)).map((item) => item.level)).toEqual(['read'])
  })

  it('opens a session at that level on an older Kettu', async () => {
    const h = await startHost()
    h.far.outsideTurns = false
    const { botId, answer, sent } = await during(h, (bot, hook) =>
      h.bots.updateWebhook(bot, hook, { maxLevel: 'read' }),
    )
    expect(answer).toEqual({ status: 'accepted' })
    expect(sent).toBeUndefined()
    const work = await h.work(botId)
    expect(work.map((item) => item.level)).toEqual(['full', 'read'])
    expect(work[1]!.prompt).toContain('level="asks first')
  })

  it('turns the call down once it is off', async () => {
    const h = await startHost()
    const { botId, answer, sent } = await during(h, (bot, hook) =>
      h.bots.updateWebhook(bot, hook, { enabled: false }),
    )
    expect(answer).toMatchObject({ status: 'rejected' })
    expect(sent).toBeUndefined()
    expect((await h.calls(botId))[0]).toMatchObject({ status: 'rejected', cause: 'off' })
    expect(await h.work(botId)).toHaveLength(1)
  })

  it('turns the call down once it is removed', async () => {
    const h = await startHost()
    const { botId, answer, sent } = await during(h, (bot, hook) => h.bots.removeWebhook(bot, hook))
    expect(answer).toMatchObject({ status: 'rejected' })
    expect(sent).toBeUndefined()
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

  /** The session's agent goes to full access by itself and no longer has the webhook's mode. */
  async function widenPast(h: Host, sessionId: string) {
    h.modes.splice(0, 1)
    h.sessions.setBotWorkVisibility(sessionId, 'project')
    await (
      h.sessions as unknown as {
        setConfigOptionInternal(id: string, option: string, to: string, opts: object): Promise<void>
      }
    ).setConfigOptionInternal(sessionId, 'mode', CODEX_FULL, { remember: false })
  }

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
    await endFar(h, botId)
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
    expect(h.posts.filter((post) => post.deliveryId === two.id)).toEqual([
      expect.objectContaining({ status: 'failed', key: 'deploy-7' }),
    ])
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

  it('waits while the computer of its session is offline', async () => {
    const h = await startHost()
    const { botId, webhookId } = await botWithHook(h, onFar, { grants: [grant('full', 'far')] })
    await h.call(webhookId, { step: 'one' }, KEY)
    await endFar(h, botId)
    h.far.offline = true
    expect(await h.call(webhookId, { step: 'two' }, KEY)).toEqual({ status: 'accepted' })
    expect((await h.calls(botId))[0]).not.toHaveProperty('outcome')
    h.far.offline = false
    await h.bots.onRemoteEvent({ kind: 'host_online', hostId: 'far', hostName: 'Far' })
    await h.bots.webhookSessionsSettled()
    expect((await h.calls(botId))[0]).toMatchObject({ outcome: 'joined' })
    expect(await h.work(botId)).toHaveLength(1)
  })

  it('says so when that is known only after the caller had its answer', async () => {
    const h = await startHost()
    const { botId, webhookId } = await botWithHook(h, onFar, { grants: [grant('full', 'far')] })
    await h.call(webhookId, { step: 'one' }, KEY)
    await endFar(h, botId)
    let known = () => {}
    const looked = vi.fn()
    h.far.onProbe = () => {
      looked()
      return new Promise<void>((resolve) => (known = resolve))
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const answer = h.call(webhookId, { step: 'two' }, KEY)
      while (looked.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve))
      await vi.advanceTimersByTimeAsync(7_000)
      expect(await answer).toEqual({ status: 'accepted' })
    } finally {
      vi.useRealTimers()
    }
    await h.bots.updateWebhook(botId, webhookId, { enabled: false })
    known()
    await vi.waitFor(async () =>
      expect((await h.calls(botId))[0]).toMatchObject({
        status: 'accepted',
        cause: 'off',
        callback: 'sent',
      }),
    )
    expect(h.posts.at(-1)).toMatchObject({ status: 'failed', key: 'deploy-7' })
  })
})

/** A Bot whose channel lets its members go as far as `level`. */
async function botOnChannel(
  h: Host,
  level: 'read' | 'full',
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
  await h.bots.configureChannel(CHANNEL, { enabled: true, defaultBotId: bot.id })
  await h.bots.bindChannel(bot.id, CHANNEL, {
    enabled: true,
    access: { member: level === 'full' ? 'act' : 'ask' },
  })
  if ((await h.bots.get(bot.id))?.grantHolds?.length) {
    await h.bots.confirmGrant(bot.id, { kind: 'channel', channelKey: CHANNEL })
  }
  return bot.id
}

interface LiveThread {
  session: { waitingBackground?: boolean }
}

/** The manager's own steps for work that was cut off. */
interface Resumes {
  requests: Map<string, BotRequest>
  persistRequests(): Promise<void>
  resumeCutRequest(bot: unknown, request: unknown, options: object): Promise<void>
  resumeReleased(bot: unknown, request: unknown): Promise<void>
}

const LOWER = {
  'on the channel': (h: Host, botId: string) =>
    h.bots.bindChannel(botId, CHANNEL, { access: { owner: 'ask', member: 'ask' } }),
  'with the Bot': (h: Host, botId: string) =>
    h.bots.update(botId, {
      channels: { [CHANNEL]: { enabled: true, access: { owner: 'ask', member: 'ask' } } },
    }),
  'on the project': (h: Host, botId: string) => h.bots.update(botId, { grants: [grant('read')] }),
}
const LOWERED = Object.entries(LOWER)
const CODEX_FULL = 'agent-full-access'

describe('a later message in a group', { timeout: 30_000 }, () => {
  const AGY_FULL = ANTIGRAVITY_FULL_ACCESS
  async function chatting(h: Host, agentId: AgentId, full: string) {
    const botId = await botOnChannel(h, 'full', { agentId })
    expect(await h.say(botId, 'first', 'group')).toMatchObject({ accepted: true })
    await h.reached('first')
    expect(h.modesFor('first')).toEqual([full])
    return botId
  }

  const chatSession = async (h: Host, botId: string) =>
    (await h.bots.get(botId))!.chats!.find((item) => item.kind === 'channel')!.sessionId!

  /** The agent waits for the owner to approve its plan, when its mode cannot be changed. */
  const asks = async (h: Host, botId: string) => {
    const sessionId = await chatSession(h, botId)
    ask(h, 'first', 'Ship it.')
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('awaiting_permission'))
  }

  for (const [agentId, full, narrow] of [
    ['codex', CODEX_FULL, 'read-only'],
    ['antigravity', AGY_FULL, 'default'],
  ] as const) {
    for (const [where, lower] of LOWERED.slice(0, 2)) {
      it(`runs at the level lowered ${where} while ${agentId} worked`, async () => {
        const h = await startHost(agentId)
        const botId = await chatting(h, agentId, full)
        await lower(h, botId)
        h.endTurn('first')
        await h.say(botId, 'second', 'group')
        await h.reached('second')
        expect(h.modesFor('second')).toEqual([narrow])
      })

      it(`runs at the level lowered ${where} while it waited for ${agentId}`, async () => {
        const h = await startHost(agentId)
        const botId = await chatting(h, agentId, full)
        await h.say(botId, 'second', 'group')
        await lower(h, botId)
        h.endTurn('first')
        await h.reached('second')
        expect(h.modesFor('second')).toEqual([narrow])
      })
    }
  }

  it('runs at the level lowered while the agent waited for an answer', async () => {
    const h = await startHost('antigravity')
    const botId = await chatting(h, 'antigravity', AGY_FULL)
    await asks(h, botId)
    await LOWER['on the channel'](h, botId)
    h.endTurn('first')
    await h.say(botId, 'second', 'group')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['default'])
  })

  it('runs at the lowered level when it came before the agent had its answer', async () => {
    const h = await startHost('antigravity')
    const botId = await chatting(h, 'antigravity', AGY_FULL)
    await asks(h, botId)
    await h.say(botId, 'second', 'group')
    await LOWER['on the channel'](h, botId)
    h.endTurn('first')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['default'])
  })

  it('holds what another session sent it to the lowered level too', async () => {
    const h = await startHost('antigravity')
    const botId = await chatting(h, 'antigravity', AGY_FULL)
    const from = { sessionId: 'other', title: 'Other', report: false as const }
    await asks(h, botId)
    await h.sessions.sendFromTool(await chatSession(h, botId), 'second', from, false)
    await LOWER['on the channel'](h, botId)
    h.endTurn('first')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['default'])
  })

  it.each(['channel', 'session'])(
    'never joins a turn above the lowered level, from a %s',
    async (sender) => {
      const h = await startHost('antigravity', true)
      const botId = await chatting(h, 'antigravity', AGY_FULL)
      const sessionId = await chatSession(h, botId)
      const from = { sessionId: 'other', title: 'Other', report: false as const }
      await asks(h, botId)
      await vi.waitFor(() =>
        expect(h.sessions.summary(sessionId).status).toBe('awaiting_permission'),
      )
      await LOWER['on the channel'](h, botId)
      const entry = (await h.sessions.snapshot(sessionId)).entries.find((e) => e.id === 'tool-1')
      const { permission } = entry as { permission: { requestId: string } }
      await h.sessions.respond(sessionId, permission.requestId, { optionId: 'once' })
      await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('running'))
      if (sender === 'channel') {
        // Its agent waits on background work, when a message would go straight into the turn.
        const { live } = h.sessions as unknown as { live: Map<string, { thread: LiveThread }> }
        live.get(sessionId)!.thread.session.waitingBackground = true
        await h.say(botId, 'second', 'group')
      } else await h.sessions.sendFromTool(sessionId, 'second', from, false)
      h.endTurn('first')
      await h.reached('second')
      expect(h.modesFor('second')).toEqual(['default'])
    },
  )

  it.each(LOWERED.slice(0, 2))('lowers its chat at once %s', async (_where, lower) => {
    const h = await startHost()
    const botId = await chatting(h, 'codex', CODEX_FULL)
    await lower(h, botId)
    const mode = await h.sessions.toolMode(await chatSession(h, botId))
    expect(mode).toMatchObject({ id: 'read-only' })
  })

  it.each(['channel', 'session'])(
    'runs at the level lowered while its chat was archived, from a %s',
    async (sender) => {
      const h = await startHost()
      const botId = await chatting(h, 'codex', CODEX_FULL)
      const sessionId = await chatSession(h, botId)
      h.endTurn('first')
      await vi.waitFor(() => expect(h.sessions.isSessionWorking(sessionId)).toBe(false))
      const chat = (await h.bots.get(botId))!.chats!.find((item) => item.sessionId === sessionId)!
      await h.bots.archiveChat(botId, chat.id)
      await LOWER['on the channel'](h, botId)
      await h.bots.restoreChat(botId, chat.id)
      const from = { sessionId: 'other', title: 'Other', report: false as const }
      if (sender === 'channel') await h.say(botId, 'second', 'group')
      else await h.sessions.sendFromTool(sessionId, 'second', from, false)
      await h.reached('second')
      expect(h.modesFor('second')).toEqual(['read-only'])
    },
  )

  it('runs at the lowered level after a restart', async () => {
    const before = await startHost('antigravity')
    const botId = await chatting(before, 'antigravity', AGY_FULL)
    await LOWER['on the channel'](before, botId)
    await before.stop()
    const h = await startHost('antigravity')
    await h.say(botId, 'second', 'group')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['default'])
  })

  it('keeps the level the channel still has', async () => {
    const h = await startHost()
    const botId = await chatting(h, 'codex', CODEX_FULL)
    h.endTurn('first')
    await h.say(botId, 'second', 'group')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual([CODEX_FULL])
  })
})

describe('a later message in a thread', { timeout: 30_000 }, () => {
  it.each(LOWERED)('runs at the level lowered %s', async (_where, lower) => {
    const h = await startHost()
    const botId = await botOnChannel(h, 'full')
    expect(await h.say(botId, 'first', 'thread')).toMatchObject({ accepted: true })
    await h.reached('first')
    expect(h.modesFor('first')).toEqual([CODEX_FULL])
    await lower(h, botId)
    h.endTurn('first')
    await h.say(botId, 'second', 'thread')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['read-only'])
    expect(new Set((await h.work(botId)).map((item) => item.sessionId)).size).toBe(1)
  })

  it.each(LOWERED)('runs at the level lowered %s while it waited', async (_where, lower) => {
    const h = await startHost()
    const botId = await botOnChannel(h, 'full')
    await h.say(botId, 'first', 'thread')
    await h.reached('first')
    await h.say(botId, 'second', 'thread')
    await lower(h, botId)
    h.endTurn('first')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['read-only'])
  })

  it('goes on in its session at the level it still has', async () => {
    const h = await startHost()
    const botId = await botOnChannel(h, 'full')
    await h.say(botId, 'first', 'thread')
    await h.reached('first')
    h.endTurn('first')
    await h.say(botId, 'second', 'thread')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual([CODEX_FULL])
    expect(await h.work(botId)).toHaveLength(1)
  })
})

describe('messages that come one after another in a thread', { timeout: 30_000 }, () => {
  const answered = (h: Host) => h.answers.map((item) => item.messageId)
  const settle = (h: Host, count: number) =>
    vi.waitFor(() => expect(h.answers).toHaveLength(count), { timeout: 10_000 })

  it('are each answered in the turn that was theirs', async () => {
    const h = await startHost('codex', true)
    const botId = await botOnChannel(h, 'full')
    await h.say(botId, 'first', 'thread', 'member', 'm1')
    await h.reached('first')
    expect(await h.say(botId, 'second', 'thread', 'member', 'm2')).toEqual({ accepted: true })
    expect((await h.work(botId))[0]!.source.messageId).toBe('m1')
    expect(h.modesFor('second')).toEqual([])
    h.endTurn('first')
    await h.reached('second')
    expect(answered(h)).toEqual(['m1'])
    expect((await h.work(botId))[0]).toMatchObject({
      status: 'running',
      source: { messageId: 'm2', repliedAt: null },
    })
    h.endTurn('second')
    await settle(h, 2)
    expect(answered(h)).toEqual(['m1', 'm2'])
    expect(await h.work(botId)).toHaveLength(1)
  })

  it('never answer with what the owner asked in the session', async () => {
    const h = await startHost()
    const botId = await botOnChannel(h, 'full')
    await h.say(botId, 'first', 'thread', 'member', 'm1')
    await h.reached('first')
    const { sessionId } = (await h.work(botId))[0]!
    h.endTurn('first')
    await settle(h, 1)
    h.sessions.setBotWorkVisibility(sessionId!, 'project')
    await h.sessions.queue(sessionId!, [{ type: 'text', text: 'my own' }], 'port')
    await h.reached('my own')
    await h.say(botId, 'second', 'thread', 'member', 'm2')
    h.endTurn('my own')
    await h.reached('second')
    expect(answered(h)).toEqual(['m1'])
    h.endTurn('second')
    await settle(h, 2)
    expect(answered(h)).toEqual(['m1', 'm2'])
  })

  it('run at their own level, and never lift one that waits', async () => {
    const h = await startHost()
    const botId = await botOnChannel(h, 'read')
    await h.say(botId, 'first', 'thread', 'lead', 'm1')
    await h.reached('first')
    await h.say(botId, 'second', 'thread', 'member', 'm2')
    expect((await h.work(botId))[0]).toMatchObject({ level: 'full', source: { role: 'lead' } })
    // Work of its own, which waits for the folder.
    await h.say(botId, 'third', 'thread', 'lead', 'm3')
    expect(await h.work(botId)).toHaveLength(2)
    h.endTurn('first')
    await Promise.all([h.reached('second'), h.reached('third')])
    expect((await h.work(botId))[0]).toMatchObject({ level: 'read', source: { role: 'member' } })
    expect([h.modesFor('first'), h.modesFor('second'), h.modesFor('third')]).toEqual([
      [CODEX_FULL],
      ['read-only'],
      [CODEX_FULL],
    ])
  })

  it('wait on over a restart, behind the turn it cut off', async () => {
    const before = await startHost()
    const botId = await botOnChannel(before, 'full')
    await before.say(botId, 'first', 'thread', 'member', 'm1')
    await before.reached('first')
    await before.say(botId, 'second', 'thread', 'member', 'm2')
    await LOWER['on the channel'](before, botId)
    await before.stop()
    const h = await startHost()
    await vi.waitFor(() => expect(h.turns).toHaveLength(1), { timeout: 10_000 })
    expect(h.modesFor('second')).toEqual([])
    expect((await h.work(botId))[0]!.source.messageId).toBe('m1')
    h.turns[0]!.end()
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['read-only'])
    expect((await h.work(botId))[0]!.source.messageId).toBe('m2')
    expect(await h.work(botId)).toHaveLength(1)
  })

  it.each([
    ['handed over as the app ends is not sent again', true],
    ['the end of the app kept back is sent after the next start', false],
  ])('%s', async (_what, taken) => {
    const before = await startHost()
    const botId = await botOnChannel(before, 'full')
    await before.say(botId, 'first', 'thread', 'member', 'm1')
    await before.reached('first')
    await before.say(botId, 'second', 'thread', 'member', 'm2')
    const { host: line } = (
      before.bots as unknown as {
        channelInbound: { waiting: { host: { hand(item: unknown): Promise<string> } } }
      }
    ).channelInbound.waiting
    const hand = line.hand
    let ending: Promise<void> | undefined
    line.hand = async (item) => {
      if (!taken) ending = before.stop()
      const result = await hand(item)
      if (taken) ending = before.stop()
      return result
    }
    before.endTurn('first')
    await vi.waitFor(() => expect(ending).toBeDefined(), { timeout: 10_000 })
    await ending
    const { channelWaiting } = JSON.parse(
      await readFile(path.join(dir, 'state', 'bots-runtime.json'), 'utf8'),
    ) as { channelWaiting: Record<string, unknown[]> }
    expect(channelWaiting[botId] ?? []).toHaveLength(taken ? 0 : 1)
    if (taken) return
    const h = await startHost()
    await h.reached('second')
  })

  it('start new work when the session of the one that waits for the user is gone', async () => {
    const h = await startHost()
    const botId = await botOnChannel(h, 'full')
    await h.say(botId, 'first', 'thread', 'member', 'm1')
    await h.reached('first')
    const [request] = [...(h.bots as unknown as Resumes).requests.values()]
    await h.say(botId, 'second', 'thread', 'member', 'm2')
    const { sessions } = (h.bots as unknown as { deps: { sessions: BotSessionBridge } }).deps
    const { workState } = sessions
    const lost = request!.sessionId
    sessions.workState = (id) => (id === lost ? null : workState!(id))
    request!.status = 'waiting_user'
    await h.say(botId, 'third', 'thread', 'member', 'm3')
    await h.reached('second')
    expect(request).toMatchObject({ status: 'failed', sessionId: null })
    expect(h.modesFor('third')).toEqual([])
    h.endTurn('second')
    await h.reached('third')
    expect(await h.work(botId)).toHaveLength(2)
  })

  it.each([
    ['puts back what it changed', false],
    ['leaves what changed meanwhile', true],
  ])('that cannot be sent %s', async (_what, taken) => {
    const h = await startHost()
    const botId = await botOnChannel(h, 'full')
    await h.say(botId, 'first', 'thread', 'member', 'm1')
    await h.reached('first')
    await h.say(botId, 'second', 'thread', 'member', 'm2')
    const request = [...(h.bots as unknown as Resumes).requests.values()][0]!
    vi.spyOn(h.sessions, 'queue').mockImplementationOnce(async () => {
      if (taken) request.source = { ...request.source, messageId: 'm3' }
      throw new Error('The agent did not start')
    })
    h.endTurn('first')
    await settle(h, 2)
    expect(answered(h)).toEqual(['m1', 'm2'])
    expect(request.source.messageId).toBe(taken ? 'm3' : 'm1')
    expect(h.modesFor('second')).toEqual([])
  })
})

describe('a later message in a thread whose session the owner changed', { timeout: 30_000 }, () => {
  /** A thread at read-only whose work the owner then gave another mode. */
  async function widened(
    h: Host,
    { hidden = false, idle = false, mode = CODEX_FULL, agentId = 'codex' as AgentId } = {},
  ) {
    const botId = await botOnChannel(h, 'read', { agentId })
    await h.say(botId, 'first', 'thread')
    await h.reached('first')
    const sessionId = (await h.work(botId))[0]!.sessionId!
    if (idle) {
      h.endTurn('first')
      await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('ready'))
    }
    await widen(h, sessionId, mode)
    if (hidden) h.sessions.setBotWorkVisibility(sessionId, 'bot_private')
    return { botId, sessionId }
  }
  const mine = async (h: Host, sessionId: string, text = 'my own message') => {
    h.sessions.setBotWorkVisibility(sessionId, 'project')
    await h.sessions.queue(sessionId, [{ type: 'text', text }], 'port')
    await h.reached(text)
    return h.modesFor(text)
  }
  const modeNow = async (h: Host, sessionId: string) => (await h.sessions.toolMode(sessionId))?.id
  const shown = [
    ['shown in its project', false],
    ['hidden again', true],
  ] as const

  for (const [where, hidden] of shown) {
    for (const idle of [false, true]) {
      it(`keeps its own level, ${where}, ${idle ? 'idle' : 'working'}`, async () => {
        const h = await startHost()
        const { botId, sessionId } = await widened(h, { hidden, idle })
        await h.say(botId, 'second', 'thread')
        if (!idle) h.endTurn('first')
        await h.reached('second')
        expect(h.modesFor('second')).toEqual(['read-only'])
        expect(await h.work(botId)).toHaveLength(1)
        h.endTurn('second')
        await vi.waitFor(async () => expect(await modeNow(h, sessionId)).toBe(CODEX_FULL))
        expect(await mine(h, sessionId)).toEqual([CODEX_FULL])
      })
    }

    it(`keeps its own level when a paired computer sends it, ${where}`, async () => {
      const h = await startHost()
      const { botId, sessionId } = await widened(h, { hidden })
      const bot = { id: botId, name: 'Ops', level: 'read' as const }
      const from = { sessionId: '', title: 'Ops', report: false as const, outside: true as const }
      await h.sessions.sendFromTool(sessionId, 'second', { ...from, bot }, false)
      h.endTurn('first')
      await h.reached('second')
      expect(h.modesFor('second')).toEqual(['read-only'])
    })
  }

  it('waits for the helpers the turn of the owner started', async () => {
    const h = await startHost('codex', true)
    const { botId, sessionId } = await widened(h, { idle: true })
    expect(await mine(h, sessionId)).toEqual([CODEX_FULL])
    await h.say(botId, 'second', 'thread')
    const { live } = h.sessions as unknown as { live: Map<string, { thread: LiveThread }> }
    live.get(sessionId)!.thread.session.waitingBackground = true
    const inside = h.sessions as unknown as { workingSubagents(live: unknown): unknown[] }
    const helpers = vi.spyOn(inside, 'workingSubagents').mockReturnValue([{}])
    await h.say(botId, 'third', 'thread')
    await (
      h.sessions as unknown as { drainWaitingQueue(live: unknown): Promise<void> }
    ).drainWaitingQueue(live.get(sessionId))
    expect(h.modesFor('second')).toEqual([])
    helpers.mockRestore()
    h.endTurn('my own message')
    await h.reached('second')
    h.endTurn('second')
    await h.reached('third')
    expect([h.modesFor('second'), h.modesFor('third')]).toEqual([['read-only'], ['read-only']])
  })

  it('gives the owner their mode back when its turn is stopped', async () => {
    const h = await startHost()
    const { botId, sessionId } = await widened(h, { idle: true })
    await h.say(botId, 'second', 'thread')
    await h.reached('second')
    await h.sessions.cancel(sessionId)
    await vi.waitFor(async () => expect(await modeNow(h, sessionId)).toBe(CODEX_FULL))
    expect(await mine(h, sessionId)).toEqual([CODEX_FULL])
  })

  it.each(['goes on', 'was stopped'])(
    'keeps its level and the mode of the owner over a restart, when its work %s',
    async (how) => {
      const before = await startHost()
      const { botId, sessionId } = await widened(before, { idle: true })
      await before.say(botId, 'second', 'thread')
      await before.reached('second')
      if (how === 'was stopped') {
        const manager = before.bots as unknown as Resumes
        const { id } = (await before.work(botId))[0]!
        manager.requests.get(id)!.status = 'delivered'
        await manager.persistRequests()
      }
      await before.stop()
      const h = await startHost()
      if (how === 'goes on') {
        await vi.waitFor(() => expect(h.turns).toHaveLength(1), { timeout: 10_000 })
        expect(h.turns[0]!.mode).toBe('read-only')
        h.turns[0]!.end()
        await vi.waitFor(async () => expect(await modeNow(h, sessionId)).toBe(CODEX_FULL))
      }
      expect(await mine(h, sessionId)).toEqual([CODEX_FULL])
      await h.say(botId, 'third', 'thread')
      h.endTurn('my own message')
      await h.reached('third')
      expect(h.modesFor('third')).toEqual(['read-only'])
    },
  )

  it('goes on at its level after a restart, once the owner changed its running turn', async () => {
    const before = await startHost()
    const { sessionId } = await widened(before, { hidden: true })
    await before.stop()
    const h = await startHost()
    await vi.waitFor(() => expect(h.turns).toHaveLength(1), { timeout: 10_000 })
    expect(h.turns[0]!.mode).toBe('read-only')
    h.turns[0]!.end()
    await vi.waitFor(async () => expect(await modeNow(h, sessionId)).toBe(CODEX_FULL))
  })

  it('goes on as the owner left it after a restart in their own turn', async () => {
    const before = await startHost()
    const { botId, sessionId } = await widened(before, { idle: true })
    expect(await mine(before, sessionId)).toEqual([CODEX_FULL])
    const manager = before.bots as unknown as Resumes
    const { id } = (await before.work(botId))[0]!
    manager.requests.get(id)!.status = 'running'
    await manager.persistRequests()
    await before.stop()
    const h = await startHost()
    await vi.waitFor(() => expect(h.turns).toHaveLength(1), { timeout: 10_000 })
    expect(h.turns[0]!.mode).toBe(CODEX_FULL)
  })

  it('keeps its own level where the owner chose a narrower mode for themselves', async () => {
    const h = await startHost()
    const botId = await botOnChannel(h, 'full')
    await h.say(botId, 'first', 'thread')
    await h.reached('first')
    const sessionId = (await h.work(botId))[0]!.sessionId!
    await widen(h, sessionId, 'read-only')
    await h.say(botId, 'second', 'thread')
    h.endTurn('first')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual([CODEX_FULL])
    h.endTurn('second')
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('ready'))
    expect(await mine(h, sessionId)).toEqual(['read-only'])
  })
})

describe('lowering work that goes on in its session', { timeout: 30_000 }, () => {
  interface Held {
    routineScope: { level: string } | null
    record: { botModeChosen?: true }
  }
  async function working(h: Host, mode?: string) {
    const botId = await botOnChannel(h, 'full')
    await h.say(botId, 'first', 'thread')
    await h.reached('first')
    const sessionId = (await h.work(botId))[0]!.sessionId!
    h.endTurn('first')
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('ready'))
    if (mode) await widen(h, sessionId, mode)
    const { live } = h.sessions as unknown as { live: Map<string, Held> }
    return { sessionId, held: live.get(sessionId)! }
  }
  const modeOf = async (h: Host, id: string) => (await h.sessions.toolMode(id))?.id

  it('keeps a narrower mode the owner chose, which still asks them', async () => {
    const h = await startHost()
    const { sessionId, held } = await working(h, 'read-only')
    expect(await h.sessions.lowerBotWork(sessionId, 'commands')).toBe(true)
    expect(await modeOf(h, sessionId)).toBe('read-only')
    expect(held.routineScope).toBeNull()
    expect(held.record.botModeChosen).toBe(true)
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'more' }], 'port')
    await h.reached('more')
    ask(h, 'more')
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('awaiting_permission'))
  })

  it('lowers a wider mode the owner chose', async () => {
    const h = await startHost()
    const { sessionId, held } = await working(h, 'agent')
    expect(await h.sessions.lowerBotWork(sessionId, 'read')).toBe(true)
    expect(await modeOf(h, sessionId)).toBe('read-only')
    expect(held.routineScope).toMatchObject({ level: 'read' })
    expect(held.record.botModeChosen).toBeUndefined()
  })

  it('keeps a scope that is narrower already', async () => {
    const h = await startHost()
    const { sessionId, held } = await working(h)
    await h.sessions.lowerBotWork(sessionId, 'read')
    expect(await h.sessions.lowerBotWork(sessionId, 'commands')).toBe(true)
    expect(held.routineScope).toMatchObject({ level: 'read' })
  })
})

describe('channel work waiting for its turn', { timeout: 30_000 }, () => {
  /** Work of a channel at Full access behind the owner's other work. */
  async function waiting(h: Host, grants: BotGrant[]) {
    const botId = await botOnChannel(h, 'full', { grants, maxConcurrent: 1 })
    await h.say(botId, 'first', 'thread')
    await h.reached('first')
    const [first] = await h.work(botId)
    const dispatch = { targetHostId: null, projectPath: grants.length ? repo : '' }
    await h.bots.dispatch({
      botId,
      ...dispatch,
      ...(grants.length ? {} : { workspace: true as const }),
      title: 'second',
      prompt: 'second',
      source: { ...first!.source, threadId: 'topic-2' },
    } as never)
    expect((await h.work(botId)).map((item) => item.status)).toEqual(['running', 'queued'])
    return botId
  }

  describe.each([
    ['in a project', [grant('full', null)]],
    ['in the Bot folder', []],
  ])('%s', (_place, grants) => {
    const set = () => grants.map((item) => ({ ...item, path: repo }) as BotGrant)
    it('starts at the lowered level', async () => {
      const h = await startHost()
      const botId = await waiting(h, set())
      await LOWER['on the channel'](h, botId)
      h.endTurn('first')
      await h.reached('second')
      expect(h.modesFor('second')).toEqual(['read-only'])
    })

    it('starts at the lowered level after a restart', async () => {
      const before = await startHost()
      const botId = await waiting(before, set())
      await LOWER['on the channel'](before, botId)
      await before.stop()
      const h = await startHost()
      await h.bots.cancelRequest((await h.work(botId))[0]!.id)
      await h.reached('second')
      expect(h.modesFor('second')).toEqual(['read-only'])
    })

    it('starts at the lowered level when it is run again', async () => {
      const h = await startHost()
      const botId = await botOnChannel(h, 'full', { grants: set() })
      await h.say(botId, 'first', 'thread')
      await h.reached('first')
      const { id } = (await h.work(botId))[0]!
      await h.bots.cancelRequest(id)
      await LOWER['on the channel'](h, botId)
      await h.bots.retryPending(id)
      await vi.waitFor(() => expect(h.modesFor('first')).toEqual([CODEX_FULL, 'read-only']))
    })

    it('starts at the level the channel still has', async () => {
      const h = await startHost()
      await waiting(h, set())
      h.endTurn('first')
      await h.reached('second')
      expect(h.modesFor('second')).toEqual([CODEX_FULL])
    })
  })
})

describe('a job someone outside had handed to another Bot', { timeout: 30_000 }, () => {
  /** It waits there behind the owner's work, handed on by a group's chat or a thread's work. */
  async function handedOn(h: Host, place: 'group' | 'thread') {
    const botId = await botOnChannel(h, 'full')
    const other = await h.bots.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'codex',
      grants: [grant('full')],
    })
    await h.bots.update(other.id, { limits: { ...other.limits, maxConcurrent: 1 } })
    await h.bots.dispatch({
      botId: other.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'busy',
      prompt: 'busy',
    } as never)
    await h.reached('busy')
    await h.say(botId, 'first', place)
    await h.reached('first')
    const chat = (await h.bots.get(botId)).chats!.find((item) => item.kind === 'channel')
    const sessionId = place === 'group' ? chat!.sessionId! : (await h.work(botId))[0]!.sessionId!
    await h.bots.handoff({ botId: other.id, sessionId, text: 'second' })
    expect((await h.work(other.id)).map((item) => item.status)).toEqual(['running', 'queued'])
    return botId
  }

  it.each(['group', 'thread'] as const)('starts at the level lowered in a %s', async (place) => {
    const h = await startHost()
    const botId = await handedOn(h, place)
    await h.bots.bindChannel(botId, CHANNEL, { access: { member: 'ask' } })
    h.endTurn('busy')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['read-only'])
  })

  it.each(['group', 'thread'] as const)('keeps the level a %s still has', async (place) => {
    const h = await startHost()
    await handedOn(h, place)
    h.endTurn('busy')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual([CODEX_FULL])
  })
})

/** The Bot's own steps behind its records. */
const recordsOf = (h: Host) => (h.bots as unknown as Resumes).requests

/** Starts work in the project for `source`, or for the work in the Bot's folder that asks. */
const startIn = (h: Host, botId: string, title: string, more: object) =>
  h.bots.dispatch({
    botId,
    targetHostId: null,
    projectPath: repo,
    title,
    prompt: title,
    ...more,
  } as never)

const modeNow = async (h: Host, sessionId: string | null) =>
  (await h.sessions.toolMode(sessionId!))?.id

describe('work a chat asked for, once that chat is deleted', { timeout: 60_000 }, () => {
  async function inGroup(h: Host, more: { maxConcurrent?: number } = {}) {
    const botId = await botOnChannel(h, 'full', more)
    await h.say(botId, 'hello', 'group')
    await h.reached('hello')
    const chat = (await h.bots.get(botId)).chats!.find((item) => item.kind === 'channel')!
    return { botId, chat, source: { kind: 'main', sessionId: chat.sessionId! } }
  }

  it('is held to reading at once while it runs', async () => {
    const h = await startHost()
    const { botId, chat, source } = await inGroup(h)
    const work = await startIn(h, botId, 'job', { source })
    await h.reached('job')
    expect(work.source).toMatchObject({ access: 'act', role: 'member' })
    expect(await modeNow(h, work.sessionId)).toBe(CODEX_FULL)
    await h.bots.deleteChat(botId, chat.id)
    expect(await modeNow(h, work.sessionId)).toBe('read-only')
    expect((await h.work(botId))[0]!.level).toBe('read')
    expect(h.bots.turnCeiling(work.sessionId!, null)).toBe('read')
  })

  it.each(['in the same run', 'after a restart'])('starts reading %s', async (when) => {
    const before = await startHost()
    const { botId, chat, source } = await inGroup(before, { maxConcurrent: 1 })
    await startIn(before, botId, 'busy', {})
    await before.reached('busy')
    const job = await startIn(before, botId, 'job', { source })
    expect(job).toMatchObject({ status: 'queued', level: 'full' })
    await before.bots.deleteChat(botId, chat.id)
    let h = before
    if (when === 'after a restart') {
      await before.stop()
      h = await startHost()
    }
    await h.bots.cancelRequest((await h.work(botId))[0]!.id)
    await h.reached('job')
    expect(h.modesFor('job')).toEqual(['read-only'])
  })

  it('reads in the work it started in turn', async () => {
    const h = await startHost()
    const { botId, chat, source } = await inGroup(h)
    const folder = await startIn(h, botId, 'plan', { source, workspace: true, projectPath: '' })
    await h.reached('plan')
    const child = await startIn(h, botId, 'job', { parentSessionId: folder.sessionId })
    await h.reached('job')
    expect(await modeNow(h, child.sessionId)).toBe(CODEX_FULL)
    await h.bots.deleteChat(botId, chat.id)
    expect(await modeNow(h, folder.sessionId)).toBe('read-only')
    expect(await modeNow(h, child.sessionId)).toBe('read-only')
  })

  it.each(['their private chat', 'the group'])(
    "keeps the owner's own work from %s as it was",
    async (place) => {
      const h = await startHost()
      const { botId, chat } = await inGroup(h, { maxConcurrent: 1 })
      await h.bots.update(botId, { chatLevel: 'full' })
      h.endTurn('hello')
      await vi.waitFor(() => expect(h.sessions.isSessionWorking(chat.sessionId!)).toBe(false))
      const own = place === 'the group' ? chat : botChats(await h.bots.get(botId))[0]!
      const { sessionId } = await h.bots.sendChat({ botId, chatId: own.id, text: 'my words' })
      await h.reached('my words')
      const source = { kind: 'main', sessionId }
      const running = await startIn(h, botId, 'mine', { source })
      await h.reached('mine')
      const mode = await modeNow(h, running.sessionId)
      const queued = await startIn(h, botId, 'next', { source })
      expect(queued.source.access).toBeUndefined()
      await h.bots.deleteChat(botId, own.id)
      expect(await modeNow(h, running.sessionId)).toBe(mode)
      expect((await h.work(botId)).map((item) => item.level)).toEqual(['full', 'full'])
      h.endTurn('mine')
      await h.reached('next')
      expect(h.modesFor('next')).toEqual([CODEX_FULL])
    },
  )
})

describe('project work that work from a thread starts', { timeout: 60_000 }, () => {
  /** Project work waiting for a slot, asked for by a thread's work in the Bot's own folder. */
  async function waiting(h: Host) {
    const botId = await botOnChannel(h, 'full', { maxConcurrent: 2 })
    await startIn(h, botId, 'busy', {})
    await h.reached('busy')
    const asked = { source: FROM_THREAD, workspace: true, projectPath: '' }
    const folder = await startIn(h, botId, 'plan', asked)
    await h.reached('plan')
    const child = await startIn(h, botId, 'job', { parentSessionId: folder.sessionId })
    expect(child).toMatchObject({ status: 'queued', level: 'full', parentRequestId: folder.id })
    expect(child.source.channelKey).toBeUndefined()
    return { botId, folder, child }
  }
  const FROM_THREAD = { ...FROM_MEMBER, chatId: 'room-1', threadId: 'topic-1' }

  it('starts at the level its asker still has', async () => {
    const h = await startHost()
    await waiting(h)
    h.endTurn('busy')
    await h.reached('job')
    expect(h.modesFor('job')).toEqual([CODEX_FULL])
  })

  it('starts at the level its asker was lowered to', async () => {
    const h = await startHost()
    const { botId } = await waiting(h)
    await LOWER['on the channel'](h, botId)
    h.endTurn('busy')
    await h.reached('job')
    expect(h.modesFor('job')).toEqual(['read-only'])
  })

  it.each(['is gone', 'names itself as part of it'])(
    'only reads when the work it is part of %s',
    async (how) => {
      const h = await startHost()
      const { folder, child } = await waiting(h)
      const records = recordsOf(h)
      if (how === 'is gone') records.get(child.id)!.parentRequestId = 'req-none'
      else {
        const parent = records.get(folder.id)!
        parent.parentRequestId = child.id
        parent.source = { ...parent.source, channelKey: undefined }
      }
      h.endTurn('busy')
      await h.reached('job')
      expect(h.modesFor('job')).toEqual(['read-only'])
    },
  )

  it("goes as far as the owner's level when nothing else is set for them", async () => {
    const h = await startHost()
    const botId = await botOnChannel(h, 'full', { maxConcurrent: 2 })
    await h.bots.bindChannel(botId, CHANNEL, { maxLevel: 'full' })
    const source = { ...FROM_THREAD, role: undefined, access: undefined }
    const folder = await startIn(h, botId, 'plan', { source, workspace: true, projectPath: '' })
    await h.reached('plan')
    const child = await startIn(h, botId, 'job', { parentSessionId: folder.sessionId })
    expect(child.level).toBe('full')
    await h.reached('job')
    expect(h.modesFor('job')).toEqual([CODEX_FULL])
  })
})

describe('work a group had handed to other Bots', { timeout: 60_000 }, () => {
  /** A group's job for a second Bot's main chat, which starts work for it and can hand it on. */
  async function passedOn(h: Host) {
    const botId = await botOnChannel(h, 'full')
    const more = { agentId: 'codex' as const, chatLevel: 'full' as const, grants: [grant('full')] }
    const second = await h.bots.create({ name: 'Dev', handle: 'dev', ...more })
    const third = await h.bots.create({ name: 'Docs', handle: 'docs', ...more })
    await h.say(botId, 'hello', 'group')
    await h.reached('hello')
    const chat = (await h.bots.get(botId)).chats!.find((item) => item.kind === 'channel')!
    const { botSessionId } = await h.bots.handoff({
      botId: second.id,
      sessionId: chat.sessionId!,
      text: 'pass this',
      byUser: true,
    })
    await h.reached('pass this')
    const source = { kind: 'main', sessionId: botSessionId }
    const direct = await startIn(h, second.id, 'direct', { source })
    await h.reached('direct')
    await h.bots.handoff({ botId: third.id, sessionId: botSessionId, text: 'further' })
    await h.reached('further')
    const [further] = await h.work(third.id)
    return { botId, chat, second: direct.id, third: further!.id }
  }

  const levels = (h: Host, { second, third }: { second: string; third: string }) =>
    [second, third].map((id) => recordsOf(h).get(id)!.level)

  it('keeps its level while the group is there, and reads once it is not', async () => {
    const h = await startHost()
    const passed = await passedOn(h)
    const { botId, chat, second } = passed
    expect(levels(h, passed)).toEqual(['full', 'full'])
    await h.bots.bindChannel(botId, CHANNEL, { access: { member: 'act', lead: 'ask' } })
    expect(levels(h, passed)).toEqual(['full', 'full'])
    await h.bots.deleteChat(botId, chat.id)
    expect(levels(h, passed)).toEqual(['read', 'read'])
    expect(await modeNow(h, recordsOf(h).get(second)!.sessionId)).toBe('read-only')
  })

  it('reads once the Bot of the group is deleted', async () => {
    const h = await startHost()
    const passed = await passedOn(h)
    await h.bots.delete(passed.botId)
    expect(levels(h, passed)).toEqual(['read', 'read'])
  })
})

it(
  'holds running work of a webhook to reading once it is removed',
  { timeout: 60_000 },
  async () => {
    const h = await startHost()
    const { botId, webhookId } = await botWithHook(h, { maxLevel: 'full', ...inProject() })
    await h.call(webhookId, { step: 'one' })
    await h.reached(ONE)
    const [work] = await h.work(botId)
    expect(await modeNow(h, work!.sessionId)).toBe(CODEX_FULL)
    await h.bots.removeWebhook(botId, webhookId)
    expect(await modeNow(h, work!.sessionId)).toBe('read-only')
  },
)

describe('a turn of someone who may only ask, in work of the owner', { timeout: 30_000 }, () => {
  /** The owner's own work at Full access, in the Bot's folder, once a member wrote into it. */
  async function askedIn(h: Host) {
    const { id: botId } = await h.bots.create({
      name: 'Ops',
      handle: 'ops',
      agentId: 'codex',
      chatLevel: 'full',
      grants: [grant('full'), { kind: 'ssh', serverId: 'srv-1', level: 'exec' } as never],
    })
    const job = { targetHostId: null, projectPath: '', workspace: true, title: 'mine' }
    const { id, sessionId } = await h.bots.dispatch({ botId, ...job, prompt: 'mine' } as never)
    await h.reached('mine')
    expect(h.modesFor('mine')).toEqual([CODEX_FULL])
    const bot = { id: botId, name: 'Ops', level: 'full' as const }
    await h.bots.sendToWorkSession(id, 'second', {
      from: { sessionId: '', title: 'Ops', outside: true, bot, access: 'ask', role: 'member' },
    })
    h.endTurn('mine')
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['read-only'])
    return { botId, sessionId: sessionId!, requestId: id }
  }

  it('waits for the owner before it changes anything', async () => {
    const h = await startHost()
    const { sessionId } = await askedIn(h)
    ask(h, 'second')
    const [snapshot] = h.sessions.pendingWorkPermissions(sessionId)
    await h.bots.onWorkPermissionRequested(snapshot!)
    expect(h.sessions.summary(sessionId).permissionCount).toBe(1)
  })

  it('reaches servers, projects and other Bots only as someone who may ask', async () => {
    const h = await startHost()
    const { botId, sessionId, requestId } = await askedIn(h)
    const ref = { botId, role: 'work' as const, requestId }
    expect(h.bots.sshGrantsFor(ref, sessionId).canExec).toBe(false)
    expect(h.bots.folderWorkLevel(sessionId, botId)).toBe('read')
    expect(h.bots.folderDispatchLevel(sessionId)).toBe('read')
    const project = { hostId: null, projectPath: repo }
    expect(h.bots.userSessionLevel(botId, sessionId, ref, project)).toBe('read')
    const child = await h.bots.dispatch({
      botId,
      targetHostId: null,
      projectPath: repo,
      parentSessionId: sessionId,
      title: 'child',
      prompt: 'child',
    } as never)
    expect(child).toMatchObject({ level: 'read', source: { access: 'ask', role: 'member' } })
    const other = await h.bots.create({ name: 'Dev', handle: 'dev', agentId: 'codex' })
    await expect(h.bots.handoff({ botId: other.id, sessionId, text: 'take this' })).rejects.toThrow(
      'the user has to allow handing it on',
    )
  })
})

describe('a message of someone who may do more in the same thread', { timeout: 30_000 }, () => {
  it('leaves the running work, and its answer, to whoever asked for it', async () => {
    const h = await startHost()
    const botId = await botOnChannel(h, 'read', { grants: [] })
    await h.bots.bindChannel(botId, CHANNEL, { access: { member: 'ask', lead: 'act' } })
    await h.say(botId, 'first', 'thread')
    await h.reached('first')
    await h.say(botId, 'second', 'thread', 'lead')
    await h.reached('second')
    expect((await h.work(botId)).map((item) => [item.level, item.source.role])).toEqual([
      ['read', 'member'],
      ['full', 'lead'],
    ])
    expect(h.modesFor('second')).toEqual([CODEX_FULL])
  })
})

describe('lowering a role while its work runs', { timeout: 30_000 }, () => {
  it('holds the running work to it at once', async () => {
    const h = await startHost()
    const botId = await botOnChannel(h, 'full')
    await h.say(botId, 'first', 'thread')
    await h.reached('first')
    const [{ sessionId }] = (await h.work(botId)) as [BotRequest]
    expect((await h.sessions.toolMode(sessionId!))?.id).toBe(CODEX_FULL)
    await h.bots.bindChannel(botId, CHANNEL, { access: { member: 'ask' } })
    expect((await h.sessions.toolMode(sessionId!))?.id).toBe('read-only')
    expect((await h.work(botId))[0]!.level).toBe('read')
  })
})

describe('work a restart cut off', { timeout: 30_000 }, () => {
  /** What the work goes on in once a restart that followed `change` is over. */
  async function carriedOn(
    start: (h: Host) => Promise<string>,
    change?: (h: Host, botId: string) => Promise<unknown>,
  ) {
    const before = await startHost()
    const botId = await start(before)
    await before.reached('first')
    expect(before.modesFor('first')).toEqual([CODEX_FULL])
    await change?.(before, botId)
    await before.stop()
    const h = await startHost()
    await vi.waitFor(() => expect(h.turns).toHaveLength(1), { timeout: 10_000 })
    return { h, botId, modes: h.turns.map((turn) => turn.mode) }
  }
  const fromThread = async (h: Host) => {
    const botId = await botOnChannel(h, 'full')
    await h.say(botId, 'first', 'thread')
    return botId
  }
  const fromOwner = async (h: Host) => {
    const { id: botId } = await h.bots.create({
      name: 'Ops',
      handle: 'ops',
      agentId: 'codex',
      grants: [grant('full')],
    })
    await h.bots.dispatch({
      botId,
      targetHostId: null,
      projectPath: repo,
      title: 'first',
      prompt: 'first',
      source: { kind: 'main', sessionId: null },
    } as never)
    return botId
  }

  /** Work the owner's chat at Full access asked for, in a project granted for reading only. */
  const fromOwnerChat = (handedOff: boolean) => async (h: Host) => {
    const { id: botId } = await h.bots.create({
      name: 'Ops',
      handle: 'ops',
      agentId: 'codex',
      grants: [grant('read')],
      chatLevel: 'full',
    })
    const chat = botChats((await h.bots.get(botId))!)[0]!
    const { sessionId } = await h.bots.sendChat({ botId, chatId: chat.id, text: 'hello' })
    await h.reached('hello')
    const work = await h.bots.dispatch({
      botId,
      targetHostId: null,
      projectPath: repo,
      title: 'first',
      prompt: 'first',
      source: { kind: 'main', sessionId },
    } as never)
    if (handedOff) {
      const manager = h.bots as unknown as Resumes
      manager.requests.get(work.id)!.handedOff = true
      await manager.persistRequests()
    }
    await h.reached('first')
    h.endTurn('hello')
    return botId
  }

  it.each(LOWERED)('goes on at the level lowered %s', async (_where, lower) => {
    expect((await carriedOn(fromThread, lower)).modes).toEqual(['read-only'])
  })

  it('goes on at the level its project was lowered to, for the owner too', async () => {
    const { modes } = await carriedOn(fromOwner, LOWER['on the project'])
    expect(modes).toEqual(['read-only'])
  })

  it.each([
    [
      'once the user runs it again',
      async (h: Host, request: BotRequest) => {
        request.status = 'waiting_user'
        await h.bots.retryPending(request.id)
      },
    ],
    [
      'once its place is free again',
      async (h: Host, request: BotRequest) => {
        const manager = h.bots as unknown as Resumes
        await manager.resumeReleased(await h.bots.get(request.botId), request)
      },
    ],
  ])('goes on at the lowered level %s', async (_when, resume) => {
    const h = await startHost()
    const botId = await fromThread(h)
    await h.reached('first')
    const [work] = await h.work(botId)
    h.endTurn('first')
    await vi.waitFor(() => expect(h.sessions.isSessionWorking(work!.sessionId!)).toBe(false))
    await LOWER['on the channel'](h, botId)
    await resume(h, (h.bots as unknown as Resumes).requests.get(work!.id)!)
    await vi.waitFor(() => expect(h.turns).toHaveLength(1))
    expect(h.turns[0]!.mode).toBe('read-only')
    expect((await h.work(botId)).map((item) => item.sessionId)).toEqual([work!.sessionId])
  })

  it('does not go on where its session cannot be lowered', async () => {
    const before = await startHost()
    const botId = await botOnChannel(before, 'full', { grants: [grant('full', 'far')] })
    await before.bots.dispatch({
      botId,
      targetHostId: 'far',
      projectPath: '/srv/api',
      title: 'first',
      prompt: 'first',
      source: { ...FROM_MEMBER, threadId: 'topic-1' },
    } as never)
    const [work] = await before.work(botId)
    expect(work).toMatchObject({ status: 'running', level: 'full' })
    await LOWER['on the channel'](before, botId)
    await (before.bots as unknown as Resumes).resumeCutRequest(
      await before.bots.get(botId),
      (before.bots as unknown as Resumes).requests.get(work!.id),
      { waitingBackground: false, trackStartupSlot: false },
    )
    expect(before.remoteCalls.some((call) => call.kind === 'send_session')).toBe(false)
    expect((await before.work(botId))[0]!.status).toBe('failed')
    await before.bots.retryPending(work!.id)
    expect(before.far.dispatched).toBe(2)
    expect((await before.work(botId))[0]).toMatchObject({ status: 'running', level: 'read' })
  })

  it.each([
    ['a channel', fromThread],
    ['the owner', fromOwner],
    ["the owner's chat, beyond the grant", fromOwnerChat(false)],
    ["the owner's chat, handed over", fromOwnerChat(true)],
  ])('goes on as it was for %s when nothing was lowered', async (_from, start) => {
    const { h, botId, modes } = await carriedOn(start)
    expect(modes).toEqual([CODEX_FULL])
    expect(await h.work(botId)).toHaveLength(1)
    expect(h.turns[0]!.text).not.toContain('first')
  })
})

describe('a message to a computer whose Kettu is too old for it', { timeout: 30_000 }, () => {
  type Source = BotRequest['source']
  const OWNER_SOURCE = { kind: 'main' } as Source
  const CHANNEL_SOURCE = { ...FROM_MEMBER, chatId: 'room-1', threadId: 'topic-1' } as Source

  /** Work that runs on that computer. */
  async function onFar(
    source: Source,
    replyMode?: 'auto' | 'kettu_only' | 'review_first',
    agentId: AgentId = 'codex',
  ) {
    const h = await startHost(agentId)
    const botId = await botOnChannel(h, 'full', { grants: [grant('full', 'far')], agentId })
    if (replyMode) await h.bots.bindChannel(botId, CHANNEL, { replyMode })
    const work = await h.bots.dispatch({
      botId,
      targetHostId: 'far',
      projectPath: '/srv/api',
      title: 'first',
      prompt: 'first',
      source,
    } as never)
    expect(work).toMatchObject({ status: 'running', sessionId: 'far-1' })
    h.far.outdated = true
    const manager = h.bots as unknown as Resumes
    return { h, botId, manager, request: manager.requests.get(work.id)! }
  }
  const sent = (h: Host) => h.remoteCalls.filter((call) => call.kind === 'send_session')

  it('is turned down for a follow-up to the work', async () => {
    const { h, request } = await onFar(OWNER_SOURCE)
    await expect(h.bots.sendToWorkSession(request.id, 'more')).rejects.toThrow(OUTDATED)
    expect(request.status).toBe('running')
    expect(h.far.dispatched).toBe(1)
  })

  it.each([undefined, 'kettu_only', 'review_first'] as const)(
    'is answered in the thread it came from, with replies %s',
    async (replyMode) => {
      // An agent with a mode for the Bot's chat, which opens to hold the notice.
      const { h, botId } = await onFar(CHANNEL_SOURCE, replyMode, 'opencode')
      await endFar(h, botId)
      expect(await h.say(botId, 'second', 'thread')).toEqual({
        accepted: false,
        reply: TOLD_OUTDATED,
        reason: 'host_outdated',
      })
      await vi.waitFor(() =>
        expect(h.notices).toEqual([expect.objectContaining({ description: OUTDATED })]),
      )
      const { mainSessionId } = (await h.bots.get(botId))!
      expect(h.notices[0]!.sessionId).toBe(mainSessionId)
      expect(sent(h)).toHaveLength(1)
      expect(h.far.dispatched).toBe(1)
    },
  )

  it('is answered in its thread once its turn comes', async () => {
    const { h, botId } = await onFar(CHANNEL_SOURCE, undefined, 'opencode')
    expect(await h.say(botId, 'second', 'thread', 'member', 'm2')).toEqual({ accepted: true })
    expect(sent(h)).toEqual([])
    await endFar(h, botId)
    await vi.waitFor(() =>
      expect(h.answers).toContainEqual({ messageId: 'm2', payload: { body: TOLD_OUTDATED } }),
    )
    expect(sent(h)).toHaveLength(1)
  })

  it.each([
    ['X-Kettu-Key', {}, KEY],
    ['sessionKey', { sessionKey: 'k1' }, {}],
  ])('tells the caller of a webhook that goes on by its %s', async (_what, key, headers) => {
    const h = await startHost()
    const { botId, webhookId } = await botWithHook(
      h,
      { project: { hostId: 'far', path: '/srv/api', name: 'api' } },
      { grants: [grant('full', 'far')] },
    )
    expect(await h.call(webhookId, { step: 'one', ...key }, headers)).toEqual({
      status: 'accepted',
    })
    await endFar(h, botId)
    h.far.outdated = true
    const answer = await h.call(webhookId, { step: 'two', ...key }, headers)
    expect(answer).toEqual({ status: 'rejected', reason: TOLD_OUTDATED })
    expect(webhookAckFrame('wh_1', answer)).not.toMatch(PRIVATE)
    await vi.waitFor(async () =>
      expect((await h.calls(botId))[0]).toMatchObject({
        status: 'rejected',
        cause: 'host_outdated',
        reason: OUTDATED,
      }),
    )
    expect(sent(h)).toHaveLength(1)
    expect(h.far.dispatched).toBe(1)
  })

  describe.each([
    ['the owner', OWNER_SOURCE],
    ['a channel', CHANNEL_SOURCE],
    ['a webhook', { kind: 'webhook', webhookId: 'gone' } as Source],
    ['a Routine', { kind: 'routine', routineId: 'daily' } as Source],
  ])('shows on work of %s', (_who, source) => {
    it.each([
      [
        'that a restart cut off',
        async (h: Host, manager: Resumes, request: BotRequest) =>
          manager.resumeCutRequest(await h.bots.get(request.botId), request, {
            waitingBackground: false,
            trackStartupSlot: false,
          }),
      ],
      [
        'whose place is free again',
        async (h: Host, manager: Resumes, request: BotRequest) =>
          manager.resumeReleased(await h.bots.get(request.botId), request),
      ],
      [
        'that the user runs again',
        async (h: Host, _manager: Resumes, request: BotRequest) => {
          request.status = 'waiting_user'
          await h.bots.retryPending(request.id)
        },
      ],
    ])('%s', async (_when, resume) => {
      const { h, botId, manager, request } = await onFar(source)
      await resume(h, manager, request)
      expect(await h.work(botId)).toEqual([
        expect.objectContaining({ status: 'failed', error: OUTDATED, sessionId: 'far-1' }),
      ])
      expect(sent(h)).toHaveLength(1)
      expect(h.far.dispatched).toBe(1)
    })
  })

  /** Every answer that leaves for a channel. */
  const leaving = (h: Host) => {
    const { channels } = h.bots as unknown as {
      channels: { sendReply(target: object, reply: object): Promise<boolean> }
    }
    return vi.spyOn(channels, 'sendReply').mockResolvedValue(true)
  }

  it.each([
    ['auto', 'ask', 1],
    ['kettu_only', 'act', 0],
    ['review_first', 'ask', 1],
  ] as const)(
    'names no computer to a channel whose work fails, %s %s',
    async (mode, access, count) => {
      const source = { ...CHANNEL_SOURCE, access } as Source
      const { h, botId, manager, request } = await onFar(source, mode)
      const replies = leaving(h)
      await manager.resumeReleased(await h.bots.get(botId), request)
      expect((await h.work(botId))[0]).toMatchObject({ status: 'failed', error: OUTDATED })
      await vi.waitFor(() => expect(replies).toHaveBeenCalledTimes(count))
      for (const [, reply] of replies.mock.calls) {
        expect(reply).toMatchObject({ body: TOLD_OUTDATED, status: 'failed' })
        expect(JSON.stringify(reply)).not.toMatch(PRIVATE)
      }
    },
  )

  /** A webhook with a callback address whose work runs on that computer. */
  async function hooked(h: Host) {
    const callbackUrl = 'https://ci.example.test/done'
    const project = { hostId: 'far', path: '/srv/api', name: 'api' }
    const grants = [grant('full', 'far')]
    return botWithHook(h, { project, callbackUrl }, { grants })
  }

  it('names no computer at the callback address when the work fails', async () => {
    const h = await startHost()
    const { botId, webhookId } = await hooked(h)
    await h.call(webhookId, { step: 'one' })
    h.far.outdated = true
    const manager = h.bots as unknown as Resumes
    const { id } = (await h.work(botId))[0]!
    await manager.resumeReleased(await h.bots.get(botId), manager.requests.get(id)!)
    await vi.waitFor(() => expect(h.posts).toHaveLength(1))
    expect(h.posts[0]).toMatchObject({ status: 'failed', error: TOLD_OUTDATED })
    expect(JSON.stringify(h.posts)).not.toMatch(PRIVATE)
    expect((await h.work(botId))[0]!.error).toBe(OUTDATED)
  })

  it('names no computer at the callback address of a call that waited', async () => {
    const h = await startHost()
    const { botId, webhookId } = await hooked(h)
    await h.call(webhookId, { step: 'one', sessionKey: 'k1' })
    expect(await h.call(webhookId, { step: 'two', sessionKey: 'k1' })).toEqual({
      status: 'accepted',
    })
    await h.stop()
    const after = await startHost()
    after.far.outdated = true
    after.far.idle = true
    const manager = after.bots as unknown as Resumes
    const { id } = (await after.work(botId))[0]!
    const request = manager.requests.get(id)!
    request.status = 'delivered'
    request.endedAt = Date.now()
    ;(
      after.bots as unknown as { webhookSessions: { wake(request: BotRequest): void } }
    ).webhookSessions.wake(request)
    await vi.waitFor(() => expect(after.posts.some((post) => post.status === 'failed')).toBe(true))
    expect(after.posts.find((post) => post.status === 'failed')!.error).toBe(TOLD_OUTDATED)
    expect(JSON.stringify(after.posts)).not.toMatch(PRIVATE)
    expect((await after.calls(botId))[0]).toMatchObject({
      cause: 'host_outdated',
      reason: OUTDATED,
    })
  })
})

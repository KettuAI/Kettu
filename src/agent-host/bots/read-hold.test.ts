// Work from outside that may only read, with real sessions and Bots together: it starts only with an
// agent Kettu can hold to that, its level and origin go with it, and answers outside name nothing.

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { ANTIGRAVITY_FULL_ACCESS } from '@shared/agents'
import {
  type Bot,
  type BotGrant,
  type BotGrantLevel,
  type BotRemoteCall,
  type BotRequest,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId, ConfigOption, FromSession } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { InstalledBotChannel } from '../plugins/service'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import type { RoutineSessionStart } from '../routines/hooks'
import { SessionManager } from '../sessions'
import { levelOfPrompt } from '../sessions/outside-turns'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { BotManager } from './manager'
import type { InboundAnswer } from './channel-inbound'
import type { ChannelInboundMessage } from './channels/types'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import { signWebhookBody } from './webhooks'

const PLATFORM = process.platform as Platform
/** The modes of each agent; a new session is in the second. */
const MODES: Partial<Record<AgentId, string[]>> = {
  codex: ['read-only', 'agent', 'agent-full-access'],
  antigravity: ['default', 'accept-edits', 'auto', 'plan', ANTIGRAVITY_FULL_ACCESS],
  cline: ['plan', 'act'],
  omp: ['default', 'auto', 'plan', 'full-access'],
  opencode: ['plan', 'build'],
  cursor: ['ask', 'agent', 'yolo'],
}
const CHANNEL = 'plugin:chat:main'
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
    capabilities: { direct: true, group: true, pairing: true },
    roles: [
      { id: 'member', title: { en: 'Member' }, default: 'ask' },
      { id: 'lead', title: { en: 'Lead' }, default: 'act' },
    ],
  },
  permissions: ['bots.bridge'],
  missingRequiredSettings: [],
}
/** What only Kettu shows: the names of the Bot's places, its entry and its agent. */
const PRIVATE = /\bFar\b|\bapp\b|\bapi\b|\bCI\b|\bOps\b|\bAgent\b|\/srv/

let dir: string
let repo: string
const cleanups: (() => Promise<void>)[] = []

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-read-hold-')))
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
async function startHost(agentId: AgentId = 'codex', refuses: string[] = []) {
  const modes = [...MODES[agentId]!]
  const modeOf = new Map<string, string>()
  const targets = new Map<string, SessionTarget>()
  const turns: FakeTurn[] = []
  /** Cline's switch, on as its user left it. */
  let autoApprove = true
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
    ...(agentId === 'cline'
      ? [
          {
            id: 'auto_approve',
            name: 'Auto-approve',
            category: 'other' as const,
            type: 'boolean' as const,
            value: autoApprove,
          },
        ]
      : []),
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
      if (refuses.includes(String(value))) return config(id)
      if (option === 'mode') modeOf.set(id, String(value))
      if (option === 'auto_approve') autoApprove = value === true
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
      status: () => ({ capabilities: { steering: false }, signIn: 'signed-in', limits: [] }),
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
  /** Kettu's own lines in the chats. */
  const notices: { sessionId: string; description?: string }[] = []
  /** What the owner is told in a notification. */
  const told: string[] = []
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
    notify: (note: { title: string; body: string }) =>
      void told.push(`${note.title}\n${note.body}`),
    log: () => {},
    reportDebounceMs: 1,
    channelPlugins: {
      installedChannels: () => [CHAT_CHANNEL],
      deliver: async () => {},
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
        return { ok: false, code: 'outdated', message: 'Update Kettu on Far.' }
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
    vi.waitFor(() => expect(modesFor(text)).toHaveLength(1), { timeout: 8000 })
  const endTurn = (text: string) => turns.find((turn) => turn.text.includes(text))!.end()
  const work = async (botId: string) =>
    (await bots.workOf(botId)).sort((a, b) => a.createdAt - b.createdAt)
  let messages = 0
  /** A message from someone in a channel: a group of the Bot's own, or a thread of a shared app. */
  const say = async (botId: string, text: string, place: 'group' | 'thread', role = 'member') => {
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
      messageId: n,
      deliveryId: n,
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
    notices,
    told,
    remoteCalls,
    far,
    stop,
  }
}

type Host = Awaited<ReturnType<typeof startHost>>

const grant = (level: BotGrantLevel, hostId: string | null = null): BotGrant => ({
  kind: 'project',
  hostId,
  path: hostId === null ? repo : '/srv/api',
  level,
})
const callbackUrl = 'https://ci.example.test/done'

/** A Bot whose channel's members may only ask, or act, with a webhook at the same level. */
async function makeBot(
  h: Host,
  agentId: AgentId,
  level: 'read' | 'full' = 'read',
  grants: BotGrant[] = [grant('full')],
) {
  const { id } = await h.bots.create({ name: 'Ops', handle: 'ops', agentId, grants })
  await h.bots.bindChannel(id, CHANNEL, {
    enabled: true,
    access: { member: level === 'full' ? 'act' : 'ask' },
  })
  const far = grants[0]!.kind === 'project' && grants[0]!.hostId !== null
  const { webhookId } = await h.bots.createWebhook(id, {
    name: 'CI',
    instruction: 'Look into it.',
    maxLevel: level,
    callbackUrl,
    project: far
      ? { hostId: 'far', path: '/srv/api', name: 'api' }
      : { hostId: null, path: repo, name: 'app' },
  })
  if ((await h.bots.get(id)).grantHolds?.length) {
    await h.bots.confirmGrant(id, { kind: 'webhook', webhookId })
  }
  return { botId: id, webhookId }
}

const FROM_CHANNEL = {
  kind: 'channel',
  channelKey: CHANNEL,
  role: 'member',
  access: 'ask',
} as const

/** Starts work in the project as `source` would. */
const dispatch = (h: Host, botId: string, source: object, more: object = {}) =>
  h.bots.dispatch({
    botId,
    targetHostId: null,
    projectPath: repo,
    title: 'first',
    prompt: 'first',
    source: { chatId: 'room-1', threadId: 'topic-1', ...source },
    ...more,
  } as never)

const channelLeaving = (h: Host) => {
  const { channels } = h.bots as unknown as {
    channels: { sendReply(target: object, reply: object): Promise<boolean> }
  }
  return vi.spyOn(channels, 'sendReply').mockResolvedValue(true)
}

interface Steps {
  requests: Map<string, BotRequest>
  resumeCutRequest(bot: unknown, request: unknown, options: object): Promise<void>
  resumeReleased(bot: unknown, request: unknown): Promise<void>
}
const stepsOf = (h: Host) => h.bots as unknown as Steps
const NO_REPEAT = { waitingBackground: false, trackStartupSlot: false }

const chatSession = async (h: Host, botId: string) =>
  (await h.bots.get(botId)).chats!.find((item) => item.kind === 'channel')!.sessionId!

/** The owner changes the mode of a session of the Bot's, shown in its project first. */
async function choose(h: Host, sessionId: string, mode: string) {
  h.sessions.setBotWorkVisibility(sessionId, 'project')
  await h.sessions.setConfigOption(sessionId, 'mode', mode)
}

describe('work from outside that may only read', { timeout: 30_000 }, () => {
  describe.each(['omp', 'opencode', 'cursor'] as const)('with %s', (agentId) => {
    it('does not start for a webhook, whose caller hears no reason', async () => {
      const h = await startHost(agentId)
      const { botId, webhookId } = await makeBot(h, agentId)
      const answer = await h.call(webhookId, { step: 'first' })
      expect(answer).toMatchObject({ status: 'rejected' })
      expect(JSON.stringify(answer)).not.toMatch(PRIVATE)
      expect(h.modesFor('first')).toEqual([])
      const [work] = await h.work(botId)
      expect(work).toMatchObject({ status: 'failed', sessionId: null })
      expect(work!.error).toContain('Claude Code')
      expect((await h.calls(botId))[0]).toMatchObject({ cause: 'no_mode', reason: work!.error })
      await vi.waitFor(() => expect(h.told.join()).toContain('Claude Code'))
      await vi.waitFor(() => expect(h.posts).toHaveLength(1))
      expect(JSON.stringify(h.posts)).not.toMatch(/Claude|Agent|app/)
    })

    it('does not start for a comment or a shared thread', async () => {
      const h = await startHost(agentId)
      const { botId } = await makeBot(h, agentId)
      await h.bots.bindChannel(botId, CHANNEL, { replyMode: 'auto' })
      const replies = channelLeaving(h)
      const answer = await h.say(botId, 'first', 'thread')
      expect(answer).toMatchObject({ accepted: false, reply: 'This could not be handled.' })
      await vi.waitFor(() => expect(h.told.join()).toContain('Claude Code'))
      expect(h.modesFor('first')).toEqual([])
      expect((await h.work(botId))[0]).toMatchObject({ status: 'failed', sessionId: null })
      for (const [, reply] of replies.mock.calls) {
        expect(JSON.stringify((reply as { body: string }).body)).not.toMatch(/Claude|Agent|app/)
      }
    })

    it('is not run in a group', async () => {
      const h = await startHost(agentId)
      const { botId } = await makeBot(h, agentId)
      await h.say(botId, 'first', 'group')
      const sessionId = await chatSession(h, botId)
      await vi.waitFor(() => expect(h.sessions.isSessionWorking(sessionId)).toBe(false))
      expect(h.modesFor('first')).toEqual([])
    })
  })

  it('does not start on a paired computer', async () => {
    const h = await startHost('omp')
    const { botId, webhookId } = await makeBot(h, 'omp', 'read', [grant('full', 'far')])
    expect(await h.call(webhookId, { step: 'first' })).toMatchObject({ status: 'rejected' })
    expect(h.far.dispatched).toBe(0)
    expect((await h.work(botId))[0]!.status).toBe('failed')
  })

  it('does not start when another computer asks for it', async () => {
    const h = await startHost('omp')
    const start = (outside: boolean) =>
      h.sessions.createBotWorkSession({
        projectPath: repo,
        agentId: 'omp',
        model: null,
        prompt: 'first',
        title: 'first',
        level: 'read',
        bot: { botId: 'b', role: 'work', requestId: 'r', homeHostId: 'far', sourceKind: 'handoff' },
        from: {
          sessionId: '',
          title: 'Ops',
          report: false,
          bot: { id: 'b', name: 'Ops', level: 'read' },
          ...(outside ? { outside: true as const } : {}),
        },
      } as never)
    await expect(start(true)).rejects.toMatchObject({ data: { reason: 'no_mode' } })
    expect(h.modesFor('first')).toEqual([])
    await start(false)
    await h.reached('first')
  })

  it('does not go on after a restart in a session from before', async () => {
    const h = await startHost('omp')
    const { botId } = await makeBot(h, 'omp', 'full')
    const { id } = await dispatch(h, botId, { ...FROM_CHANNEL, access: 'act' })
    await h.reached('first')
    h.endTurn('first')
    await h.bots.bindChannel(botId, CHANNEL, { access: { member: 'ask' } })
    await vi.waitFor(async () => expect((await h.work(botId))[0]!.status).toBe('delivered'))
    const bot = await h.bots.get(botId)
    const request = stepsOf(h).requests.get(id)!
    request.status = 'running'
    await stepsOf(h).resumeCutRequest(bot, request, NO_REPEAT)
    expect(h.turns).toEqual([])
    expect((await h.work(botId))[0]!.status).toBe('failed')
  })

  it.each([
    ['codex', 'read-only'],
    ['antigravity', 'default'],
    ['cline', 'plan'],
  ] as const)('runs with %s in its narrow mode', async (agentId, mode) => {
    const h = await startHost(agentId)
    const { botId, webhookId } = await makeBot(h, agentId)
    expect(await h.call(webhookId, { step: 'first' })).toEqual({ status: 'accepted' })
    await h.reached('first')
    expect(h.modesFor('first')).toEqual([mode])
    const { config } = (await h.sessions.snapshot((await h.work(botId))[0]!.sessionId!)).session
    expect(config.find((option) => option.id === 'auto_approve')?.value ?? false).toBe(false)
  })

  it.each([
    ['antigravity', 'default'],
    ['cline', 'plan'],
  ] as const)('does not start when %s stays in another mode', async (agentId, mode) => {
    const h = await startHost(agentId, [mode])
    const { webhookId } = await makeBot(h, agentId)
    expect(await h.call(webhookId, { step: 'first' })).toMatchObject({ status: 'rejected' })
    expect(h.modesFor('first')).toEqual([])
  })
})

describe('work that is not held back', { timeout: 30_000 }, () => {
  it.each(['omp', 'opencode', 'cursor', 'cline'] as const)(
    'runs for the owner with %s where the Bot may only read',
    async (agentId) => {
      const h = await startHost(agentId)
      const { botId } = await makeBot(h, agentId, 'read', [grant('read')])
      await dispatch(h, botId, { kind: 'main', chatId: undefined, threadId: undefined })
      await h.reached('first')
      expect((await h.work(botId))[0]).toMatchObject({ status: 'running', level: 'read' })
    },
  )

  it.each(['omp', 'opencode', 'cursor', 'cline'] as const)(
    'runs for a member who may act, with %s',
    async (agentId) => {
      const h = await startHost(agentId)
      const { botId } = await makeBot(h, agentId, 'full')
      expect(await h.say(botId, 'first', 'thread')).toMatchObject({ accepted: true })
      await h.reached('first')
      expect((await h.work(botId))[0]).toMatchObject({ status: 'running', level: 'full' })
    },
  )

  it("goes on for the owner once the project's level is lowered", async () => {
    const h = await startHost('omp')
    const { botId } = await makeBot(h, 'omp', 'full')
    const { id } = await dispatch(h, botId, { kind: 'main', chatId: undefined })
    await h.reached('first')
    h.endTurn('first')
    await h.bots.update(botId, { grants: [grant('read')] })
    await vi.waitFor(async () => expect((await h.work(botId))[0]!.status).toBe('delivered'))
    const bot = await h.bots.get(botId)
    const request = stepsOf(h).requests.get(id)!
    request.status = 'running'
    await stepsOf(h).resumeCutRequest(bot, request, NO_REPEAT)
    await vi.waitFor(() => expect(h.turns).toHaveLength(1))
  })
})

describe('work that goes on on a paired computer', { timeout: 30_000 }, () => {
  async function onFar(source: object, level: 'read' | 'full') {
    const h = await startHost()
    const { botId } = await makeBot(h, 'codex', level, [grant('full', 'far')])
    const there = { targetHostId: 'far', projectPath: '/srv/api' }
    const { id } = await dispatch(h, botId, source, there)
    const request = stepsOf(h).requests.get(id)!
    expect(request).toMatchObject({ status: 'running', sessionId: 'far-1' })
    const sent = () => h.remoteCalls.filter((call) => call.kind === 'send_session')
    return { h, botId, request, sent }
  }
  const RESUME = [
    [
      'after a restart',
      async (h: Host, request: BotRequest) =>
        stepsOf(h).resumeCutRequest(await h.bots.get(request.botId), request, NO_REPEAT),
    ],
    [
      'once its place is free',
      async (h: Host, request: BotRequest) =>
        stepsOf(h).resumeReleased(await h.bots.get(request.botId), request),
    ],
    [
      'when it is run again',
      async (h: Host, request: BotRequest) => {
        request.status = 'waiting_user'
        await h.bots.retryPending(request.id)
      },
    ],
  ] as const

  it.each(RESUME)('takes its level along %s', async (_when, resume) => {
    const { h, request, sent } = await onFar(FROM_CHANNEL, 'read')
    await resume(h, request)
    expect(sent()).toEqual([
      expect.objectContaining({
        from: expect.objectContaining({
          outside: true,
          access: 'ask',
          role: 'member',
          bot: expect.objectContaining({ level: 'read' }) as object,
          event: expect.objectContaining({ kind: 'resumed' }) as object,
        }) as object,
      }),
    ])
  })

  it.each(RESUME)('does not go on %s where Kettu goes by the session', async (_when, resume) => {
    const { h, botId, request, sent } = await onFar(FROM_CHANNEL, 'read')
    Object.assign(h.far, { outsideTurns: false, outsideOnly: false })
    await resume(h, request)
    expect(sent()).toEqual([])
    const [work] = await h.work(botId)
    expect(work!.status).toBe('failed')
    expect(work!.error).toContain('0.1.98')
  })

  it("goes on as before for the owner's own work", async () => {
    const { h, request, sent } = await onFar({ kind: 'main', chatId: undefined }, 'full')
    Object.assign(h.far, { outsideTurns: false, outsideOnly: false })
    await RESUME[0][1](h, request)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).not.toHaveProperty('from.outside')
  })

  it('is held to that level there, whatever the owner made of the session', async () => {
    const h = await startHost()
    const { botId } = await makeBot(h, 'codex')
    await dispatch(h, botId, FROM_CHANNEL)
    await h.reached('first')
    h.endTurn('first')
    const sessionId = (await h.work(botId))[0]!.sessionId!
    await choose(h, sessionId, 'agent-full-access')
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'my own' }], 'port')
    await h.reached('my own')
    h.endTurn('my own')
    await vi.waitFor(() => expect(h.sessions.isSessionWorking(sessionId)).toBe(false))
    const from = {
      sessionId: '',
      title: 'Ops',
      report: false as const,
      event: { kind: 'resumed' as const, reason: 'cut' as const },
      outside: true as const,
      access: 'ask' as const,
      bot: { id: botId, name: 'Ops', level: 'read' as const },
    }
    await h.sessions.sendFromTool(sessionId, 'carry on', from as FromSession, false)
    await h.reached('carry on')
    expect(h.modesFor('carry on')).toEqual(['read-only'])
  })
})

describe('what another session passes on', { timeout: 30_000 }, () => {
  const from: FromSession = { sessionId: 'other', title: 'Other', report: false, outside: true }

  /** Work of a member who may act, which the owner took over since. */
  async function owned(h: Host) {
    const { botId } = await makeBot(h, 'codex', 'full')
    await dispatch(h, botId, { ...FROM_CHANNEL, access: 'act' })
    await h.reached('first')
    h.endTurn('first')
    const sessionId = (await h.work(botId))[0]!.sessionId!
    await vi.waitFor(() => expect(h.sessions.isSessionWorking(sessionId)).toBe(false))
    await choose(h, sessionId, 'agent-full-access')
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'my own' }], 'port')
    await h.reached('my own')
    h.endTurn('my own')
    await vi.waitFor(() => expect(h.sessions.isSessionWorking(sessionId)).toBe(false))
    return sessionId
  }

  it('only reads when it comes from outside without a level', async () => {
    const h = await startHost()
    await h.sessions.sendFromTool(await owned(h), 'second', from, false)
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['read-only'])
  })

  it('keeps the level its sender last worked at, also once that turn is over', async () => {
    const h = await startHost()
    const { botId } = await makeBot(h, 'codex')
    await h.say(botId, 'first', 'thread')
    await h.reached('first')
    h.endTurn('first')
    const sender = (await h.work(botId))[0]!.sessionId!
    await vi.waitFor(() => expect(h.sessions.isSessionWorking(sender)).toBe(false))
    const other = await h.sessions.createBotWorkSession({
      projectPath: repo,
      agentId: 'codex',
      model: null,
      prompt: 'other',
      title: 'other',
      level: 'full',
      bot: { botId, role: 'work', requestId: 'r', homeHostId: null, sourceKind: 'main' },
      from: { sessionId: '', title: 'Ops', report: false },
    } as never)
    await h.reached('other')
    h.endTurn('other')
    await vi.waitFor(() => expect(h.sessions.isSessionWorking(other.sessionId)).toBe(false))
    const relay: FromSession = { sessionId: sender, title: 'Ops', report: false }
    await h.sessions.sendFromTool(other.sessionId, 'second', relay, false)
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['read-only'])
  })

  it('runs as the session does when it is the own words of the owner', async () => {
    const h = await startHost()
    const own: FromSession = { sessionId: 'other', title: 'Other', report: false }
    await h.sessions.sendFromTool(await owned(h), 'second', own, false)
    await h.reached('second')
    expect(h.modesFor('second')).toEqual(['agent-full-access'])
  })

  it("is turned down for a Bot's session whose agent nothing holds to reading", async () => {
    const h = await startHost('omp')
    const { botId } = await makeBot(h, 'omp', 'full')
    await dispatch(h, botId, { kind: 'main', chatId: undefined })
    await h.reached('first')
    h.endTurn('first')
    const sessionId = (await h.work(botId))[0]!.sessionId!
    await vi.waitFor(() => expect(h.sessions.isSessionWorking(sessionId)).toBe(false))
    const bot = { id: botId, name: 'Ops', level: 'read' as const }
    const own = { sessionId: '', title: 'Ops', report: false, bot } as FromSession
    await expect(
      h.sessions.sendFromBot(sessionId, 'second', { ...own, outside: true }),
    ).rejects.toMatchObject({ code: 'restricted' })
    await h.sessions.sendFromBot(sessionId, 'third', own)
    await h.reached('third')
    expect(h.modesFor('second')).toEqual([])
  })

  it('is shown in the thread when nothing can hold it to its level', async () => {
    const h = await startHost('omp')
    const { botId } = await makeBot(h, 'omp', 'full')
    await dispatch(h, botId, { ...FROM_CHANNEL, access: 'act' })
    await h.reached('first')
    const sessionId = (await h.work(botId))[0]!.sessionId!
    await h.sessions.sendFromTool(sessionId, 'second', { ...from, access: 'ask' }, false)
    h.endTurn('first')
    await vi.waitFor(async () => {
      const { entries } = await h.sessions.snapshot(sessionId)
      expect(entries).toContainEqual(
        expect.objectContaining({ kind: 'notice', title: 'A message was not run' }),
      )
    })
    expect(h.modesFor('second')).toEqual([])
  })
})

describe('what comes from outside to a session of the owner', () => {
  const record = { origin: 'user' as const }
  const from: FromSession = { sessionId: 'other', title: 'Other', outside: true }

  it('only reads when its sender may only ask', () => {
    expect(levelOfPrompt(record, { from: { ...from, access: 'ask' } })).toBe('read')
    expect(levelOfPrompt(record, { from: { ...from, access: 'act' } })).toBeNull()
  })

  it('leaves the own mode to the owner, their own sessions and what Kettu reports', () => {
    expect(levelOfPrompt(record, {})).toBeNull()
    expect(levelOfPrompt(record, { from: { sessionId: 'mine', title: 'Mine' } })).toBeNull()
    const ended = { agent: 'Codex', stopReason: 'end_turn' as const }
    expect(levelOfPrompt(record, { from: { ...from, ended } })).toBeNull()
  })
})

describe('a queued message nothing can hold to its level', { timeout: 30_000 }, () => {
  it('ends in a failure its owner sees', async () => {
    const h = await startHost('omp')
    const { botId } = await makeBot(h, 'omp', 'full')
    await h.say(botId, 'first', 'group')
    await h.reached('first')
    await h.say(botId, 'second', 'group')
    await h.bots.bindChannel(botId, CHANNEL, { access: { member: 'ask' } })
    h.endTurn('first')
    const sessionId = await chatSession(h, botId)
    await vi.waitFor(async () => {
      const { entries } = await h.sessions.snapshot(sessionId)
      expect(JSON.stringify(entries)).toContain('could not be set to ask you first')
    })
    expect(h.modesFor('second')).toEqual([])
  })
})

describe('work handed on from outside', { timeout: 30_000 }, () => {
  async function handedOn(h: Host, agentId: AgentId, level: 'read' | 'full') {
    const { botId } = await makeBot(h, agentId, level)
    const other = await h.bots.create({
      name: 'Second',
      handle: 'second',
      agentId,
      grants: [grant('full')],
    })
    await h.say(botId, 'first', 'thread')
    await h.reached('first')
    const sessionId = (await h.work(botId))[0]!.sessionId!
    const allowed = level === 'read' ? { allowedByOwner: true as const } : {}
    await h.bots.handoff({ botId: other.id, sessionId, text: 'second', ...allowed })
    return other.id
  }

  it.each([
    ['read', 'read-only'],
    ['full', 'agent-full-access'],
  ] as const)('keeps where it came from and its level, %s', async (level, mode) => {
    const h = await startHost()
    const id = await handedOn(h, 'codex', level)
    await h.reached('second')
    expect(h.modesFor('second')).toEqual([mode])
    const [work] = await h.work(id)
    expect(work).toMatchObject({ handoffOrigin: 'outside', level })
    expect(h.sessions.turnOrigin(work!.sessionId!)).toBe('outside')
  })

  it('does not start where only reading is allowed and nothing holds the agent to it', async () => {
    const h = await startHost('omp')
    const id = await handedOn(h, 'omp', 'full')
    await h.reached('second')
    const [work] = await h.work(id)
    h.endTurn('second')
    await h.bots.cancelRequest(work!.id)
    for (const bot of await h.bots.list().then((all) => all.bots)) {
      if (bot.id !== id) await h.bots.bindChannel(bot.id, CHANNEL, { access: { member: 'ask' } })
    }
    await h.bots.retryPending(work!.id)
    expect(h.modesFor('second')).toHaveLength(1)
    expect((await h.work(id))[0]).toMatchObject({ status: 'failed', level: 'read' })
  })
})

describe('a comment', { timeout: 30_000 }, () => {
  it.each([
    ['member', 'read', 'read-only'],
    ['lead', 'full', 'agent-full-access'],
  ] as const)('keeps where it came from and its level, from a %s', async (role, level, mode) => {
    const h = await startHost()
    const { botId } = await makeBot(h, 'codex')
    expect(await h.say(botId, 'first', 'thread', role)).toMatchObject({ accepted: true })
    await h.reached('first')
    const [work] = await h.work(botId)
    expect(work).toMatchObject({ level, source: { kind: 'channel', role } })
    expect(h.modesFor('first')).toEqual([mode])
    expect(h.sessions.turnOrigin(work!.sessionId!)).toBe('outside')
  })

  it('is answered without the name of its place', async () => {
    const h = await startHost()
    const { botId } = await makeBot(h, 'codex')
    await h.bots.bindChannel(botId, CHANNEL, { replyMode: 'auto' })
    const replies = channelLeaving(h)
    const answer = await h.say(botId, 'first', 'thread')
    expect(JSON.stringify(answer)).not.toMatch(/\bapp\b/)
    await h.reached('first')
    h.endTurn('first')
    await vi.waitFor(() => expect(replies).toHaveBeenCalled())
    expect(JSON.stringify(replies.mock.calls[0]![1])).not.toMatch(/· app|\bTest\b/)
  })
})

describe('a webhook that takes no calls', { timeout: 30_000 }, () => {
  it.each([
    ['is off', (h: Host, b: string, w: string) => h.bots.updateWebhook(b, w, { enabled: false })],
    ['has a paused Bot', (h: Host, b: string) => h.bots.setPaused(b, true)],
    ['lost its project', (h: Host, b: string) => h.bots.update(b, { grants: [] })],
  ])('names nothing when it %s', async (_why, change) => {
    const h = await startHost()
    const { botId, webhookId } = await makeBot(h, 'codex')
    await change(h, botId, webhookId)
    const answer = await h.call(webhookId, { step: 'first' })
    expect(answer).toMatchObject({ status: 'rejected' })
    expect(JSON.stringify(answer)).not.toMatch(PRIVATE)
  })
})

describe('a run of a Routine that may only read', { timeout: 30_000 }, () => {
  const start = (agentId: AgentId, outside?: BotGrantLevel) =>
    ({
      agentId,
      projectPath: '/no/such/folder',
      routine: { routineId: 'r-1', runId: 'run-1', ...(outside ? { outside } : {}) },
    }) as unknown as RoutineSessionStart

  it.each(['omp', 'opencode', 'cursor'] as const)('does not start with %s', async (agentId) => {
    const { sessions } = await startHost(agentId)
    await expect(sessions.createRun(start(agentId, 'read'))).rejects.toThrow('Claude Code')
    // Nothing else is held back: these get as far as the folder that is not there.
    await expect(sessions.createRun(start(agentId, 'write'))).rejects.not.toThrow('Claude Code')
    await expect(sessions.createRun(start(agentId))).rejects.not.toThrow('Claude Code')
  })
})

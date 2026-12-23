// The level a message from outside runs at in a chat other people write in: each one gets a turn at
// its sender's own permission, and the session's own mode is only the owner's.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import type { BotTurnAccess } from '@shared/bot-channel-roles'
import type { BotGrantLevel } from '@shared/bots'
import type { CommandRun, ConfigOption, FromChannel, FromSession } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'
import type { SessionEvents } from './deps'
import { levelOfPrompt, mayShareTurn, type LevelPrompt, type TurnSender } from './outside-turns'

const FULL = 'bypassPermissions'
const ASK = 'default'
const CHAT = 'group'
const ACP = 'acp-group'
/** A command of the owner's, which adds a skill and an MCP server to its session. */
const DEPLOY: CommandRun = { name: 'deploy', origin: { kind: 'user' }, sent: 'Expanded steps' }

let dir: string
let repo: string
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-outside-turns-'))
  repo = path.join(dir, 'repo')
  await mkdir(repo)
})

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.shutdown()
    await manager.flush()
  }
  await rm(dir, { recursive: true, force: true })
})

/** A group's chat whose own mode is `mode`, over an agent that answers once `finish` is called. */
async function setup(
  mode = FULL,
  over: Partial<SessionRecord> = {},
  modes = ['plan', ASK, 'acceptEdits', FULL],
  ceiling?: (sender: TurnSender | null) => BotGrantLevel,
) {
  const store = sessionsFile(dir, () => {})
  store.save({
    version: 1,
    sessions: [
      {
        id: CHAT,
        agentId: 'claude-code',
        acpSessionId: ACP,
        projectPath: repo,
        title: 'Release group',
        createdAt: 100,
        updatedAt: 200,
        lastViewedAt: null,
        parentId: null,
        origin: 'bot_main',
        description: null,
        branch: null,
        config: { mode },
        botModeChosen: true,
        bot: { botId: 'bot-1', role: 'main', sourceKind: 'channel' },
        ...over,
      },
    ],
  })
  await store.flush()
  const agent = {
    mode,
    /** Every mode it was set to. */
    modes: [] as string[],
    /** Modes the agent does not take. */
    refuses: [] as string[],
    prompts: [] as { text: string; mode: string }[],
    steered: [] as string[],
    end: null as (() => void) | null,
    target: null as {
      update: (update: SessionUpdate) => void
      requestPermission: (request: unknown, signal: AbortSignal) => Promise<unknown>
    } | null,
  }
  const configOf = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: agent.mode,
      choices: modes.map((value) => ({ value, name: value })),
    },
  ]
  const textOf = (blocks: { text?: string }[]) => blocks.map((block) => block.text ?? '').join('')
  const reopened = async () => ({ config: configOf(), commands: [] })
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: (_id: string, target: never) => void (agent.target = target),
    unregister: () => {},
    reopen: () => {},
    rootOf: (id: string) => id,
    resumeSession: reopened,
    loadSession: reopened,
    setConfigOption: async (_id: string, _option: string, value: string) => {
      if (agent.refuses.includes(value)) throw new Error('not now')
      agent.mode = value
      agent.modes.push(value)
      return configOf()
    },
    prompt: (_id: string, blocks: { text?: string }[]) =>
      new Promise((resolve) => {
        agent.prompts.push({ text: textOf(blocks), mode: agent.mode })
        agent.end = () => resolve({ stopReason: 'end_turn' as const, tokens: null, models: [] })
      }),
    steer: async (_id: string, blocks: { text?: string }[]) => {
      agent.steered.push(textOf(blocks))
      return 'injected' as const
    },
    cancel: async () => {},
    closeSession: async () => {},
  }
  const capabilities = {
    loadSession: true,
    resumeSession: true,
    steering: true,
    prompt: { image: false, audio: false, embeddedContext: false },
  }
  const runtime = { init: { capabilities }, connection }
  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      offersFullAccess: () => true,
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities, limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      name: () => 'Agent',
      signedIn: () => {},
      sessionActivityChanged: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({} as SessionEvents, { get: () => () => {} }),
    settings: () => ({ startModes: {}, startedSessions: { reports: null } }) as never,
    commands: {
      expand: async (text) =>
        text.startsWith('/deploy')
          ? { run: DEPLOY, needs: { skills: ['release'], mcp: ['cloud'] } }
          : null,
      extra: (_agentId, needs) => needs,
    },
    botChatCeiling: () => 'full',
    botChatLevel: () => 'full',
    ...(ceiling ? { botTurnCeiling: (_id, sender) => ceiling(sender) } : {}),
  })
  managers.push(sessions)
  await sessions.load()

  const content = (text: string) => [{ type: 'text' as const, text }]
  /** Someone's message from the group, at the level Kettu gave them. */
  const hear = (text: string, access: BotTurnAccess, more: Partial<FromChannel> = {}) =>
    sessions.queue(CHAT, content(text), undefined, undefined, undefined, {
      channel: {
        channelKey: 'plugin:chat:main',
        title: 'Chat',
        chatTitle: 'Release',
        access,
        ...more,
      },
    })
  const type = (text: string) => sessions.queue(CHAT, content(text))
  const report = (text: string, from: Partial<FromSession> = {}) =>
    sessions.sendFromTool(
      CHAT,
      text,
      { sessionId: 'work', title: 'Work', report: false, ...from },
      false,
    )
  const reached = (text: string) =>
    vi.waitFor(() => expect(agent.prompts.some((prompt) => prompt.text.includes(text))).toBe(true))
  const modeFor = (text: string) => agent.prompts.find((item) => item.text.includes(text))?.mode
  const finish = () => {
    const { end } = agent
    agent.end = null
    end!()
  }
  const idle = () => vi.waitFor(() => expect(sessions.summary(CHAT).status).toBe('ready'))
  const inside = sessions as unknown as {
    live: Map<
      string,
      {
        record: SessionRecord
        turn: { markReadOnEnd?: boolean } | null
        thread: { session: { waitingBackground?: boolean } }
      }
    >
    workingSubagents(live: unknown): { child: { id: string } }[]
    refreshRelease(live: unknown): void
  }
  /** A subagent of the agent's that works from now on; ends once the answer is called. */
  const helper = (id: string) => {
    const before = inside.workingSubagents(inside.live.get(CHAT)!)
    const spy = vi.spyOn(inside, 'workingSubagents').mockReturnValue([...before, { child: { id } }])
    return () => {
      spy.mockReturnValue(before)
      inside.refreshRelease(inside.live.get(CHAT)!)
    }
  }
  /** A command the agent asks about, and what it was told by now. */
  const ask = (toolKind = 'execute') => {
    const entry = {
      kind: 'tool',
      id: 'tool-1',
      at: 100,
      title: 'make deploy',
      toolKind,
      status: 'pending',
      content: [],
      locations: [],
      permission: null,
      permissionResult: null,
    }
    const asked = { told: null as unknown }
    const options = [
      { id: 'once', name: 'Allow', kind: 'allow_once' },
      { id: 'no', name: 'Reject', kind: 'reject_once' },
    ]
    const output = { patches: [{ op: 'entry.add', entry }], effects: [] }
    const request = { toolCallId: 'call-1', toolEntryId: 'tool-1', options, output }
    agent
      .target!.requestPermission(request, new AbortController().signal)
      .then((told) => (asked.told = told))
      .catch(() => {})
    return asked
  }
  return {
    sessions,
    inside,
    agent,
    hear,
    type,
    report,
    reached,
    modeFor,
    finish,
    idle,
    helper,
    ask,
  }
}

/** Long enough for what must not happen to have happened. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 60))

type Host = Awaited<ReturnType<typeof setup>>

describe('the level of a message', () => {
  const work = (sourceKind: 'webhook' | 'channel') => ({
    origin: 'bot_work' as const,
    bot: { botId: 'bot-1', role: 'work' as const, sourceKind },
  })
  const from = (over: Partial<FromSession>): FromSession => ({
    sessionId: '',
    title: 'Deploys',
    report: false,
    ...over,
  })
  const bot = (level: 'read' | 'write' | 'full') => ({ id: 'bot-1', name: 'Dev', level })

  it("never goes further than what the project's grant leaves the Bot", () => {
    const call = { from: from({ outside: true, bot: bot('write') }) }
    expect(levelOfPrompt(work('webhook'), call)).toBe('write')
    const comment = (access: BotTurnAccess, level: 'write' | 'full') =>
      levelOfPrompt(work('channel'), { from: from({ access, bot: bot(level) }) })
    expect(comment('act', 'full')).toBe('full')
    expect(comment('act', 'write')).toBe('write')
    expect(comment('ask', 'write')).toBe('read')
  })

  it("is the session's own for the owner, and in a session nobody outside wrote in", () => {
    expect(levelOfPrompt({ ...work('webhook'), turnLevel: 'read' }, {})).toBeNull()
    expect(levelOfPrompt({ ...work('webhook'), turnLevel: 'own' }, { kettu: true })).toBeNull()
    expect(levelOfPrompt({ origin: 'user' }, { from: from({ bot: bot('read') }) })).toBeNull()
  })
})

describe('a turn someone outside starts', () => {
  it.each([
    ['ask', FULL, ASK],
    ['act', ASK, FULL],
  ] as const)('runs at %s in a chat whose own mode is %s', async (access, own, during) => {
    const h = await setup(own)
    await h.hear('Ship it', access)
    await h.reached('Ship it')
    expect(h.modeFor('Ship it')).toBe(during)
    expect(h.sessions.turnLevel(CHAT)).toBe(access === 'act' ? 'full' : 'read')
    h.finish()
    await h.idle()
    await vi.waitFor(() => expect(h.agent.mode).toBe(own))
    expect(h.sessions.turnLevel(CHAT)).toBeNull()
  })

  it('gives each of several waiting messages a turn at its own level', async () => {
    const h = await setup()
    await h.hear('first', 'act')
    await h.reached('first')
    await h.hear('second', 'ask')
    await h.hear('third', 'act')
    await h.type('mine')
    for (const text of ['first', 'second', 'third', 'mine']) {
      await h.reached(text)
      h.finish()
    }
    await h.idle()
    expect(h.agent.prompts.map((prompt) => prompt.mode)).toEqual([FULL, ASK, FULL, FULL])
    expect(h.agent.steered).toEqual([])
  })

  it('never reaches the agent when its mode cannot be narrowed', async () => {
    const h = await setup()
    h.agent.refuses = [ASK]
    await h.hear('Ship it', 'ask')
    await vi.waitFor(() => expect(h.sessions.summary(CHAT).error).not.toBeNull())
    expect(h.agent.prompts).toEqual([])
  })

  it('still runs, asking first, when its mode cannot be widened', async () => {
    const h = await setup(ASK)
    h.agent.refuses = [FULL]
    await h.hear('Ship it', 'act')
    await h.reached('Ship it')
    expect(h.modeFor('Ship it')).toBe(ASK)
  })

  it.each([
    [FULL, 'ask', ASK],
    [ASK, 'act', FULL],
  ] as const)(
    'is never told as what a chat in %s may do itself, when it may %s',
    async (own, access, during) => {
      const { sessions, hear, reached, modeFor, finish, idle } = await setup(own)
      hear('hello', access)
      await reached('hello')
      expect(modeFor('hello')).toBe(during)
      expect(sessions.summary(CHAT).permission).toBeUndefined()
      finish()
      await idle()
      await vi.waitFor(() => expect(sessions.summary(CHAT).permission).toEqual({ scope: null }))
    },
  )

  it('leaves what carries it on at its level, until the owner writes', async () => {
    const h = await setup()
    await h.hear('Look into it', 'ask')
    await h.reached('Look into it')
    h.finish()
    await h.idle()
    for (const [send, text, mode] of [
      [h.report, 'Work is done', ASK],
      [(text: string) => h.report(text, { access: 'act' }), 'Asked by a maintainer', FULL],
      [h.type, 'Thanks', FULL],
      [h.report, 'My work is done', FULL],
    ] as const) {
      await send(text)
      await h.reached(text)
      expect([text, h.modeFor(text)]).toEqual([text, mode])
      h.finish()
      await h.idle()
    }
  })

  it('treats a chat from before levels were kept as asking', async () => {
    const h = await setup()
    await h.report('Work is done')
    await h.reached('Work is done')
    expect(h.modeFor('Work is done')).toBe(ASK)
  })

  it('keeps its level while background work it left can wake the agent', async () => {
    const h = await setup()
    await h.hear('Watch the build', 'ask')
    await h.reached('Watch the build')
    const live = (h.sessions as unknown as { live: Map<string, { background: boolean }> }).live
    live.get(CHAT)!.background = true
    h.finish()
    await h.idle()
    expect(h.agent.mode).toBe(ASK)
    expect(h.sessions.turnLevel(CHAT)).toBe('read')
    await h.type('And now?')
    await h.reached('And now?')
    expect(h.modeFor('And now?')).toBe(FULL)
  })

  it("puts the owner's mode back after a stop in the middle", async () => {
    const h = await setup(ASK, {
      turnLevel: 'read',
      botTurnRestore: { optionId: 'mode', value: FULL, applied: ASK },
    })
    await h.type('Carry on')
    await h.reached('Carry on')
    expect(h.modeFor('Carry on')).toBe(FULL)
  })
})

describe('helpers someone outside left at work', () => {
  it.each([
    ['the owner', (h: Host) => h.type('Mine now')],
    ['someone at full access', (h: Host) => h.hear('Mine now', 'act')],
    ['a report for them', (h: Host) => h.report('Mine now', { access: 'act' })],
  ])('never take the wider mode of a message from %s', async (_who, send) => {
    const h = await setup()
    await h.hear('Look into it', 'ask')
    await h.reached('Look into it')
    const end = h.helper('helper-1')
    h.finish()
    await h.idle()
    await send(h)
    await settled()
    expect(h.agent.mode).toBe(ASK)
    expect(h.modeFor('Mine now')).toBeUndefined()
    end()
    await h.reached('Mine now')
    expect(h.modeFor('Mine now')).toBe(FULL)
  })

  it('hold up nobody who may do no more, nor anyone for helpers of the owner', async () => {
    const h = await setup()
    await h.type('Start two')
    await h.reached('Start two')
    h.helper('mine')
    h.finish()
    await h.idle()
    for (const [send, text, mode] of [
      [(text: string) => h.hear(text, 'ask'), 'What is this?', ASK],
      [(text: string) => h.hear(text, 'ask'), 'And that?', ASK],
      [h.type, 'Go on', FULL],
    ] as const) {
      await send(text)
      await h.reached(text)
      expect([text, h.modeFor(text)]).toEqual([text, mode])
      h.finish()
      await h.idle()
    }
  })
})

describe('what the owner sets while someone outside is answered', () => {
  it('is for their own messages, and approves nothing before', async () => {
    const h = await setup(ASK)
    await h.hear('Ship it', 'ask')
    await h.reached('Ship it')
    const asked = h.ask()
    await vi.waitFor(() => expect(h.sessions.summary(CHAT).status).toBe('awaiting_permission'))
    await h.sessions.setConfigOption(CHAT, 'mode', FULL)
    await settled()
    expect([h.agent.mode, asked.told, h.sessions.turnLevel(CHAT)]).toEqual([ASK, null, 'read'])
    const shown = (await h.sessions.snapshot(CHAT)).session.config[0]
    expect(shown?.pending).toEqual({ value: FULL, wait: 'turn' })
    h.finish()
    await h.idle()
    await vi.waitFor(() => expect(h.agent.mode).toBe(FULL))
    expect((await h.sessions.snapshot(CHAT)).session.config[0]?.pending).toBeUndefined()
    await h.hear('Once more', 'ask')
    await h.reached('Once more')
    expect(h.modeFor('Once more')).toBe(ASK)
  })

  it('answers no request of theirs, where the agent has no mode that asks', async () => {
    const agentId = 'cline'
    const policy = { source: 'explicit', level: 'full-access' } as const
    const h = await setup('act', { agentId, permissionPolicy: policy }, ['plan', 'act'])
    await h.hear('Ship it', 'ask')
    await h.reached('Ship it')
    const asked = h.ask()
    await vi.waitFor(() => expect(h.sessions.summary(CHAT).status).toBe('awaiting_permission'))
    expect(asked.told).toBeNull()
    expect(h.sessions.surfaceAccessOf(CHAT).fullAccess).toBe(false)
  })
})

describe('messages of different people', () => {
  const channel = (role: string, chatId = 'room') =>
    ({ channel: { channelKey: 'c', title: 'Chat', access: 'act', role, chatId } }) as const

  it('share a turn only with the same access, role and chat', () => {
    const record = { origin: 'bot_main' } as const
    const share = (a: LevelPrompt, b: LevelPrompt) => mayShareTurn(record, a, b)
    expect(share(channel('member'), channel('member'))).toBe(true)
    expect(share(channel('member'), channel('maintainer'))).toBe(false)
    expect(share(channel('member'), channel('member', 'other'))).toBe(false)
    const report = (access: BotTurnAccess, role: string): LevelPrompt => ({
      from: { sessionId: 'work', title: 'Work', report: false, access, role },
    })
    expect(share(report('act', 'member'), report('act', 'member'))).toBe(true)
    expect(share(report('act', 'member'), report('act', 'maintainer'))).toBe(false)
    expect(share(report('act', 'member'), report('ask', 'member'))).toBe(false)
  })

  it('take over a turn that only waits for commands, each as who they are', async () => {
    const h = await setup()
    await h.hear('Watch it', 'act', { role: 'member' })
    await h.reached('Watch it')
    const live = h.inside.live.get(CHAT)!
    live.thread.session.waitingBackground = true
    await h.hear('Anything new?', 'act', { role: 'maintainer' })
    expect(h.agent.steered.join()).toContain('Anything new?')
    expect(h.sessions.turnRole(CHAT)).toBe('maintainer')
  })

  it('run at the level each of them has by then', async () => {
    let member: BotGrantLevel = 'full'
    const ceiling = (sender: TurnSender | null) => (sender?.role === 'member' ? member : 'full')
    const h = await setup(ASK, {}, undefined, ceiling)
    await h.type('Wait a moment')
    await h.reached('Wait a moment')
    const ended = { reason: 'end_turn' } as unknown as FromSession['ended']
    await h.report('Done for a member', { access: 'act', role: 'member', ended })
    await h.report('Done for a maintainer', { access: 'act', role: 'maintainer', ended })
    member = 'read'
    h.finish()
    await h.reached('Done for a member')
    expect(h.modeFor('Done for a member')).toBe(ASK)
    h.finish()
    await h.reached('Done for a maintainer')
    expect(h.modeFor('Done for a maintainer')).toBe(FULL)
    expect(h.sessions.turnRole(CHAT)).toBe('maintainer')
  })
})

describe("the owner's commands", () => {
  const typed = '/deploy to production'
  const untouched = (h: Host) => {
    expect([...h.agent.prompts.map(({ text }) => text), ...h.agent.steered].join()).not.toContain(
      DEPLOY.sent,
    )
    expect(h.sessions.sessionCommandTools(CHAT)).toBeNull()
  }

  it.each([
    ['a member who asks', 'ask', { role: 'member' }],
    ['a member who acts', 'act', { role: 'maintainer' }],
    ['the owner in a group', 'act', { role: 'owner' }],
    ['the owner in private', 'act', { role: 'owner', direct: true }],
  ] as const)('stay as typed in a message from a channel by %s', async (_who, access, more) => {
    const h = await setup()
    await h.hear(typed, access, more)
    await h.reached(typed)
    untouched(h)
  })

  it('stay as typed in a channel message that waits for a turn', async () => {
    const h = await setup()
    await h.type('Wait a moment')
    await h.reached('Wait a moment')
    await h.hear(typed, 'ask')
    h.finish()
    await h.reached(typed)
    untouched(h)
  })

  it('stay as typed in a channel message that joins an open turn', async () => {
    const h = await setup()
    await h.hear('Watch it', 'act')
    await h.reached('Watch it')
    h.inside.live.get(CHAT)!.thread.session.waitingBackground = true
    await h.hear(typed, 'act')
    expect(h.agent.steered.join()).toContain(typed)
    untouched(h)
  })

  it('stay as typed in a channel message kept over a restart', async () => {
    const channel = { channelKey: 'c', title: 'Chat', access: 'ask' } as const
    const content = [{ type: 'text' as const, text: typed, command: DEPLOY }]
    const h = await setup(FULL, { queue: [{ id: 'q-1', at: 100, content, channel }] })
    await h.sessions.resumeQueue(CHAT)
    await h.reached(typed)
    untouched(h)
  })

  it.each([
    ['a webhook call', { outside: true, webhookCall: 'call-1' }],
    ["a shared app's work", { access: 'ask', role: 'member' }],
  ] as const)('stay as typed in %s', async (_what, over) => {
    const h = await setup()
    const from = { sessionId: '', title: 'Deploys', report: false, ...over } as const
    const content = [{ type: 'text' as const, text: typed }]
    await h.sessions.queue(CHAT, content, undefined, undefined, undefined, { from })
    await h.reached(typed)
    untouched(h)
  })

  it('still expand in what the owner writes in Kettu', async () => {
    const h = await setup()
    await h.type(typed)
    await h.reached(DEPLOY.sent)
    expect(h.sessions.sessionCommandTools(CHAT)).toEqual({ skills: ['release'], mcp: ['cloud'] })
  })
})

describe('a mode a stopped turn left lowered', () => {
  /** The owner's turn waits for an answer in a session whose own mode is still to come back. */
  const lowered = async () => {
    const h = await setup(ASK)
    await h.type('Build it')
    await h.reached('Build it')
    const asked = h.ask('read')
    await vi.waitFor(() => expect(h.sessions.summary(CHAT).status).toBe('awaiting_permission'))
    const { record } = h.inside.live.get(CHAT)!
    delete record.botModeChosen
    record.botTurnRestore = { optionId: 'mode', value: FULL, applied: ASK }
    return { ...h, asked, record }
  }

  it('does not come back for a channel message', async () => {
    const h = await lowered()
    await h.hear('Ship it', 'ask')
    await settled()
    expect(h.asked.told).toBeNull()
    expect(h.agent.modes).toEqual([])
    expect(h.record.botTurnRestore).toMatchObject({ value: FULL })
    expect(h.record.botModeChosen).toBeUndefined()
  })

  it('is never widened on the way to a channel message after a restart', async () => {
    const h = await setup(ASK, {
      turnLevel: 'read',
      botTurnRestore: { optionId: 'mode', value: FULL, applied: ASK },
    })
    await h.hear('Ship it', 'ask')
    await h.reached('Ship it')
    expect(h.modeFor('Ship it')).toBe(ASK)
    expect(h.agent.modes).not.toContain(FULL)
    h.finish()
    await h.idle()
    await vi.waitFor(() => expect(h.agent.mode).toBe(FULL))
  })

  it("comes back for the owner's message, as no choice and no answer of theirs", async () => {
    const h = await lowered()
    await h.type('And then ship it')
    await settled()
    expect(h.asked.told).toBeNull()
    expect(h.agent.mode).toBe(FULL)
    expect(h.record.botTurnRestore).toBeUndefined()
    expect(h.record.botModeChosen).toBeUndefined()
  })
})

describe('what only a message of the owner does', () => {
  it('leaves a session whose worktree is gone as it is for a channel message', async () => {
    const at = { path: path.join(dir, 'gone'), branch: 'b', base: 'main', baseOid: 'a'.repeat(40) }
    const h = await setup(FULL, { worktree: { ...at, removed: 'branch' } })
    await expect(h.hear('Ship it', 'act')).rejects.toMatchObject({ data: { worktreeGone: true } })
  })

  it('keeps a turn that ends as read so for a channel message', async () => {
    const h = await setup()
    await h.type('Build it')
    await h.reached('Build it')
    const turn = h.inside.live.get(CHAT)!.turn!
    turn.markReadOnEnd = true
    await h.hear('Ship it', 'ask')
    expect(turn.markReadOnEnd).toBe(true)
    await h.type('Thanks')
    expect(turn.markReadOnEnd).toBe(false)
  })
})

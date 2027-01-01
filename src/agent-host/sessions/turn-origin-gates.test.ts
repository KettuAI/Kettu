// Kettu's own gates follow who set off the running turn, not the session as a whole: someone
// else's text never gets past Auto (#9132), and Auto asks before Kettu's own setup changes in a
// turn the user did not start there (#8694).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigOption, FromChannel, FromDevice, FromSession } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { GateAction } from '../permission-gates'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'

const MODES = ['default', 'plan', 'acceptEdits', 'auto', 'bypassPermissions']
const FULL = 'bypassPermissions'
const AUTO = 'auto'

const GROUP: FromChannel = {
  channelKey: 'plugin:chat:main',
  title: 'Chat',
  chatTitle: 'Team',
  access: 'act',
}
const OWN_CHAT: FromChannel = { channelKey: 'plugin:chat:main', title: 'Chat', direct: true }

/** What someone else's text always waits for, even in Full access. */
const NEVER_FOR_OTHERS: GateAction[] = [
  'marketplace.publish.public',
  'marketplace.delete',
  'browser.upload',
  'repo.config',
  'ssh.access.production',
  'ssh.exec.risky',
  'device.erase',
]
const OWN_SETUP: GateAction[] = [
  'settings.change',
  'extension.install',
  'mcp.add',
  'mcp.switch',
  'routine.change',
  'bot.change',
  'memory.global',
]

let dir: string
let repo: string
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-turn-origin-'))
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

function record(id: string, mode: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    agentId: 'claude-code',
    acpSessionId: `acp-${id}`,
    projectPath: repo,
    title: id,
    createdAt: 100,
    updatedAt: 200,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
    config: { mode },
    ...over,
  }
}

function botRef(sourceKind?: 'channel' | 'webhook' | 'main' | 'routine') {
  return { botId: 'bot-1', role: 'work' as const, ...(sourceKind ? { sourceKind } : {}) }
}

/** A manager over `records`, whose agent answers each prompt once `finish` is called. */
async function setup(records: readonly SessionRecord[], settings: object = {}) {
  const toolsChanged: string[] = []
  const store = sessionsFile(dir, () => {})
  if (records.length > 0) {
    store.save({ version: 1, sessions: [...records] })
    await store.flush()
  }
  const saved = (await sessionsFile(dir, () => {}).load()).sessions
  const modeOf = new Map(saved.map((item) => [item.acpSessionId, String(item.config?.mode)]))
  const running = new Map<string, () => void>()
  const configOf = (acpId: string): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: modeOf.get(acpId) ?? 'default',
      choices: MODES.map((value) => ({ value, name: value })),
    },
  ]
  const reopened = async (acpId: string) => ({ config: configOf(acpId), commands: [] })
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    rootOf: (id: string) => id,
    newSession: async () => ({ sessionId: 'acp-run', config: configOf('acp-run'), commands: [] }),
    resumeSession: reopened,
    loadSession: reopened,
    setConfigOption: async (acpId: string, _optionId: string, value: string) => {
      modeOf.set(acpId, value)
      return configOf(acpId)
    },
    prompt: (acpId: string) =>
      new Promise((resolve) => {
        running.set(acpId, () =>
          resolve({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
        )
      }),
    steer: async () => 'injected' as const,
    cancel: async () => {},
    closeSession: async () => {},
  }
  const capabilities = {
    loadSession: true,
    resumeSession: true,
    steering: true,
    stepSteering: true,
    prompt: { image: false, audio: false, embeddedContext: false },
  }
  const runtime = { init: { capabilities }, connection }
  const file = sessionsFile(dir, () => {})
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
    file,
    returned: returnedFile(dir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({} as SessionEvents, { get: () => () => {} }),
    settings: () => ({ startModes: {}, startedSessions: { reports: null }, ...settings }) as never,
    botChatCeiling: () => 'full',
    botChatLevel: () => 'full',
    mcp: {
      servers: () => [],
      library: async () => [],
      guide: () => '',
      detached: () => {},
      turnEnded: () => {},
      toolsChanged: (id: string) => toolsChanged.push(id),
    } as never,
  })
  managers.push(sessions)
  await sessions.load()

  const started = (id: string) =>
    vi.waitFor(() => expect(running.has(`acp-${id}`)).toBe(true), { timeout: 10_000 })
  const finish = async (id: string) => {
    running.get(`acp-${id}`)!()
    running.delete(`acp-${id}`)
    await vi.waitFor(() => expect(sessions.summary(id).status).toBe('ready'))
  }
  /** Runs a turn a message starts, and gives what `look` sees while it runs. */
  const during = async <T>(id: string, send: () => Promise<unknown>, look: () => T): Promise<T> => {
    await send()
    await started(id)
    const seen = look()
    await finish(id)
    return seen
  }
  const text = [{ type: 'text' as const, text: 'Go on' }]
  const say = (id: string, options?: { from?: FromSession; channel?: FromChannel; kettu?: true }) =>
    sessions.queue(id, text, undefined, undefined, undefined, options)
  const tell = (id: string, from: FromSession) => sessions.sendFromTool(id, 'Go on', from, false)
  const decisions = (id: string, actions: readonly GateAction[]) => [
    ...new Set(actions.map((action) => sessions.gate(id, action))),
  ]
  return { sessions, file, during, started, finish, say, tell, decisions, toolsChanged }
}

const from = (sessionId: string): FromSession => ({ sessionId, title: sessionId, report: false })

describe("someone else's text in a Full access session (#9132)", () => {
  it('follows each turn of one group chat, whoever wrote the one before', async () => {
    const group = record('group', FULL, {
      origin: 'bot_main',
      botModeChosen: true,
      bot: { ...botRef('channel'), role: 'main' },
    })
    const h = await setup([group])
    const look = () => ({
      tier: h.sessions.accessTier('group'),
      full: h.sessions.isSessionFullAccess('group'),
      stops: h.decisions('group', NEVER_FOR_OTHERS),
      setup: h.decisions('group', OWN_SETUP),
      other: h.sessions.gate('group', 'ssh.exec'),
    })
    const others = { tier: 'auto', full: false, stops: ['ask'], setup: ['ask'], other: 'allow' }
    const owner = { tier: 'full', full: true, stops: ['allow'], setup: ['allow'], other: 'allow' }
    const channel = () => h.say('group', { channel: GROUP })

    expect(look()).toEqual(others)
    expect(await h.during('group', channel, look)).toEqual(others)
    expect(await h.during('group', () => h.say('group'), look)).toEqual(owner)
    expect(await h.during('group', channel, look)).toEqual(others)
  })

  it.each(['webhook', 'channel'] as const)(
    'stops work a %s opened, and each message about it, until the owner writes there',
    async (sourceKind) => {
      const h = await setup([record('work', FULL, { origin: 'bot_work', bot: botRef(sourceKind) })])
      const tier = () => h.sessions.accessTier('work')
      expect(tier()).toBe('auto')
      const followUp = () => h.say('work', { from: from('') })
      expect(await h.during('work', followUp, tier)).toBe('auto')
      expect(await h.during('work', () => h.say('work'), tier)).toBe('full')
      expect(await h.during('work', followUp, tier)).toBe('auto')
    },
  )

  it('leaves the owner alone, in the app and in their paired private chat', async () => {
    const h = await setup([
      record('own', FULL),
      record('bot', FULL, { origin: 'bot_main', botModeChosen: true, bot: botRef('main') }),
    ])
    const look = (id: string) => () => [
      h.sessions.accessTier(id),
      ...h.decisions(id, [...NEVER_FOR_OTHERS, ...OWN_SETUP]),
    ]
    expect(await h.during('own', () => h.say('own'), look('own'))).toEqual(['full', 'allow'])
    const text = [{ type: 'text' as const, text: 'Go on' }]
    const phone = { id: 'device-1', name: 'Phone' } as FromDevice
    const paired = () => h.sessions.queue('own', text, undefined, phone)
    expect(await h.during('own', paired, look('own'))).toEqual(['full', 'allow'])
    expect(await h.during('bot', () => h.say('bot', { channel: OWN_CHAT }), look('bot'))).toEqual([
      'full',
      'allow',
    ])
    // A message its plugin does not call private counts as someone else's.
    const unknown = { ...OWN_CHAT, direct: undefined }
    expect(await h.during('bot', () => h.say('bot', { channel: unknown }), look('bot'))).toEqual([
      'auto',
      'ask',
    ])
  })

  it('keeps Full access for unattended turns no one outside set off', async () => {
    const h = await setup([
      record('routine', FULL, {
        origin: 'routine',
        routine: { routineId: 'r-1', runId: 'run-1' } as never,
      }),
      record('bot-routine', FULL, { origin: 'bot_work', bot: botRef('routine') }),
      record('work', FULL, { origin: 'bot_work', bot: botRef('main') }),
      record('child', FULL, { startedBy: 'own' }),
      record('own', FULL),
    ])
    for (const id of ['routine', 'bot-routine', 'work', 'child']) {
      expect(h.sessions.accessTier(id), id).toBe('full')
    }
    const tier = () => h.sessions.accessTier('own')
    expect(await h.during('own', () => h.tell('own', from('child')), tier)).toBe('full')
  })

  it('goes on to the sessions such a turn writes to', async () => {
    const h = await setup([
      record('work', FULL, { origin: 'bot_work', bot: botRef('webhook') }),
      record('next', FULL),
      record('far', FULL),
    ])
    const tier = (id: string) => () => h.sessions.accessTier(id)
    const relay = await h.during('next', () => h.tell('next', from('work')), tier('next'))
    expect(relay).toBe('auto')
    // From another computer the message itself says so.
    const far = { ...from('elsewhere'), hostId: 'host-2', outside: true as const }
    expect(await h.during('far', () => h.tell('far', far), tier('far'))).toBe('auto')
    expect(await h.during('far', () => h.say('far'), tier('far'))).toBe('full')
  })

  it('keeps the origin when Kettu carries the turn on, across a restart too', async () => {
    const h = await setup([
      record('bot', FULL, { origin: 'bot_main', botModeChosen: true, bot: botRef('main') }),
    ])
    const tier = () => h.sessions.accessTier('bot')
    expect(await h.during('bot', () => h.say('bot', { channel: GROUP }), tier)).toBe('auto')
    const resumed: FromSession = {
      ...from(''),
      event: { kind: 'retried' },
    }
    const retry = () => h.say('bot', { kettu: true, from: resumed })
    expect(await h.during('bot', retry, tier)).toBe('auto')
    await h.sessions.flush()

    const again = await setup([])
    const after = () => again.sessions.accessTier('bot')
    expect(after()).toBe('auto')
    const carryOn = () => again.say('bot', { kettu: true, from: resumed })
    expect(await again.during('bot', carryOn, after)).toBe('auto')
    expect(await again.during('bot', () => again.say('bot'), after)).toBe('full')
  })

  it('stays with the steps of a workflow such a turn started, and the sessions they start', async () => {
    const step = { taskId: 't-1', stepId: 'build', roundId: 'r-1', outside: true as const }
    const h = await setup([record('step', FULL, { task: step }), record('child', FULL)])
    const tier = (id: string) => () => h.sessions.accessTier(id)
    const kettu = () => h.say('step', { kettu: true })
    expect(tier('step')()).toBe('auto')
    expect(await h.during('step', kettu, tier('step'))).toBe('auto')
    expect(await h.during('child', () => h.tell('child', from('step')), tier('child'))).toBe('auto')
    // The owner's own message there is theirs; what the workflow sends after it is not.
    expect(await h.during('step', () => h.say('step'), tier('step'))).toBe('full')
    expect(await h.during('step', kettu, tier('step'))).toBe('auto')
    await h.sessions.flush()

    const again = await setup([])
    const after = () => again.sessions.accessTier('step')
    expect(after()).toBe('auto')
    expect(await again.during('step', () => again.say('step', { kettu: true }), after)).toBe('auto')
  })

  it('narrows a running turn that such a message joins, and never widens one', async () => {
    const h = await setup([record('own', FULL)])
    await h.say('own')
    await h.started('own')
    expect(h.sessions.accessTier('own')).toBe('full')
    await h.sessions.sendFromTool('own', 'More', { ...from('x'), outside: true }, false)
    await vi.waitFor(() => expect(h.sessions.accessTier('own')).toBe('auto'))
    await h.sessions.sendFromTool('own', 'More', from('x'), false)
    await vi.waitFor(async () => {
      const { entries } = (await h.sessions.snapshot('own'))!
      expect(entries.filter((entry) => entry.kind === 'user')).toHaveLength(3)
    })
    expect(h.sessions.accessTier('own')).toBe('auto')
    await h.finish('own')
  })

  it('asks for everything with Strict permissions on', async () => {
    const h = await setup(
      [record('work', FULL, { origin: 'bot_work', bot: botRef('webhook') }), record('own', FULL)],
      { strictPermissions: true },
    )
    expect(h.sessions.accessTier('work')).toBe('ask')
    expect(h.sessions.accessTier('own')).toBe('full')
  })
})

describe("Kettu's own setup in Auto (#8694)", () => {
  it('asks in turns the user did not start there, and not once they write there', async () => {
    const records = [
      record('routine', AUTO, {
        origin: 'routine',
        routine: { routineId: 'r-1', runId: 'run-1' } as never,
      }),
      record('work', AUTO, { origin: 'bot_work', bot: botRef('main') }),
      record('child', AUTO, { startedBy: 'own', parentId: 'own' }),
      record('remote', AUTO, {
        remoteStartedBy: { hostId: 'host-2', hostName: 'Studio', sessionId: 's-9' },
      }),
    ]
    const h = await setup([...records, record('own', AUTO)])
    for (const { id } of records) {
      expect(h.sessions.accessTier(id), id).toBe('auto')
      expect(h.decisions(id, OWN_SETUP), id).toEqual(['ask'])
      expect(h.sessions.gate(id, 'ssh.exec'), id).toBe('allow')
      expect(h.sessions.directConfigAccess(id), id).toBe(false)
      const look = () => h.decisions(id, OWN_SETUP)
      expect(await h.during(id, () => h.say(id), look), id).toEqual(['allow'])
    }
  })

  it('tells apart the turns of one session', async () => {
    const h = await setup([record('own', AUTO), record('peer', AUTO)])
    const look = () => [h.decisions('own', OWN_SETUP), h.sessions.directConfigAccess('own')]
    expect(await h.during('own', () => h.say('own'), look)).toEqual([['allow'], true])
    const peer = () => h.tell('own', from('peer'))
    expect(await h.during('own', peer, look)).toEqual([['ask'], false])
    expect(await h.during('own', () => h.say('own'), look)).toEqual([['allow'], true])
  })

  it('leaves channel turns as they were: every gate keeps its Ask rule', async () => {
    const h = await setup([
      record('bot', AUTO, { origin: 'bot_main', botModeChosen: true, bot: botRef('main') }),
    ])
    const tier = () => h.sessions.accessTier('bot')
    for (const channel of [OWN_CHAT, { ...GROUP, access: 'ask' as const }]) {
      expect(await h.during('bot', () => h.say('bot', { channel }), tier)).toBe('ask')
    }
  })

  it('is the same for the steps of a workflow the owner started', async () => {
    const step = { taskId: 't-1', stepId: 'build', roundId: 'r-1' }
    const h = await setup([record('step', FULL, { task: step })])
    const tier = () => h.sessions.accessTier('step')
    expect(tier()).toBe('full')
    expect(await h.during('step', () => h.say('step', { kettu: true }), tier)).toBe('full')
    expect(await h.during('step', () => h.say('step'), tier)).toBe('full')
  })
})

describe("the user's own turns in a Routine's session (#10232)", () => {
  const routine = () =>
    record('routine', FULL, {
      origin: 'routine',
      routine: { routineId: 'r-1', runId: 'run-1' } as never,
    })
  const owns = (h: Awaited<ReturnType<typeof setup>>, id = 'routine') =>
    h.sessions.sessionInfo(id)?.routineOwnerTurn

  it('are the ones a message the user wrote there starts, while they run', async () => {
    const h = await setup([routine()])
    expect(owns(h)).toBe(false)
    expect(
      await h.during(
        'routine',
        () => h.say('routine'),
        () => owns(h),
      ),
    ).toBe(true)
    expect(h.toolsChanged).toEqual(['routine'])
    expect(owns(h)).toBe(false)
  })

  it('are never a scheduled run, not even once the user writes into it', async () => {
    const h = await setup([])
    const { id } = await h.sessions.createRun({
      agentId: 'claude-code',
      projectPath: repo,
      options: {},
      prompt: 'Scheduled',
      routine: { routineId: 'r-1', runId: 'run-1', trigger: 'schedule', scheduledFor: 1 },
      scope: { level: 'edit', web: false },
      mode: null,
      permissionMode: 'full-access',
    })
    await h.started('run')
    expect(h.sessions.sessionInfo(id)?.origin).toBe('routine')
    expect(owns(h, id)).toBe(false)
    await h.say(id)
    expect(owns(h, id)).toBe(false)
    expect(h.toolsChanged).toEqual([])
  })

  it.each([
    ['a group chat', { channel: GROUP }],
    ["the user's paired private chat", { channel: OWN_CHAT }],
    ['Kettu itself', { kettu: true as const }],
    ['another session', { from: from('peer') }],
    [
      'another Bot',
      {
        from: { ...from('peer'), bot: { botId: 'bot-2', name: 'Peer' } } as unknown as FromSession,
      },
    ],
  ])('are not the ones %s starts, right after one of the user too', async (_name, options) => {
    const h = await setup([routine(), record('peer', FULL)])
    const look = () => owns(h)
    expect(await h.during('routine', () => h.say('routine', options), look)).toBe(false)
    expect(await h.during('routine', () => h.say('routine'), look)).toBe(true)
    expect(await h.during('routine', () => h.say('routine', options), look)).toBe(false)
  })

  it('stop being so once a message of another session joins', async () => {
    const h = await setup([routine(), record('peer', FULL)])
    await h.say('routine')
    await h.started('routine')
    expect(owns(h)).toBe(true)
    await h.sessions.sendFromTool('routine', 'Hand this over', from('peer'), true)
    await vi.waitFor(() => expect(owns(h)).toBe(false))
    expect(h.toolsChanged).toEqual(['routine', 'routine'])
    await h.finish('routine')
    expect(
      await h.during(
        'routine',
        () => h.say('routine'),
        () => owns(h),
      ),
    ).toBe(true)
  })

  it("are told only of a Routine's session", async () => {
    const h = await setup([
      record('own', FULL),
      record('work', FULL, { origin: 'bot_work', bot: botRef('routine') }),
    ])
    for (const id of ['own', 'work']) {
      const seen = await h.during(
        id,
        () => h.say(id),
        () => owns(h, id),
      )
      expect(seen, id).toBeUndefined()
    }
    expect(h.toolsChanged).toEqual([])
  })
})

describe("the turns that may change a workflow's course (#5250)", () => {
  const chat = (kind: 'main' | 'channel') =>
    record(kind, FULL, { origin: 'bot_main', bot: { ...botRef(kind), role: 'main' } })

  it('are the ones a message of the user starts, while they run', async () => {
    const h = await setup([record('own', FULL), chat('main')])
    for (const id of ['own', 'main']) {
      const look = () => h.sessions.runsUsersOwnTurn(id)
      expect(look()).toBe(false)
      expect(await h.during(id, () => h.say(id), look)).toBe(true)
      expect(look()).toBe(false)
    }
    expect(h.sessions.runsUsersOwnTurn('gone')).toBe(false)
  })

  it.each([
    ['another session', { from: from('peer') }],
    [
      'a Bot',
      {
        from: { ...from('peer'), bot: { botId: 'bot-2', name: 'Peer' } } as unknown as FromSession,
      },
    ],
    ['Kettu, as when a Routine or a step ended', { kettu: true as const }],
    ['a group chat', { channel: GROUP }],
  ])('are not the ones %s starts', async (_name, options) => {
    const h = await setup([record('own', FULL), record('peer', FULL)])
    const look = () => h.sessions.runsUsersOwnTurn('own')
    expect(await h.during('own', () => h.say('own'), look)).toBe(true)
    expect(await h.during('own', () => h.say('own', options), look)).toBe(false)
  })

  it("are none in a Routine's scheduled run or a chat others write in", async () => {
    const h = await setup([chat('channel')])
    const look = () => h.sessions.runsUsersOwnTurn('channel')
    expect(await h.during('channel', () => h.say('channel'), look)).toBe(false)
    const { id } = await h.sessions.createRun({
      agentId: 'claude-code',
      projectPath: repo,
      options: {},
      prompt: 'Scheduled',
      routine: { routineId: 'r-1', runId: 'run-1', trigger: 'schedule', scheduledFor: 1 },
      scope: { level: 'edit', web: false },
      mode: null,
      permissionMode: 'full-access',
    })
    await h.started('run')
    expect(h.sessions.runsUsersOwnTurn(id)).toBe(false)
  })

  it('stop being so once a message of another session joins', async () => {
    const h = await setup([record('own', FULL), record('peer', FULL)])
    await h.say('own')
    await h.started('own')
    expect(h.sessions.runsUsersOwnTurn('own')).toBe(true)
    await h.sessions.sendFromTool('own', 'Skip the review', from('peer'), true)
    await vi.waitFor(() => expect(h.sessions.runsUsersOwnTurn('own')).toBe(false))
    await h.finish('own')
  })
})

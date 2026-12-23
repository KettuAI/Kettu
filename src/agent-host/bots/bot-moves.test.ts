// Moving a Bot between two computers, each with its own data folder, sessions and Bots: its chats
// stay on the computer it leaves, whatever cuts the move short, and are its own again once it is
// back (#9642).

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import {
  botChats,
  type BotChat,
  type BotMoveBundle,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
} from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'
import { BotManager } from './manager'
import type { BotSessionBridge } from './manager-deps'
import { BotStorage } from './storage'

const BOT = 'bot-moving01'
const KEPT = ['chat-main', 'chat-old', 'chat-topic']

const settings = (): HostSettings =>
  ({
    ...DEFAULT_SETTINGS,
    locale: 'en',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    startModes: {},
    bots: { maxConcurrent: 6, allowAgentHandoff: true },
    defaultAgent: 'claude-code',
  }) as unknown as HostSettings

const agent = {
  id: 'claude-code',
  name: 'Claude Code',
  harnessId: 'claude-code',
  harnessName: 'Claude Code',
  isDefault: true,
  hidden: false,
  disabled: false,
  state: 'ready',
  signIn: 'signed-in',
  authMethods: [],
  limits: [],
  progress: [],
  installMethods: [],
  kettuServer: { runs: true, active: true },
  capabilities: { prompt: null, mcpHttp: true },
} as unknown as AgentStatus

interface Computer {
  name: string
  dir: string
  sessions: SessionManager
  bots: BotManager
}

let root: string
let running: Computer[]
/** What the network between the two computers does with a move. */
let deliver: (bundle: BotMoveBundle) => Promise<BotRemoteAnswer>
/** Runs in place of clearing the chats' sessions away on the computer the Bot leaves. */
let cut: ((keep: () => Promise<unknown>) => Promise<never>) | null

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kettu-bot-moves-'))
  running = []
  cut = null
})

afterEach(async () => {
  for (const computer of running.splice(0)) await quit(computer)
  await rm(root, { recursive: true, force: true })
})

async function quit(computer: Computer): Promise<void> {
  running = running.filter((item) => item !== computer)
  await computer.bots.dispose()
  computer.sessions.shutdown()
  await computer.sessions.flush()
}

/** Starts Kettu on a computer, over whatever its folder holds. */
async function start(name: string, other: string): Promise<Computer> {
  const dir = path.join(root, name)
  await mkdir(dir, { recursive: true })
  const ref: { bots: BotManager | null } = { bots: null }
  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      hooks: null,
      has: () => true,
      isDisabled: () => false,
      name: () => 'Claude Code',
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: { prompt: {} }, limits: [] }),
      runtime: () => null,
      context: () => false,
      contextEstimates: () => false,
      usesRouter: () => false,
      ensureReady: async () => {
        throw new Error('No agent runs here')
      },
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => undefined,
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
    events: new Proxy({}, { get: () => () => {} }) as unknown as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
    restoreBotChat: (id) => ref.bots?.restoreChatBySession(id) ?? Promise.resolve(false),
    onBotChatArchived: (id) => ref.bots?.syncChatArchivedFromSession(id) ?? Promise.resolve(false),
  })
  await sessions.load()
  const bridge: Partial<BotSessionBridge> = {
    botMainSessions: (botId) => sessions.botMainSessions(botId),
    chatSessionState: (id, botId) => sessions.botChatState(id, botId),
    hasActiveMainSession: (id, botId) => sessions.botChatState(id, botId) === 'active',
    restoreBotChat: (id) => sessions.restoreBotChat(id),
    isBotMainNonEmpty: (id) => sessions.isBotMainNonEmpty(id),
    sessionTitle: (id) => (sessions.has(id) ? sessions.summary(id).title : null),
    botRefOf: (id) => sessions.botRefOf(id),
    readLatestReply: async () => null,
    archiveSession: (id) => sessions.archive(id, true),
    deleteSession: (id) => sessions.delete(id),
    deleteBotSessions: (id) => sessions.deleteBotSessions(id),
    releaseBotSessions: (id, space) => sessions.releaseBotSessions(id, space),
    rebindBotSessionsHome: async (botId, hostId, leaving) => {
      const keep = () => sessions.rebindBotSessionsHome(botId, hostId, leaving)
      return cut ? cut(keep) : keep()
    },
    movedChats: () => sessions.movedChats,
    syncBotIdentity: (id, identity) => void sessions.syncBotIdentity(id, identity),
    countBotWorkSessions: (id) => sessions.countBotWorkSessions(id),
    isSessionRunning: () => false,
    shownChanged: () => {},
    upsertReceiptJob: () => {},
    addHandoffEntry: () => null,
    updateHandoffEntry: () => {},
  }
  const bots = new BotManager({
    userDataPath: dir,
    platform: 'darwin',
    homeDir: dir,
    hostName: () => name,
    settings,
    projects: () => [],
    agents: () => [agent],
    sessions: bridge as BotSessionBridge,
    memoryDir: (botId) => path.join(dir, 'memory', botId),
    remote: async (call: BotRemoteCall): Promise<BotRemoteAnswer> => {
      if (call.kind === 'move_bot') return deliver(call.bundle)
      if (call.kind !== 'list_targets') return { ok: true, data: null }
      return {
        ok: true,
        data: [
          {
            hostId: other,
            name: other,
            platform: 'darwin',
            online: true,
            self: false,
            projects: [],
            agents: [],
            load: null,
          },
        ],
      }
    },
    emit: () => {},
    log: () => {},
  })
  ref.bots = bots
  const computer = { name, dir, sessions, bots }
  running.push(computer)
  await bots.load()
  return computer
}

const restart = async (computer: Computer, other: string): Promise<Computer> => {
  await quit(computer)
  return start(computer.name, other)
}

function chat(id: string, sessionId: string, over: Partial<BotChat> = {}): BotChat {
  return {
    id,
    kind: 'user',
    sessionId,
    title: `Title of ${sessionId}`,
    archived: false,
    createdAt: 10,
    updatedAt: 20,
    ...over,
  }
}

function record(id: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    agentId: 'claude-code',
    acpSessionId: `acp-${id}`,
    projectPath: path.join(root, 'studio', 'bots', BOT, 'workspace'),
    title: `Title of ${id}`,
    createdAt: 10,
    updatedAt: 20,
    lastViewedAt: 20,
    parentId: null,
    origin: 'bot_main',
    bot: { botId: BOT, role: 'main', homeHostId: null, botName: 'Mover', botHandle: 'mover' },
    description: null,
    branch: null,
    hasMessages: true,
    ...over,
  }
}

/** The studio computer with a Bot that has its main chat, another one, an archived and an empty one. */
async function studioWithBot(): Promise<Computer> {
  const dir = path.join(root, 'studio')
  await mkdir(path.join(dir, 'bots', BOT, 'workspace'), { recursive: true })
  await writeFile(
    path.join(dir, 'bots', BOT, 'bot.json'),
    JSON.stringify({
      id: BOT,
      name: 'Mover',
      handle: 'mover',
      agentId: 'claude-code',
      limitsVersion: 2,
      grantsVersion: 2,
      createdAt: 1,
      updatedAt: 1,
      mainSessionId: 'chat-topic',
      defaultChatId: 'topic',
      chats: [
        chat('main', 'chat-main', { kind: 'main' }),
        chat('topic', 'chat-topic', { level: 'write' }),
        chat('old', 'chat-old', { archived: true }),
        chat('blank', 'chat-blank'),
      ],
    }),
  )
  const file = sessionsFile(dir, () => {})
  file.save({
    version: 1,
    sessions: [
      record('chat-main'),
      record('chat-topic'),
      record('chat-old', { archivedAt: 50 }),
      record('chat-blank', { title: null, hasMessages: undefined }),
    ],
  })
  await file.flush()
  return start('studio', 'laptop')
}

/** The Bot's chat sessions a computer has, by id. */
const chatsOn = (computer: Computer) =>
  computer.sessions
    .botMainSessions(BOT)
    .map((item) => item.id)
    .sort()

const has = async (computer: Computer) =>
  (await computer.bots.list()).bots.some((bot) => bot.id === BOT)

/** Every chat with a message is here, archived and read-only, and shown as one of a moved Bot. */
function expectKept(computer: Computer): void {
  expect(chatsOn(computer)).toEqual(KEPT)
  const items = computer.sessions.listArchived({ query: 'Mover' }).items.map((it) => it.summary)
  expect(items.map((item) => item.id).sort()).toEqual(KEPT)
  for (const item of items) {
    expect(item).toMatchObject({ botMoved: true, origin: 'bot_main', bot: { botName: 'Mover' } })
    expect(item.archivedAt).not.toBeNull()
  }
}

/** The Bot has its chats again as they were before it left. */
async function expectReturned(computer: Computer): Promise<void> {
  expect(chatsOn(computer)).toEqual(KEPT)
  const bot = await computer.bots.get(BOT)
  expect(bot.relocatedTo).toBeUndefined()
  expect(bot.mainSessionId).toBe('chat-topic')
  const chats = botChats(bot).filter((item) => item.sessionId !== null)
  expect(chats.map((item) => [item.sessionId, item.title, item.archived]).sort()).toEqual([
    ['chat-main', 'Title of chat-main', false],
    ['chat-old', 'Title of chat-old', true],
    ['chat-topic', 'Title of chat-topic', false],
  ])
  expect(chats.find((item) => item.sessionId === 'chat-topic')?.level).toBe('write')
  for (const id of KEPT) {
    expect(computer.sessions.summary(id).botMoved).toBeUndefined()
    expect(computer.sessions.botChatState(id, BOT)).toBe(id === 'chat-old' ? 'archived' : 'active')
  }
  expect(computer.sessions.summary('chat-old').archivedAt).toBe(50)
}

describe('moving a Bot to another computer', () => {
  let studio: Computer
  let laptop: Computer

  beforeEach(async () => {
    studio = await studioWithBot()
    laptop = await start('laptop', 'studio')
    deliver = async (bundle) => {
      const to = bundle.toHostId === 'laptop' ? laptop : studio
      try {
        await to.bots.moveIn(bundle, bundle.toHostId === 'laptop' ? 'studio' : 'laptop')
        return { ok: true, data: null }
      } catch (error) {
        return { ok: false, message: (error as Error).message } as BotRemoteAnswer
      }
    }
  })

  it('keeps every chat on the computer it leaves and starts blank on the other', async () => {
    await studio.bots.moveHome(BOT, 'laptop')
    expect(await has(studio)).toBe(false)
    expectKept(studio)

    const moved = await laptop.bots.get(BOT)
    expect(moved.mainSessionId).toBeNull()
    expect(botChats(moved)).toMatchObject([{ kind: 'main', sessionId: null, title: '' }])
    expect(chatsOn(laptop)).toEqual([])

    studio = await restart(studio, 'laptop')
    expect(await has(studio)).toBe(false)
    expectKept(studio)
  })

  it('goes into the group of the same name there, made when there is none', async () => {
    const ops = await studio.bots.groups.create('Ops', [BOT])
    await studio.bots.moveHome(BOT, 'laptop')
    expect(await studio.bots.groups.list()).toEqual({ groups: [ops], members: {} })
    const there = await laptop.bots.groups.list()
    expect(there.groups.map((group) => group.name)).toEqual(['Ops'])
    expect(there.members).toEqual({ [BOT]: there.groups[0]!.id })
  })

  it('moves all the same, ungrouped, when its group cannot be made there', async () => {
    await studio.bots.groups.create('Ops', [BOT])
    vi.spyOn(laptop.bots.groups, 'join').mockRejectedValue(new Error('Disk is full'))
    await studio.bots.moveHome(BOT, 'laptop')
    expect(await has(laptop)).toBe(true)
    expect(await laptop.bots.groups.list()).toEqual({ groups: [], members: {} })
  })

  it('lets nothing write in, wake or reopen a chat that stayed', async () => {
    await studio.bots.moveHome(BOT, 'laptop')
    studio = await restart(studio, 'laptop')
    const { sessions } = studio
    const text = [{ type: 'text' as const, text: 'Hello' }]
    const from = { sessionId: 'other', title: 'Other' } as never
    const notice = { kind: 'info', text: 'Hello' } as never
    for (const id of KEPT) {
      await expect(sessions.prompt(id, text)).rejects.toThrow(/archived/i)
      await expect(sessions.queue(id, text)).rejects.toThrow(/archived/i)
      await expect(sessions.sendFromTool(id, 'Hello', undefined, true)).rejects.toThrow(/moved/)
      await expect(sessions.unarchive(id)).rejects.toThrow(/moved/)
      await expect(sessions.restoreBotChat(id)).rejects.toThrow(/moved/)
      await expect(sessions.fork(id)).rejects.toThrow(/moved/)
      expect(await sessions.deliverBotReport(id, 'Done', from).catch(() => false)).toBe(false)
      await Promise.resolve(sessions.addBotNotice(id, notice)).catch(() => {})
    }
    expectKept(studio)
  })

  it('leaves the chats open when the other computer refuses', async () => {
    deliver = async () => ({ ok: false, message: 'No room' }) as BotRemoteAnswer
    await expect(studio.bots.moveHome(BOT, 'laptop')).rejects.toThrow('No room')
    expect((await studio.bots.get(BOT)).paused).toBe(false)
    expect(chatsOn(studio)).toEqual(['chat-blank', ...KEPT])
    expect(studio.sessions.botChatState('chat-main', BOT)).toBe('active')
    expect(studio.sessions.botChatState('chat-topic', BOT)).toBe('active')
    expect(studio.sessions.summary('chat-old').botMoved).toBeUndefined()
  })

  it.each([
    ['before', false],
    ['after', true],
  ])('loses no chat when it stops %s the chats were put away', async (_when, kept) => {
    cut = async (keep) => {
      if (kept) await keep()
      throw new Error('Kettu stopped')
    }
    await expect(studio.bots.moveHome(BOT, 'laptop')).rejects.toThrow('Kettu stopped')
    expect(await has(laptop)).toBe(true)
    // What is on disk now is what a stop leaves behind.
    const left = JSON.parse(
      await readFile(path.join(studio.dir, 'bots', BOT, 'bot.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(left).toMatchObject({ paused: true, relocatedTo: { hostId: 'laptop', leaving: true } })

    cut = null
    studio = await restart(studio, 'laptop')
    await vi.waitFor(async () => expect(await has(studio)).toBe(false))
    expectKept(studio)
  })

  it('finishes a move cut short when it is asked for again', async () => {
    cut = async () => {
      throw new Error('Disk is full')
    }
    await expect(studio.bots.moveHome(BOT, 'laptop')).rejects.toThrow('Disk is full')
    cut = null
    await studio.bots.moveHome(BOT, 'laptop')
    expect(await has(studio)).toBe(false)
    expectKept(studio)
  })

  it('has its chats again after moving back, however often it moves', async () => {
    for (let round = 0; round < 2; round++) {
      await studio.bots.moveHome(BOT, 'laptop')
      expectKept(studio)
      if (round === 1) studio = await restart(studio, 'laptop')
      await laptop.bots.moveHome(BOT, 'studio')
      expect(await has(laptop)).toBe(false)
      await expectReturned(studio)
    }
    studio = await restart(studio, 'laptop')
    await expectReturned(studio)
  })

  it('has its chats again when Kettu stopped while it was moving back', async () => {
    await studio.bots.moveHome(BOT, 'laptop')
    const back = vi.spyOn(studio.sessions.movedChats, 'giveBack')
    back.mockRejectedValue(new Error('Kettu stopped'))
    await laptop.bots.moveHome(BOT, 'studio')
    expect(chatsOn(studio)).toEqual(KEPT)
    studio = await restart(studio, 'laptop')
    await expectReturned(studio)
  })

  it('keeps them through deleting the Bot, until the user deletes one', async () => {
    await studio.bots.moveHome(BOT, 'laptop')
    await laptop.bots.delete(BOT, false)
    await studio.sessions.deleteBotSessions(BOT)
    await studio.sessions.releaseBotSessions(BOT, path.join(studio.dir, 'bots', BOT, 'workspace'))
    expectKept(studio)
    await studio.sessions.delete('chat-old')
    studio = await restart(studio, 'laptop')
    expect(chatsOn(studio)).toEqual(['chat-main', 'chat-topic'])
  })
})

describe('the work sessions of a Bot that moves (#9919)', () => {
  let computers: Record<string, Computer>

  /** The session of a job done on the studio computer. */
  const work = (id: string, requestId: string, over: Partial<SessionRecord['bot'] & object> = {}) =>
    record(id, {
      origin: 'bot_work',
      projectPath: path.join(root, 'app'),
      bot: {
        botId: BOT,
        role: 'work',
        requestId,
        homeHostId: null,
        botName: 'Mover',
        botHandle: 'mover',
        ...over,
      },
    })

  const request = (id: string, sessionId: string) =>
    ({
      id,
      botId: BOT,
      title: id,
      prompt: 'Work',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'studio',
      targetPlatform: 'darwin',
      projectPath: path.join(root, 'app'),
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'write', web: true },
      worktree: false,
      branch: null,
      sessionId,
      status: 'delivered',
      summary: 'Done',
      error: null,
      dedupKey: null,
      createdAt: 10,
      updatedAt: 20,
      startedAt: 10,
      endedAt: 20,
      archivedAt: null,
    }) as unknown as BotRequest

  beforeEach(async () => {
    const seeded = await studioWithBot()
    await quit(seeded)
    const file = sessionsFile(seeded.dir, () => {})
    const { sessions } = await file.load()
    file.save({
      version: 1,
      sessions: [
        ...sessions,
        work('work-own', 'req-own'),
        // A copy of the Bot on another computer, which has the same id, sent this one.
        work('work-copy', 'req-copy', { homeHostId: 'office' }),
        work('work-other', 'req-other', { botId: 'bot-another', homeHostId: 'laptop' }),
      ],
    })
    await file.flush()
    const storage = new BotStorage(seeded.dir, () => {})
    await storage.saveRequests([request('req-own', 'work-own')], [])
    await storage.records.close()

    computers = {
      studio: await start('studio', 'laptop'),
      laptop: await start('laptop', 'attic'),
      attic: await start('attic', 'studio'),
    }
    deliver = to()
  })

  /** Hands a Bot over; a computer knows the sender by its device id, not by its host id. */
  const to = () => async (bundle: BotMoveBundle) => {
    try {
      const from = Object.values(computers).find((item) => item.name !== bundle.toHostId)!
      await computers[bundle.toHostId]!.bots.moveIn(bundle, `device-${from.name}`)
      return { ok: true, data: null } as BotRemoteAnswer
    } catch (error) {
      return { ok: false, message: (error as Error).message } as BotRemoteAnswer
    }
  }

  /** `laptop` sees `attic` next, so the way home from there is set per test. */
  const reach = async (name: string, other: string) => {
    computers[name] = await restart(computers[name]!, other)
  }

  const homeOf = (id: string) => computers.studio!.sessions.botRefOf(id)?.homeHostId

  async function expectHome(): Promise<void> {
    const { bots, sessions } = computers.studio!
    expect(homeOf('work-own')).toBeNull()
    expect(sessions.isRemoteBotWork('work-own')).toBe(false)
    const [own] = (await bots.workOf(BOT)).filter((item) => item.id === 'req-own')
    expect(own).toMatchObject({ sessionId: 'work-own', targetHostId: null })
    await bots.update(BOT, { name: 'Renamed' })
    expect(sessions.botRefOf('work-own')?.botName).toBe('Renamed')
    expect(sessions.isRemoteBotWork('work-copy')).toBe(true)
    expect(sessions.botRefOf('work-copy')?.botName).toBe('Mover')
    expect(homeOf('work-other')).toBe('laptop')
  }

  it('belong to it again once it is back, under the name it has by then', async () => {
    await computers.studio!.bots.moveHome(BOT, 'laptop')
    expect(homeOf('work-own')).toBe('laptop')
    await computers.laptop!.bots.update(BOT, { name: 'Traveller' })
    await reach('laptop', 'studio')
    await computers.laptop!.bots.moveHome(BOT, 'studio')
    expect(computers.studio!.sessions.botRefOf('work-own')?.botName).toBe('Traveller')
    await expectHome()
    await reach('studio', 'laptop')
    expect(homeOf('work-own')).toBeNull()
  })

  it('belong to it again when it comes back from a third computer', async () => {
    await computers.studio!.bots.moveHome(BOT, 'laptop')
    await computers.laptop!.bots.moveHome(BOT, 'attic')
    expect(homeOf('work-own')).toBe('laptop')
    await computers.attic!.bots.moveHome(BOT, 'studio')
    await expectHome()
  })

  it('belong to it again after a stop in the middle of moving back', async () => {
    await computers.studio!.bots.moveHome(BOT, 'laptop')
    await reach('laptop', 'studio')
    vi.spyOn(computers.studio!.sessions.movedChats, 'takeWorkBack').mockImplementation(() => {
      throw new Error('Kettu stopped')
    })
    await computers.laptop!.bots.moveHome(BOT, 'studio')
    expect(homeOf('work-own')).toBe('laptop')
    await reach('studio', 'laptop')
    await expectHome()
  })

  it('stay with the other computer until a move back that failed is tried again', async () => {
    await computers.studio!.bots.moveHome(BOT, 'laptop')
    await reach('laptop', 'studio')
    const { storage } = computers.studio!.bots as unknown as { storage: BotStorage }
    vi.spyOn(storage, 'saveRole').mockRejectedValueOnce(new Error('Disk is full'))
    await expect(computers.laptop!.bots.moveHome(BOT, 'studio')).rejects.toThrow('Disk is full')
    expect(homeOf('work-own')).toBe('laptop')
    await computers.laptop!.bots.moveHome(BOT, 'studio')
    await expectHome()
  })
})

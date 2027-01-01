// Moving a Bot between two computers, each with its own data folder, sessions and Bots: its chats
// stay on the computer it leaves, whatever cuts the move short, and are its own again once it is
// back (#9642).

import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import {
  botChats,
  DEFAULT_BOT_LIMITS,
  type Bot,
  type BotChat,
  type BotMoveBundle,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
} from '@shared/bots'
import type { HostSyncBotPersonaItem } from '@shared/config-sync-bridge'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'
import { BotManager } from './manager'
import { withStubChats } from './bot-moves'
import { blankMainChat } from './moved-chats'
import * as moveFiles from './move-files'
import * as botStorage from './storage'
import type { BotSessionBridge } from './manager-deps'
import { BOT_ID_RE, BotStorage, isSafeMovePath, validateMoveFiles, writeMoveFiles } from './storage'
import { isValidBotMemoryId } from '../memory/builtin-driver'
import { botMoveBundle } from '../validate/bots'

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
  logs: Array<{ level: string; message: string }>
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
async function start(
  name: string,
  other: string,
  options?: { platform?: Platform; otherPlatform?: Platform; otherVersion?: string },
): Promise<Computer> {
  const platform = options?.platform ?? 'darwin'
  const dir = path.join(root, name)
  await mkdir(dir, { recursive: true })
  const ref: { bots: BotManager | null } = { bots: null }
  const sessions = new SessionManager({
    platform,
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
  const logs: Array<{ level: string; message: string }> = []
  const bots = new BotManager({
    userDataPath: dir,
    platform,
    homeDir: dir,
    hostName: () => name,
    settings,
    projects: () => [],
    agents: () => [agent],
    sessions: bridge as BotSessionBridge,
    memoryDir: (botId) => path.join(dir, 'memory', botId),
    memoryCount: async (botId) =>
      (await readdir(path.join(dir, 'memory', botId)).catch(() => [])).filter((f) =>
        f.endsWith('.md'),
      ).length,
    remote: async (call: BotRemoteCall): Promise<BotRemoteAnswer> => {
      if (call.kind === 'move_bot') return deliver(call.bundle)
      if (call.kind !== 'list_targets') return { ok: true, data: null }
      return {
        ok: true,
        data: [
          {
            hostId: other,
            name: other,
            platform: options?.otherPlatform ?? 'darwin',
            ...(options?.otherVersion !== undefined ? { version: options.otherVersion } : {}),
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
    log: (level, message) => {
      logs.push({ level, message })
    },
  })
  ref.bots = bots
  const computer = { name, dir, sessions, bots, logs }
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

describe('collectMoveFiles', () => {
  it('rejects a file larger than the remaining budget before charging it', async () => {
    await writeFile(path.join(root, 'a'), 'abc')
    await writeFile(path.join(root, 'b'), 'def')
    const budget = { left: 5 }
    await expect(moveFiles.collectMoveFiles(root, budget)).rejects.toThrow(/larger than/)
    expect(budget.left).toBe(2)
  })

  it('keeps all bytes at the exact limit and accepts an empty file after it', async () => {
    const bytes = Buffer.from([0, 127, 128, 255])
    await writeFile(path.join(root, 'a'), bytes)
    await writeFile(path.join(root, 'b'), '')
    const budget = { left: bytes.length }
    expect(await moveFiles.collectMoveFiles(root, budget)).toMatchObject([
      { path: 'a', data: bytes.toString('base64') },
      { path: 'b', data: '' },
    ])
    expect(budget.left).toBe(0)
  })
})

describe('moving a Bot to another computer', () => {
  let studio: Computer
  let laptop: Computer

  beforeEach(async () => {
    studio = await studioWithBot()
    laptop = await start('laptop', 'studio')
    deliver = async (bundle) => {
      const to = bundle.toHostId === 'laptop' ? laptop : studio
      try {
        const view = await to.bots.moveIn(
          bundle,
          bundle.toHostId === 'laptop' ? 'studio' : 'laptop',
        )
        return { ok: true, data: view }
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
      const view = await computers[bundle.toHostId]!.bots.moveIn(bundle, `device-${from.name}`)
      return { ok: true, data: view } as BotRemoteAnswer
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

describe('moving workspace entries, verification and pack avatars', () => {
  let studio: Computer
  let laptop: Computer

  beforeEach(async () => {
    studio = await studioWithBot()
    laptop = await start('laptop', 'studio')
    deliver = async (bundle) => {
      const to = bundle.toHostId === 'laptop' ? laptop : studio
      try {
        const view = await to.bots.moveIn(
          bundle,
          bundle.toHostId === 'laptop' ? 'studio' : 'laptop',
        )
        return { ok: true, data: view }
      } catch (error) {
        return { ok: false, message: (error as Error).message } as BotRemoteAnswer
      }
    }
  })

  it('reports a changed file during export instead of a size limit', async () => {
    const collect = vi.spyOn(botStorage, 'collectMoveFiles')
    try {
      collect.mockRejectedValueOnce(new moveFiles.MoveFileChangedError('notes.md'))
      await expect(studio.bots.export(BOT)).rejects.toMatchObject({
        code: 'conflict',
        message: expect.stringMatching(/notes\.md.*changed.*try again/i),
      })
    } finally {
      collect.mockRestore()
    }
  })

  it('skips a missing avatar file during export and move', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
    const { avatar } = await studio.bots.avatars.upload(BOT, 'image/png', png)
    if (avatar.kind !== 'image') throw new Error('Expected an uploaded avatar')
    await rm(path.join(studio.dir, 'bots', BOT, avatar.file))

    const exported = await studio.bots.export(BOT)
    const zip = await JSZip.loadAsync(exported.bytes)
    expect(zip.file(avatar.file)).toBeNull()

    const send = vi.fn(deliver)
    deliver = send
    await studio.bots.moveHome(BOT, 'laptop')
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]?.[0].avatar).toBeNull()
    expect(send.mock.calls[0]?.[0].avatarFiles).toBeUndefined()
  })

  it('preserves executable bits, empty directories and symlinks (without following outside targets)', async () => {
    const srcSpace = path.join(studio.dir, 'bots', BOT, 'workspace')
    const outsideFile = path.join(root, 'outside-secret.txt')
    await writeFile(outsideFile, 'do not copy outside contents')
    await writeFile(path.join(srcSpace, 'run.sh'), '#!/bin/sh\necho hi\n')
    await chmod(path.join(srcSpace, 'run.sh'), 0o755)
    await writeFile(path.join(srcSpace, 'note.txt'), 'plain text')
    await chmod(path.join(srcSpace, 'note.txt'), 0o644)
    await mkdir(path.join(srcSpace, 'empty-dir', 'nested-empty'), { recursive: true })
    await symlink('./note.txt', path.join(srcSpace, 'inside-link'))
    await symlink(outsideFile, path.join(srcSpace, 'outside-link'))

    await studio.bots.moveHome(BOT, 'laptop')

    expect(await has(studio)).toBe(false)
    await expect(stat(path.join(studio.dir, 'bots', BOT))).rejects.toThrow()

    const dstSpace = path.join(laptop.dir, 'bots', BOT, 'workspace')
    expect(await readFile(path.join(dstSpace, 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho hi\n')
    expect((await lstat(path.join(dstSpace, 'run.sh'))).mode & 0o111).not.toBe(0)
    expect((await lstat(path.join(dstSpace, 'note.txt'))).mode & 0o111).toBe(0)
    expect((await lstat(path.join(dstSpace, 'empty-dir', 'nested-empty'))).isDirectory()).toBe(true)
    expect((await lstat(path.join(dstSpace, 'inside-link'))).isSymbolicLink()).toBe(true)
    expect(await readlink(path.join(dstSpace, 'inside-link'))).toBe('./note.txt')
    expect((await lstat(path.join(dstSpace, 'outside-link'))).isSymbolicLink()).toBe(true)
    expect(await readlink(path.join(dstSpace, 'outside-link'))).toBe(outsideFile)
  })

  it('refuses before sending any bytes when the target runs an older Kettu version', async () => {
    await quit(studio)
    studio = await start('studio', 'laptop', { otherVersion: '0.1.108' })
    const srcSpace = path.join(studio.dir, 'bots', BOT, 'workspace')
    await writeFile(path.join(srcSpace, 'run.sh'), '#!/bin/sh\necho ok\n')
    await chmod(path.join(srcSpace, 'run.sh'), 0o755)

    const sendSpy = vi.fn(deliver)
    deliver = sendSpy

    await expect(studio.bots.moveHome(BOT, 'laptop')).rejects.toThrow(/laptop.*0\.1\.109/i)
    expect(sendSpy).not.toHaveBeenCalled()
    expect(await has(studio)).toBe(true)
    expect(await has(laptop)).toBe(false)
    expect(await readFile(path.join(srcSpace, 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho ok\n')

    // Dev builds (0.0.0) remain allowed.
    await quit(studio)
    studio = await start('studio', 'laptop', { otherVersion: '0.0.0' })
    await studio.bots.moveHome(BOT, 'laptop')
    expect(await has(studio)).toBe(false)
    expect(await has(laptop)).toBe(true)
  })

  it('retires the local Bot while keeping the original folder when post-move verification mismatches', async () => {
    const cases: Array<[string, Record<string, unknown> | null]> = [
      ['missing verification', null],
      [
        'count',
        {
          workspace: [{ path: 'run.sh', kind: 'file', size: 18, executable: true }],
          memory: [],
          avatars: [],
          preservesExecutable: true,
        },
      ],
      [
        'size',
        {
          workspace: [
            { path: 'link', kind: 'symlink', linkTarget: './run.sh' },
            { path: 'run.sh', kind: 'file', size: 10, executable: true },
          ],
          memory: [],
          avatars: [],
          preservesExecutable: true,
        },
      ],
      [
        'symlink target',
        {
          workspace: [
            { path: 'link', kind: 'symlink', linkTarget: './other.sh' },
            { path: 'run.sh', kind: 'file', size: 18, executable: true },
          ],
          memory: [],
          avatars: [],
          preservesExecutable: true,
        },
      ],
      [
        'executable',
        {
          workspace: [
            { path: 'link', kind: 'symlink', linkTarget: './run.sh' },
            { path: 'run.sh', kind: 'file', size: 18, executable: false },
          ],
          memory: [],
          avatars: [],
          preservesExecutable: true,
        },
      ],
    ]

    for (const [label, moveVerification] of cases) {
      await quit(studio)
      await quit(laptop)
      await rm(path.join(root, 'studio'), { recursive: true, force: true })
      await rm(path.join(root, 'laptop'), { recursive: true, force: true })
      studio = await studioWithBot()
      laptop = await start('laptop', 'studio')

      const srcBotDir = path.join(studio.dir, 'bots', BOT)
      const srcSpace = path.join(srcBotDir, 'workspace')
      const srcMemory = path.join(studio.dir, 'memory', BOT)
      await mkdir(srcMemory, { recursive: true })
      await writeFile(path.join(srcMemory, 'note.md'), 'keep me')
      await writeFile(path.join(srcSpace, 'run.sh'), '#!/bin/sh\necho ok\n')
      await chmod(path.join(srcSpace, 'run.sh'), 0o755)
      await symlink('./run.sh', path.join(srcSpace, 'link'))

      // Target activates the Bot, then returns a mismatched (or absent) verification receipt.
      deliver = async (bundle) => {
        const view = await laptop.bots.moveIn(bundle, 'studio')
        return {
          ok: true,
          data: moveVerification
            ? { ...view, moveVerification }
            : { ...view, moveVerification: undefined },
        }
      }

      let caught: Error | null = null
      try {
        await studio.bots.moveHome(BOT, 'laptop')
      } catch (error) {
        caught = error as Error
      }
      expect(caught, label).not.toBeNull()
      expect(caught!.message, label).toContain('laptop')
      expect(caught!.message, label).toContain(srcBotDir)

      // Only one Bot is active (on laptop), even after restarting studio, and original files stay on disk.
      expect(await has(laptop), label).toBe(true)
      expect(await has(studio), label).toBe(false)
      studio = await restart(studio, 'laptop')
      expect(await has(studio), label).toBe(false)
      expect(await readFile(path.join(srcSpace, 'run.sh'), 'utf8'), label).toBe(
        '#!/bin/sh\necho ok\n',
      )
      expect(await readlink(path.join(srcSpace, 'link')), label).toBe('./run.sh')
      expect(await readFile(path.join(srcMemory, 'note.md'), 'utf8'), label).toBe('keep me')
    }
  })

  it('skips executable bit checks when moving to a Windows host and cleans up on symlink permission failure', async () => {
    await quit(laptop)
    await rm(path.join(root, 'laptop'), { recursive: true, force: true })
    laptop = await start('laptop', 'studio', { platform: 'win32' })

    const srcSpace = path.join(studio.dir, 'bots', BOT, 'workspace')
    await mkdir(path.join(srcSpace, '.git', 'hooks'), { recursive: true })
    await writeFile(
      path.join(srcSpace, '.git', 'hooks', 'pre-commit.sample'),
      '#!/bin/sh\nexit 0\n',
    )
    await chmod(path.join(srcSpace, '.git', 'hooks', 'pre-commit.sample'), 0o755)

    let capturedVerification: unknown = null
    deliver = async (bundle) => {
      const view = await laptop.bots.moveIn(bundle, 'studio')
      capturedVerification = view.moveVerification
      return { ok: true, data: view }
    }

    await studio.bots.moveHome(BOT, 'laptop')
    expect(await has(studio)).toBe(false)
    expect(await has(laptop)).toBe(true)
    expect(capturedVerification).toMatchObject({ preservesExecutable: false })
    expect(
      await readFile(
        path.join(laptop.dir, 'bots', BOT, 'workspace', '.git', 'hooks', 'pre-commit.sample'),
        'utf8',
      ),
    ).toBe('#!/bin/sh\nexit 0\n')

    // Now test moving a symlink to a Windows host where symlink creation fails with EPERM:
    // partial files on destination must be cleaned up and a friendly error returned.
    await quit(studio)
    await quit(laptop)
    await rm(path.join(root, 'studio'), { recursive: true, force: true })
    await rm(path.join(root, 'laptop'), { recursive: true, force: true })
    studio = await studioWithBot()
    laptop = await start('laptop', 'studio', { platform: 'win32' })
    const srcSpace2 = path.join(studio.dir, 'bots', BOT, 'workspace')
    await writeFile(path.join(srcSpace2, 'keep.txt'), 'data')
    await symlink('./keep.txt', path.join(srcSpace2, 'win-link'))

    const { storage: targetStorage } = laptop.bots as unknown as { storage: BotStorage }
    vi.spyOn(targetStorage, 'createSymlink').mockRejectedValueOnce(
      Object.assign(new Error('EPERM: operation not permitted, symlink'), { code: 'EPERM' }),
    )
    deliver = async (bundle) => {
      try {
        const view = await laptop.bots.moveIn(bundle, 'studio')
        return { ok: true, data: view }
      } catch (error) {
        return { ok: false, message: (error as Error).message } as BotRemoteAnswer
      }
    }

    await expect(studio.bots.moveHome(BOT, 'laptop')).rejects.toThrow(/win-link.*Developer Mode/i)
    expect(await has(studio)).toBe(true)
    expect(await has(laptop)).toBe(false)
    await expect(stat(path.join(laptop.dir, 'bots', BOT))).rejects.toThrow()
    expect(await readFile(path.join(srcSpace2, 'keep.txt'), 'utf8')).toBe('data')
  })

  it('rejects symlink writes unless opted in and blocks symlink-prefix traversal in writeMoveFiles', async () => {
    const dest = path.join(root, 'write-guard')
    await expect(
      writeMoveFiles(dest, [{ path: 'link', kind: 'symlink', data: '', linkTarget: '/etc/hosts' }]),
    ).rejects.toThrow(/Symlinks are not allowed/i)
    await expect(
      writeMoveFiles(
        dest,
        [
          { path: 'escape', kind: 'symlink', data: '', linkTarget: root },
          { path: 'escape/evil.txt', kind: 'file', data: Buffer.from('x').toString('base64') },
        ],
        { allowSymlinks: true },
      ),
    ).rejects.toThrow(/collides/i)

    const validated = botMoveBundle({
      toHostId: 'laptop',
      bot: { id: BOT },
      roleMarkdown: '# Role',
      avatar: { fileName: 'avatar-idle.abc.svg', data: Buffer.from('<svg/>').toString('base64') },
      avatarFiles: [
        { fileName: 'avatar-idle.abc.svg', data: Buffer.from('<svg/>').toString('base64') },
        { fileName: 'avatar-work.def.svg', data: Buffer.from('<svg/>').toString('base64') },
      ],
      memory: [],
      workspace: [
        { path: 'empty.txt', kind: 'file', data: '', mode: 0o644 },
        {
          path: 'run.sh',
          kind: 'file',
          data: Buffer.from('#!/bin/sh').toString('base64'),
          mode: 0o755,
        },
        { path: 'link', kind: 'symlink', data: '', linkTarget: '../outside' },
        { path: 'empty-dir', kind: 'dir', data: '' },
      ],
      requests: [],
    })
    expect(validated.avatarFiles).toHaveLength(2)
    expect(validated.workspace).toHaveLength(4)
    expect(validated.workspace[1]?.mode).toBe(0o755)
    expect(validated.workspace[2]?.linkTarget).toBe('../outside')
    expect(validated.workspace[3]?.kind).toBe('dir')
  })

  it('moves and exports all files of a pack avatar including states, rig and rig assets', async () => {
    const svgIdle =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="36" fill="currentColor"/></svg>'
    const svgWork =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="20" y="20" width="60" height="60" fill="currentColor"/></svg>'
    const enc = (s: string) => new TextEncoder().encode(s)
    const manifest = {
      format: 1,
      id: 'rig-pack',
      version: '1.0.0',
      name: 'Rig Pack',
      description: 'Rigged avatar pack.',
      avatars: [
        {
          id: 'ghost',
          name: 'Ghost',
          mode: 'fullBleed',
          states: {
            idle: 'assets/ghost-idle.svg',
            working: 'assets/ghost-work.svg',
          },
          rig: {
            v: 1,
            box: [0, 0, 128, 128],
            bg: '#F4F0FF',
            body: {
              o: [64, 78],
              shapes: [{ k: 'sprite', asset: 'assets/ghost-body.svg', x: 0, y: 0, w: 128, h: 128 }],
            },
            face: {
              kind: 'pill-morph',
              fill: '#FFFFFF',
              ex: 70,
              ey: 62,
              sp: 22,
              idleTilt: [-13, -11],
            },
          },
        },
      ],
    }
    const installed = await studio.bots.avatarPacks.installFromFiles(
      [
        { path: 'avatars.json', bytes: enc(JSON.stringify(manifest)) },
        { path: 'assets/ghost-idle.svg', bytes: enc(svgIdle) },
        { path: 'assets/ghost-work.svg', bytes: enc(svgWork) },
        { path: 'assets/ghost-body.svg', bytes: enc(svgWork) },
      ],
      { kind: 'local', path: '/tmp/rig-pack' },
    )
    expect(installed.ok).toBe(true)
    const applied = await studio.bots.avatars.applyPack(BOT, 'rig-pack', 'ghost')
    expect(applied.avatar.kind).toBe('pack')
    if (applied.avatar.kind !== 'pack') return
    const expectedFiles = [
      applied.avatar.file,
      applied.avatar.stateFiles!.working!,
      applied.avatar.rigFile!,
      ...applied.avatar.rigAssets!,
    ]

    const read = vi.spyOn(moveFiles, 'readMoveFile')
    try {
      await expect(studio.bots.export(BOT, 1)).rejects.toMatchObject({ code: 'conflict' })
      expect(read).toHaveBeenCalledWith(expect.any(String), applied.avatar.file, 1, 1)
    } finally {
      read.mockRestore()
    }

    // Export zip must contain all pack avatar files.
    const exported = await studio.bots.export(BOT)
    const zip = await JSZip.loadAsync(exported.bytes)
    for (const fileName of expectedFiles) {
      expect(zip.file(fileName)).not.toBeNull()
    }

    // Moving to laptop must bring all pack avatar files (even when laptop has no pack installed).
    await studio.bots.moveHome(BOT, 'laptop')
    const moved = await laptop.bots.get(BOT)
    expect(moved.avatar).toEqual(applied.avatar)
    for (const fileName of expectedFiles) {
      const dataUrl = await laptop.bots.avatars.read(BOT, fileName)
      expect(dataUrl).not.toBeNull()
    }
  })

  it('sets aside a previously kept folder and memory on move-back without losing files or creating a duplicate Bot', async () => {
    const srcBotDir = path.join(studio.dir, 'bots', BOT)
    const srcSpace = path.join(srcBotDir, 'workspace')
    const srcMemory = path.join(studio.dir, 'memory', BOT)
    await mkdir(srcMemory, { recursive: true })
    await writeFile(path.join(srcSpace, 'note.txt'), 'v1')
    await writeFile(path.join(srcMemory, 'mem.md'), 'old mem')

    // Move away with a tampered verification receipt so studio retires the Bot while keeping files.
    deliver = async (bundle) => {
      const view = await laptop.bots.moveIn(bundle, 'studio')
      return { ok: true, data: { ...view, moveVerification: undefined } }
    }
    await expect(studio.bots.moveHome(BOT, 'laptop')).rejects.toThrow(/laptop/)
    expect(await has(studio)).toBe(false)
    expect(await has(laptop)).toBe(true)

    // Extra user files left in studio's kept copy, while laptop moves forward to v2.
    await writeFile(path.join(srcSpace, 'extra-kept.txt'), 'from-old-copy')
    await writeFile(path.join(srcMemory, 'extra-mem.md'), 'old-extra-mem')
    await writeFile(path.join(laptop.dir, 'bots', BOT, 'workspace', 'note.txt'), 'v2')
    await writeFile(path.join(laptop.dir, 'memory', BOT, 'mem.md'), 'new mem')

    // Restore normal delivery and move back to studio.
    deliver = async (bundle) => {
      const to = bundle.toHostId === 'laptop' ? laptop : studio
      try {
        const view = await to.bots.moveIn(
          bundle,
          bundle.toHostId === 'laptop' ? 'studio' : 'laptop',
        )
        return { ok: true, data: view }
      } catch (error) {
        return { ok: false, message: (error as Error).message } as BotRemoteAnswer
      }
    }

    await laptop.bots.moveHome(BOT, 'studio')

    expect(await has(laptop)).toBe(false)
    expect(await has(studio)).toBe(true)
    expect(await readFile(path.join(srcSpace, 'note.txt'), 'utf8')).toBe('v2')
    await expect(stat(path.join(srcSpace, 'extra-kept.txt'))).rejects.toThrow()
    expect(await readFile(path.join(srcMemory, 'mem.md'), 'utf8')).toBe('new mem')
    await expect(stat(path.join(srcMemory, 'extra-mem.md'))).rejects.toThrow()

    // Old folders are kept alongside under timestamped names that cannot be read as Bots or memory layers.
    const botBackups = (await readdir(path.join(studio.dir, 'bots'))).filter((name) =>
      name.startsWith(`${BOT}.before-move.`),
    )
    const memBackups = (await readdir(path.join(studio.dir, 'memory'))).filter((name) =>
      name.startsWith(`${BOT}.before-move.`),
    )
    expect(botBackups).toHaveLength(1)
    expect(memBackups).toHaveLength(1)
    expect(BOT_ID_RE.test(botBackups[0]!)).toBe(false)
    expect(isValidBotMemoryId(memBackups[0]!)).toBe(false)

    const keptBotDir = path.join(studio.dir, 'bots', botBackups[0]!)
    const keptMemDir = path.join(studio.dir, 'memory', memBackups[0]!)
    expect(await readFile(path.join(keptBotDir, 'workspace', 'note.txt'), 'utf8')).toBe('v1')
    expect(await readFile(path.join(keptBotDir, 'workspace', 'extra-kept.txt'), 'utf8')).toBe(
      'from-old-copy',
    )
    expect((await stat(path.join(keptBotDir, 'bot.moved.json'))).isFile()).toBe(true)
    expect(await readFile(path.join(keptMemDir, 'mem.md'), 'utf8')).toBe('old mem')
    expect(await readFile(path.join(keptMemDir, 'extra-mem.md'), 'utf8')).toBe('old-extra-mem')
    expect(studio.logs.some((entry) => entry.message.includes(keptBotDir))).toBe(true)
    expect(studio.logs.some((entry) => entry.message.includes(keptMemDir))).toBe(true)

    // Restarting studio must NOT load the kept backup folder as a second Bot.
    studio = await restart(studio, 'laptop')
    expect((await studio.bots.list()).bots.map((b) => b.id)).toEqual([BOT])
  })

  it('restores the kept folder and memory verbatim when move-back fails during write or verification', async () => {
    for (const mode of ['write-failure', 'verify-failure'] as const) {
      await quit(studio)
      await quit(laptop)
      await rm(path.join(root, 'studio'), { recursive: true, force: true })
      await rm(path.join(root, 'laptop'), { recursive: true, force: true })
      studio = await studioWithBot()
      laptop = await start('laptop', 'studio')

      const srcBotDir = path.join(studio.dir, 'bots', BOT)
      const srcSpace = path.join(srcBotDir, 'workspace')
      const srcMemory = path.join(studio.dir, 'memory', BOT)
      await mkdir(srcMemory, { recursive: true })
      await writeFile(path.join(srcSpace, 'note.txt'), 'v1')
      await writeFile(path.join(srcMemory, 'mem.md'), 'old mem')

      // Move away keeping original files on studio.
      deliver = async (bundle) => {
        const view = await laptop.bots.moveIn(bundle, 'studio')
        return { ok: true, data: { ...view, moveVerification: undefined } }
      }
      await expect(studio.bots.moveHome(BOT, 'laptop')).rejects.toThrow(/laptop/)

      await writeFile(path.join(srcSpace, 'extra-kept.txt'), 'must-survive')
      await writeFile(path.join(srcMemory, 'extra-mem.md'), 'mem-must-survive')
      await writeFile(path.join(laptop.dir, 'bots', BOT, 'workspace', 'note.txt'), 'v2')
      await writeFile(path.join(laptop.dir, 'memory', BOT, 'mem.md'), 'new mem')

      const { storage: studioStorage } = studio.bots as unknown as { storage: BotStorage }
      if (mode === 'write-failure') {
        vi.spyOn(studioStorage, 'saveRole').mockRejectedValueOnce(new Error('Disk is full'))
      } else {
        // Inject an unexpected file during saveRole so post-write verification detects a mismatch.
        const realSaveRole = studioStorage.saveRole.bind(studioStorage)
        vi.spyOn(studioStorage, 'saveRole').mockImplementationOnce(async (...args) => {
          const snap = await realSaveRole(...args)
          await writeFile(path.join(srcSpace, 'unexpected.txt'), 'corrupt')
          return snap
        })
      }

      deliver = async (bundle) => {
        const to = bundle.toHostId === 'laptop' ? laptop : studio
        try {
          const view = await to.bots.moveIn(
            bundle,
            bundle.toHostId === 'laptop' ? 'studio' : 'laptop',
          )
          return { ok: true, data: view }
        } catch (error) {
          return { ok: false, message: (error as Error).message } as BotRemoteAnswer
        }
      }

      await expect(laptop.bots.moveHome(BOT, 'studio'), mode).rejects.toThrow(
        mode === 'write-failure' ? /Disk is full/ : /verification failed/i,
      )
      expect(await has(laptop), mode).toBe(true)
      expect(await has(studio), mode).toBe(false)

      // Kept folders are restored verbatim at their original paths with no leftover backup dirs.
      expect(await readFile(path.join(srcSpace, 'note.txt'), 'utf8'), mode).toBe('v1')
      expect(await readFile(path.join(srcSpace, 'extra-kept.txt'), 'utf8'), mode).toBe(
        'must-survive',
      )
      await expect(stat(path.join(srcSpace, 'unexpected.txt')), mode).rejects.toThrow()
      expect((await stat(path.join(srcBotDir, 'bot.moved.json'))).isFile(), mode).toBe(true)
      await expect(stat(path.join(srcBotDir, 'bot.json')), mode).rejects.toThrow()
      expect(await readFile(path.join(srcMemory, 'mem.md'), 'utf8'), mode).toBe('old mem')
      expect(await readFile(path.join(srcMemory, 'extra-mem.md'), 'utf8'), mode).toBe(
        'mem-must-survive',
      )
      expect(
        (await readdir(path.join(studio.dir, 'bots'))).filter((n) =>
          n.startsWith(`${BOT}.before-move.`),
        ),
        mode,
      ).toEqual([])
      expect(
        (await readdir(path.join(studio.dir, 'memory'))).filter((n) =>
          n.startsWith(`${BOT}.before-move.`),
        ),
        mode,
      ).toEqual([])
    }
  })

  it('stops without writing or deleting when setting aside an existing folder or memory fails', async () => {
    for (const failOn of ['botDir', 'memoryDir'] as const) {
      await quit(studio)
      await quit(laptop)
      await rm(path.join(root, 'studio'), { recursive: true, force: true })
      await rm(path.join(root, 'laptop'), { recursive: true, force: true })
      studio = await studioWithBot()
      laptop = await start('laptop', 'studio')

      const srcBotDir = path.join(studio.dir, 'bots', BOT)
      const srcSpace = path.join(srcBotDir, 'workspace')
      const srcMemory = path.join(studio.dir, 'memory', BOT)
      await mkdir(srcMemory, { recursive: true })
      await writeFile(path.join(srcSpace, 'note.txt'), 'v1')
      await writeFile(path.join(srcMemory, 'mem.md'), 'old mem')

      deliver = async (bundle) => {
        const view = await laptop.bots.moveIn(bundle, 'studio')
        return { ok: true, data: { ...view, moveVerification: undefined } }
      }
      await expect(studio.bots.moveHome(BOT, 'laptop')).rejects.toThrow(/laptop/)
      await writeFile(path.join(laptop.dir, 'bots', BOT, 'workspace', 'note.txt'), 'v2')

      const { storage: studioStorage } = studio.bots as unknown as { storage: BotStorage }
      const realRename = studioStorage.renamePath.bind(studioStorage)
      const saveSpy = vi.spyOn(studioStorage, 'saveBotConfig')
      vi.spyOn(studioStorage, 'renamePath').mockImplementation(async (from, to) => {
        if (failOn === 'botDir' && from === srcBotDir) {
          throw Object.assign(new Error('EBUSY: folder is locked'), { code: 'EBUSY' })
        }
        if (failOn === 'memoryDir' && from === srcMemory) {
          throw Object.assign(new Error('EBUSY: memory is locked'), { code: 'EBUSY' })
        }
        return realRename(from, to)
      })

      deliver = async (bundle) => {
        const to = bundle.toHostId === 'laptop' ? laptop : studio
        try {
          const view = await to.bots.moveIn(
            bundle,
            bundle.toHostId === 'laptop' ? 'studio' : 'laptop',
          )
          return { ok: true, data: view }
        } catch (error) {
          return { ok: false, message: (error as Error).message } as BotRemoteAnswer
        }
      }

      await expect(laptop.bots.moveHome(BOT, 'studio'), failOn).rejects.toThrow(/EBUSY/)
      expect(saveSpy, failOn).not.toHaveBeenCalled()
      expect(await has(laptop), failOn).toBe(true)
      expect(await has(studio), failOn).toBe(false)
      expect(await readFile(path.join(srcSpace, 'note.txt'), 'utf8'), failOn).toBe('v1')
      expect(await readFile(path.join(srcMemory, 'mem.md'), 'utf8'), failOn).toBe('old mem')
      expect(
        (await readdir(path.join(studio.dir, 'bots'))).filter((n) =>
          n.startsWith(`${BOT}.before-move.`),
        ),
        failOn,
      ).toEqual([])
    }
  })

  it('keeps the backup intact and logs a warning if restoring after a failed moveIn also fails', async () => {
    const srcBotDir = path.join(studio.dir, 'bots', BOT)
    const srcSpace = path.join(srcBotDir, 'workspace')
    await writeFile(path.join(srcSpace, 'note.txt'), 'precious')

    deliver = async (bundle) => {
      const view = await laptop.bots.moveIn(bundle, 'studio')
      return { ok: true, data: { ...view, moveVerification: undefined } }
    }
    await expect(studio.bots.moveHome(BOT, 'laptop')).rejects.toThrow(/laptop/)

    const { storage: studioStorage } = studio.bots as unknown as { storage: BotStorage }
    const realRename = studioStorage.renamePath.bind(studioStorage)
    vi.spyOn(studioStorage, 'saveRole').mockRejectedValueOnce(new Error('Write failed'))
    vi.spyOn(studioStorage, 'renamePath').mockImplementation(async (from, to) => {
      // Allow setting aside, then fail the rollback rename back to srcBotDir.
      if (to === srcBotDir) {
        throw Object.assign(new Error('EBUSY: cannot restore'), { code: 'EBUSY' })
      }
      return realRename(from, to)
    })

    deliver = async (bundle) => {
      const to = bundle.toHostId === 'laptop' ? laptop : studio
      try {
        const view = await to.bots.moveIn(
          bundle,
          bundle.toHostId === 'laptop' ? 'studio' : 'laptop',
        )
        return { ok: true, data: view }
      } catch (error) {
        return { ok: false, message: (error as Error).message } as BotRemoteAnswer
      }
    }

    await expect(laptop.bots.moveHome(BOT, 'studio')).rejects.toThrow(/Write failed/)
    const backups = (await readdir(path.join(studio.dir, 'bots'))).filter((n) =>
      n.startsWith(`${BOT}.before-move.`),
    )
    expect(backups).toHaveLength(1)
    expect(
      await readFile(path.join(studio.dir, 'bots', backups[0]!, 'workspace', 'note.txt'), 'utf8'),
    ).toBe('precious')
    expect(
      studio.logs.some(
        (entry) => entry.level === 'warn' && entry.message.includes('kept backup in place'),
      ),
    ).toBe(true)
  })

  it('rejects Windows reserved names, trailing dots/spaces, and case-folded/NFC collisions before writing (#11628)', async () => {
    // Platform-aware safe path checks.
    for (const badWin of [
      'CON',
      'con.txt',
      'dir/AUX.log',
      'AUX .txt',
      'NUL',
      'PRN.md',
      'COM1',
      'lpt9.tar.gz',
      'COM\u00b9',
      'a./x',
      'foo.',
      'foo ',
      'dir /bar.txt',
      'bad:name.txt',
      'bad?name.txt',
    ]) {
      expect(isSafeMovePath(badWin, 'win32'), badWin).toBe(false)
    }
    for (const okWin of [
      'console.txt',
      'auxiliary.md',
      '.hidden/file.txt',
      'a.b/c.txt',
      'COM10.txt',
    ]) {
      expect(isSafeMovePath(okWin, 'win32'), okWin).toBe(true)
    }
    expect(isSafeMovePath('CON', 'linux')).toBe(true)
    expect(isSafeMovePath('a./x', 'linux')).toBe(true)
    expect(() =>
      validateMoveFiles(
        [
          { path: 'A.txt', kind: 'file', data: '' },
          { path: 'a.txt', kind: 'file', data: '' },
          { path: 'CON', kind: 'file', data: '' },
          { path: 'a./x', kind: 'file', data: '' },
        ],
        { platform: 'linux' },
      ),
    ).not.toThrow()

    const b64 = (text: string) => Buffer.from(text).toString('base64')

    // Case-folded duplicate files on win32 and darwin: reject naming both paths and write nothing.
    for (const platform of ['win32', 'darwin'] as const) {
      const dest = path.join(root, `case-dup-${platform}`)
      await expect(
        writeMoveFiles(
          dest,
          [
            { path: 'ok.txt', kind: 'file', data: b64('ok') },
            { path: 'A.txt', kind: 'file', data: b64('upper') },
            { path: 'a.txt', kind: 'file', data: b64('lower') },
          ],
          { platform },
        ),
      ).rejects.toThrow(/A\.txt.*a\.txt/)
      await expect(stat(dest)).rejects.toThrow()

      // Unicode NFC vs NFD equivalence (including mixed case).
      const unicodeDest = path.join(root, `unicode-dup-${platform}`)
      const nfc = 'caf\u00e9.txt'
      const nfd = 'Cafe\u0301.txt'
      await expect(
        writeMoveFiles(
          unicodeDest,
          [
            { path: 'ok.txt', kind: 'file', data: b64('ok') },
            { path: nfc, kind: 'file', data: b64('nfc') },
            { path: nfd, kind: 'file', data: b64('nfd') },
          ],
          { platform },
        ),
      ).rejects.toThrow(new RegExp(`${nfc}.*${nfd}`))
      await expect(stat(unicodeDest)).rejects.toThrow()

      // Conflicting directory casing and case-folded entry/prefix collisions.
      const dirDest = path.join(root, `dir-dup-${platform}`)
      await expect(
        writeMoveFiles(
          dirDest,
          [
            { path: 'ok.txt', kind: 'file', data: b64('ok') },
            { path: 'Dir/one.txt', kind: 'file', data: b64('1') },
            { path: 'dir/two.txt', kind: 'file', data: b64('2') },
          ],
          { platform },
        ),
      ).rejects.toThrow(/Dir\/one\.txt.*dir\/two\.txt/)
      await expect(stat(dirDest)).rejects.toThrow()

      const prefixDest = path.join(root, `prefix-dup-${platform}`)
      await expect(
        writeMoveFiles(
          prefixDest,
          [
            { path: 'Dir', kind: 'file', data: b64('file') },
            { path: 'dir/child.txt', kind: 'file', data: b64('child') },
          ],
          { platform },
        ),
      ).rejects.toThrow(/dir\/child\.txt.*Dir/)
      await expect(stat(prefixDest)).rejects.toThrow()
    }

    // Windows reserved names and trailing dot/space reject whole batch without writing earlier files.
    for (const [label, badPath] of [
      ['reserved', 'dir/CON.txt'],
      ['trailing-dot', 'a./x'],
      ['trailing-space', 'dir /file.txt'],
    ] as const) {
      const dest = path.join(root, `win-bad-${label}`)
      await expect(
        writeMoveFiles(
          dest,
          [
            { path: 'ok.txt', kind: 'file', data: b64('ok') },
            { path: badPath, kind: 'file', data: b64('bad') },
          ],
          { platform: 'win32' },
        ),
      ).rejects.toThrow(new RegExp(badPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      await expect(stat(dest)).rejects.toThrow()
    }
  })

  it('validates importWorkspaceFiles and moveIn whole-batch before writing on win32 and darwin (#11628)', async () => {
    const b64 = (text: string) => Buffer.from(text).toString('base64')
    const winHost = await start('win-import', 'studio', { platform: 'win32' })
    const macHost = await start('mac-import', 'studio', { platform: 'darwin' })

    const winBot = await winHost.bots.create({
      name: 'WinBot',
      handle: 'winbot',
      agentId: 'claude-code',
    })
    const winSpace = path.join(winHost.dir, 'bots', winBot.id, 'workspace')
    await expect(
      winHost.bots.importWorkspaceFiles(winBot.id, [
        { path: 'first.txt', kind: 'file', data: b64('first') },
        { path: 'Report.md', kind: 'file', data: b64('upper') },
        { path: 'report.md', kind: 'file', data: b64('lower') },
      ]),
    ).rejects.toThrow(/Report\.md.*report\.md/)
    expect(await readdir(winSpace).catch(() => [])).toEqual([])

    await expect(
      winHost.bots.importWorkspaceFiles(winBot.id, [
        { path: 'first.txt', kind: 'file', data: b64('first') },
        { path: 'CON', kind: 'file', data: b64('reserved') },
      ]),
    ).rejects.toThrow(/CON/)
    expect(await readdir(winSpace).catch(() => [])).toEqual([])

    const macBot = await macHost.bots.create({
      name: 'MacBot',
      handle: 'macbot',
      agentId: 'claude-code',
    })
    const macSpace = path.join(macHost.dir, 'bots', macBot.id, 'workspace')
    const nfc = 're\u0301sume\u0301.md'.normalize('NFC')
    const nfd = 're\u0301sume\u0301.md'.normalize('NFD')
    await expect(
      macHost.bots.importWorkspaceFiles(macBot.id, [
        { path: 'first.txt', kind: 'file', data: b64('first') },
        { path: nfc, kind: 'file', data: b64('nfc') },
        { path: nfd, kind: 'file', data: b64('nfd') },
      ]),
    ).rejects.toThrow(new RegExp(`${nfc}.*${nfd}`))
    expect(await readdir(macSpace).catch(() => [])).toEqual([])

    // moveIn checks both workspace and memory before writing bot config or workspace files.
    const movedBotId = 'bot-move11628'
    const baseBundle: BotMoveBundle = {
      toHostId: 'win-import',
      bot: {
        id: movedBotId,
        name: 'Moved',
        handle: 'moved11628',
        description: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        limits: { ...DEFAULT_BOT_LIMITS },
        grants: [],
        paused: false,
        mainSessionId: null,
        chats: [],
        unread: false,
        createdAt: 1,
        updatedAt: 1,
      },
      roleMarkdown: '# Role',
      avatar: null,
      avatarFiles: [],
      workspace: [{ path: 'clean.txt', kind: 'file', data: b64('clean') }],
      memory: [
        { path: 'Note.md', kind: 'file', data: b64('one') },
        { path: 'note.md', kind: 'file', data: b64('two') },
      ],
      requests: [],
    }
    await expect(winHost.bots.moveIn(baseBundle, 'studio')).rejects.toThrow(/Note\.md.*note\.md/)
    await expect(stat(path.join(winHost.dir, 'bots', movedBotId))).rejects.toThrow()
    await expect(stat(path.join(winHost.dir, 'memory', 'bots', movedBotId))).rejects.toThrow()

    await expect(
      winHost.bots.moveIn(
        {
          ...baseBundle,
          memory: [],
          avatarFiles: [
            { fileName: 'Avatar.svg', data: b64('<svg/>') },
            { fileName: 'avatar.svg', data: b64('<svg/>') },
          ],
        },
        'studio',
      ),
    ).rejects.toThrow(/Avatar\.svg.*avatar\.svg/)
    await expect(stat(path.join(winHost.dir, 'bots', movedBotId))).rejects.toThrow()
  })

  it('rejects extended Windows reserved names, oversized segments, and full case-fold collisions whole-batch', async () => {
    const b64 = (text: string) => Buffer.from(text).toString('base64')

    // Additional Windows reserved names (CONIN$, CONOUT$, CLOCK$, superscript COM/LPT).
    for (const badWin of [
      'CONIN$',
      'conin$.txt',
      'dir/CONOUT$.log',
      'CLOCK$',
      'clock$ .md',
      'COM\u00b9',
      'COM\u00b2.txt',
      'LPT\u00b3.log',
    ]) {
      expect(isSafeMovePath(badWin, 'win32'), badWin).toBe(false)
      expect(isSafeMovePath(badWin, 'linux'), badWin).toBe(true)
    }

    // Per-segment limits: 255 UTF-8 bytes on linux; 255 UTF-16 code units on win32/darwin
    // (empirically verified on macOS APFS: 255 CJK / 765 UTF-8 bytes and 127 emoji + 'a' / 255 UTF-16
    // units succeed; 256 CJK and 128 emoji fail with ENAMETOOLONG).
    const cjk85 = '\u4e2d'.repeat(85) // 85 UTF-16 units, 255 UTF-8 bytes
    const cjk86 = '\u4e2d'.repeat(86) // 86 UTF-16 units, 258 UTF-8 bytes
    const cjk255 = '\u4e2d'.repeat(255) // 255 UTF-16 units, 765 UTF-8 bytes
    const cjk256 = '\u4e2d'.repeat(256) // 256 UTF-16 units, 768 UTF-8 bytes
    const emoji127 = '\u{1f600}'.repeat(127) // 254 UTF-16 units, 508 UTF-8 bytes
    const emoji128 = '\u{1f600}'.repeat(128) // 256 UTF-16 units, 512 UTF-8 bytes
    expect(isSafeMovePath('a'.repeat(255), 'linux')).toBe(true)
    expect(isSafeMovePath('a'.repeat(256), 'linux')).toBe(false)
    expect(isSafeMovePath(cjk85, 'linux')).toBe(true)
    expect(isSafeMovePath(cjk86, 'linux')).toBe(false)
    for (const platform of ['win32', 'darwin'] as const) {
      expect(isSafeMovePath('a'.repeat(255), platform), platform).toBe(true)
      expect(isSafeMovePath('a'.repeat(256), platform), platform).toBe(false)
      expect(isSafeMovePath(cjk86, platform), platform).toBe(true)
      expect(isSafeMovePath(cjk255, platform), platform).toBe(true)
      expect(isSafeMovePath(cjk256, platform), platform).toBe(false)
      expect(isSafeMovePath(emoji127, platform), platform).toBe(true)
      expect(isSafeMovePath(emoji128, platform), platform).toBe(false)
    }

    // 1-to-1 Unicode case-folding collisions on both win32 (NTFS $UpCase) and darwin (APFS).
    const simpleFoldPairs: readonly [string, string][] = [
      ['\u017f.txt', 'S.txt'], // long s vs S
      ['\u03c2.txt', '\u03c3.txt'], // final sigma vs sigma
      ['\u03b1\u03c2', '\u03b1\u03c3'], // word-final sigma vs medial sigma
      ['\u00df.txt', '\u1e9e.txt'], // sharp s vs capital sharp s
      ['\u00b5.txt', '\u03bc.txt'], // micro sign vs Greek mu
      ['\u212a.txt', 'k.txt'], // Kelvin sign vs k
    ]
    for (const [first, second] of simpleFoldPairs) {
      expect(() =>
        validateMoveFiles(
          [
            { path: first, kind: 'file', data: '' },
            { path: second, kind: 'file', data: '' },
          ],
          { platform: 'linux' },
        ),
      ).not.toThrow()

      for (const platform of ['win32', 'darwin'] as const) {
        const dest = path.join(root, `fold-${platform}-${Buffer.from(first).toString('hex')}`)
        await expect(
          writeMoveFiles(
            dest,
            [
              { path: 'ok.txt', kind: 'file', data: b64('ok') },
              { path: first, kind: 'file', data: b64('1') },
              { path: second, kind: 'file', data: b64('2') },
            ],
            { platform },
          ),
        ).rejects.toThrow(
          new RegExp(
            `${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*${second.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
          ),
        )
        await expect(stat(dest)).rejects.toThrow()
      }
    }

    // Multi-character case-folding expansions (sharp s / ss, ligatures, U+0130 / i+dot) collide
    // on APFS (darwin, empirically verified on macOS APFS) but coexist under 1-to-1 NTFS upcase
    // on win32 and linux.
    const multiCharFoldPairs: readonly [string, string][] = [
      ['stra\u00dfe.txt', 'strasse.txt'],
      ['\ufb00.txt', 'ff.txt'],
      ['\ufb01.txt', 'fi.txt'],
      ['\u0130.txt', 'i\u0307.txt'],
    ]
    for (const [first, second] of multiCharFoldPairs) {
      for (const platform of ['linux', 'win32'] as const) {
        expect(
          () =>
            validateMoveFiles(
              [
                { path: first, kind: 'file', data: '' },
                { path: second, kind: 'file', data: '' },
              ],
              { platform },
            ),
          `${platform}:${first}:${second}`,
        ).not.toThrow()
      }
      const dest = path.join(root, `fold-darwin-${Buffer.from(first).toString('hex')}`)
      await expect(
        writeMoveFiles(
          dest,
          [
            { path: 'ok.txt', kind: 'file', data: b64('ok') },
            { path: first, kind: 'file', data: b64('1') },
            { path: second, kind: 'file', data: b64('2') },
          ],
          { platform: 'darwin' },
        ),
      ).rejects.toThrow(
        new RegExp(
          `${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*${second.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        ),
      )
      await expect(stat(dest)).rejects.toThrow()
    }

    // Whole-batch rejection before writing any earlier file for CONIN$ and oversized segments.
    const winDest = path.join(root, 'whole-batch-conin')
    await expect(
      writeMoveFiles(
        winDest,
        [
          { path: 'first.txt', kind: 'file', data: b64('ok') },
          { path: 'sub/CONIN$.txt', kind: 'file', data: b64('bad') },
        ],
        { platform: 'win32' },
      ),
    ).rejects.toThrow(/sub\/CONIN\$\.txt/)
    await expect(stat(winDest)).rejects.toThrow()

    const longPath = `nested/${'x'.repeat(256)}.txt`
    const longDest = path.join(root, 'whole-batch-long')
    await expect(
      writeMoveFiles(
        longDest,
        [
          { path: 'first.txt', kind: 'file', data: b64('ok') },
          { path: longPath, kind: 'file', data: b64('bad') },
        ],
        { platform: 'darwin' },
      ),
    ).rejects.toThrow(new RegExp(longPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    await expect(stat(longDest)).rejects.toThrow()

    // Folder-level case-fold collision (ſ/a.txt vs S/b.txt) writes nothing on win32/darwin.
    const folderFoldDest = path.join(root, 'whole-batch-folder-fold')
    await expect(
      writeMoveFiles(
        folderFoldDest,
        [
          { path: 'ok.txt', kind: 'file', data: b64('ok') },
          { path: '\u017f/one.txt', kind: 'file', data: b64('1') },
          { path: 'S/two.txt', kind: 'file', data: b64('2') },
        ],
        { platform: 'win32' },
      ),
    ).rejects.toThrow(/\u017f\/one\.txt.*S\/two\.txt/)
    await expect(stat(folderFoldDest)).rejects.toThrow()
  })
})

describe('moving a Bot back over a relocated former-host stub (#13673)', () => {
  let studio: Computer
  let laptop: Computer

  const persona = (over: Partial<HostSyncBotPersonaItem> = {}): HostSyncBotPersonaItem => ({
    kind: 'bot_persona',
    id: BOT,
    name: 'Mover',
    handle: 'mover',
    description: 'Synced single-host Bot',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    limits: { ...DEFAULT_BOT_LIMITS },
    roleMarkdown: '# Takeover Role',
    syncMode: 'single_host',
    ...over,
  })

  beforeEach(async () => {
    studio = await studioWithBot()
    laptop = await start('laptop', 'studio')
    deliver = async (bundle) => {
      const to = bundle.toHostId === 'laptop' ? laptop : studio
      try {
        const view = await to.bots.moveIn(
          bundle,
          bundle.toHostId === 'laptop' ? 'studio' : 'laptop',
        )
        return { ok: true, data: view }
      } catch (error) {
        return { ok: false, message: (error as Error).message } as BotRemoteAnswer
      }
    }
  })

  it('replaces a relocated stub on moveHome while preserving local chats, backing up old files, and bumping homeClaimedAt', async () => {
    await studio.bots.groups.create('Ops', [BOT])
    const studioSpace = path.join(studio.dir, 'bots', BOT, 'workspace')
    const studioMem = path.join(studio.dir, 'memory', BOT)
    await mkdir(studioMem, { recursive: true })
    await writeFile(path.join(studioSpace, 'old.txt'), 'from-studio')
    await writeFile(path.join(studioMem, 'old-mem.md'), 'old-memory')
    // Prime studio's cached memoryCount (1) before relocation.
    expect((await studio.bots.get(BOT)).memoryCount).toBe(1)

    // Simulate cloud-sync takeover on laptop (with clock ahead) leaving a relocated stub on studio.
    const futureClaim = Date.now() + 60_000
    await laptop.bots.syncUpsertPersona(
      persona({ forceInstantiate: true, homeClaimedAt: futureClaim }),
    )
    await studio.bots.syncUpsertPersona(
      persona({
        homeClaimedAt: futureClaim,
        relocatedTo: { hostId: 'laptop', hostName: 'laptop', at: futureClaim },
      }),
    )
    expect((await studio.bots.get(BOT)).relocatedTo).toMatchObject({ hostId: 'laptop' })
    expect((await studio.bots.get(BOT)).paused).toBe(true)
    const { pausedCalls } = studio.bots as unknown as {
      pausedCalls: Map<string, Array<{ id: string; at: number; kind: string; text: string }>>
    }
    pausedCalls.set(BOT, [{ id: 'p1', at: Date.now(), kind: 'webhook', text: 'while-stub' }])

    // Evolve the Bot on laptop (same @mover handle first, new workspace + 2 memories + updated role).
    const laptopSpace = path.join(laptop.dir, 'bots', BOT, 'workspace')
    const laptopMem = path.join(laptop.dir, 'memory', BOT)
    await mkdir(laptopMem, { recursive: true })
    await writeFile(path.join(laptopSpace, 'new.txt'), 'from-laptop')
    await writeFile(path.join(laptopMem, 'm1.md'), 'mem-1')
    await writeFile(path.join(laptopMem, 'm2.md'), 'mem-2')
    await laptop.bots.update(BOT, { name: 'Traveller', roleMarkdown: '# Moved Back Role' })

    // Move back to studio over the hidden relocated stub (keeping the same @mover handle).
    await laptop.bots.moveHome(BOT, 'studio')

    expect(await has(laptop)).toBe(false)
    const active = await studio.bots.get(BOT)
    expect(active.relocatedTo).toBeUndefined()
    expect(active.paused).toBe(false)
    expect(pausedCalls.has(BOT)).toBe(false)
    expect(
      await studio.bots.syncUpsertPersona(
        persona({ relocatedTo: { hostId: 'laptop', hostName: 'laptop', at: futureClaim } }),
      ),
    ).toEqual({ status: 'skipped' })
    expect((await studio.bots.get(BOT)).relocatedTo).toBeUndefined()
    expect(active.name).toBe('Traveller')
    expect(active.handle).toBe('mover')
    expect(active.roleMarkdown).toBe('# Moved Back Role')
    expect(active.memoryCount).toBe(2)
    expect(active.homeClaimedAt).toBeGreaterThan(futureClaim)
    // Laptop was ungrouped, so studio's stale group membership from before relocation is cleared.
    expect((await studio.bots.groups.list()).members).toEqual({})

    // Pre-takeover personal chats on studio remain attached, with default chat & identity updated.
    expect(active.mainSessionId).toBe('chat-topic')
    const activeChats = botChats(active).filter((c) => c.sessionId !== null)
    expect(activeChats.map((c) => [c.sessionId, c.archived]).sort()).toEqual([
      ['chat-blank', false],
      ['chat-main', false],
      ['chat-old', true],
      ['chat-topic', false],
    ])
    expect(activeChats.find((c) => c.sessionId === 'chat-topic')?.level).toBe('write')
    expect(studio.sessions.botRefOf('chat-topic')?.botName).toBe('Traveller')

    // Old stub folders were backed up under .before-move.* and incoming files are active.
    expect(await readFile(path.join(studioSpace, 'new.txt'), 'utf8')).toBe('from-laptop')
    await expect(stat(path.join(studioSpace, 'old.txt'))).rejects.toThrow()
    const botBackups = (await readdir(path.join(studio.dir, 'bots'))).filter((n) =>
      n.startsWith(`${BOT}.before-move.`),
    )
    expect(botBackups).toHaveLength(1)

    studio = await restart(studio, 'laptop')
    expect((await studio.bots.list()).bots.map((b) => b.id)).toEqual([BOT])
    expect((await studio.bots.get(BOT)).relocatedTo).toBeUndefined()
  })

  it('still rejects active copies, cut-move leaving records, other-Bot handle collisions, and rolls back stub on failure', async () => {
    await laptop.bots.syncUpsertPersona(persona({ forceInstantiate: true }))
    await expect(laptop.bots.moveHome(BOT, 'studio')).rejects.toThrow(/already lives/i)

    await studio.bots.syncUpsertPersona(
      persona({ relocatedTo: { hostId: 'laptop', hostName: 'laptop', at: 5000 } }),
    )
    const taken = await studio.bots.create({
      name: 'Taken',
      handle: 'taken',
      agentId: 'claude-code',
    })
    await laptop.bots.update(BOT, { handle: 'taken' })
    await expect(laptop.bots.moveHome(BOT, 'studio')).rejects.toThrow(/already uses @taken/i)
    await laptop.bots.update(BOT, { handle: 'mover' })

    const {
      bots: studioBotsMap,
      deps: studioDeps,
      storage: studioStorage,
      requests: studioRequests,
    } = studio.bots as unknown as {
      bots: Map<string, Bot>
      deps: { sessions: BotSessionBridge; disableRoutines?: (id: string) => Promise<void> }
      storage: BotStorage
      requests: Map<string, BotRequest>
    }
    const stubLeave: Bot = {
      ...studioBotsMap.get(BOT)!,
      relocatedTo: { hostId: 'laptop', hostName: 'laptop', at: 5000, leaving: true },
    }
    studioBotsMap.set(BOT, stubLeave)
    await studioStorage.saveBotConfig(stubLeave)
    await expect(laptop.bots.moveHome(BOT, 'studio')).rejects.toThrow(/already lives/i)

    const stubReady: Bot = {
      ...stubLeave,
      relocatedTo: { hostId: 'laptop', hostName: 'laptop', at: 5000 },
    }
    studioBotsMap.set(BOT, stubReady)
    await studioStorage.saveBotConfig(stubReady)
    const runningReq = { id: 'req-live', botId: BOT, status: 'running' } as BotRequest
    studioRequests.set(runningReq.id, runningReq)
    await expect(laptop.bots.moveHome(BOT, 'studio')).rejects.toThrow(/work running or waiting/i)
    studioRequests.delete(runningReq.id)
    vi.spyOn(studioDeps.sessions, 'isSessionRunning').mockReturnValueOnce(true)
    await expect(laptop.bots.moveHome(BOT, 'studio')).rejects.toThrow(/work running or waiting/i)

    const savedReq = {
      id: 'req-stub-1',
      botId: BOT,
      title: 'Old work',
      prompt: 'Old',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'studio',
      targetPlatform: 'darwin',
      projectPath: studio.dir,
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'write', web: true },
      worktree: false,
      branch: null,
      sessionId: 'w-old',
      status: 'delivered',
      summary: 'Done',
      error: null,
      dedupKey: null,
      createdAt: 10,
      updatedAt: 20,
      startedAt: 10,
      endedAt: 20,
      archivedAt: null,
    } as unknown as BotRequest
    await studioStorage.saveRequests([savedReq], [])
    await writeFile(path.join(studio.dir, 'bots', BOT, 'workspace', 'keep.txt'), 'stub-file')
    await laptop.bots.update(BOT, { handle: 'fresh-mover' })
    vi.spyOn(studioStorage, 'saveRole').mockImplementationOnce(async () => {
      await expect(studio.bots.syncDeletePersona(BOT)).rejects.toThrow(/busy/i)
      await expect(studio.bots.delete(BOT)).rejects.toThrow(/busy/i)
      await expect(studio.bots.update(BOT, { description: 'race' })).rejects.toThrow(/busy/i)
      await expect(studio.bots.newChat(BOT)).rejects.toThrow(/busy/i)
      await expect(studio.bots.archiveChat(BOT, 'main')).rejects.toThrow(/busy/i)
      expect(await studio.bots.syncUpsertPersona(persona({ description: 'race' }))).toEqual({
        status: 'skipped',
      })
      await expect(
        studio.bots.create({ name: 'Dup', handle: 'fresh-mover', agentId: 'claude-code' }),
      ).rejects.toThrow(/@fresh-mover/i)
      throw new Error('Disk is full')
    })

    await expect(laptop.bots.moveHome(BOT, 'studio')).rejects.toThrow(/Disk is full/)
    expect((await studio.bots.get(BOT)).relocatedTo).toEqual({
      hostId: 'laptop',
      hostName: 'laptop',
      at: 5000,
    })
    expect((await studioStorage.records.allRequests(BOT))?.map((r) => r.id)).toEqual(['req-stub-1'])
    expect(
      await readFile(path.join(studio.dir, 'bots', BOT, 'workspace', 'keep.txt'), 'utf8'),
    ).toBe('stub-file')

    let releaseRoutine = () => {}
    let releaseDirDelete = () => {}
    let markRoutine = () => {}
    const routineEntered = new Promise<void>((r) => (markRoutine = r))
    studioDeps.disableRoutines = () => {
      markRoutine()
      return new Promise<void>((r) => (releaseRoutine = r))
    }
    let markDirDelete = () => {}
    const dirDeleteEntered = new Promise<void>((r) => (markDirDelete = r))
    const realDeleteBotDir = studioStorage.deleteBotDir.bind(studioStorage)
    vi.spyOn(studioStorage, 'deleteBotDir').mockImplementationOnce(async (id) => {
      markDirDelete()
      await new Promise<void>((r) => (releaseDirDelete = r))
      return realDeleteBotDir(id)
    })
    await studio.bots.syncUpsertPersona(
      persona({
        id: taken.id,
        name: 'Taken',
        handle: 'taken',
        relocatedTo: { hostId: 'laptop', hostName: 'laptop', at: 6000 },
      }),
    )
    const takenBundle = {
      toHostId: 'studio',
      bot: { ...studioBotsMap.get(taken.id)!, handle: 'taken2' },
      roleMarkdown: '',
      avatar: null,
      memory: [],
      workspace: [],
      requests: [],
    }
    const deleting = studio.bots.syncDeletePersona(taken.id)
    await routineEntered
    // Blocked both before removing.add (disableRoutines) and after bots.delete (deleteBotDir),
    // even when a sibling cleanup operation (persistHandoffs) rejects before deleteBotDir finishes.
    let markHandoffsRejected = () => {}
    const handoffsRejected = new Promise<void>((r) => (markHandoffsRejected = r))
    vi.spyOn(
      studio.bots as unknown as { persistHandoffs: () => Promise<void> },
      'persistHandoffs',
    ).mockImplementationOnce(() => {
      queueMicrotask(markHandoffsRejected)
      return Promise.reject(new Error('Handoffs write failed'))
    })
    await expect(studio.bots.moveIn(takenBundle, 'laptop')).rejects.toThrow(/already lives/i)
    releaseRoutine()
    await Promise.all([dirDeleteEntered, handoffsRejected])
    await Promise.resolve()
    expect(studioBotsMap.has(taken.id)).toBe(false)
    await expect(studio.bots.moveIn(takenBundle, 'laptop')).rejects.toThrow(/already lives/i)
    releaseDirDelete()
    await expect(deleting).rejects.toThrow(/Handoffs write failed/)
    delete studioDeps.disableRoutines

    await laptop.bots.moveHome(BOT, 'studio')
    expect((await studio.bots.get(BOT)).relocatedTo).toBeUndefined()
    expect(await has(laptop)).toBe(false)
  })

  it('serializes target writes, creation/sync/update handle races, request persistence rollback, and stale sync generations', async () => {
    await laptop.bots.syncUpsertPersona(persona({ forceInstantiate: true }))
    await studio.bots.syncUpsertPersona(
      persona({ relocatedTo: { hostId: 'laptop', hostName: 'laptop', at: 5000 } }),
    )
    const {
      bots: studioBotsMap,
      storage: studioStorage,
      avatars: studioAvatars,
      channels: studioChannels,
      requests: studioRequests,
      targets: studioTargets,
    } = studio.bots as unknown as {
      bots: Map<string, Bot>
      storage: BotStorage
      avatars: { resolveSynced: (...args: unknown[]) => Promise<unknown> }
      channels: { syncAll: () => Promise<void> }
      requests: Map<string, BotRequest>
      targets: { host: { writeBot: (id: string, fn: () => Promise<void>) => Promise<void> } }
    }
    const { storage: laptopStorage, requests: laptopRequests } = laptop.bots as unknown as {
      storage: BotStorage
      requests: Map<string, BotRequest>
    }

    // 1. Expiring competing handle reservation during admission must still reject moveIn (!g).
    const realSaveRole = studioStorage.saveRole.bind(studioStorage)
    let failCreate = () => {}
    let createWriting!: Promise<void>
    const createGate = new Promise<void>((_, reject) => {
      createWriting = new Promise<void>((w) => {
        failCreate = () => reject(new Error('Create disk fail'))
        vi.spyOn(studioStorage, 'saveRole').mockImplementationOnce(async () => {
          w()
          await createGate
          return realSaveRole(BOT, '')
        })
      })
    })
    const creating = studio.bots.create({
      name: 'First',
      handle: 'race-h',
      agentId: 'claude-code',
    })
    await createWriting
    const racingMoveIn = studio.bots.moveIn(
      {
        toHostId: 'studio',
        bot: { ...studioBotsMap.get(BOT)!, id: 'bot-other999', handle: 'race-h' },
        roleMarkdown: '',
        avatar: null,
        memory: [],
        workspace: [],
        requests: [],
      },
      'laptop',
    )
    failCreate()
    await expect(creating).rejects.toThrow(/Create disk fail/)
    await expect(racingMoveIn).rejects.toThrow(/@race-h/i)

    // 2. Same-Bot update reserving @stub-x is not overwritten by concurrent moveIn reserving @in-y,
    // and failed moveIn rolls back to the updated stub snapshot.
    let releaseUpdate = () => {}
    let updateWriting!: Promise<void>
    const updateGate = new Promise<void>((r) => {
      updateWriting = new Promise<void>((w) => {
        releaseUpdate = r
        vi.spyOn(studioStorage, 'saveRole')
          .mockImplementationOnce(async (id, md, opts) => {
            w()
            await updateGate
            return realSaveRole(id, md, opts)
          })
          .mockRejectedValueOnce(new Error('Move Y disk fail'))
      })
    })
    const updatingStub = studio.bots.update(BOT, {
      handle: 'stub-x',
      roleMarkdown: '# Updated Stub',
    })
    await updateWriting
    const failingMoveY = studio.bots.moveIn(
      {
        toHostId: 'studio',
        bot: { ...studioBotsMap.get(BOT)!, handle: 'in-y' },
        roleMarkdown: '# Incoming Y',
        avatar: null,
        memory: [],
        workspace: [],
        requests: [],
      },
      'laptop',
    )
    expect(studio.bots.findByHandle('stub-x')).toBeNull()
    expect(studio.bots.findByHandle('in-y')).toBeNull()
    await expect(
      studio.bots.create({ name: 'StealX', handle: 'stub-x', agentId: 'claude-code' }),
    ).rejects.toThrow(/@stub-x/i)
    await expect(
      studio.bots.create({ name: 'StealY', handle: 'in-y', agentId: 'claude-code' }),
    ).rejects.toThrow(/@in-y/i)
    releaseUpdate()
    expect((await updatingStub).handle).toBe('stub-x')
    await expect(failingMoveY).rejects.toThrow(/Move Y disk fail/)
    expect((await studio.bots.get(BOT)).handle).toBe('stub-x')
    expect((await studio.bots.get(BOT)).relocatedTo).toBeDefined()
    expect(studio.bots.findByHandle('in-y')).toBeNull()

    // 3. Pre-activation failure never leaks incoming requests into the destination ledger,
    // and successful folder restore re-saves the stub's SQLite chat rows (including channel chats).
    const stubWithChannelChat: Bot = {
      ...studioBotsMap.get(BOT)!,
      chats: [
        ...botChats(studioBotsMap.get(BOT)!),
        chat('chan-1', 's-chan-1', { kind: 'channel' }),
      ],
    }
    studioBotsMap.set(BOT, stubWithChannelChat)
    await studioStorage.saveBotConfig(stubWithChannelChat)
    const movedReq = {
      id: 'req-moved-1',
      botId: BOT,
      title: 'Laptop work',
      prompt: 'Ship it',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'laptop',
      targetPlatform: 'darwin',
      projectPath: laptop.dir,
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'write', web: true },
      worktree: false,
      branch: null,
      sessionId: 'w-laptop',
      status: 'delivered',
      summary: 'Done',
      error: null,
      dedupKey: null,
      createdAt: 30,
      updatedAt: 40,
      startedAt: 30,
      endedAt: 40,
      archivedAt: null,
    } as unknown as BotRequest
    laptopRequests.set(movedReq.id, movedReq)
    await laptopStorage.saveRequests([movedReq], [])
    vi.spyOn(studioStorage, 'saveRole').mockRejectedValueOnce(new Error('Role write failed'))
    await expect(laptop.bots.moveHome(BOT, 'studio')).rejects.toThrow(/Role write failed/)
    expect(await has(laptop)).toBe(true)
    expect((await studio.bots.get(BOT)).relocatedTo).toBeDefined()
    expect(studioRequests.has('req-moved-1')).toBe(false)
    expect(
      (await studioStorage.records.readLists<{ id: string }>('chat', (r) => r as { id: string }))
        .get(BOT)
        ?.map((c) => c.id),
    ).toContain('chan-1')

    // 4. Stale syncUpsertPersona from pre-move generation is skipped after moveIn completes,
    // peer sync re-resolves handle, and post-activation channel sync error does not split-brain.
    const peer = await studio.bots.create({
      name: 'Peer',
      handle: 'peer',
      agentId: 'claude-code',
    })
    const realResolve = studioAvatars.resolveSynced.bind(studioAvatars)
    let releaseAvatars = () => {}
    let avatarsPausedCount = 0
    let markAllPaused = () => {}
    const allAvatarsPaused = new Promise<void>((r) => (markAllPaused = r))
    const avatarGate = new Promise<void>((r) => (releaseAvatars = r))
    const pauseResolve = async (...args: Parameters<typeof realResolve>) => {
      if (++avatarsPausedCount === 3) markAllPaused()
      await avatarGate
      return realResolve(...args)
    }
    vi.spyOn(studioAvatars, 'resolveSynced')
      .mockImplementationOnce(pauseResolve)
      .mockImplementationOnce(pauseResolve)
      .mockImplementationOnce(pauseResolve)
    const syncingStale = studio.bots.syncUpsertPersona(
      persona({ id: BOT, name: 'StaleBeforeMove', roleMarkdown: '# Stale Role' }),
    )
    const syncingStaleForced = studio.bots.syncUpsertPersona(
      persona({
        id: BOT,
        name: 'StaleForcedBeforeMove',
        forceInstantiate: true,
        homeClaimedAt: 5001,
      }),
    )
    const syncingPeer = studio.bots.syncUpsertPersona(
      persona({ id: peer.id, name: 'Peer', handle: 'mover' }),
    )
    await allAvatarsPaused

    let targetSawRelocated: unknown = 'unset'
    let targetQueued!: Promise<void>
    vi.spyOn(studioStorage, 'saveRole').mockImplementationOnce(async (id, md, opts) => {
      targetQueued = studioTargets.host.writeBot(BOT, async () => {
        targetSawRelocated = studioBotsMap.get(BOT)?.relocatedTo
      })
      return realSaveRole(id, md, opts)
    })
    const realSaveBotConfig = studioStorage.saveBotConfig.bind(studioStorage)
    const persistInternal = (
      studio.bots as unknown as { persistBot: (id: string) => Promise<void> }
    ).persistBot.bind(studio.bots)
    let releaseFirstSave = () => {}
    let p1!: Promise<void>
    let secondSaveStarted = false
    let markSyncAllReturned = () => {}
    const syncAllReturned = new Promise<void>((r) => (markSyncAllReturned = r))
    vi.spyOn(studioChannels, 'syncAll').mockImplementationOnce(async () => {
      let markFirstEntered = () => {}
      const firstEntered = new Promise<void>((r) => (markFirstEntered = r))
      vi.spyOn(studioStorage, 'saveBotConfig')
        .mockImplementationOnce(async (b) => {
          markFirstEntered()
          await new Promise<void>((r) => (releaseFirstSave = r))
          return realSaveBotConfig(b)
        })
        .mockImplementationOnce(async (b) => {
          secondSaveStarted = true
          return realSaveBotConfig(b)
        })
      const cur1 = studioBotsMap.get(BOT)!
      studioBotsMap.set(BOT, {
        ...cur1,
        chats: [...botChats(cur1), { ...chat('c-a', 'x'), sessionId: null }],
      })
      p1 = persistInternal(BOT)
      await firstEntered
      queueMicrotask(markSyncAllReturned)
      throw new Error('Channel sync transient')
    })

    const movingHome = laptop.bots.moveHome(BOT, 'studio')
    // Queue p2 AFTER syncAll has returned while moveIn is waiting in the p.q drain:
    // p2 must wait for p1 to finish rather than overlapping p1 via outer writeBot.
    await syncAllReturned
    await Promise.resolve()
    const cur2 = studioBotsMap.get(BOT)!
    studioBotsMap.set(BOT, {
      ...cur2,
      chats: [...botChats(cur2), { ...chat('c-b', 'x'), sessionId: null }],
    })
    const p2 = persistInternal(BOT)
    await Promise.resolve()
    expect(secondSaveStarted).toBe(false)
    releaseFirstSave()
    await Promise.all([movingHome, p1, p2])
    await targetQueued
    expect(targetSawRelocated).toBeUndefined()
    expect(await has(laptop)).toBe(false)
    expect((await studio.bots.get(BOT)).relocatedTo).toBeUndefined()
    expect((await studio.bots.get(BOT)).handle).toBe('mover')

    releaseAvatars()
    expect(await syncingStale).toEqual({ status: 'skipped' })
    expect(await syncingStaleForced).toEqual({ status: 'skipped' })
    expect((await studio.bots.get(BOT)).name).toBe('Mover')
    expect(await syncingPeer).toEqual({ status: 'updated' })
    expect((await studio.bots.get(peer.id)).handle).toBe('mover-2')

    // Replaying the old relocation sync payload cannot re-pause or relocate the moved-back Bot.
    const claimedAt = (await studio.bots.get(BOT)).homeClaimedAt!
    expect(
      await studio.bots.syncUpsertPersona(
        persona({
          id: BOT,
          relocatedTo: { hostId: 'laptop', hostName: 'laptop', at: claimedAt },
        }),
      ),
    ).toEqual({ status: 'skipped' })
    expect((await studio.bots.get(BOT)).relocatedTo).toBeUndefined()
    expect((await studio.bots.get(BOT)).paused).toBe(false)

    // Fresh forced takeover started after replacement remains permitted.
    expect(
      await studio.bots.syncUpsertPersona(
        persona({
          id: BOT,
          name: 'FreshForcedAfterMove',
          handle: 'mover',
          forceInstantiate: true,
          roleMarkdown: '# Fresh Role',
        }),
      ),
    ).toEqual({ status: 'updated' })
    expect((await studio.bots.get(BOT)).name).toBe('FreshForcedAfterMove')

    studio = await restart(studio, 'laptop')
    expect(botChats(await studio.bots.get(BOT)).map((c) => c.id)).toEqual(
      expect.arrayContaining(['c-a', 'c-b']),
    )
    expect(
      (
        (await (studio.bots as unknown as { storage: BotStorage }).storage.records.allRequests(
          BOT,
        )) ?? []
      ).map((r) => r.id),
    ).toContain('req-moved-1')
  })

  it('withStubChats drops missing sessions, archives non-active ones, and falls back when empty', () => {
    const base = {
      id: BOT,
      name: 'Mover',
      handle: 'mover',
      agentId: 'claude-code',
      createdAt: 1,
      updatedAt: 2,
      mainSessionId: null,
      chats: [],
    } as unknown as Bot
    const incoming = { ...base, chats: blankMainChat(base) }
    const stub: Bot = {
      ...base,
      mainSessionId: 's-main',
      chats: [
        chat('m', 's-main', { kind: 'main' }),
        chat('g', 's-gone'),
        chat('u', 's-open'),
        chat('ch', 's-chan', { kind: 'channel' }),
      ],
    }
    const merged = withStubChats(incoming, stub, {
      chatSessionState: (sid) =>
        sid === 's-gone' ? 'missing' : sid === 's-main' ? ('unreadable' as never) : 'active',
    })
    expect(merged.mainSessionId).toBe('s-open')
    expect(botChats(merged).map((c) => [c.sessionId, c.kind, c.archived])).toEqual([
      ['s-open', 'user', false],
      ['s-main', 'main', true],
    ])
    expect(blankMainChat(merged)).toHaveLength(1)
    const fallback = withStubChats(incoming, stub, { chatSessionState: () => 'missing' })
    expect(fallback.mainSessionId).toBeNull()
    expect(botChats(fallback)).toHaveLength(1)
    expect(botChats(fallback)[0]?.sessionId).toBeNull()

    // Advances homeClaimedAt past stub.relocatedTo.at without mutating incoming in place.
    const unmutated = { ...incoming, homeClaimedAt: 5_000 }
    const fromRelocated = withStubChats(unmutated, {
      ...stub,
      relocatedTo: { hostId: 'laptop', hostName: 'laptop', at: 7_000 },
    })
    expect(fromRelocated.homeClaimedAt).toBe(7_001)
    expect(unmutated.homeClaimedAt).toBe(5_000)
  })

  it('does not rewrite stub bot.json into a set-aside path when rollback restore fails', async () => {
    await laptop.bots.syncUpsertPersona(persona({ forceInstantiate: true, homeClaimedAt: 9_000 }))
    await studio.bots.syncUpsertPersona(
      persona({ relocatedTo: { hostId: 'laptop', hostName: 'laptop', at: 9_000 } }),
    )
    const laptopBot = () => (laptop.bots as unknown as { bots: Map<string, Bot> }).bots.get(BOT)!
    const b64 = (text: string) => Buffer.from(text).toString('base64')

    // Rejects reserved filenames in avatar / avatarFiles before touching disk.
    for (const reserved of ['bot.json', 'BOT.JSON', 'bot.moved.json', 'ROLE.md', 'workspace']) {
      await expect(
        studio.bots.moveIn(
          {
            toHostId: 'studio',
            bot: { ...laptopBot(), avatar: { kind: 'image', file: reserved } },
            roleMarkdown: '# Role',
            avatar: { fileName: reserved, data: b64(JSON.stringify(laptopBot())) },
            memory: [],
            workspace: [],
            requests: [],
          },
          'laptop',
        ),
        reserved,
      ).rejects.toThrow(/Unsafe avatar filename/i)
    }

    // Holds create and sync-create handle reservations until this.bots.set installs the Bot:
    // pause/intercept right when moves.end releases the handle reservation and verify the Bot is
    // already in this.bots and a competing moveIn at that exact boundary is rejected.
    const studioStorage0 = (studio.bots as unknown as { storage: BotStorage }).storage
    const realSaveRole0 = studioStorage0.saveRole.bind(studioStorage0)
    const studioInternal0 = studio.bots as unknown as {
      bots: Map<string, Bot>
      moves: { end: (i?: string, c?: boolean) => unknown }
    }
    const realMovesEnd = studioInternal0.moves.end.bind(studioInternal0.moves)
    let raceMoveCreate!: Promise<unknown>
    let mapHadCreateAtRelease = false
    vi.spyOn(studioInternal0.moves, 'end').mockImplementationOnce((i, c) => {
      const res = realMovesEnd(i, c)
      mapHadCreateAtRelease = Boolean(i && studioInternal0.bots.has(i))
      raceMoveCreate = studio.bots.moveIn(
        {
          toHostId: 'studio',
          bot: { ...laptopBot(), id: 'bot-gapcreate1', handle: 'no-gap-1' },
          roleMarkdown: '',
          avatar: null,
          memory: [],
          workspace: [],
          requests: [],
        },
        'laptop',
      )
      raceMoveCreate.catch(() => {})
      return res
    })
    const created1 = await studio.bots.create({
      name: 'NoGap1',
      handle: 'no-gap-1',
      agentId: 'claude-code',
    })
    expect(created1.handle).toBe('no-gap-1')
    expect(mapHadCreateAtRelease).toBe(true)
    await expect(raceMoveCreate).rejects.toThrow(/@no-gap-1/i)

    let raceMoveSync!: Promise<unknown>
    let mapHadSyncAtRelease = false
    vi.spyOn(studioInternal0.moves, 'end').mockImplementationOnce((i, c) => {
      const res = realMovesEnd(i, c)
      mapHadSyncAtRelease = Boolean(i && studioInternal0.bots.has(i))
      raceMoveSync = studio.bots.moveIn(
        {
          toHostId: 'studio',
          bot: { ...laptopBot(), id: 'bot-gapsync002', handle: 'no-gap-2' },
          roleMarkdown: '',
          avatar: null,
          memory: [],
          workspace: [],
          requests: [],
        },
        'laptop',
      )
      raceMoveSync.catch(() => {})
      return res
    })
    expect(
      await studio.bots.syncUpsertPersona(
        persona({ id: 'bot-syncnew002', name: 'NoGap2', handle: 'no-gap-2' }),
      ),
    ).toEqual({ status: 'created' })
    expect(mapHadSyncAtRelease).toBe(true)
    await expect(raceMoveSync).rejects.toThrow(/@no-gap-2/i)

    // Verification failure AFTER ROLE.md, workspace, and avatar files are written on disk,
    // combined with injected restore and directory-removal failures, still leaves no bot.json
    // for startup loadBots() to activate across restart.
    const studioBotDir = path.join(studio.dir, 'bots', BOT)
    const freshId = 'bot-freshfail01'
    const freshBotDir = path.join(studio.dir, 'bots', freshId)
    await writeFile(path.join(studioBotDir, 'workspace', 'keep.txt'), 'original')
    let lockedDir = false
    vi.spyOn(studioStorage0, 'saveRole').mockImplementationOnce(async (id, md, opts) => {
      const snap = await realSaveRole0(id, md, opts)
      await writeFile(path.join(studioBotDir, 'workspace', 'tampered.txt'), 'unexpected')
      return snap
    })
    const realRename = studioStorage0.renamePath.bind(studioStorage0)
    let renames = 0
    vi.spyOn(studioStorage0, 'renamePath').mockImplementation(async (from, to) => {
      if (++renames === 1) return realRename(from, to)
      throw new Error('Restore rename failed')
    })
    const saveSpy = vi.spyOn(studioStorage0, 'saveBotConfig')
    try {
      await expect(
        studio.bots.moveIn(
          {
            toHostId: 'studio',
            bot: { ...laptopBot(), avatar: { kind: 'image', file: 'avatar.svg' } },
            roleMarkdown: '# Role',
            avatar: { fileName: 'avatar.svg', data: b64('<svg/>') },
            workspace: [{ path: 'clean.txt', kind: 'file', data: b64('clean') }],
            memory: [{ path: 'm.md', kind: 'file', data: b64('mem') }],
            requests: [],
          },
          'laptop',
        ),
      ).rejects.toThrow(/verification failed/i)
      expect(saveSpy).toHaveBeenCalledTimes(0)

      // Inject directory-removal failure after ROLE.md, workspace, and avatar writes for BOTH
      // a fresh incoming Bot (deleteBotDir rejects) and a relocated stub (read-only botDir).
      const delSpy = vi
        .spyOn(studioStorage0, 'deleteBotDir')
        .mockRejectedValueOnce(new Error('Directory removal failed'))
      vi.spyOn(studioStorage0, 'saveRole').mockImplementationOnce(async (id, md, opts) => {
        const snap = await realSaveRole0(id, md, opts)
        await writeFile(path.join(freshBotDir, 'workspace', 'tampered.txt'), 'unexpected')
        return snap
      })
      await expect(
        studio.bots.moveIn(
          {
            toHostId: 'studio',
            bot: {
              ...laptopBot(),
              id: freshId,
              handle: 'fresh-fail',
              avatar: { kind: 'image', file: 'avatar.svg' },
            },
            roleMarkdown: '# Fresh Role',
            avatar: { fileName: 'avatar.svg', data: b64('<svg/>') },
            workspace: [{ path: 'clean.txt', kind: 'file', data: b64('clean') }],
            memory: [{ path: 'm.md', kind: 'file', data: b64('mem') }],
            requests: [],
          },
          'laptop',
        ),
      ).rejects.toThrow(/verification failed/i)
      expect(delSpy).toHaveBeenCalledWith(freshId)
      expect((await stat(path.join(freshBotDir, 'ROLE.md'))).isFile()).toBe(true)
      expect((await stat(path.join(freshBotDir, 'workspace', 'clean.txt'))).isFile()).toBe(true)
      expect((await stat(path.join(freshBotDir, 'avatar.svg'))).isFile()).toBe(true)
      await expect(stat(path.join(freshBotDir, 'bot.json'))).rejects.toThrow()

      vi.spyOn(studioStorage0, 'saveRole').mockImplementationOnce(async (id, md, opts) => {
        const snap = await realSaveRole0(id, md, opts)
        await writeFile(path.join(studioBotDir, 'avatar.svg'), '<svg/>')
        await writeFile(path.join(studioBotDir, 'workspace', 'tampered.txt'), 'unexpected')
        await chmod(studioBotDir, 0o555)
        lockedDir = true
        return snap
      })
      await expect(
        studio.bots.moveIn(
          {
            toHostId: 'studio',
            bot: laptopBot(),
            roleMarkdown: '# Role',
            avatar: null,
            workspace: [],
            memory: [],
            requests: [],
          },
          'laptop',
        ),
      ).rejects.toThrow(/verification failed/i)
      expect((await stat(path.join(studioBotDir, 'ROLE.md'))).isFile()).toBe(true)
      await expect(stat(path.join(studioBotDir, 'bot.json'))).rejects.toThrow()

      const reloadedAfterFailedCleanup = await restart(studio, 'laptop')
      const reloadedIds = (await reloadedAfterFailedCleanup.bots.list()).bots.map((b) => b.id)
      expect(reloadedIds).not.toContain(BOT)
      expect(reloadedIds).not.toContain(freshId)
      studio = reloadedAfterFailedCleanup
    } finally {
      if (lockedDir) await chmod(studioBotDir, 0o755).catch(() => {})
      await rm(studioBotDir, { recursive: true, force: true }).catch(() => {})
      await rm(freshBotDir, { recursive: true, force: true }).catch(() => {})
    }

    vi.restoreAllMocks()
    const terminalReq = {
      id: 'req-durable-1',
      botId: BOT,
      title: 'Durable task',
      prompt: 'Keep history',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'laptop',
      targetPlatform: 'darwin',
      projectPath: laptop.dir,
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'write', web: true },
      worktree: false,
      sessionId: 'work-durable-1',
      branch: null,
      status: 'delivered',
      summary: 'Done',
      error: null,
      dedupKey: null,
      createdAt: 100,
      startedAt: 101,
      endedAt: 102,
      updatedAt: 102,
      archivedAt: null,
    } as unknown as BotRequest
    const freshReq = {
      ...terminalReq,
      id: 'req-durable-2',
      summary: 'Fresh incoming',
      updatedAt: 105,
    } as unknown as BotRequest
    const laptopInternal = laptop.bots as unknown as {
      storage: BotStorage
      requests: Map<string, BotRequest>
    }
    laptopInternal.requests.set(terminalReq.id, terminalReq)
    laptopInternal.requests.set(freshReq.id, freshReq)
    await laptopInternal.storage.saveRequests([terminalReq, freshReq], [])

    // Rebind storage on the restarted studio manager!
    // 1. Pre-activation request persistence failure (rejected saveRequests OR stuck RequestStore
    // when database save returns false) fails before activation and rolls back cleanly.
    const restartedStorage = (studio.bots as unknown as { storage: BotStorage }).storage
    const failSaveReq = vi
      .spyOn(restartedStorage, 'saveRequests')
      .mockRejectedValueOnce(new Error('Ledger disk fail'))
    await expect(laptop.bots.moveHome(BOT, 'studio')).rejects.toThrow(/Ledger disk fail/)
    expect(failSaveReq).toHaveBeenCalledTimes(1)
    expect(await has(laptop)).toBe(true)
    expect(await has(studio)).toBe(false)

    const dbFailSpy = vi
      .spyOn(restartedStorage.records, 'saveRequests')
      .mockResolvedValueOnce(false)
    Reflect.set(restartedStorage.requests, 'stuck', true)
    try {
      await expect(laptop.bots.moveHome(BOT, 'studio')).rejects.toThrow()
      expect(dbFailSpy).toHaveBeenCalledTimes(1)
      expect(await has(laptop)).toBe(true)
      expect(await has(studio)).toBe(false)
    } finally {
      Reflect.set(restartedStorage.requests, 'stuck', false)
    }

    // If saveBotConfig fails after pre-activation saveRequests succeeded, catch restores any
    // overlapping row that existed only in destination storage (absent from memory) and deletes
    // only rows newly inserted by this move attempt.
    const studioRequestsMap = (studio.bots as unknown as { requests: Map<string, BotRequest> })
      .requests
    const priorOverlapReq = {
      ...terminalReq,
      summary: 'Prior destination row',
      updatedAt: 50,
    } as unknown as BotRequest
    await restartedStorage.records.saveRequests([priorOverlapReq], [])
    expect(studioRequestsMap.has(priorOverlapReq.id)).toBe(false)

    const cfgFailSpy = vi
      .spyOn(restartedStorage, 'saveBotConfig')
      .mockRejectedValueOnce(new Error('Config disk fail'))
    await expect(laptop.bots.moveHome(BOT, 'studio')).rejects.toThrow(/Config disk fail/)
    expect(cfgFailSpy).toHaveBeenCalledTimes(1)
    expect(await has(laptop)).toBe(true)
    expect(await has(studio)).toBe(false)
    expect(studioRequestsMap.has(priorOverlapReq.id)).toBe(false)
    expect((await restartedStorage.records.allRequests(BOT)) ?? []).toEqual([
      expect.objectContaining({
        id: 'req-durable-1',
        summary: 'Prior destination row',
        updatedAt: 50,
      }),
    ])

    // Seed a relocated stub + pending handoff (with no unfinished requests) on studio so move-back
    // exercises replacement teardown: enabled local routines are NOT permanently disabled, and the
    // settled handoff ledger is flushed to disk.
    await studio.bots.syncUpsertPersona(persona({ forceInstantiate: true, homeClaimedAt: 8_000 }))
    await studio.bots.syncUpsertPersona(
      persona({ relocatedTo: { hostId: 'laptop', hostName: 'laptop', at: 8_500 } }),
    )
    const studioHandoffs = (
      studio.bots as unknown as {
        handoffs: Map<string, Record<string, unknown>>
      }
    ).handoffs
    const pendingHandoff = {
      id: 'handoff-stub-1',
      botId: BOT,
      sourceSessionId: 'caller-stub',
      entryId: 'entry-stub',
      prompt: 'Check status',
      phase: 'waiting_requests',
      requestIds: [],
      fromBotId: null,
      title: 'Check status',
      chain: [BOT],
      origin: 'owner',
      createdAt: 10,
      updatedAt: 10,
    }
    studioHandoffs.set(pendingHandoff.id, pendingHandoff)
    await restartedStorage.saveHandoffs([pendingHandoff as never])
    expect((await restartedStorage.loadHandoffs()).map((h) => h.id)).toEqual(['handoff-stub-1'])

    // 2. Fallback-file staging remains durable across an intervening unrelated persistRequests()
    // while saveBotConfig is pending, even if the post-activation final saveRequests, syncAll,
    // memoryCount, and emitBotChanged all reject. Also check moveIn's direct return value.
    const studioChannels = (
      studio.bots as unknown as { channels: { syncAll: () => Promise<void> } }
    ).channels
    const studioDeps = (
      studio.bots as unknown as {
        deps: {
          memoryCount: (id: string) => Promise<number>
          disableRoutines?: (id: string) => Promise<void>
          sessions: { pendingTargetAsks?: (id: string) => never }
        }
      }
    ).deps
    const disableRoutinesSpy = vi.fn().mockResolvedValue(undefined)
    studioDeps.disableRoutines = disableRoutinesSpy
    failSaveReq.mockRestore()
    dbFailSpy.mockRestore()
    cfgFailSpy.mockRestore()

    const fallbackDbSpy = vi
      .spyOn(restartedStorage.records, 'saveRequests')
      .mockResolvedValue(false)
    const realSaveReq = restartedStorage.saveRequests.bind(restartedStorage)
    let saveReqCalls = 0
    const postSaveReqSpy = vi
      .spyOn(restartedStorage, 'saveRequests')
      .mockImplementation(async (reqs, removed) => {
        // Call 1: pre-activation staging; Call 2: intervening fallback save during saveBotConfig;
        // Call 3: post-activation final persistRequests (fails transiently).
        if (++saveReqCalls === 3) throw new Error('Ledger transient')
        return realSaveReq(reqs, removed)
      })
    const realSaveBotCfg = restartedStorage.saveBotConfig.bind(restartedStorage)
    const studioPersistRequests = (
      studio.bots as unknown as { persistRequests: () => Promise<void> }
    ).persistRequests.bind(studio.bots)
    vi.spyOn(restartedStorage, 'saveBotConfig').mockImplementationOnce(async (cfg, maxChats) => {
      await studioPersistRequests()
      return realSaveBotCfg(cfg, maxChats)
    })
    const syncAllSpy = vi
      .spyOn(studioChannels, 'syncAll')
      .mockRejectedValueOnce(new Error('Channel transient'))
    const memSpy = vi
      .spyOn(studioDeps, 'memoryCount')
      .mockRejectedValueOnce(new Error('Memory transient'))
    const asksSpy = vi.fn((): never => {
      throw new Error('Persistent toView failure outside readMemoryCount')
    })
    studioDeps.sessions.pendingTargetAsks = asksSpy
    const emitSpy = vi.spyOn(
      studio.bots as unknown as { emitBotChanged: (b: Bot) => Promise<unknown> },
      'emitBotChanged',
    )
    const moveInSpy = vi.spyOn(studio.bots, 'moveIn')

    await laptop.bots.moveHome(BOT, 'studio')
    expect(fallbackDbSpy).toHaveBeenCalled()
    expect(postSaveReqSpy).toHaveBeenCalledTimes(3)
    expect(disableRoutinesSpy).toHaveBeenCalledTimes(0)
    expect((await restartedStorage.loadHandoffs()).map((h) => h.id)).toEqual([])
    expect(syncAllSpy).toHaveBeenCalledTimes(1)
    expect(emitSpy).toHaveBeenCalledTimes(2)
    expect(memSpy).toHaveBeenCalledTimes(2)
    expect(asksSpy).toHaveBeenCalledTimes(1)
    expect(await has(laptop)).toBe(false)

    const moveInRes = await moveInSpy.mock.results[0]!.value
    expect(typeof moveInRes.memoryCount).toBe('number')
    expect(typeof moveInRes.roleHash).toBe('string')
    expect(typeof moveInRes.status).toBe('string')
    expect(Array.isArray(moveInRes.ownTools)).toBe(true)

    delete studioDeps.sessions.pendingTargetAsks
    memSpy.mockRestore()
    const activeView = await studio.bots.get(BOT)
    expect(typeof activeView.memoryCount).toBe('number')
    expect(typeof activeView.roleHash).toBe('string')
    expect(typeof activeView.status).toBe('string')
    expect(Array.isArray(activeView.ownTools)).toBe(true)
    expect(activeView.relocatedTo).toBeUndefined()

    fallbackDbSpy.mockRestore()
    studio = await restart(studio, 'laptop')
    const afterRestartStorage = (studio.bots as unknown as { storage: BotStorage }).storage
    const afterRestartIds = ((await afterRestartStorage.records.allRequests(BOT)) ?? []).map(
      (r) => r.id,
    )
    expect(afterRestartIds).toContain('req-durable-1')
    expect(afterRestartIds).toContain('req-durable-2')
    expect(await afterRestartStorage.loadHandoffs()).toEqual([])
  })
})

// Reopening a very large Codex session: the real session manager and Codex connection against a
// scripted app-server. Judged by how much work is done and by what gets answered meanwhile, never
// by the time it takes.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId, ConfigOption, ThreadEntry } from '@shared/thread'
import type { SessionSummary } from '@shared/agent-host'
import type { AgentManager } from '../agents'
import { CodexConnection } from '../codex/connection'
import type { ThreadItem } from '../codex/protocol'
import type { AgentConnection } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { FakeAppServer, threadResponse, turn } from '../testing/fake-app-server'
import type { StoredThread, ThreadPage, ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'

const LONG = 60_000
const BIG = 'thread-big'
const OTHER = 'thread-other'
const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

type HistoryItem = { turnId: string; item: ThreadItem }

/** Turns of a prompt, a command, a file change, an image and a reply. */
function history(items: number): HistoryItem[] {
  const out: HistoryItem[] = []
  for (let n = 0; out.length < items; n++) {
    const turnId = `turn-${Math.floor(n / 5)}`
    const id = `i${n}`
    const kinds: ThreadItem[] = [
      {
        type: 'userMessage',
        id,
        content: [{ type: 'text', text: `Prompt ${n}`, text_elements: [] }],
      },
      {
        type: 'commandExecution',
        id,
        command: 'ls',
        cwd: '/project',
        status: 'completed',
        commandActions: [],
        aggregatedOutput: `output ${n}`,
        exitCode: 0,
      },
      { type: 'reasoning', id, summary: [`Thought ${n}`], content: [] },
      { type: 'imageGeneration', id, status: 'completed', revisedPrompt: 'A dot', result: PIXEL },
      { type: 'agentMessage', id, text: `Reply ${n}`, phase: 'final_answer' },
    ] as unknown as ThreadItem[]
    out.push({ turnId, item: kinds[n % 5]! })
  }
  return out
}

function memoryStore() {
  const stored = new Map<string, StoredThread>()
  const store = {
    load: async (id: string) => stored.get(id) ?? null,
    page: async (id: string): Promise<ThreadPage | null> => {
      const thread = stored.get(id)
      if (!thread) return null
      return {
        head: thread.head,
        session: thread.session,
        entries: thread.entries.map((item) => item.entry),
        from: 0,
        older: null,
        plan: null,
      }
    },
    write: async (id: string, change: ThreadWrite) => {
      const existing = stored.get(id)
      const byPos = new Map<number, StoredThread['entries'][number]>()
      if (existing && !change.replace)
        for (const item of existing.entries) byPos.set(item.pos, item)
      for (const item of change.entries) byPos.set(item.pos, item)
      stored.set(id, {
        head: change.head,
        session: (change.session ?? existing?.session)!,
        entries: [...byPos.values()].sort((a, b) => a.pos - b.pos),
        setAside: change.setAside ?? existing?.setAside ?? [],
      })
    },
    remove: async (ids: readonly string[]) => {
      for (const id of ids) stored.delete(id)
    },
    origins: async () => [],
    putOrigin: async () => {},
    tail: async () => null,
    entry: async () => null,
  } as unknown as ThreadStore
  return { store, stored }
}

/** The next turn of the event loop, where a real agent's pipe or a window's request is read. */
const turnOfLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 20_000
  while (!check() && Date.now() < end) await turnOfLoop()
  if (!check()) throw new Error('timed out')
}

let dir = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-large-replay-'))
})

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.shutdown()
    await manager.flush()
  }
  await rm(dir, { recursive: true, force: true })
})

async function setup(items: number) {
  let server!: FakeAppServer
  let connection!: CodexConnection
  let exited: ((agentId: AgentId) => void) | null = null
  const big = history(items)
  const start = async (): Promise<void> => {
    server = new FakeAppServer()
    server.history.set(BIG, big)
    server.history.set(OTHER, history(5))
    server.on('thread/list', () => ({
      data: [BIG, OTHER].map((id) => threadResponse(id, { cwd: dir }).thread),
      nextCursor: null,
    }))
    // Answers come from another process, so never within the turn of the loop that asked.
    server.on('thread/items/list', async (params) => {
      await turnOfLoop()
      return { data: server.history.get(params.threadId as string) ?? [], nextCursor: null }
    })
    connection = new CodexConnection(
      server.transport,
      {
        traffic: () => {},
        account: () => {},
        balances: () => {},
        codexCredits: () => {},
        ignored: () => {},
        log: () => {},
      } as unknown as ConstructorParameters<typeof CodexConnection>[1],
      {
        spec: {
          command: 'codex',
          args: ['app-server'],
          env: {},
          shell: false,
          display: { command: 'codex', args: ['app-server'], env: {} },
        },
        env: { HOME: dir },
        platform: 'darwin',
      },
    )
    await connection.initialize('1.2.3')
  }
  await start()

  const capabilities = {
    loadSession: true,
    resumeSession: true,
    closeSession: true,
    listSessions: true,
    listAllSessions: false,
    deleteSession: false,
    forkSession: false,
    steering: false,
    prompt: { image: false, audio: false, embeddedContext: false },
    ownTitles: null,
  }
  const runtime = () => ({
    agentId: 'codex' as AgentId,
    connection: connection as unknown as AgentConnection,
    init: { capabilities },
  })
  const agents = {
    has: (id: AgentId) => id === 'codex',
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Codex',
    status: () => ({ id: 'codex', state: 'ready', capabilities, limits: [] }),
    runtime,
    ensureReady: async () => {
      if (connection.isClosed) await start()
      return runtime()
    },
    runningConfig: () => ({ folder: dir, chosen: null }),
    environmentConfig: () => dir,
    signedIn: () => {},
    authRequired: () => {},
    sessionsChanged: () => {},
    setLimit: () => {},
    allowLimits: () => {},
    whileOpening: <T>(_id: AgentId, opening: Promise<T>) => opening,
    restoreConfig: (_id: AgentId, config: ConfigOption[]) => config,
    hasContext: () => false,
    onExit: (listener: (agentId: AgentId) => void) => {
      exited = listener
      return () => {}
    },
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager

  const summaries: SessionSummary[] = []
  const attention: string[] = []
  const events = new Proxy(
    {
      summary: (summary: SessionSummary) => summaries.push(summary),
      attention: (_id: string, kind: string) => attention.push(kind),
    } as Record<string, unknown>,
    { get: (target, key) => target[key as string] ?? (() => {}) },
  ) as unknown as SessionEvents

  const log = () => {}
  const file = sessionsFile(dir, log)
  const counts = { indexSaves: 0, summaries: 0 }
  const save = file.save.bind(file)
  file.save = (...args: Parameters<typeof save>) => {
    counts.indexSaves++
    return save(...args)
  }
  const threads = memoryStore()
  // Where the session's transcript ends, as another program left it.
  const outsideTail = { uuid: 'tail-1' }
  const sessions = new SessionManager({
    file,
    returned: returnedFile(dir, log),
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: {
      contains: () => false,
      create: async () => dir,
      removeIfEmpty: async () => {},
    } as unknown as ScratchFolders,
    diagnostics: new Diagnostics(),
    // Asked once for every summary worked out, sent or not.
    cards: new Proxy(
      {},
      {
        get: (_target, key) => () => {
          if (key === 'waiting') counts.summaries++
          return key === 'waiting' ? 0 : undefined
        },
      },
    ) as unknown as ConstructorParameters<typeof SessionManager>[0]['cards'],
    git: () => null,
    events,
    platform: 'darwin',
    reportsDir: path.join(dir, 'reports'),
    settings: () =>
      ({
        startModes: {},
        sessionTitles: false,
        promptSuggestions: false,
        startedSessions: { working: 5, reports: 10, unarchived: null },
      }) as ReturnType<ConstructorParameters<typeof SessionManager>[0]['settings']>,
    portOpen: () => true,
    threads: threads.store,
    outside: {
      lastRequest: async () => null,
      holder: async () => null,
      tail: async () => ({ uuid: outsideTail.uuid, outside: true, updatedAt: 1 }),
    },
  })
  managers.push(sessions)
  await sessions.load()
  const add = (acpSessionId: string) =>
    sessions.importSession({ agentId: 'codex', projectPath: dir, acpSessionId })
  const bigSession = await add(BIG)
  const otherSession = await add(OTHER)

  /** Opens the big session and comes back once part of its history is in. */
  const openHalfway = async () => {
    let settled = false
    const before = server.sent('thread/items/list').length
    const opening = sessions.open(bigSession.id)
    opening.then(
      () => (settled = true),
      () => (settled = true),
    )
    await until(() => server.sent('thread/items/list').length > before)
    await turnOfLoop()
    await turnOfLoop()
    await turnOfLoop()
    expect(settled).toBe(false)
    return { opening, isSettled: () => settled }
  }
  return {
    sessions,
    big: bigSession.id,
    other: otherSession.id,
    server: () => server,
    connection: () => connection,
    summaries,
    attention,
    counts,
    outsideTail,
    stored: threads.stored,
    openHalfway,
    exit: () => {
      server.close()
      exited?.('codex')
    },
  }
}

const textOf = (entry: ThreadEntry | undefined): string =>
  entry?.kind === 'user' && entry.content[0]?.type === 'text'
    ? entry.content[0].text
    : entry?.kind === 'agent'
      ? entry.markdown
      : ''

describe('reopening a very large Codex session', () => {
  it(
    'keeps its summary, index and broadcasts to a fixed number of updates',
    async () => {
      const h = await setup(10_000)
      h.summaries.length = 0
      h.counts.indexSaves = 0
      h.counts.summaries = 0
      const snapshot = await h.sessions.open(h.big)
      expect(snapshot.session.status).toBe('ready')
      const stored = h.stored.get(h.big)
      expect(stored?.entries).toHaveLength(10_000)
      expect(stored?.entries.filter(({ entry }) => entry.kind === 'tool')).toHaveLength(4_000)
      expect(h.summaries.filter((summary) => summary.id === h.big).length).toBeLessThan(10)
      expect(h.counts.summaries).toBeLessThan(20)
      expect(h.counts.indexSaves).toBeLessThan(10)
    },
    LONG,
  )

  it(
    'answers another session while the history comes in',
    async () => {
      const h = await setup(10_000)
      const { opening, isSettled } = await h.openHalfway()
      const other = await h.sessions.open(h.other)
      expect(other.entries).toHaveLength(5)
      expect(isSettled()).toBe(false)
      expect((await opening).session.status).toBe('ready')
    },
    LONG,
  )

  it(
    'puts output that arrives meanwhile after the history, in order',
    async () => {
      const h = await setup(4_000)
      const { opening } = await h.openHalfway()
      const server = h.server()
      server.notify('turn/started', { threadId: BIG, turn: turn('turn-live') })
      for (const text of ['Live ', 'output']) {
        server.notify('item/agentMessage/delta', {
          threadId: BIG,
          turnId: 'turn-live',
          itemId: 'live-1',
          delta: text,
        })
      }
      server.notify('item/completed', {
        threadId: BIG,
        turnId: 'turn-live',
        item: { type: 'agentMessage', id: 'live-1', text: 'Live output', phase: 'final_answer' },
      })
      server.notify('turn/completed', { threadId: BIG, turn: turn('turn-live', 'completed') })
      await opening
      await until(() => server.sent('thread/items/list').length > 0)
      await turnOfLoop()
      await turnOfLoop()
      const entries = (await h.sessions.open(h.big)).entries.filter((entry) => textOf(entry) !== '')
      const live = entries.filter((entry) => textOf(entry) === 'Live output')
      expect(live).toHaveLength(1)
      const at = entries.indexOf(live[0]!)
      expect(textOf(entries[at - 1])).toBe('Reply 3999')
    },
    LONG,
  )

  it(
    'shares one replay with a second open, sends a message after it and refuses a setting',
    async () => {
      const h = await setup(4_000)
      const { opening } = await h.openHalfway()
      const second = h.sessions.open(h.big)
      const message = h.sessions.prompt(h.big, [{ type: 'text', text: 'Sent meanwhile' }])
      await expect(
        h.sessions.setConfigOption(h.big, 'model', 'gpt-5.6-luna'),
      ).rejects.toMatchObject({ code: 'busy' })
      await turnOfLoop()
      expect(h.server().sent('turn/start')).toHaveLength(0)
      const [a, b] = await Promise.all([opening, second])
      expect(h.server().sent('thread/items/list')).toHaveLength(1)
      expect(a.entries.at(-1)).toMatchObject({ kind: 'agent', markdown: 'Reply 3999' })
      expect(b.entries.slice(0, a.entries.length)).toEqual(a.entries)
      await message
      await until(() => h.server().sent('turn/start').length === 1)
      const texts = (await h.sessions.open(h.big)).entries.map(textOf).filter(Boolean)
      expect(texts.slice(-2)).toEqual(['Reply 3999', 'Sent meanwhile'])
    },
    LONG,
  )

  it.each(['close', 'archive', 'delete', 'stop'] as const)(
    'ends on %s, keeps nothing half restored and restores it all next time',
    async (how) => {
      const h = await setup(10_000)
      const { opening, isSettled } = await h.openHalfway()
      const applied = () => h.stored.get(h.big)?.entries.length ?? 0
      let turns = 0
      const act =
        how === 'close'
          ? h.sessions.close(h.big)
          : how === 'stop'
            ? h.sessions.cancel(h.big)
            : how === 'delete'
              ? h.sessions.delete(h.big)
              : h.sessions.archive(h.big)
      let acted = false
      void act.finally(() => (acted = true))
      // Well before a replay of this size could have ended by itself.
      for (; !(acted && isSettled()) && turns < 20; turns++) await turnOfLoop()
      expect(acted && isSettled()).toBe(true)
      await act
      if (how === 'delete') {
        await opening.catch(() => {})
        expect(h.stored.has(h.big)).toBe(false)
        return
      }
      expect((await opening).entries).toHaveLength(0)
      expect(applied()).toBe(0)
      expect(h.attention).toEqual([])
      if (how === 'archive') await h.sessions.unarchive(h.big)
      const again = await h.sessions.open(h.big)
      expect(again.session.status).toBe('ready')
      expect(h.stored.get(h.big)?.entries).toHaveLength(10_000)
    },
    LONG,
  )

  it(
    'shows the stored thread again when a replay over it is stopped, and drops the waiting message',
    async () => {
      const h = await setup(4_000)
      const first = await h.sessions.open(h.big)
      await h.sessions.close(h.big)
      const summary = h.sessions.summary(h.big)
      h.outsideTail.uuid = 'tail-2'
      const { opening } = await h.openHalfway()
      const message = h.sessions.queue(h.big, [{ type: 'text', text: 'Waits for the history' }])
      const refused = expect(message).rejects.toMatchObject({ code: 'busy' })
      await turnOfLoop()
      await h.sessions.cancel(h.big)
      await refused
      expect((await opening).entries).toHaveLength(first.entries.length)
      expect(h.stored.get(h.big)?.entries).toHaveLength(4_000)
      // A stored thread without a title takes its first message, replayed or not.
      expect(h.sessions.summary(h.big)).toEqual({ ...summary, title: 'Prompt 0' })
      expect(h.server().sent('turn/start')).toHaveLength(0)
      const loads = h.server().sent('thread/items/list').length
      const again = await h.sessions.open(h.big)
      expect(again.session.status).toBe('ready')
      expect(h.server().sent('thread/items/list')).toHaveLength(loads + 1)
      expect(h.stored.get(h.big)?.entries).toHaveLength(4_000)
    },
    LONG,
  )

  it(
    'lets an agent that cannot stop a load finish it before the session loads again',
    async () => {
      const h = await setup(4_000)
      const connection = h.connection()
      const load = connection.loadSession.bind(connection)
      let loading = 0
      let most = 0
      connection.loadSession = async (id, cwd, options) => {
        most = Math.max(most, ++loading)
        try {
          return await load(id, cwd, { ...options, signal: undefined })
        } finally {
          loading--
        }
      }
      const { opening } = await h.openHalfway()
      await h.sessions.cancel(h.big)
      expect((await opening).entries).toHaveLength(0)
      expect((await h.sessions.open(h.big)).session.status).toBe('ready')
      expect(most).toBe(1)
      expect(h.stored.get(h.big)?.entries).toHaveLength(4_000)
    },
    LONG,
  )

  it(
    'fails when the agent exits, keeps nothing half restored and restores it all next time',
    async () => {
      const h = await setup(4_000)
      const { opening } = await h.openHalfway()
      h.exit()
      const snapshot = await opening
      expect(snapshot.session.status).toBe('failed')
      expect(snapshot.entries).toHaveLength(0)
      expect(h.stored.get(h.big)).toBeUndefined()
      await h.sessions.close(h.big)
      expect((await h.sessions.open(h.big)).session.status).toBe('ready')
      expect(h.stored.get(h.big)?.entries).toHaveLength(4_000)
    },
    LONG,
  )
})

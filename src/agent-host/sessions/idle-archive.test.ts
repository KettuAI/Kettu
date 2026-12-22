import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  asksBeforeIdleArchive,
  effectiveIdleArchiveDays,
  type IdleArchiveDays,
} from '@shared/idle-archive'
import type { AgentManager } from '../agents'
import type { SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import {
  JsonFile,
  parseSessionsFile,
  returnedFile,
  type SessionRecord,
  type SessionsFile,
} from '../storage'
import type { SessionEvents, SessionManagerDeps } from './deps'
import {
  IDLE_ARCHIVE_BATCH,
  IDLE_ARCHIVE_SETTLE_MS,
  IDLE_ARCHIVE_SWEEP_MS,
  IDLE_ARCHIVE_TICK_MS,
  IDLE_DAY_MS,
  IdleArchiver,
  type IdleArchiveHold,
} from './idle-archive'

const NOW = 1_750_000_000_000
const WEEK = 7 * IDLE_DAY_MS
const WINDOW = 'window-1'

let dir: string
let clock: number
let managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-idle-archive-'))
  clock = NOW
  managers = []
})

afterEach(async () => {
  for (const sessions of managers.splice(0)) {
    sessions.shutdown()
    await sessions.flush()
  }
  await rm(dir, { recursive: true, force: true })
})

function idle(id: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    agentId: 'claude-code',
    acpSessionId: `acp-${id}`,
    projectPath: '/repo',
    title: id,
    createdAt: NOW - 20 * IDLE_DAY_MS,
    updatedAt: NOW - 10 * IDLE_DAY_MS,
    lastViewedAt: NOW - 9 * IDLE_DAY_MS,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
    hasMessages: true,
    ...overrides,
  }
}

/** A manager over the sessions file on disk, written first when `records` are given. */
async function host(
  records: readonly SessionRecord[] | null,
  deps: Partial<SessionManagerDeps> = {},
): Promise<SessionManager> {
  const file = path.join(dir, 'state', 'sessions.json')
  if (records) {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify({ version: 1, sessions: records }))
  }
  const agents = {
    hooks: null,
    has: () => true,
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
  } as unknown as AgentManager
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: { list: () => [], add: async () => {} } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: new JsonFile<SessionsFile>({
      file,
      version: 1,
      migrations: {},
      parse: parseSessionsFile,
      empty: () => ({ version: 1, sessions: [] }),
      log: () => {},
      debounceMs: 0,
    }),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as unknown as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
    now: () => clock,
    ...deps,
  })
  managers.push(sessions)
  await sessions.load()
  return sessions
}

const archived = (sessions: SessionManager, id: string): boolean =>
  sessions.summary(id).archivedAt !== null && sessions.summary(id).archivedAt !== undefined

/** Archives one session record alone; resolves to what held it. */
async function outcome(
  overrides: Partial<SessionRecord>,
  deps: Partial<SessionManagerDeps> = {},
): Promise<IdleArchiveHold | null> {
  const sessions = await host([idle('s', overrides)], deps)
  const count = await sessions.countInactive(WEEK)
  const held = await sessions.archiveInactive('s', WEEK)
  // What the user is told is what happens.
  expect(count).toBe(held === null ? 1 : 0)
  if (held !== 'gone') expect(archived(sessions, 's')).toBe(held === null)
  return held
}

describe('archiving one inactive session', () => {
  it('archives a session past the days chosen, and a routine run', async () => {
    expect(await outcome({})).toBeNull()
    expect(await outcome({ origin: 'routine' })).toBeNull()
  })

  it.each<[string, IdleArchiveHold, Partial<SessionRecord>]>([
    ['one active since', 'active', { updatedAt: NOW - WEEK + 1 }],
    ['one restored since', 'active', { unarchivedAt: NOW - WEEK + 1 }],
    ['one opened within the last day', 'opened', { lastViewedAt: NOW - 1000 }],
    ['one without a time', 'time', { updatedAt: 0 }],
    ['one opened in the future', 'time', { lastViewedAt: NOW + IDLE_DAY_MS }],
    ['one restored in the future', 'time', { unarchivedAt: NOW + IDLE_DAY_MS }],
    ['a pinned one', 'pinned', { pinnedAt: NOW - 15 * IDLE_DAY_MS }],
    ['one with a draft', 'draft', { draftedOn: ['phone-1'] }],
    [
      'one with queued messages',
      'pending',
      { queue: [{ id: 'q', at: NOW, content: [{ type: 'text', text: 'next' }] }] },
    ],
    ['one waiting for a decision', 'pending', { waitingDecisions: ['d'] }],
    ['a workflow step', 'origin', { origin: 'task' }],
    [
      "a Bot's chat",
      'origin',
      { bot: { botId: 'b', botName: 'B', role: 'main', visibility: 'project' } as never },
    ],
    [
      "a Bot's work",
      'origin',
      {
        origin: 'bot_work',
        bot: { botId: 'b', botName: 'B', role: 'work', visibility: 'project' },
      },
    ],
    ['an unread one', 'attention', { lastViewedAt: NOW - 11 * IDLE_DAY_MS }],
    ['one marked unread', 'attention', { manualUnread: true }],
    ['one archived already', 'gone', { archivedAt: NOW - IDLE_DAY_MS }],
  ])('passes over %s', async (_name, hold, overrides) => {
    expect(await outcome(overrides)).toBe(hold)
  })

  it('passes over a time in the future', async () => {
    const held = await outcome({ updatedAt: NOW + IDLE_DAY_MS })
    expect(['time', 'active']).toContain(held)
  })

  it('passes over one that something else in the host still needs', async () => {
    expect(await outcome({}, { sessionInUse: () => true })).toBe('in-use')
  })

  it('passes over one with an open terminal, or whose terminals cannot be told', async () => {
    expect(await outcome({}, { terminalsOpen: async () => true })).toBe('terminal')
    const failing = { terminalsOpen: () => Promise.reject(new Error('gone')) }
    expect(await outcome({}, failing)).toBe('terminal')
    expect(await outcome({}, { terminalsOpen: async () => false })).toBeNull()
  })

  it('passes over a worktree that cannot be inspected', async () => {
    const worktree = { path: path.join(dir, 'wt'), branch: 'b', base: 'main', baseOid: 'a' }
    // The first record does not parse, so nothing tells what is on disk.
    expect(await outcome({ worktree })).toBe('worktree')
    expect(await outcome({ worktree: { ...worktree, baseOid: 'a'.repeat(40) } })).toBe('worktree')
  })

  it('passes over one shown on any device until it is closed there', async () => {
    const sessions = await host([idle('s')])
    sessions.show(['s'], 'phone-port', true, [])
    expect(await sessions.archiveInactive('s', WEEK)).toBe('in-use')
    expect(archived(sessions, 's')).toBe(false)
  })
})

it('passes over a session that works, waits for approval, or was not read since', async () => {
  let target: SessionTarget | null = null
  let endTurn!: () => void
  const held = new Promise<void>((resolve) => (endTurn = resolve))
  const runtime = {
    agentId: 'claude-code' as const,
    init: { capabilities: { prompt: { image: false, audio: false, embeddedContext: false } } },
    connection: {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_id: string, registered: SessionTarget) => (target = registered),
      unregister: () => {},
      newSession: async () => ({ sessionId: 'acp-live', config: [], commands: [] }),
      prompt: async () => {
        await held
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
      cancel: async () => {},
      closeSession: async () => {},
      close: () => {},
    },
  }
  const sessions = await host(null, {
    agents: {
      has: () => true,
      name: () => 'Claude Code',
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      exitContext: () => ({ info: null, stderr: '' }),
      signedIn: () => {},
      authRequired: () => {},
      hasContext: () => false,
      context: () => false,
      contextEstimates: () => false,
      usesRouter: () => false,
      refreshLimits: async () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
  })
  const { id } = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' }, WINDOW)
  await sessions.prompt(id, [{ type: 'text', text: 'hello' }], WINDOW)
  await vi.waitFor(() => expect(sessions.summary(id).status).toBe('running'))
  clock += 2 * WEEK
  expect(await sessions.archiveInactive(id, WEEK)).toBe('in-use')

  await vi.waitFor(() => expect(target).not.toBeNull())
  const abort = new AbortController()
  const answer = target!.requestPermission(
    {
      toolCallId: 'call-1',
      toolEntryId: 'tool-1',
      options: [
        { id: 'allow', name: 'Allow', kind: 'allow_once' },
        { id: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
      output: {
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'tool',
              id: 'tool-1',
              title: 'Run',
              toolKind: 'execute',
              status: 'pending',
              content: [],
              locations: [],
              permission: null,
              permissionResult: null,
            },
          },
        ],
        effects: [],
      },
    },
    abort.signal,
  )
  await vi.waitFor(() => expect(sessions.summary(id).permissionCount).toBe(1))
  clock += 2 * WEEK
  expect(await sessions.archiveInactive(id, WEEK)).toBe('in-use')

  abort.abort()
  await answer.catch(() => {})
  endTurn()
  await vi.waitFor(() => expect(sessions.summary(id).status).not.toBe('running'))
  clock += 2 * WEEK
  expect(await sessions.archiveInactive(id, WEEK)).toBe('attention')
  expect(archived(sessions, id)).toBe(false)

  sessions.show([id], WINDOW, true, [id])
  sessions.show([], WINDOW)
  clock += 2 * WEEK
  expect(await sessions.archiveInactive(id, WEEK)).toBeNull()
})

describe('a session and its sub-sessions', () => {
  it('go together', async () => {
    const sessions = await host([idle('p'), idle('c', { parentId: 'p' })])
    expect(sessions.inactiveSessions(WEEK)).toEqual(['p'])
    expect(await sessions.countInactive(WEEK)).toBe(1)
    expect(await sessions.archiveInactive('p', WEEK)).toBeNull()
    expect(sessions.inactiveSessions(WEEK)).toEqual([])
    await sessions.unarchive('p')
    expect(archived(sessions, 'p')).toBe(false)
  })

  it('stay together when one deep below has to stay', async () => {
    const sessions = await host([
      idle('p'),
      idle('c', { parentId: 'p' }),
      idle('g', { parentId: 'c', pinnedAt: NOW - IDLE_DAY_MS }),
    ])
    expect(await sessions.archiveInactive('p', WEEK)).toBe('pinned')
    expect(await sessions.archiveInactive('c', WEEK)).toBe('gone')
    expect(archived(sessions, 'p')).toBe(false)
  })
})

describe('what is looked at again', () => {
  it('sees a session opened while its terminals were asked for', async () => {
    let sessions: SessionManager | null = null
    sessions = await host([idle('s')], {
      terminalsOpen: async () => {
        sessions!.show(['s'], WINDOW, true, [])
        return false
      },
    })
    expect(await sessions.archiveInactive('s', WEEK)).toBe('in-use')
    expect(archived(sessions, 's')).toBe(false)
  })

  it('stops when it is no longer wanted', async () => {
    const sessions = await host([idle('s')])
    expect(await sessions.archiveInactive('s', WEEK, () => false)).toBe('gone')
    expect(archived(sessions, 's')).toBe(false)
  })

  it('leaves a restored session until it was inactive as long again, also after a restart', async () => {
    const first = await host([idle('s')])
    expect(await first.archiveInactive('s', WEEK)).toBeNull()
    await first.unarchive('s')
    expect(first.inactiveSessions(WEEK)).toEqual([])
    first.shutdown()
    await first.flush()

    const again = await host(null)
    clock = NOW + WEEK - 1
    expect(again.inactiveSessions(WEEK)).toEqual([])
    clock = NOW + WEEK
    expect(again.inactiveSessions(WEEK)).toEqual(['s'])
  })

  it('keeps the drafts of each device apart, also after a restart', async () => {
    const first = await host([idle('s')])
    first.noteDrafts(['s', 'unknown'], null)
    first.noteDrafts(['s'], 'phone-1')
    first.noteDrafts([], null)
    expect(first.inactiveSessions(WEEK)).toEqual([])
    first.shutdown()
    await first.flush()

    const again = await host(null)
    expect(again.inactiveSessions(WEEK)).toEqual([])
    again.noteDrafts([], 'phone-1')
    expect(again.inactiveSessions(WEEK)).toEqual(['s'])
  })
})

describe('the choice', () => {
  it('archives nothing while off or not agreed to on this computer', () => {
    expect(effectiveIdleArchiveDays(null, null)).toBeNull()
    expect(effectiveIdleArchiveDays(7, null)).toBeNull()
    expect(effectiveIdleArchiveDays(7, 30)).toBeNull()
    expect(effectiveIdleArchiveDays(30, 7)).toBe(30)
    expect(effectiveIdleArchiveDays(8, 7)).toBeNull()
  })

  it('asks when turned on and when shortened, not when lengthened', () => {
    expect(asksBeforeIdleArchive({ days: null, confirmed: null }, 90)).toBe('always')
    expect(asksBeforeIdleArchive({ days: 7, confirmed: 30 }, 7)).toBe('always')
    expect(asksBeforeIdleArchive({ days: 30, confirmed: 30 }, 14)).toBe('if-any')
    expect(asksBeforeIdleArchive({ days: 30, confirmed: 7 }, 14)).toBe('if-any')
    expect(asksBeforeIdleArchive({ days: 30, confirmed: 30 }, 90)).toBe('no')
  })
})

describe('when it runs', () => {
  function archiver(ids: readonly string[] = ['a']) {
    const state = {
      days: 30 as IdleArchiveDays | null,
      connected: true,
      waiting: [...ids],
      archived: [] as string[],
      during: (() => {}) as (id: string) => void,
    }
    const archive = new IdleArchiver({
      now: () => clock,
      days: () => state.days,
      connected: () => state.connected,
      candidates: () => [...state.waiting],
      archive: async (id, _idleMs, wanted) => {
        state.during(id)
        if (!wanted()) return 'gone'
        state.waiting = state.waiting.filter((item) => item !== id)
        state.archived.push(id)
        return null
      },
      log: () => {},
    })
    /** Ticks each minute until `ms` have passed. */
    const pass = async (ms: number): Promise<void> => {
      for (const end = clock + ms; clock < end;) {
        clock += IDLE_ARCHIVE_TICK_MS
        await archive.tick()
      }
    }
    return { archive, state, pass }
  }

  it('waits after a start, however long Kettu was closed', async () => {
    const { archive, state, pass } = archiver()
    clock = NOW + 300 * IDLE_DAY_MS
    await archive.tick()
    await pass(IDLE_ARCHIVE_SETTLE_MS - IDLE_ARCHIVE_TICK_MS)
    expect(state.archived).toEqual([])
    await pass(IDLE_ARCHIVE_TICK_MS)
    expect(state.archived).toEqual(['a'])
  })

  it('counts that wait from when a window or a device is connected', async () => {
    const { archive, state, pass } = archiver()
    state.connected = false
    await archive.tick()
    await pass(3 * IDLE_ARCHIVE_SETTLE_MS)
    expect(state.archived).toEqual([])
    state.connected = true
    await pass(IDLE_ARCHIVE_SETTLE_MS)
    expect(state.archived).toEqual([])
    await pass(IDLE_ARCHIVE_TICK_MS)
    expect(state.archived).toEqual(['a'])
  })

  it('waits again after the computer slept or its clock went back', async () => {
    for (const jump of [5 * IDLE_DAY_MS, -IDLE_DAY_MS]) {
      const { archive, state, pass } = archiver([])
      await archive.tick()
      await pass(IDLE_ARCHIVE_SETTLE_MS)
      state.waiting = ['a']
      clock += jump
      await archive.tick()
      await pass(IDLE_ARCHIVE_SETTLE_MS - IDLE_ARCHIVE_TICK_MS)
      expect(state.archived).toEqual([])
      await pass(2 * IDLE_ARCHIVE_TICK_MS)
      expect(state.archived).toEqual(['a'])
    }
  })

  it('goes through a long list in batches', async () => {
    const ids = Array.from({ length: IDLE_ARCHIVE_BATCH * 2 + 1 }, (_, i) => `s${i}`)
    const { archive, state, pass } = archiver(ids)
    await archive.tick()
    await pass(IDLE_ARCHIVE_SETTLE_MS)
    expect(state.archived).toHaveLength(IDLE_ARCHIVE_BATCH)
    await pass(IDLE_ARCHIVE_TICK_MS)
    expect(state.archived).toHaveLength(IDLE_ARCHIVE_BATCH * 2)
    await pass(IDLE_ARCHIVE_TICK_MS)
    expect(state.archived).toEqual(ids)
  })

  it('looks again each hour', async () => {
    const { archive, state, pass } = archiver([])
    await archive.tick()
    await pass(IDLE_ARCHIVE_SETTLE_MS)
    state.waiting = ['a']
    await pass(IDLE_ARCHIVE_SWEEP_MS - IDLE_ARCHIVE_TICK_MS)
    expect(state.archived).toEqual([])
    await pass(IDLE_ARCHIVE_TICK_MS)
    expect(state.archived).toEqual(['a'])
  })

  it('archives nothing while off, and stops in the middle when turned off', async () => {
    const { archive, state, pass } = archiver(['a', 'b', 'c'])
    state.days = null
    await archive.tick()
    await pass(2 * IDLE_ARCHIVE_SETTLE_MS)
    expect(state.archived).toEqual([])
    state.days = 30
    state.during = (id) => {
      if (id === 'b') state.days = null
    }
    await pass(IDLE_ARCHIVE_TICK_MS)
    await pass(IDLE_ARCHIVE_SWEEP_MS)
    expect(state.archived).toEqual(['a'])
  })

  it('stops in the middle when Kettu quits', async () => {
    const { archive, state, pass } = archiver(['a', 'b'])
    state.during = (id) => {
      if (id === 'b') archive.stop()
    }
    await archive.tick()
    await pass(IDLE_ARCHIVE_SETTLE_MS + IDLE_ARCHIVE_SWEEP_MS)
    expect(state.archived).toEqual(['a'])
  })

  it('goes on past a session that fails', async () => {
    const { archive, state, pass } = archiver(['a', 'b'])
    const log = vi.fn()
    state.during = (id) => {
      log(id)
      if (id === 'a') throw new Error('disk full')
    }
    await archive.tick()
    await pass(IDLE_ARCHIVE_SETTLE_MS)
    expect(log).toHaveBeenCalledTimes(2)
    expect(state.archived).toEqual(['b'])
  })
})

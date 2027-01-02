// Compacting an idle session once, just before its prompt cache expires (#9167).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IdleSessionsSettings } from '@shared/idle-release'
import type { AgentId, SlashCommand, TokenTotals } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { IdleRelease, type MemoryReading } from '../idle-release'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { ThreadStore } from '../threads/store'
import type { SessionEvents } from './deps'
import { idleCompactPlan } from './idle-compact'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const SIZE = 200_000
const VERSION = '2.1.400'
const DONE: PromptResult = { stopReason: 'end_turn', tokens: null, models: [] }
const PLENTY: MemoryReading = { state: 'plenty', available: 60, pressure: 1 }

let dir = ''
let repo = ''
const cleanups: (() => Promise<void>)[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-idle-compact-'))
  repo = path.join(dir, 'repo')
  await mkdir(repo, { recursive: true })
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  })
  vi.setSystemTime(1_800_000_000_000)
})

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await rm(dir, { recursive: true, force: true })
})

interface Options {
  agentId?: AgentId
  compact?: boolean
  release?: Partial<IdleSessionsSettings>
  used?: number
  ttl?: number | null
  memory?: () => MemoryReading
  runsHeld?: () => string | null
  commands?: SlashCommand[]
  onCompact?: (target: SessionTarget | undefined) => Promise<PromptResult>
  onTurn?: (text: string) => Promise<PromptResult>
}

function setup(options: Options = {}) {
  const agentId = options.agentId ?? 'claude-code'
  const idleSessions: IdleSessionsSettings = {
    release: 'never',
    outOfView: 15,
    inView: 30,
    limit: null,
    compact: options.compact ?? true,
    ...options.release,
  }
  const context = {
    used: options.used ?? 120_000,
    ttl: options.ttl === undefined ? HOUR : options.ttl,
  }
  const prompts: string[] = []
  const cancels: string[] = []
  const targets = new Map<string, SessionTarget>()
  let created = 0
  let entries = 0

  const add = (target: SessionTarget | undefined, status: 'in_progress' | 'completed'): string => {
    const id = `c:${++entries}`
    target?.apply({
      patches: [{ op: 'entry.add', entry: { kind: 'compaction', id, status, summary: '' } }],
      effects: [],
    })
    return id
  }
  const answer = (target: SessionTarget | undefined): void => {
    target?.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: `m:${++entries}`,
            markdown: 'Done.',
            attachments: [],
            streaming: false,
          },
        },
        {
          op: 'session.update',
          changes: {
            usage: {
              used: context.used,
              size: SIZE,
              cost: null,
              tokens: target.context().thread.session.usage?.tokens ?? null,
              cache: { lastRequestAt: Date.now(), ttl: context.ttl },
            },
          },
        },
      ],
      effects: [{ kind: 'request', cache: { read: context.used, written: 0 } }],
    })
  }

  const setupResult = { config: [], harnessVersion: VERSION }
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: (id: string, target: SessionTarget) => {
      targets.set(id, target)
      target.apply({
        patches: [
          {
            op: 'session.update',
            changes: {
              commands: options.commands ?? [{ name: 'compact', description: 'Compact' }],
            },
          },
        ],
        effects: [],
      })
    },
    unregister: (id: string) => targets.delete(id),
    reopen: () => {},
    newSession: vi.fn(async () => ({ sessionId: `acp-${++created}`, ...setupResult })),
    resumeSession: vi.fn(async () => setupResult),
    closeSession: vi.fn(async () => {}),
    prompt: vi.fn(async (id: string, content: { type: string; text?: string }[]) => {
      const text = content.map((part) => part.text ?? '').join('')
      prompts.push(text)
      const target = targets.get(id)
      if (text === '/compact') {
        if (options.onCompact) return options.onCompact(target)
        add(target, 'completed')
        return DONE
      }
      answer(target)
      return options.onTurn ? options.onTurn(text) : DONE
    }),
    cancel: vi.fn(async (id: string) => {
      cancels.push(id)
    }),
  }
  const runtime = {
    agentId,
    init: { capabilities: { resumeSession: true, closeSession: true }, agentInfo: null },
    connection,
  }
  const agents = {
    has: (id: AgentId) => id === agentId,
    name: (id: AgentId) => id,
    isDisabled: () => false,
    assertEnabled: () => {},
    signedIn: () => {},
    authRequired: () => {},
    status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
    runtime: () => runtime,
    ensureReady: async () => runtime,
    whileOpening: <T>(_id: AgentId, start: Promise<T>) => start,
    runningConfig: () => ({ folder: null, chosen: null }),
    environmentConfig: () => null,
    sessionsChanged: () => {},
    sessionActivityChanged: () => {},
    restoreConfig: (_id: AgentId, config: unknown) => config,
    context: () => false,
    contextEstimates: () => false,
    usesRouter: () => false,
    onExit: () => () => {},
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager

  let changed = (): void => {}
  const idleRelease = new IdleRelease({
    platform: 'darwin',
    settings: () => idleSessions,
    log: () => {},
    changed: () => changed(),
    read: async () => options.memory?.() ?? PLENTY,
    totalBytes: () => 64 * 1024 ** 3,
  })
  const file = sessionsFile(dir, () => {})
  const returned = returnedFile(dir, () => {})
  const threads = new ThreadStore({
    file: path.join(dir, `threads-${cleanups.length}.db`),
    createWorker: (data) => inThreadWorker(data),
    log: () => {},
  })
  const project = { path: repo, name: 'repo', addedAt: 1, lastOpenedAt: 1 }
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [project],
      find: (folder: string) => (folder === repo ? project : undefined),
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file,
    returned,
    portOpen: () => true,
    threads,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({} as SessionEvents, { get: () => () => {} }),
    settings: () =>
      ({
        startModes: {},
        idleSessions,
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
    idleRelease,
    runsHeld: options.runsHeld,
  })
  changed = () => sessions.idleRulesChanged()
  idleRelease.start()
  cleanups.push(async () => {
    idleRelease.stop()
    sessions.shutdown()
    await file.flush()
    await returned.flush()
    await threads.close()
  })

  const compacts = () => prompts.filter((text) => text === '/compact').length
  const ready = (id: string, turns: number) =>
    vi.waitFor(() => {
      expect(prompts.filter((text) => text !== '/compact')).toHaveLength(turns)
      expect(sessions.summary(id).status).toBe('ready')
    })
  const start = async (): Promise<string> => {
    await sessions.load()
    const { id } = await sessions.create({ agentId, projectPath: repo })
    await sessions.prompt(id, [{ type: 'text', text: 'turn 1' }])
    await ready(id, 1)
    return id
  }
  const dividers = async (id: string) =>
    (await sessions.open(id)).entries.flatMap((entry) =>
      entry.kind === 'compaction' ? [{ status: entry.status, trigger: entry.trigger }] : [],
    )
  return {
    sessions,
    idleRelease,
    idleSessions,
    connection,
    context,
    targets,
    prompts,
    cancels,
    add,
    compacts,
    ready,
    start,
    dividers,
  }
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const say = (text: string) => [{ type: 'text' as const, text }]

describe('when an idle session is due for a compaction', () => {
  const usage = (used: number, ttl: number | null, autoCompactWindow?: number) => ({
    used,
    size: SIZE,
    cost: null,
    tokens: null,
    cache: { lastRequestAt: 1_000, ttl },
    ...(autoCompactWindow ? { autoCompactWindow } : {}),
  })

  it('comes 5 minutes before an hour of cache ends and skips 5-minute short caches unless opted in', () => {
    expect(idleCompactPlan('claude-code', usage(100_000, HOUR))).toEqual({
      due: 1_000 + 55 * MINUTE,
      expiresAt: 1_000 + HOUR,
    })
    expect(idleCompactPlan('claude-code', usage(100_000, 5 * MINUTE))).toBeNull()
    expect(
      idleCompactPlan('claude-code', usage(100_000, 5 * MINUTE), {
        minPercent: 50,
        leadMinutes: 5,
        shortCache: true,
      }),
    ).toEqual({
      due: 1_000 + 4 * MINUTE,
      expiresAt: 1_000 + 5 * MINUTE,
    })
  })

  it('respects configured minPercent and leadMinutes thresholds', () => {
    expect(
      idleCompactPlan('claude-code', usage(139_999, HOUR), {
        minPercent: 70,
        leadMinutes: 10,
        shortCache: false,
      }),
    ).toBeNull()
    expect(
      idleCompactPlan('claude-code', usage(140_000, HOUR), {
        minPercent: 70,
        leadMinutes: 10,
        shortCache: false,
      }),
    ).toEqual({
      due: 1_000 + 50 * MINUTE,
      expiresAt: 1_000 + HOUR,
    })
  })

  it('needs half of the context in use, of the window the agent compacts at when it is less', () => {
    expect(idleCompactPlan('claude-code', usage(99_999, HOUR))).toBeNull()
    expect(idleCompactPlan('claude-code', usage(60_000, HOUR, 120_000))).not.toBeNull()
    expect(
      idleCompactPlan('claude-code', { ...usage(150_000, HOUR), pending: true as const }),
    ).toBeNull()
  })

  it('never comes for an unknown lifetime or an agent that is not supported', () => {
    expect(idleCompactPlan('claude-code', usage(150_000, null))).toBeNull()
    expect(idleCompactPlan('claude-code', null)).toBeNull()
    expect(idleCompactPlan('codex', usage(150_000, HOUR))).toBeNull()
    expect(idleCompactPlan('antigravity', usage(150_000, HOUR))).toBeNull()
  })
})

describe('compacting an idle session before its prompt cache expires (#9167)', () => {
  it('sends nothing while the setting is off', async () => {
    const h = setup({ compact: false })
    await h.start()
    await pass(3 * HOUR)
    expect(h.prompts).toEqual(['turn 1'])
  })

  it('starts nothing while a project gets another folder', async () => {
    let held: string | null = null
    const h = setup({ runsHeld: () => held })
    await h.start()
    held = 'a folder is changed'
    await pass(3 * HOUR)
    expect(h.compacts()).toBe(0)
  })

  it('compacts once in one idle stretch and says in the thread that it did', async () => {
    const h = setup()
    const id = await h.start()
    await pass(54 * MINUTE)
    expect(h.compacts()).toBe(0)
    await pass(2 * MINUTE)
    expect(h.compacts()).toBe(1)
    expect(await h.dividers(id)).toEqual([{ status: 'completed', trigger: 'idle' }])
    // The whole record stays beside the divider.
    expect((await h.sessions.open(id)).entries.map((entry) => entry.kind)).toContain('agent')

    // Its own request renewed the cache and left the context as full: still once.
    h.targets.get('acp-1')!.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            usage: {
              used: 150_000,
              size: SIZE,
              cost: null,
              tokens: null,
              cache: { lastRequestAt: Date.now(), ttl: HOUR },
            },
          },
        },
      ],
      effects: [],
    })
    h.idleRelease.notify()
    await pass(3 * HOUR)
    expect(h.compacts()).toBe(1)

    // The next turn begins another stretch.
    await h.sessions.prompt(id, say('turn 2'))
    await h.ready(id, 2)
    await pass(56 * MINUTE)
    expect(h.compacts()).toBe(2)
  })

  it('follows the setting as it is switched on and off', async () => {
    const h = setup({ compact: false })
    await h.start()
    await pass(10 * MINUTE)
    h.idleSessions.compact = true
    h.idleRelease.notify()
    await pass(10 * MINUTE)
    h.idleSessions.compact = false
    h.idleRelease.notify()
    await pass(2 * HOUR)
    expect(h.compacts()).toBe(0)
  })

  it('leaves a context under half, an unknown lifetime and other agents alone', async () => {
    for (const options of [
      { used: 90_000 },
      { ttl: null },
      { agentId: 'codex' as const },
      { commands: [] },
    ]) {
      const h = setup(options)
      await h.start()
      await pass(3 * HOUR)
      expect(h.compacts()).toBe(0)
    }
  })

  it('does not make up for a time the computer slept through', async () => {
    const h = setup()
    await h.start()
    await pass(10 * MINUTE)
    // The clock went on while the timers stood still.
    vi.setSystemTime(Date.now() + 2 * HOUR)
    await pass(3 * HOUR)
    expect(h.compacts()).toBe(0)
  })

  it('leaves a session alone while work runs in the background', async () => {
    const h = setup()
    await h.start()
    const target = h.targets.get('acp-1')!
    target.apply({
      patches: [],
      effects: [{ kind: 'backgroundRunning', running: true, listed: true }],
    })
    await pass(2 * HOUR)
    expect(h.compacts()).toBe(0)
  })

  it('leaves a session that waits for an answer alone', async () => {
    const h = setup()
    const id = await h.start()
    const stop = new AbortController()
    const answer = h.targets.get('acp-1')!.requestPermission(
      {
        toolCallId: 'call-1',
        toolEntryId: 'tool-1',
        options: [{ id: 'allow-once', name: 'Allow', kind: 'allow_once' }],
        output: {
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: 'tool-1',
                title: 'Run it',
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
      stop.signal,
    )
    answer.catch(() => {})
    expect(h.sessions.summary(id).status).toBe('awaiting_permission')
    await pass(2 * HOUR)
    expect(h.compacts()).toBe(0)
    stop.abort()
  })

  it('leaves a session with messages in its queue alone', async () => {
    let stop = (): void => {}
    const h = setup({
      onTurn: (text) =>
        text === 'turn 1'
          ? Promise.resolve(DONE)
          : new Promise((resolve) => {
              stop = () => resolve({ ...DONE, stopReason: 'cancelled' })
            }),
    })
    h.connection.cancel.mockImplementation(async () => stop())
    const id = await h.start()
    await h.sessions.prompt(id, say('turn 2'))
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    await h.sessions.queue(id, say('later'))
    await h.sessions.cancel(id)
    await h.ready(id, 2)
    // The stopped turn leaves its queue paused.
    expect((await h.sessions.open(id)).session.queue).toHaveLength(1)
    await pass(2 * HOUR)
    expect(h.compacts()).toBe(0)
  })

  it('waits for work that ends in time, and compacts then', async () => {
    const h = setup()
    await h.start()
    const running = (on: boolean) =>
      h.targets.get('acp-1')!.apply({
        patches: [],
        effects: [{ kind: 'backgroundRunning', running: on, listed: true }],
      })
    running(true)
    await pass(57 * MINUTE)
    expect(h.compacts()).toBe(0)
    running(false)
    await pass(1_000)
    expect(h.compacts()).toBe(1)
  })

  it('leaves an archived session and an uncontinued one-off session alone', async () => {
    const h = setup()
    const id = await h.start()
    await h.sessions.archive(id)
    const work = await h.sessions.createBotWorkSession({
      agentId: 'claude-code',
      projectPath: repo,
      model: null,
      title: 'Work',
      prompt: 'the work',
      level: 'read',
      bot: { botId: 'bot-1', role: 'work', visibility: 'project' },
      from: { sessionId: 'bot-chat', title: 'Bot' },
    })
    await h.ready(work.sessionId, 2)
    await pass(2 * HOUR)
    expect(h.compacts()).toBe(0)
  })

  it('leaves a session with a draft on any device alone until it is gone', async () => {
    const h = setup()
    const id = await h.start()
    h.sessions.noteDrafts([id], 'phone')
    h.sessions.noteDrafts([], null)
    await pass(56 * MINUTE)
    expect(h.compacts()).toBe(0)
    // The same phone is back without the draft, and there is still time.
    h.sessions.noteDrafts([], 'phone')
    await pass(1_000)
    expect(h.compacts()).toBe(1)
  })

  it('stops for a message sent meanwhile, which goes out once', async () => {
    let stop = (): void => {}
    const h = setup({
      onCompact: (target) => {
        h.add(target, 'in_progress')
        return new Promise((resolve) => {
          stop = () => resolve({ ...DONE, stopReason: 'cancelled' })
        })
      },
    })
    h.connection.cancel.mockImplementation(async (id: string) => {
      h.cancels.push(id)
      stop()
    })
    const id = await h.start()
    await pass(56 * MINUTE)
    expect(h.compacts()).toBe(1)
    await h.sessions.queue(id, say('turn 2'))
    await h.ready(id, 2)
    expect(h.prompts).toEqual(['turn 1', '/compact', 'turn 2'])
    expect(h.cancels).toHaveLength(1)
    expect(await h.dividers(id)).toEqual([{ status: 'cancelled', trigger: 'idle' }])
    expect(
      (await h.sessions.open(id)).entries.filter((entry) => entry.kind === 'user'),
    ).toHaveLength(2)
  })

  it('does not try again after a failure, and keeps the context', async () => {
    const h = setup({
      onCompact: async (target) => {
        h.add(target, 'in_progress')
        throw new Error('no luck')
      },
    })
    const id = await h.start()
    await pass(56 * MINUTE)
    expect(await h.dividers(id)).toEqual([{ status: 'failed', trigger: 'idle' }])
    h.idleRelease.notify()
    await pass(3 * HOUR)
    expect(h.compacts()).toBe(1)
    const { session } = await h.sessions.open(id)
    expect(session.status).toBe('ready')
    expect(session.usage?.used).toBe(120_000)
  })

  describe('after a turn that was stopped before its count came (#14667)', () => {
    const count = (total: number): TokenTotals => {
      return { total, input: total, output: 0, thought: null, cacheRead: null, cacheWrite: null }
    }
    const byModel = (total: number) => ({ models: [{ model: 'opus', tokens: count(total) }] })
    const STOPPED: PromptResult = { ...DONE, stopReason: 'cancelled' }

    /** A session whose turns each make one request, and are stopped unless `own` has their count. */
    async function stopped(own: Record<string, number>, onCompact: Options['onCompact']) {
      const requests = [110, 220, 50, 30]
      const h = setup({
        onCompact,
        onTurn: async (text) => {
          const input = requests[Number(text.slice(-1)) - 1]!
          const lastRequest = { at: Date.now(), input, cacheRead: null, cacheWrite: null }
          h.targets.get('acp-1')!.apply({
            patches: [
              {
                op: 'session.update',
                changes: { lastRequest: { ...lastRequest, output: 0, ms: null } },
              },
            ],
            effects: [],
          })
          return text in own ? { ...DONE, tokens: count(own[text]!) } : STOPPED
        },
      })
      const id = await h.start()
      const total = async () => (await h.sessions.open(id)).session.usage?.tokens?.total
      expect(await total()).toBe(110)
      await pass(56 * MINUTE)
      expect(h.compacts()).toBe(1)
      return { h, id, total }
    }

    it.each<[string, () => PromptResult]>([
      ['has its count', () => ({ ...DONE, tokens: count(500) })],
      ['has its count by model only', () => ({ ...DONE, ...byModel(500) })],
      [
        'fails with its count',
        () => {
          throw new Error('no luck')
        },
      ],
    ])('keeps the tokens of that turn when the compaction %s', async (_, end) => {
      // With its subagents the second turn uses more than the first.
      const { h, id, total } = await stopped({ 'turn 2': 500 }, async () => end())
      expect(await total()).toBe(110)
      await h.sessions.queue(id, say('turn 2'))
      await h.ready(id, 2)
      expect(await total()).toBe(610)
    })

    it.each([
      ['no count', null],
      ['zeros', count(0)],
    ])('counts them once when the compaction is stopped with %s', async (_, tokens) => {
      let stop = (): void => {}
      // They come with the next turn.
      const { h, id, total } = await stopped(
        { 'turn 2': 330 },
        () => new Promise((resolve) => (stop = () => resolve({ ...STOPPED, tokens }))),
      )
      h.connection.cancel.mockImplementation(async () => stop())
      await h.sessions.queue(id, say('turn 2'))
      await h.ready(id, 2)
      expect(await total()).toBe(330)
    })

    it('leaves what a later turn counted alone when the compaction ends only after it', async () => {
      let end = (): void => {}
      const { h, id, total } = await stopped(
        { 'turn 3': 270 },
        () => new Promise((resolve) => (end = () => resolve({ ...STOPPED, ...byModel(500) }))),
      )
      await h.sessions.queue(id, say('turn 2'))
      // The message goes out although the compaction does not stop.
      await pass(11_000)
      await h.ready(id, 2)
      expect(await total()).toBe(330)
      end()
      await pass(0)
      await h.sessions.queue(id, say('turn 3'))
      await h.ready(id, 3)
      expect(await total()).toBe(380)
    })

    it('leaves a turn stopped since then alone, too, when one in between was counted', async () => {
      let end = (): void => {}
      const { h, id, total } = await stopped(
        { 'turn 2': 330, 'turn 4': 80 },
        () => new Promise((resolve) => (end = () => resolve({ ...STOPPED, ...byModel(500) }))),
      )
      await h.sessions.queue(id, say('turn 2'))
      await pass(11_000)
      await h.ready(id, 2)
      await h.sessions.queue(id, say('turn 3'))
      await h.ready(id, 3)
      expect(await total()).toBe(380)
      end()
      await pass(0)
      await h.sessions.queue(id, say('turn 4'))
      await h.ready(id, 4)
      expect(await total()).toBe(410)
    })
  })
})

describe('a session whose agent was let go before it was due (#9167)', () => {
  const release = { release: 'custom', outOfView: 5, inView: 5 } as const

  const letGo = async (h: ReturnType<typeof setup>) => {
    const before = h.connection.closeSession.mock.calls.length
    await pass(6 * MINUTE)
    await vi.waitFor(() =>
      expect(h.connection.closeSession.mock.calls.length).toBeGreaterThan(before),
    )
  }

  it('stays so while no resume is known to have read the cache', async () => {
    const h = setup({ release })
    await h.start()
    await letGo(h)
    await pass(2 * HOUR)
    expect(h.connection.resumeSession).not.toHaveBeenCalled()
    expect(h.compacts()).toBe(0)
  })

  it('comes back for it once a resume on that version read the cache', async () => {
    const h = setup({ release })
    const id = await h.start()
    await letGo(h)
    await h.sessions.prompt(id, say('turn 2'))
    await h.ready(id, 2)
    expect(h.connection.resumeSession).toHaveBeenCalledTimes(1)
    await letGo(h)
    await pass(48 * MINUTE)
    expect(h.compacts()).toBe(0)
    await pass(3 * MINUTE)
    await vi.waitFor(() => expect(h.compacts()).toBe(1))
    expect(h.connection.resumeSession).toHaveBeenCalledTimes(2)
    // It lets the agent go again, and that is all of it.
    await pass(3 * HOUR)
    await vi.waitFor(() => expect(h.connection.closeSession).toHaveBeenCalledTimes(3))
    expect(h.compacts()).toBe(1)
    expect(h.connection.resumeSession).toHaveBeenCalledTimes(2)
  })

  it('stays so while memory is tight, or once the setting is off', async () => {
    let memory = PLENTY
    const h = setup({ release: { release: 'auto' }, memory: () => memory })
    const id = await h.start()
    await pass(16 * MINUTE)
    await vi.waitFor(() => expect(h.connection.closeSession).toHaveBeenCalledTimes(1))
    await h.sessions.prompt(id, say('turn 2'))
    await h.ready(id, 2)
    memory = { state: 'tight', available: 15, pressure: 2 }
    await pass(2 * HOUR)
    expect(h.compacts()).toBe(0)
    expect(h.connection.resumeSession).toHaveBeenCalledTimes(1)
  })

  it('reschedules a released session when idle-compaction policy settings change', async () => {
    const h = setup({
      release,
      used: 140_000,
    })
    h.idleSessions.compactMinPercent = 80
    h.idleSessions.compactLeadMinutes = 5
    const id = await h.start()
    await letGo(h)
    await h.sessions.prompt(id, say('turn 2'))
    await h.ready(id, 2)
    await letGo(h)
    // Context is 70%, below the 80% threshold, so nothing runs yet.
    await pass(45 * MINUTE)
    expect(h.compacts()).toBe(0)
    // Lower threshold to 70% and raise lead time to 10 minutes while the session is released.
    h.idleSessions.compactMinPercent = 70
    h.idleSessions.compactLeadMinutes = 10
    h.idleRelease.notify()
    await pass(2 * MINUTE)
    await vi.waitFor(() => expect(h.compacts()).toBe(1))
    expect(await h.dividers(id)).toEqual([{ status: 'completed', trigger: 'idle' }])
  })
})

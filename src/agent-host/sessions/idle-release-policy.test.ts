import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IdleSessionsSettings } from '@shared/idle-release'
import type { AgentId } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { IdleRelease, type MemoryReading } from '../idle-release'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

const MINUTE = 60_000

interface HarnessState {
  closedSessions: string[]
  targets: Map<string, SessionTarget>
  nextId: number
  runtime: {
    agentId: AgentId
    init: { capabilities: { resumeSession: boolean; closeSession: boolean }; agentInfo: null }
    connection: Record<string, unknown>
    harnessVersion?: string
  }
}

function makeFakeAgent(
  agentId: AgentId,
  options?: {
    harnessVersion?: string
    onPrompt?: (sid: string, target: SessionTarget | undefined) => void
  },
): HarnessState {
  const closedSessions: string[] = []
  const targets = new Map<string, SessionTarget>()
  let nextId = 0
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: (sid: string, target: SessionTarget) => {
      targets.set(sid, target)
    },
    unregister: (sid: string) => {
      targets.delete(sid)
    },
    reopen: () => {},
    newSession: vi.fn(async () => {
      nextId += 1
      return { sessionId: `acp-${agentId}-${nextId}`, config: [] }
    }),
    resumeSession: vi.fn(async () => ({ config: [] })),
    closeSession: vi.fn(async (sid: string) => {
      closedSessions.push(sid)
    }),
    prompt: vi.fn(async (sid: string) => {
      options?.onPrompt?.(sid, targets.get(sid))
      return { stopReason: 'end_turn' as const, tokens: null }
    }),
    cancel: async () => {},
  }
  return {
    closedSessions,
    targets,
    nextId,
    runtime: {
      agentId,
      init: { capabilities: { resumeSession: true, closeSession: true }, agentInfo: null },
      connection,
      ...(options?.harnessVersion ? { harnessVersion: options.harnessVersion } : {}),
    },
  }
}

function buildManager(
  tmpDir: string,
  repoDir: string,
  agentsMap: Map<AgentId, HarnessState>,
  options: {
    idleSettings: () => IdleSessionsSettings
    memoryReading?: () => MemoryReading
    totalBytes?: number
    now?: () => number
  },
) {
  let notifySessions: (() => void) | null = null
  const idleRelease = new IdleRelease({
    platform: 'darwin',
    settings: options.idleSettings,
    log: () => {},
    changed: () => notifySessions?.(),
    read: async () => options.memoryReading?.() ?? { state: 'plenty', available: 60, pressure: 1 },
    totalBytes: () => options.totalBytes ?? 16 * 1024 * 1024 * 1024,
  })
  const agents = {
    has: (id: AgentId) => agentsMap.has(id),
    name: (id: AgentId) => id,
    isDisabled: () => false,
    assertEnabled: () => {},
    signedIn: () => {},
    authRequired: () => {},
    status: (id: AgentId) => ({
      state: 'ready',
      capabilities: agentsMap.get(id)!.runtime.init.capabilities,
      limits: [],
    }),
    runtime: (id: AgentId) => agentsMap.get(id)!.runtime,
    ensureReady: async (id: AgentId) => agentsMap.get(id)!.runtime,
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

  const file = sessionsFile(tmpDir, () => {})
  const diagnostics = new Diagnostics()
  const returned = returnedFile(tmpDir, () => {})

  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [{ path: repoDir, name: 'repo', addedAt: 1, lastOpenedAt: 1 }],
      find: (p: string) =>
        p === repoDir ? { path: repoDir, name: 'repo', addedAt: 1, lastOpenedAt: 1 } : undefined,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file,
    returned,
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(tmpDir, 'reports'),
    diagnostics,
    git: () => null,
    events: new Proxy({} as SessionEvents, { get: () => () => {} }),
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
    idleRelease,
    timings: {
      releaseHiddenMs: 60_000,
      releaseShownMs: 30 * 60_000,
      releaseUnusedMs: 60_000,
      agyRecycleSubagents: 2,
      releaseAgySubagentMs: 2 * 60_000,
    },
    ...(options.now ? { now: options.now } : {}),
  })
  notifySessions = () => sessions.idleRulesChanged()

  return {
    sessions,
    idleRelease,
    diagnostics,
    cleanup: async () => {
      idleRelease.stop()
      sessions.shutdown()
      await file.flush()
      await returned.flush()
    },
  }
}

function releaseAtOf(sessions: SessionManager, sessionId: string, at: number) {
  const internal = sessions as unknown as {
    live: Map<
      string,
      {
        idleSince: number | null
        hiddenSince: number | null
        agyCompletedSubagentIds: Set<string>
        releaseAfterIdle: string | null
      }
    >
    releaseAt(live: unknown, now: number): { due: number; why: string } | null
  }
  const live = internal.live.get(sessionId)!
  return { live, plan: internal.releaseAt(live, at) }
}

describe('idleSessions.release policy across Pi and all harnesses (#7429)', () => {
  let tmpDir: string
  let repoDir: string
  const cleanups: (() => Promise<void>)[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-idle-policy-'))
    repoDir = path.join(tmpDir, 'repo')
    await mkdir(repoDir, { recursive: true })
  })

  afterEach(async () => {
    vi.useRealTimers()
    for (const fn of cleanups.splice(0)) await fn()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('keeps Pi sessions alive indefinitely when idleSessions.release is "never", even after >60s and >30m out of view', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'))

    let settings: IdleSessionsSettings = {
      release: 'never',
      outOfView: 1,
      inView: 5,
      limit: 1,
    }
    const pi = makeFakeAgent('pi')
    const agentsMap = new Map<AgentId, HarnessState>([['pi', pi]])
    const { sessions, idleRelease, cleanup } = buildManager(tmpDir, repoDir, agentsMap, {
      idleSettings: () => settings,
    })
    cleanups.push(cleanup)
    idleRelease.start()
    await sessions.load()

    const created = await sessions.create({
      agentId: 'pi',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Stay alive with pi-intercom' }],
    })
    sessions.show([created.id], 'port-1')
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    // Switch away so the Pi session is hidden out of view.
    sessions.show([], 'port-1')
    expect(releaseAtOf(sessions, created.id, Date.now()).plan).toBeNull()

    // Past 60s (releaseHiddenMs) -> still alive.
    await vi.advanceTimersByTimeAsync(90_000)
    expect(pi.closedSessions).toEqual([])
    expect(sessions.summary(created.id).status).toBe('ready')
    expect(releaseAtOf(sessions, created.id, Date.now()).plan).toBeNull()

    // Past 30m (releaseShownMs) -> still alive.
    await vi.advanceTimersByTimeAsync(45 * MINUTE)
    expect(pi.closedSessions).toEqual([])
    expect(sessions.summary(created.id).status).toBe('ready')
    expect(releaseAtOf(sessions, created.id, Date.now()).plan).toBeNull()

    // Non-idle forced release (e.g., Pi permission modes changed) still releases even under "never".
    const { live } = releaseAtOf(sessions, created.id, Date.now())
    live.releaseAfterIdle = 'pi permission modes changed'
    expect(releaseAtOf(sessions, created.id, Date.now()).plan).toEqual({
      due: Date.now(),
      why: 'pi permission modes changed',
    })
    live.releaseAfterIdle = null

    // Switching from "never" to "custom" (1m out of view) re-arms and releases the already-hidden Pi session.
    settings = { release: 'custom', outOfView: 1, inView: 5, limit: null }
    idleRelease.notify()
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('closed'))
    expect(pi.closedSessions).toEqual(['acp-pi-1'])
  })

  it('disarms a pending Pi idle-release timer when switching from custom/auto to "never"', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'))

    let settings: IdleSessionsSettings = {
      release: 'custom',
      outOfView: 1,
      inView: 5,
      limit: null,
    }
    const pi = makeFakeAgent('pi')
    const agentsMap = new Map<AgentId, HarnessState>([['pi', pi]])
    const { sessions, idleRelease, cleanup } = buildManager(tmpDir, repoDir, agentsMap, {
      idleSettings: () => settings,
    })
    cleanups.push(cleanup)
    idleRelease.start()
    await sessions.load()

    const created = await sessions.create({
      agentId: 'pi',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'First message' }],
    })
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    // 30s into the 1m timer, switch setting to "never": timer must be cancelled.
    await vi.advanceTimersByTimeAsync(30_000)
    settings = { release: 'never', outOfView: 1, inView: 5, limit: null }
    idleRelease.notify()

    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(pi.closedSessions).toEqual([])
    expect(sessions.summary(created.id).status).toBe('ready')
  })

  it('honors idleSessions.release = "never" for all harnesses (including after prior critical memory)', async () => {
    let now = 1_000_000
    let settings: IdleSessionsSettings = {
      release: 'auto',
      outOfView: 5,
      inView: 30,
      limit: 1,
    }
    const harnesses: AgentId[] = [
      'pi',
      'claude-code',
      'antigravity',
      'codebuddy',
      'deepseek',
      'codex',
    ]
    const agentsMap = new Map<AgentId, HarnessState>(harnesses.map((id) => [id, makeFakeAgent(id)]))
    const { sessions, idleRelease, cleanup } = buildManager(tmpDir, repoDir, agentsMap, {
      idleSettings: () => settings,
      memoryReading: () => ({ state: 'critical', available: 4, pressure: 4 }),
      now: () => now,
    })
    cleanups.push(cleanup)

    // Seed memory reading as "critical" while in "auto", then switch to "never" before creating sessions.
    idleRelease.start()
    await idleRelease.readState()
    expect(idleRelease.memoryState()).toBe('critical')
    settings = { release: 'never', outOfView: 1, inView: 5, limit: 1 }
    idleRelease.notify()

    await sessions.load()
    const ids = new Map<AgentId, string>()
    for (const id of harnesses) {
      const created = await sessions.create({
        agentId: id,
        projectPath: repoDir,
        prompt: [{ type: 'text', text: `hello ${id}` }],
      })
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
      ids.set(id, created.id)
    }

    // Even if Antigravity hit its subagent recycle threshold, "never" disables idle release.
    const agyEntry = releaseAtOf(sessions, ids.get('antigravity')!, now)
    agyEntry.live.agyCompletedSubagentIds.add('sub-1')
    agyEntry.live.agyCompletedSubagentIds.add('sub-2')

    now += 2 * 60 * MINUTE
    for (const id of harnesses) {
      expect(releaseAtOf(sessions, ids.get(id)!, now).plan).toBeNull()
      expect(agentsMap.get(id)!.closedSessions).toEqual([])
      expect(sessions.summary(ids.get(id)!).status).toBe('ready')
    }
  })

  it('follows configured custom and auto idle-release durations for Pi sessions', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'))

    let settings: IdleSessionsSettings = {
      release: 'custom',
      outOfView: 15,
      inView: 60,
      limit: null,
    }
    let memory: MemoryReading = { state: 'plenty', available: 60, pressure: 1 }
    const pi = makeFakeAgent('pi')
    const agentsMap = new Map<AgentId, HarnessState>([['pi', pi]])
    const { sessions, idleRelease, cleanup } = buildManager(tmpDir, repoDir, agentsMap, {
      idleSettings: () => settings,
      memoryReading: () => memory,
    })
    cleanups.push(cleanup)
    idleRelease.start()
    await sessions.load()

    const created = await sessions.create({
      agentId: 'pi',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Custom policy test' }],
    })
    sessions.show([created.id], 'port-1')
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    // In view under custom (inView=60m).
    const nowInView = Date.now()
    const inView = releaseAtOf(sessions, created.id, nowInView)
    expect(inView.live.idleSince).not.toBeNull()
    expect(inView.plan).toEqual({
      due: inView.live.idleSince! + 60 * MINUTE,
      why: 'idle in view',
    })

    // Switch out of view under custom (outOfView=15m): must NOT release at 60s.
    sessions.show([], 'port-1')
    const hiddenAt = Date.now()
    expect(releaseAtOf(sessions, created.id, hiddenAt).plan).toEqual({
      due: hiddenAt + 15 * MINUTE,
      why: 'out of view',
    })

    // Advance 5m (> 60s releaseHiddenMs): Pi session stays alive under custom 15m rule.
    await vi.advanceTimersByTimeAsync(5 * MINUTE)
    expect(pi.closedSessions).toEqual([])
    expect(sessions.summary(created.id).status).toBe('ready')

    // Switch to auto with plenty memory -> 15m outOfView; still alive at 5m.
    memory = { state: 'plenty', available: 60, pressure: 1 }
    settings = { release: 'auto', outOfView: 15, inView: 60, limit: null }
    idleRelease.notify()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pi.closedSessions).toEqual([])
    expect(releaseAtOf(sessions, created.id, Date.now()).plan).toEqual({
      due: hiddenAt + 15 * MINUTE,
      why: 'out of view',
    })

    // Under auto + critical memory -> immediate release.
    memory = { state: 'critical', available: 4, pressure: 4 }
    await vi.advanceTimersByTimeAsync(MINUTE)
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('closed'))
    expect(pi.closedSessions).toEqual(['acp-pi-1'])
  })

  it('includes Pi in per-session idle process limits while excluding shared-process harnesses', async () => {
    let now = 1_000_000
    let settings: IdleSessionsSettings = {
      release: 'custom',
      outOfView: 60,
      inView: 60,
      limit: 1,
    }
    const pi = makeFakeAgent('pi')
    const codex = makeFakeAgent('codex')
    const agentsMap = new Map<AgentId, HarnessState>([
      ['pi', pi],
      ['codex', codex],
    ])
    const { sessions, idleRelease, cleanup } = buildManager(tmpDir, repoDir, agentsMap, {
      idleSettings: () => settings,
      now: () => now,
    })
    cleanups.push(cleanup)
    idleRelease.start()
    await sessions.load()

    // First Pi session + one Codex shared-process session: Codex must not consume the per-session limit.
    const pi1 = await sessions.create({
      agentId: 'pi',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Pi 1' }],
    })
    await vi.waitFor(() => expect(sessions.summary(pi1.id).status).toBe('ready'))

    now += 1_000
    const codex1 = await sessions.create({
      agentId: 'codex',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Codex 1' }],
    })
    await vi.waitFor(() => expect(sessions.summary(codex1.id).status).toBe('ready'))
    await Promise.resolve()
    expect(pi.closedSessions).toEqual([])
    expect(codex.closedSessions).toEqual([])

    // Second Pi session pushes per-session idle count to 2 > limit(1): LRU Pi session (pi1) is evicted.
    now += 1_000
    const pi2 = await sessions.create({
      agentId: 'pi',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Pi 2' }],
    })
    await vi.waitFor(() => expect(sessions.summary(pi2.id).status).toBe('ready'))
    await vi.waitFor(() => expect(sessions.summary(pi1.id).status).toBe('closed'))
    expect(pi.closedSessions).toEqual(['acp-pi-1'])
    expect(sessions.summary(pi2.id).status).toBe('ready')
    expect(sessions.summary(codex1.id).status).toBe('ready')

    // Under "never", limit is ignored and multiple Pi sessions remain open.
    settings = { release: 'never', outOfView: 60, inView: 60, limit: 1 }
    idleRelease.notify()
    now += 1_000
    const pi3 = await sessions.create({
      agentId: 'pi',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Pi 3' }],
    })
    await vi.waitFor(() => expect(sessions.summary(pi3.id).status).toBe('ready'))
    await Promise.resolve()
    expect(sessions.summary(pi2.id).status).toBe('ready')
    expect(sessions.summary(pi3.id).status).toBe('ready')
    expect(pi.closedSessions).toEqual(['acp-pi-1'])
  })

  it('preserves Claude Code prompt-cache cap semantics alongside never/custom rules', async () => {
    const now = 2_000_000
    let settings: IdleSessionsSettings = {
      release: 'custom',
      outOfView: 30,
      inView: 60,
      limit: null,
    }
    const claude = makeFakeAgent('claude-code', {
      harnessVersion: '2.1.50',
      onPrompt: (_sid, target) => {
        target?.apply({
          patches: [
            {
              op: 'session.update',
              changes: {
                usage: {
                  used: 20_000,
                  size: 200_000,
                  cost: null,
                  tokens: null,
                  cache: { lastRequestAt: now, ttl: 5 * MINUTE },
                },
              },
            },
          ],
          effects: [],
        })
      },
    })
    const agentsMap = new Map<AgentId, HarnessState>([['claude-code', claude]])
    const { sessions, idleRelease, cleanup } = buildManager(tmpDir, repoDir, agentsMap, {
      idleSettings: () => settings,
      now: () => now,
    })
    cleanups.push(cleanup)
    idleRelease.start()
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Warm Claude cache' }],
    })
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    // Claude Code still caps custom 30m outOfView at its 5m prompt cache expiry.
    expect(releaseAtOf(sessions, created.id, now).plan).toEqual({
      due: now + 5 * MINUTE,
      why: 'cache expired',
    })

    // Switching to "never" returns null.
    settings = { release: 'never', outOfView: 30, inView: 60, limit: null }
    idleRelease.notify()
    expect(releaseAtOf(sessions, created.id, now).plan).toBeNull()
  })
})

describe('reports to a session that idle release or a close reaches first (#9176)', () => {
  let tmpDir: string
  let repoDir: string
  const cleanups: (() => Promise<void>)[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-idle-report-'))
    repoDir = path.join(tmpDir, 'repo')
    await mkdir(repoDir, { recursive: true })
  })

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn()
    await rm(tmpDir, { recursive: true, force: true })
  })

  interface SentPrompt {
    sid: string
    text: string
    end: () => void
  }

  /** Idle Pi sessions whose turns end only when a test ends them, with no idle limit yet. */
  async function setup() {
    const settings: IdleSessionsSettings = {
      release: 'custom',
      outOfView: 5,
      inView: 30,
      limit: null,
    }
    const pi = makeFakeAgent('pi')
    const prompts: SentPrompt[] = []
    pi.runtime.connection.prompt = (
      sid: string,
      blocks: readonly { type: string; text?: string }[],
    ) =>
      new Promise((resolve) => {
        prompts.push({
          sid,
          text: blocks.map((block) => block.text ?? '').join('\n'),
          end: () => resolve({ stopReason: 'end_turn', tokens: null }),
        })
      })
    const built = buildManager(tmpDir, repoDir, new Map<AgentId, HarnessState>([['pi', pi]]), {
      idleSettings: () => settings,
    })
    cleanups.push(built.cleanup)
    const { sessions, diagnostics } = built
    await sessions.load()

    const idle = async (text: string) => {
      const { id } = await sessions.create({
        agentId: 'pi',
        projectPath: repoDir,
        prompt: [{ type: 'text', text }],
      })
      await vi.waitFor(() => expect(prompts.some((prompt) => prompt.text === text)).toBe(true))
      const prompt = prompts.find((item) => item.text === text)!
      prompt.end()
      await vi.waitFor(() => expect(sessions.summary(id).status).toBe('ready'))
      return { id, sid: prompt.sid }
    }
    const caller = await idle('caller')
    const logged = (text: string) =>
      diagnostics.logEntries().filter((entry) => entry.message.includes(text))
    const owed = () => (sessions as unknown as { reportsOwed: Map<string, number> }).reportsOwed
    const askFor = async (worker: { id: string; sid: string }, text: string, report: boolean) => {
      await sessions.sendFromTool(
        worker.id,
        text,
        { sessionId: caller.id, title: 'Caller', ...(report ? {} : { report: false }) },
        false,
      )
      await vi.waitFor(() => expect(prompts.some((item) => item.text.includes(text))).toBe(true))
      return prompts.find((item) => item.text.includes(text))!
    }
    /** The reports the caller's thread holds, by the session each came from. */
    const reports = async () =>
      (await sessions.open(caller.id)).entries.flatMap((entry) =>
        entry.kind === 'user' && entry.from?.ended ? [entry.from.sessionId] : [],
      )
    const toCaller = () => prompts.filter((item) => item.sid === caller.sid).slice(1)
    return {
      settings,
      pi,
      prompts,
      sessions,
      idle,
      caller,
      logged,
      owed,
      askFor,
      reports,
      toCaller,
    }
  }

  const from = {
    sessionId: 'elsewhere',
    title: 'Worker',
    ended: { agent: 'Pi', stopReason: 'end_turn' as const, completedAt: 1 },
  }

  function gate() {
    let open!: () => void
    const passed = new Promise<void>((resolve) => {
      open = resolve
    })
    return { open, passed }
  }

  it('keeps the caller when the turn end that owes it a report also reaches the idle limit', async () => {
    const { settings, pi, sessions, idle, caller, owed, askFor, reports, toCaller } = await setup()
    const worker = await idle('worker')
    const turn = await askFor(worker, 'do the work', true)

    // The caller is the only idle session now; the worker's turn end makes it one too many.
    settings.limit = 1
    turn.end()
    await vi.waitFor(() => expect(toCaller()).toHaveLength(1))
    expect(pi.closedSessions).not.toContain(caller.sid)
    expect(await reports()).toEqual([worker.id])
    expect(owed().size).toBe(0)

    // Nothing is owed any more, so the limit reaches the caller again.
    toCaller()[0]!.end()
    await vi.waitFor(() => expect(sessions.summary(caller.id).status).toBe('ready'))
    const next = await askFor(worker, 'no report please', false)
    next.end()
    await vi.waitFor(() => expect(pi.closedSessions).toContain(caller.sid))
  })

  it('delivers the reports of several sessions that end together once each', async () => {
    const { settings, pi, idle, caller, owed, askFor, reports, toCaller } = await setup()
    const workers = [await idle('worker 1'), await idle('worker 2'), await idle('worker 3')]
    const turns: SentPrompt[] = []
    for (const [i, worker] of workers.entries()) turns.push(await askFor(worker, `job ${i}`, true))

    settings.limit = 1
    for (const turn of turns) turn.end()
    await vi.waitFor(async () =>
      expect((await reports()).sort()).toEqual(workers.map((worker) => worker.id).sort()),
    )
    expect(toCaller()).toHaveLength(1)
    expect(pi.closedSessions).not.toContain(caller.sid)
    expect(owed().size).toBe(0)
  })

  it('opens a closing session again after the close and delivers once', async () => {
    const { pi, sessions, caller, owed, reports, toCaller } = await setup()
    const closed = gate()
    pi.runtime.connection.closeSession = async (sid: string) => {
      pi.closedSessions.push(sid)
      await closed.passed
    }
    const closing = sessions.close(caller.id)
    await vi.waitFor(() => expect(pi.closedSessions).toEqual([caller.sid]))

    const delivered = sessions.deliverBotReport(caller.id, 'It is done.', from)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(toCaller()).toHaveLength(0)

    closed.open()
    await closing
    expect(await delivered).toBe(true)
    await vi.waitFor(() => expect(toCaller()).toHaveLength(1))
    expect(await reports()).toEqual(['elsewhere'])
    expect(owed().size).toBe(0)
  })

  it.each(['archive', 'delete'] as const)(
    'logs a report that meets an %s and does not bring the session back',
    async (action) => {
      const { pi, sessions, caller, logged, owed, toCaller } = await setup()
      // The agent's own archive or delete runs once the session is closed, before it is marked so.
      const upstream = gate()
      const reached = vi.fn(() => upstream.passed)
      Object.assign(pi.runtime.init.capabilities, { archiveSession: true, deleteSession: true })
      pi.runtime.connection.archiveSession = reached
      pi.runtime.connection.deleteSession = reached
      const ending = sessions[action](caller.id)
      await vi.waitFor(() => expect(reached).toHaveBeenCalled())

      const delivered = sessions.deliverBotReport(caller.id, 'It is done.', from)
      await new Promise((resolve) => setTimeout(resolve, 20))
      upstream.open()
      await ending
      expect(await delivered).toBe(false)
      expect(pi.runtime.connection.resumeSession).not.toHaveBeenCalled()
      expect(toCaller()).toHaveLength(0)
      expect(logged(`Dropped a report to session ${caller.id}`)).toHaveLength(1)
      expect(owed().size).toBe(0)
    },
  )

  it('keeps and logs a report to a session that does not open again', async () => {
    const { pi, sessions, caller, logged, owed, toCaller } = await setup()
    await sessions.close(caller.id)
    pi.runtime.connection.resumeSession = async () => {
      throw new Error('The agent is gone')
    }

    await sessions.deliverBotReport(caller.id, 'It is done.', from)
    expect(sessions.summary(caller.id).status).toBe('failed')
    expect(toCaller()).toHaveLength(0)
    expect(sessions.pendingInterSessionOf(caller.id)).toHaveLength(1)
    expect(logged(`A report to session ${caller.id} waits`)).toHaveLength(1)
    expect(owed().size).toBe(0)
  })
})

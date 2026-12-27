import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, BackgroundTaskView, ConfigOption } from '@shared/thread'
import type { StoredThread } from '../threads/model'
import type { AgentManager } from '../agents'
import {
  AgentRequestError,
  type AgentConnection,
  type PromptBlock,
  type PromptResult,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { sendsFile } from '../sends'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { ThreadStore } from '../threads/store'
import type { SessionEvents } from './deps'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createAccountSwitchHarness(options?: {
  agentId?: AgentId
  onPrompt?: (
    acpSessionId: string,
    blocks: readonly PromptBlock[],
    index: number,
  ) => Promise<PromptResult>
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-acct-sched-'))
  tempDirs.push(dir)
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })
  const agentId: AgentId = options?.agentId ?? 'antigravity'
  const storedThreads = new Map<string, StoredThread>()

  let seq = 0
  let promptIndex = 0
  const targets = new Map<string, SessionTarget>()
  const closedAcp: string[] = []
  const resumedAcp: string[] = []
  const promptedAcp: string[] = []

  const makeConfig = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
  ]

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async () => ({ sessionId: `acp-${++seq}`, config: makeConfig() }),
    resumeSession: async (acpSessionId) => {
      resumedAcp.push(acpSessionId)
      return { config: makeConfig() }
    },
    closeSession: async (acpSessionId) => {
      closedAcp.push(acpSessionId)
    },
    prompt: async (acpSessionId, blocks) => {
      promptedAcp.push(acpSessionId)
      const current = promptIndex++
      if (options?.onPrompt) return options.onPrompt(acpSessionId, blocks, current)
      return { stopReason: 'end_turn', tokens: null, models: [] } satisfies PromptResult
    },
    cancel: async () => {},
    register: (acpSessionId, target) => {
      targets.set(acpSessionId, target)
    },
    unregister: (acpSessionId) => {
      targets.delete(acpSessionId)
    },
    reopen: () => {},
  }

  const runtime = {
    agentId,
    init: {
      capabilities: {
        loadSession: false,
        resumeSession: true,
        closeSession: true,
        deleteSession: false,
        forkSession: false,
        listSessions: false,
        prompt: { image: false },
      },
    },
    connection: connection as AgentConnection,
  }

  const agents = {
    has: (id: AgentId) => id === agentId,
    name: () => (agentId === 'antigravity' ? 'Antigravity' : 'Claude Code'),
    isDisabled: () => false,
    assertEnabled: () => {},
    offersFullAccess: () => false,
    runtime: (id: AgentId) => (id === agentId ? runtime : null),
    ensureReady: async () => runtime,
    whileOpening: (_id: AgentId, start: Promise<unknown>) => start,
    runningConfig: () => null,
    restoreConfig: (_id: AgentId, config: ConfigOption[]) => config,
    hooks: undefined as { accountChanged?: (id: AgentId) => Promise<void> | void } | undefined,
    sessionsChanged: () => {},
    sessionActivityChanged: () => {},
    signedIn: () => {},
    authRequired: () => {},
    status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
    statuses: () => [],
  } as unknown as AgentManager

  const projects = {
    resolveDirectory: async (p: string) => p,
    resolve: () => repoDir,
    add: async () => {},
    touch: async () => {},
    find: () => null,
    contains: () => true,
    has: () => true,
    list: () => [],
    isArchived: () => false,
  } as unknown as Projects

  const scratch = {
    has: () => false,
    contains: () => false,
    create: async () => dir,
    remove: async () => {},
    pathOf: () => path.join(dir, 'scratch'),
  } as unknown as ScratchFolders

  const threads = {
    write: async (
      id: string,
      change: {
        head: StoredThread['head']
        session?: StoredThread['session']
        entries: StoredThread['entries']
        setAside?: StoredThread['setAside']
      },
    ) => {
      const prev = storedThreads.get(id)
      const session = change.session ?? prev?.session
      if (!session) return
      storedThreads.set(id, {
        head: structuredClone(change.head),
        session: structuredClone(session),
        entries: structuredClone(change.entries),
        setAside: structuredClone(change.setAside ?? prev?.setAside ?? []),
      })
    },
    load: async (id: string) => structuredClone(storedThreads.get(id) ?? null),
    page: async (id: string) => {
      const stored = storedThreads.get(id)
      if (!stored) return null
      return {
        head: structuredClone(stored.head),
        session: structuredClone(stored.session),
        entries: stored.entries.map((item) => structuredClone(item.entry)),
        from: 0,
        older: null,
        plan: null,
      }
    },
    putOrigin: async () => undefined,
  } as unknown as ThreadStore

  const events = new Proxy(
    {
      frontDevices: () => [],
      hostFront: () => false,
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target]
        return () => {}
      },
    },
  ) as unknown as SessionEvents

  const diagnostics = new Diagnostics()
  const sessions = new SessionManager({
    agents,
    projects,
    scratch,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    sends: sendsFile(dir, () => {}),
    portOpen: () => true,
    reportsDir: path.join(dir, 'reports'),
    git: () => null,
    threads,
    diagnostics,
    events,
    platform: 'darwin',
    settings: () =>
      ({
        startModes: {},
        sessionTitles: false,
        promptSuggestions: false,
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
    timings: {
      releaseHiddenMs: 50,
      releaseShownMs: 50,
      releaseUnusedMs: 50,
      checkpointMs: 5,
    },
  })
  managers.push(sessions)
  await sessions.load()

  const armScheduled = (acpSessionId: string) => {
    const target = targets.get(acpSessionId)!
    const now = Date.now()
    const task: BackgroundTaskView = {
      id: 'timer-1',
      kind: 'monitor',
      title: 'Scheduled timer',
      command: 'Timer: 5m',
      status: 'running',
      startedAt: now,
      endedAt: null,
      summary: null,
      stopCapability: 'ask_agent',
      outputReadable: false,
      schedule: { mode: 'timer', durationSeconds: 300, fireAt: now + 300_000, recurring: false },
    }
    target.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [task] },
        { kind: 'scheduled', jobs: 1, recurring: 0 },
      ],
    })
  }

  return {
    sessions,
    repoDir,
    targets,
    closedAcp,
    resumedAcp,
    promptedAcp,
    armScheduled,
    triggerAccountChanged: () =>
      (
        agents as unknown as {
          hooks?: { accountChanged?: (id: AgentId) => Promise<void> | void }
        }
      ).hooks?.accountChanged?.(agentId),
  }
}

describe('Antigravity account switch with idle scheduled timers (#11492)', () => {
  it('releases an idle Antigravity session held only by scheduled timers on account switch and reconnects on next prompt/retry', async () => {
    const h = await createAccountSwitchHarness({
      agentId: 'antigravity',
      onPrompt: async (_acp, _blocks, idx) => {
        if (idx === 1) {
          throw new AgentRequestError(
            'agent_error',
            '5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset.',
          )
        }
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Initial prompt' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    const opened = await h.sessions.open(created.id)
    const acpId = opened.session.acpSessionId!
    h.armScheduled(acpId)
    expect(h.sessions.summary(created.id).stillRunning?.scheduled).toBe(1)

    // Hit usage limit on turn 2 while scheduled timer remains active.
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Hit limit' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    // Normal idle hold still keeps the session alive while no account switch happened.
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(h.closedAcp).toHaveLength(0)

    // Account switch releases the session despite `holdReason === 'scheduled'`.
    await h.triggerAccountChanged()
    expect(h.closedAcp).toEqual([acpId])

    // Retrying reconnects on a fresh ACP handle and succeeds.
    await h.sessions.retry(created.id)
    await vi.waitFor(() => expect(h.promptedAcp).toHaveLength(3))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(h.resumedAcp).toEqual([acpId])
  })

  it('detaches and reopens before the next prompt when account switch arrived while a turn was active alongside a scheduled timer', async () => {
    const turn2Gate = deferred<PromptResult>()
    const h = await createAccountSwitchHarness({
      agentId: 'antigravity',
      onPrompt: async (_acp, _blocks, idx) => {
        if (idx === 1) return turn2Gate.promise
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Turn 1' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    const opened = await h.sessions.open(created.id)
    const acpId = opened.session.acpSessionId!
    h.armScheduled(acpId)

    // Start turn 2 and trigger account switch while turn 2 is running.
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Turn 2' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('running'))

    await h.triggerAccountChanged()
    // Deferred while turn 2 is running.
    expect(h.closedAcp).toHaveLength(0)

    // Queue turn 3 before turn 2 finishes so turn 3 runs immediately in `runTurn` with
    // `releaseAfterIdle === 'account changed'` while `live.scheduled > 0`.
    await h.sessions.queue(created.id, [{ type: 'text', text: 'Turn 3 on new account' }])
    turn2Gate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })

    await vi.waitFor(() => expect(h.promptedAcp).toHaveLength(3))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(h.closedAcp).toEqual([acpId])
    expect(h.resumedAcp).toEqual([acpId])
  })

  it('releases a deferred Antigravity account switch once a running turn finishes even when a scheduled timer stays active', async () => {
    const turn2Gate = deferred<PromptResult>()
    const h = await createAccountSwitchHarness({
      agentId: 'antigravity',
      onPrompt: async (_acp, _blocks, idx) => {
        if (idx === 1) return turn2Gate.promise
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Turn 1' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    const opened = await h.sessions.open(created.id)
    const acpId = opened.session.acpSessionId!
    h.armScheduled(acpId)

    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Turn 2' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('running'))

    await h.triggerAccountChanged()
    expect(h.closedAcp).toHaveLength(0)

    turn2Gate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })

    await vi.waitFor(() => expect(h.closedAcp).toEqual([acpId]))
  })

  it('keeps non-Antigravity sessions held by scheduled timers intact on accountChanged', async () => {
    const h = await createAccountSwitchHarness({ agentId: 'claude-code' })

    const created = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Initial prompt' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    const opened = await h.sessions.open(created.id)
    h.armScheduled(opened.session.acpSessionId!)

    await h.triggerAccountChanged()
    expect(h.closedAcp).toHaveLength(0)
  })
})

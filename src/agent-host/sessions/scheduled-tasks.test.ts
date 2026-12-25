import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, BackgroundTaskView, ConfigOption } from '@shared/thread'
import type { StoredThread } from '../threads/model'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { sendsFile } from '../sends'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { ThreadStore } from '../threads/store'
import type { SessionEvents } from './deps'

function blocksText(blocks: readonly PromptBlock[]): string {
  return blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim()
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

async function createScheduledHarness(options?: {
  dir?: string
  repoDir?: string
  storedThreads?: Map<string, StoredThread>
  agentId?: AgentId
  now?: () => number
}) {
  const dir = options?.dir ?? (await mkdtemp(path.join(os.tmpdir(), 'kettu-sched-tasks-')))
  if (!options?.dir) tempDirs.push(dir)
  const repoDir = options?.repoDir ?? path.join(dir, 'repo')
  if (!options?.repoDir) await mkdir(repoDir, { recursive: true })
  const storedThreads = options?.storedThreads ?? new Map<string, StoredThread>()
  const agentId: AgentId = options?.agentId ?? 'claude-code'
  const clock = options?.now ?? (() => Date.UTC(2026, 11, 25, 10, 0, 0))

  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const sentPrompts: string[] = []
  const nativeStops: { sessionId: string; taskId: string }[] = []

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
    resumeSession: async () => ({ config: makeConfig() }),
    closeSession: async () => {},
    prompt: async (_sid, blocks) => {
      sentPrompts.push(blocksText(blocks))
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
    stopTask: async (sessionId, taskId) => {
      nativeStops.push({ sessionId, taskId })
    },
    cancelTaskPrompt: (_sessionId, taskId) => `Cancel scheduled job ${taskId} using CronDelete.`,
    taskOutput: async () => ({ output: '', truncated: false }),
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
    whileOpening: (_agentId: AgentId, start: Promise<unknown>) => start,
    runningConfig: () => null,
    restoreConfig: (_id: AgentId, config: ConfigOption[]) => config,
    hooks: undefined as { agentExited?: (id: AgentId) => void } | undefined,
    sessionsChanged: () => {},
    sessionActivityChanged: () => {},
    signedIn: () => {},
    authRequired: () => {},
    status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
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
        older: null,
        plan: null,
      }
    },
    putOrigin: async () => undefined,
  } as unknown as ThreadStore

  const touched: string[] = []
  const events = new Proxy(
    {
      summary: (summary: { id: string }) => {
        touched.push(summary.id)
      },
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
    now: clock,
    settings: () =>
      ({
        startModes: {},
        confirmAgentDelete: false,
        promptSuggestions: false,
        autoTitle: false,
        autoContinueAfterLimit: false,
        agentLimits: {},
        agentAccess: {},
        customModels: {},
      }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  return {
    dir,
    repoDir,
    storedThreads,
    sessions,
    targets,
    sentPrompts,
    nativeStops,
    touched,
    emitAgentExit: () => {
      targets.clear()
      ;(
        agents as unknown as { hooks?: { agentExited?: (id: AgentId) => void } }
      ).hooks?.agentExited?.(agentId)
    },
  }
}

describe('SessionManager scheduled tasks lifecycle and stop controls (#11660, #11666)', () => {
  it('propagates nextScheduledAt and clears scheduled state immediately on empty sync, session stop, process exit, and Kettu restart', async () => {
    const now = Date.UTC(2026, 11, 25, 10, 0, 0)
    const fireAt = now + 2 * 60 * 60_000
    const h = await createScheduledHarness({ now: () => now })

    const created = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Schedule a reminder' }],
    })
    const opened = await h.sessions.open(created.id)
    const target = h.targets.get(opened.session.acpSessionId!)!

    const task: BackgroundTaskView = {
      id: 'cron-once-1',
      kind: 'monitor',
      title: 'Evening deploy reminder',
      command: 'Once: 0 12 * * *',
      status: 'running',
      startedAt: now,
      endedAt: null,
      summary: null,
      stopCapability: 'ask_agent',
      outputReadable: false,
      schedule: { mode: 'cron', cron: '0 12 * * *', fireAt, recurring: false },
    }

    target.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [task] },
        { kind: 'scheduled', jobs: 1, recurring: 0 },
      ],
    })
    expect(h.sessions.summary(created.id).stillRunning).toEqual({
      commands: 0,
      subagents: 0,
      scheduled: 1,
      nextScheduledAt: fireAt,
      reportsBack: false,
    })

    // Clearing scheduled count via `scheduled: 0` immediately updates summary even without a turn end.
    h.touched.length = 0
    target.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [{ ...task, status: 'completed', endedAt: now + 1_000 }] },
        { kind: 'scheduled', jobs: 0, recurring: 0 },
      ],
    })
    expect(h.sessions.summary(created.id).stillRunning).toBeNull()
    expect(h.touched).toContain(created.id)

    // Re-arm and verify stopFromTool (session stop) clears stillRunning immediately.
    target.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [task] },
        { kind: 'scheduled', jobs: 1, recurring: 0 },
      ],
    })
    expect(h.sessions.summary(created.id).stillRunning?.scheduled).toBe(1)
    await h.sessions.stopFromTool(created.id, true)
    expect(h.sessions.summary(created.id).stillRunning).toBeNull()

    // Re-attach, re-arm, and verify agent process exit clears stillRunning immediately.
    const promptsBeforeExit = h.sentPrompts.length
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Re-attach before exit' }])
    await vi.waitFor(() => {
      expect(h.sentPrompts.length).toBeGreaterThan(promptsBeforeExit)
      expect(h.sessions.summary(created.id).status).toBe('ready')
    })
    const reopened = await h.sessions.open(created.id)
    const target2 = h.targets.get(reopened.session.acpSessionId!)!
    target2.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [task] },
        { kind: 'scheduled', jobs: 1, recurring: 0 },
      ],
    })
    expect(h.sessions.summary(created.id).stillRunning?.scheduled).toBe(1)
    h.emitAgentExit()
    expect(h.sessions.summary(created.id).stillRunning).toBeNull()

    // Re-arm, persist to disk, and simulate a Kettu restart with a brand-new SessionManager.
    const promptsBeforeRestart = h.sentPrompts.length
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Re-arm before restart' }])
    await vi.waitFor(() => {
      expect(h.sentPrompts.length).toBeGreaterThan(promptsBeforeRestart)
      expect(h.sessions.summary(created.id).status).toBe('ready')
    })
    const beforeRestart = await h.sessions.open(created.id)
    const target3 = h.targets.get(beforeRestart.session.acpSessionId!)!
    target3.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [task] },
        { kind: 'scheduled', jobs: 1, recurring: 0 },
      ],
    })
    expect(h.sessions.summary(created.id).stillRunning?.scheduled).toBe(1)
    await h.sessions.flush()

    const restarted = await createScheduledHarness({
      dir: h.dir,
      repoDir: h.repoDir,
      storedThreads: h.storedThreads,
      now: () => now + 60_000,
    })
    expect(restarted.sessions.summary(created.id).stillRunning).toBeNull()
    const snapAfterRestart = await restarted.sessions.snapshot(created.id)
    expect(snapAfterRestart.session.background ?? []).toEqual([])
  })

  it('allows native stopTask when idle or quota-exhausted, allows ask_agent when idle, and rejects ask_agent when quota-exhausted without sending a prompt', async () => {
    const now = Date.UTC(2026, 11, 25, 10, 0, 0)
    const h = await createScheduledHarness({ now: () => now })

    const created = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Arm tasks' }],
    })
    const opened = await h.sessions.open(created.id)
    const target = h.targets.get(opened.session.acpSessionId!)!

    const askPersistedTask: BackgroundTaskView = {
      id: 'cron-ask-1',
      kind: 'monitor',
      title: 'Hourly ping',
      command: 'Cron: 0 * * * *',
      status: 'running',
      startedAt: now,
      endedAt: null,
      summary: null,
      stopCapability: 'ask_agent',
      outputReadable: false,
      schedule: {
        mode: 'cron',
        cron: '0 * * * *',
        fireAt: now + 3_600_000,
        recurring: true,
        survivesRestart: true,
      },
    }
    const askEphemeralTask: BackgroundTaskView = {
      id: 'timer-ask-2',
      kind: 'monitor',
      title: 'Ephemeral timer',
      command: 'Timer: 30m',
      status: 'running',
      startedAt: now,
      endedAt: null,
      summary: null,
      stopCapability: 'ask_agent',
      outputReadable: false,
      schedule: { mode: 'timer', durationSeconds: 1800, fireAt: now + 1_800_000, recurring: false },
    }
    const nativeTask: BackgroundTaskView = {
      id: 'cron-native-1',
      kind: 'monitor',
      title: 'Native scheduled task',
      command: 'Cron: 30 * * * *',
      status: 'running',
      startedAt: now,
      endedAt: null,
      summary: null,
      stopCapability: 'native',
      outputReadable: false,
      schedule: { mode: 'cron', cron: '30 * * * *', fireAt: now + 1_800_000, recurring: true },
    }
    const unsupportedTask: BackgroundTaskView = {
      id: 'cron-none-1',
      kind: 'monitor',
      title: 'Unsupported scheduled task',
      command: 'Cron: 45 * * * *',
      status: 'running',
      startedAt: now,
      endedAt: null,
      summary: null,
      stopCapability: 'none',
      outputReadable: false,
      schedule: { mode: 'cron', cron: '45 * * * *', fireAt: now + 2_700_000, recurring: true },
    }

    target.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [askPersistedTask, askEphemeralTask, nativeTask, unsupportedTask] },
        { kind: 'scheduled', jobs: 4, recurring: 3 },
      ],
    })

    // Session is idle (`ready`): ask_agent dispatches the CronDelete prompt and native calls stopTask.
    h.sentPrompts.length = 0
    await h.sessions.stopTask(created.id, 'cron-ask-1')
    await vi.waitFor(() =>
      expect(h.sentPrompts).toEqual(['Cancel scheduled job cron-ask-1 using CronDelete.']),
    )

    await h.sessions.stopTask(created.id, 'cron-native-1')
    expect(h.nativeStops).toEqual([
      { sessionId: opened.session.acpSessionId!, taskId: 'cron-native-1' },
    ])

    await expect(h.sessions.stopTask(created.id, 'cron-none-1')).rejects.toThrow(/cannot stop/i)

    // Simulate quota exhaustion (`usage_limit` with future reset time).
    const live = (
      h.sessions as unknown as { live: Map<string, { record: { lastTurn?: unknown } }> }
    ).live.get(created.id)!
    live.record.lastTurn = {
      endedAt: now,
      reason: 'limit',
      failureReason: 'usage_limit',
      limit: { label: '5h', resetsAt: now + 3_600_000 },
    }

    // Native cancellation still works while quota is exhausted.
    h.nativeStops.length = 0
    await h.sessions.stopTask(created.id, 'cron-native-1')
    expect(h.nativeStops).toEqual([
      { sessionId: opened.session.acpSessionId!, taskId: 'cron-native-1' },
    ])

    // ask_agent on a task that survives restart (Claude) refuses without claiming restart clears it.
    h.sentPrompts.length = 0
    await expect(h.sessions.stopTask(created.id, 'cron-ask-1')).rejects.toThrow(/usage resets/i)
    await expect(h.sessions.stopTask(created.id, 'cron-ask-1')).rejects.not.toThrow(/restart/i)

    // ask_agent on an ephemeral in-process timer (Antigravity) still mentions restarting the session.
    await expect(h.sessions.stopTask(created.id, 'timer-ask-2')).rejects.toThrow(/restart/i)
    expect(h.sentPrompts).toEqual([])
  })
})

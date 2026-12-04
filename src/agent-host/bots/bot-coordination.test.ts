// Core integration tests for Bot coordination inside SessionManager (#3336, #3337):
// - Real user messages in SessionManager.queue trigger onUserPrompt while { kettu: true }
//   callbacks do not, and keep kettu: true metadata on queued/sent entries.
// - addBotNotice appends a visible notice entry without starting a closed agent.
// - holdReason keeps a Bot main session alive across releaseHiddenMs while dispatched work is
//   in flight, releases once work finishes, and passes afterCleanIdleRelease on next resume.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '@shared/bots'
import type { StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { SessionOptions, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { StoredThread, ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'

function makeMemoryThreadStore() {
  const bySession = new Map<
    string,
    {
      head: StoredThread['head']
      session: StoredThread['session']
      entries: Map<string, { pos: number; entry: ThreadEntry }>
    }
  >()

  const store: Partial<ThreadStore> = {
    load: vi.fn(async (sessionId: string): Promise<StoredThread | null> => {
      const bucket = bySession.get(sessionId)
      if (!bucket) return null
      const entries = [...bucket.entries.values()]
        .sort((a, b) => a.pos - b.pos)
        .map((item) => ({ pos: item.pos, entry: structuredClone(item.entry) }))
      return {
        head: bucket.head,
        entries,
        session: bucket.session,
        setAside: [],
      }
    }),
    write: vi.fn(async (sessionId: string, change: ThreadWrite) => {
      const existing = bySession.get(sessionId)
      const bucket =
        !existing || change.replace
          ? {
              head: change.head,
              session: change.session ?? {
                title: null,
                config: [],
                commands: [],
                usage: null,
                subagent: null,
                context: null,
                sideChat: null,
                speed: null,
                lastRequest: null,
              },
              entries: new Map<string, { pos: number; entry: ThreadEntry }>(),
            }
          : existing
      if (!existing || change.replace) {
        bySession.set(sessionId, bucket)
      } else {
        bucket.head = change.head
        if (change.session) bucket.session = change.session
      }
      for (const item of change.entries) {
        bucket.entries.set(item.entry.id, {
          pos: item.pos,
          entry: structuredClone(item.entry),
        })
      }
    }),
    page: vi.fn(async () => null),
    origins: vi.fn(async () => []),
    remove: vi.fn(async (ids: string[]) => {
      for (const id of ids) bySession.delete(id)
    }),
  }

  return { store: store as ThreadStore, bySession }
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-coord-112233',
    name: 'Coordinator',
    handle: 'coord',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'antigravity',
    model: null,
    effort: null,
    grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
    limits: {
      maxConcurrent: 3,
      maxDaily: 50,
      timeLimitMinutes: 60,
      maxUnattendedRounds: 10,
    },
    paused: false,
    mainSessionId: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

describe('Bot coordination in SessionManager (#3336, #3337)', () => {
  let tmpDir: string
  let workspaceDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-coord-'))
    workspaceDir = path.join(tmpDir, 'bots', 'bot-coord-112233', 'workspace')
    await mkdir(workspaceDir, { recursive: true })
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      m.shutdown()
      await m.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness(options?: {
    botMainHasActiveWork?: (sessionId: string) => boolean
    onUserPrompt?: (sessionId: string) => void
    releaseHiddenMs?: number
    deferPrompt?: boolean
    threads?: ThreadStore | null
  }) {
    const closeCalls: string[] = []
    const resumeCalls: Array<{ sessionId: string; options?: SessionOptions }> = []
    const promptResolvers: Array<() => void> = []
    let target: SessionTarget | null = null
    const diagnostics = new Diagnostics()

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, t: SessionTarget) => {
        target = t
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({
        sessionId: 'acp-bot-main',
        config: [],
      }),
      loadSession: async () => ({ config: [] }),
      resumeSession: vi.fn(async (sessionId: string, _cwd: string, opts?: SessionOptions) => {
        resumeCalls.push({ sessionId, options: opts })
        return { config: [] }
      }),
      closeSession: vi.fn(async (sessionId: string) => {
        closeCalls.push(sessionId)
      }),
      prompt: vi.fn(async () => {
        if (options?.deferPrompt) {
          await new Promise<void>((resolve) => promptResolvers.push(resolve))
        }
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      }),
      cancel: async () => {},
    }
    const runtime = {
      agentId: 'antigravity' as const,
      init: {
        capabilities: {
          loadSession: true,
          resumeSession: true,
          closeSession: true,
          steering: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Antigravity',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmpDir, () => {}),
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => false,
      threads: options?.threads ?? null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics,
      git: () => null,
      events: new Proxy({} as SessionEvents, {
        get: () => () => {},
      }),
      settings: () => ({ startModes: {} }) as never,
      timings: {
        releaseHiddenMs: options?.releaseHiddenMs ?? 60_000,
        releaseShownMs: 60_000,
        releaseUnusedMs: 60_000,
      },
      ...(options?.botMainHasActiveWork
        ? { botMainHasActiveWork: options.botMainHasActiveWork }
        : {}),
      ...(options?.onUserPrompt ? { onUserPrompt: options.onUserPrompt } : {}),
    })
    managers.push(sessions)
    return {
      sessions,
      closeCalls,
      resumeCalls,
      promptResolvers,
      diagnostics,
      getTarget: () => target,
    }
  }

  it('distinguishes real user messages from { kettu: true } callbacks in queue and appends bot notices', async () => {
    const userPrompts: string[] = []
    const { sessions } = createHarness({
      onUserPrompt: (sid) => userPrompts.push(sid),
    })
    await sessions.load()
    const bot = makeBot()
    const { sessionId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: false,
      title: bot.name,
    })

    // System report sent with { kettu: true } must NOT trigger onUserPrompt and must tag entry.kettu.
    await sessions.queue(
      sessionId,
      [{ type: 'text', text: '[Bot work report — 1 item finished]' }],
      undefined,
      undefined,
      undefined,
      { kettu: true },
    )
    expect(userPrompts).toEqual([])

    await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('ready'))

    // Real user message triggers onUserPrompt and creates a normal user entry without kettu flag.
    await sessions.queue(sessionId, [{ type: 'text', text: 'Continue with step 2' }])
    expect(userPrompts).toEqual([sessionId])

    await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('ready'))

    // Visible pause notice can be appended cleanly.
    await sessions.addBotNotice(sessionId, {
      severity: 'info',
      title: 'Automatic work reports are paused',
      description: '10 consecutive work reports woke this Bot since your last message.',
      cause: 'reports_paused',
    })

    const snap = await sessions.snapshot(sessionId)
    const users = snap.entries.filter(
      (e): e is Extract<ThreadEntry, { kind: 'user' }> => e.kind === 'user',
    )
    expect(users).toHaveLength(2)
    expect(users[0]!.kettu).toBe(true)
    expect(users[1]!.kettu).toBeUndefined()

    const notices = snap.entries.filter(
      (e): e is Extract<ThreadEntry, { kind: 'notice' }> => e.kind === 'notice',
    )
    expect(notices).toEqual([
      expect.objectContaining({
        kind: 'notice',
        severity: 'info',
        cause: 'reports_paused',
        title: 'Automatic work reports are paused',
      }),
    ])
  })

  it('preserves { kettu: true } when queued behind a running turn without triggering onUserPrompt', async () => {
    const userPrompts: string[] = []
    const { sessions, promptResolvers } = createHarness({
      onUserPrompt: (sid) => userPrompts.push(sid),
      deferPrompt: true,
    })
    await sessions.load()
    const bot = makeBot()
    const { sessionId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: false,
      title: bot.name,
    })

    await sessions.queue(sessionId, [{ type: 'text', text: 'User turn 1' }])
    expect(userPrompts).toEqual([sessionId])
    await vi.waitFor(() => expect(promptResolvers).toHaveLength(1))

    // Queue a kettu callback with structured report metadata behind the running turn.
    const reportFrom = {
      sessionId: 'work-1',
      title: 'Audit auth flow',
      ended: {
        agent: 'Claude Code',
        stopReason: 'end_turn' as const,
        completedAt: 1_764_200_000_000,
      },
    }
    const queued = await sessions.queue(
      sessionId,
      [{ type: 'text', text: '[Bot work report — queued]' }],
      undefined,
      undefined,
      undefined,
      { kettu: true, from: reportFrom },
    )
    expect(queued.itemId).not.toBeNull()
    expect(userPrompts).toEqual([sessionId])
    const queuedSnap = await sessions.snapshot(sessionId)
    expect(queuedSnap.session.queue).toEqual([
      expect.objectContaining({
        id: queued.itemId,
        kettu: true,
        from: reportFrom,
      }),
    ])

    // Finish turn 1; turn 2 drains with kettu: true and from.ended and still does not trigger onUserPrompt.
    promptResolvers.shift()!()
    await vi.waitFor(() => expect(promptResolvers).toHaveLength(1))
    promptResolvers.shift()!()
    await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('ready'))

    expect(userPrompts).toEqual([sessionId])
    const snap = await sessions.snapshot(sessionId)
    const users = snap.entries.filter(
      (e): e is Extract<ThreadEntry, { kind: 'user' }> => e.kind === 'user',
    )
    expect(users).toHaveLength(2)
    expect(users[0]!.kettu).toBeUndefined()
    expect(users[0]!.from).toBeUndefined()
    expect(users[1]!.kettu).toBe(true)
    expect(users[1]!.from).toEqual(reportFrom)
  })

  it('holds hidden Bot main session while dispatched work is active, then releases cleanly and marks afterCleanIdleRelease on resume', async () => {
    let activeWork = true
    const memoryThreads = makeMemoryThreadStore()
    const { sessions, closeCalls, resumeCalls, diagnostics } = createHarness({
      botMainHasActiveWork: () => activeWork,
      releaseHiddenMs: 50,
      threads: memoryThreads.store,
    })
    await sessions.load()
    const bot = makeBot()
    const { sessionId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: false,
      title: bot.name,
    })

    await sessions.queue(sessionId, [{ type: 'text', text: 'Dispatch remote build' }])
    await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('ready'))

    // Session is hidden (inFront === false), but active Bot work keeps it alive well past releaseHiddenMs.
    await new Promise((r) => setTimeout(r, 140))
    expect(closeCalls).toEqual([])
    expect(
      diagnostics
        .agentEvents('antigravity')
        .some((entry) => entry.event === 'session held' && entry.detail?.includes('bot work')),
    ).toBe(true)

    // Once Bot work settles and refreshSessionRelease runs, normal idle release evicts the process.
    activeWork = false
    sessions.refreshSessionRelease(sessionId)
    await vi.waitFor(() => expect(closeCalls).toEqual(['acp-bot-main']), { timeout: 1000 })

    // Next message resumes with afterCleanIdleRelease: true so ACP can suppress spurious restart notices.
    await sessions.queue(sessionId, [{ type: 'text', text: 'Follow up after idle' }])
    await vi.waitFor(() => expect(resumeCalls).toHaveLength(1))
    expect(resumeCalls[0]!.options?.afterCleanIdleRelease).toBe(true)

    // Contrast: a fresh SessionManager loading the persisted session (e.g. after a host restart)
    // does NOT pass afterCleanIdleRelease on resume.
    await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('ready'))
    sessions.shutdown()
    await sessions.flush()
    const restarted = createHarness({ releaseHiddenMs: 60_000, threads: memoryThreads.store })
    await restarted.sessions.load()
    await restarted.sessions.queue(sessionId, [{ type: 'text', text: 'After restart' }])
    await vi.waitFor(() => expect(restarted.resumeCalls).toHaveLength(1))
    expect(restarted.resumeCalls[0]!.options?.afterCleanIdleRelease).toBeUndefined()
  })
})

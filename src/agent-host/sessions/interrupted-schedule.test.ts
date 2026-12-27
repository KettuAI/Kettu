import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import type { MapperEffect } from '../session-updates'
import { SessionManager } from '../sessions'
import type { SessionEvents, SessionManagerDeps } from './deps'
import { returnedFile, sessionsFile } from '../storage'
import { runningSessionsFile, type RunningSessionsFile } from './running-file'

type Result = { stopReason: StopReason; tokens: null }

const LOOP: MapperEffect = { kind: 'scheduled', jobs: 1, recurring: 1 }
const WAKEUP: MapperEffect = { kind: 'scheduled', jobs: 1, recurring: 0 }
const NO_JOBS: MapperEffect = { kind: 'scheduled', jobs: 0, recurring: 0 }

describe('sessions interrupted between two scheduled runs (#9077)', () => {
  let dir: string
  let repo: string
  const running: { sessions: SessionManager; flush: () => Promise<void> }[] = []

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-interrupted-schedule-'))
    repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })
  })

  afterEach(async () => {
    for (const host of running.splice(0)) {
      host.sessions.shutdown()
      await host.flush()
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  /** A launch of the host on the same data folder, with an agent that answers only when told to. */
  async function launch() {
    const targets = new Map<string, SessionTarget>()
    const turns = new Map<string, (result: Result) => void>()
    const prompts: string[] = []
    let created = 0
    const capabilities = { resumeSession: true, loadSession: false, closeSession: false }
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (id: string, target: SessionTarget) => void targets.set(id, target),
      unregister: (id: string) => void targets.delete(id),
      reopen: () => {},
      newSession: async () => ({ sessionId: `acp-${Date.now()}-${++created}`, config: [] }),
      resumeSession: async () => ({ config: [] }),
      prompt: (id: string, blocks: { type: string; text?: string }[]) => {
        prompts.push(blocks.map((block) => block.text ?? '').join('\n'))
        return new Promise<Result>((resolve) => turns.set(id, resolve))
      },
      cancel: async (id: string) => turns.get(id)?.({ stopReason: 'cancelled', tokens: null }),
      close: () => {},
    }
    const runtime = { agentId: 'claude-code', init: { capabilities, agentInfo: null }, connection }
    const agents = {
      has: () => true,
      name: (id: AgentId) => id,
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ state: 'ready', signIn: 'signed-in', capabilities, limits: [] }),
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
    const entry: ThreadEntry = {
      kind: 'user',
      id: 'u:1',
      content: [{ type: 'text', text: '/loop 5m check CI' }],
    }
    const session = {} as never
    const head = (id: string) => ({ agentId: 'claude-code' as const, acpSessionId: `acp-${id}` })
    const threads = {
      page: async (id: string) => ({
        head: head(id),
        session,
        entries: [entry],
        from: 0,
        older: null,
        plan: null,
      }),
      load: async (id: string) => ({
        head: head(id),
        session,
        entries: [{ pos: 0, entry }],
        setAside: [],
      }),
      write: async () => undefined,
      putOrigin: async () => undefined,
    } as unknown as SessionManagerDeps['threads']
    const project = { path: repo, name: 'repo', addedAt: 1, lastOpenedAt: 1 }
    const file = sessionsFile(dir, () => {})
    const returned = returnedFile(dir, () => {})
    const runningSessions = runningSessionsFile(dir, () => {})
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
      runningSessions,
      portOpen: () => true,
      threads,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () =>
        ({
          startModes: {},
          startedSessions: { working: null, reports: null, unarchived: null },
        }) as never,
    })
    await sessions.load()
    const flush = async () => {
      await file.flush()
      await returned.flush()
      await runningSessions.flush()
    }
    const host = { sessions, flush }
    running.push(host)
    const acpId = (id: string) => sessions.summary(id).acpSessionId!
    return {
      sessions,
      prompts,
      flush,
      apply: (id: string, ...effects: MapperEffect[]) =>
        targets.get(acpId(id))!.apply({ patches: [], effects }),
      start: async () => {
        const { id } = await sessions.create({
          agentId: 'claude-code',
          projectPath: repo,
          prompt: [{ type: 'text', text: '/loop 5m check CI' }],
        })
        await vi.waitFor(() => expect(turns.has(acpId(id))).toBe(true))
        return id
      },
      finish: async (id: string) => {
        turns.get(acpId(id))!({ stopReason: 'end_turn', tokens: null })
        await vi.waitFor(() => expect(sessions.summary(id).status).toBe('ready'))
      },
      snapshot: async (): Promise<RunningSessionsFile> => {
        await flush()
        const text = await readFile(path.join(dir, 'state', 'running-sessions.json'), 'utf8')
        return JSON.parse(text) as RunningSessionsFile
      },
      quit: async () => {
        sessions.shutdown()
        running.splice(running.indexOf(host), 1)
        await flush()
      },
    }
  }

  async function waiting(effect: MapperEffect = LOOP) {
    const host = await launch()
    const id = await host.start()
    host.apply(id, effect)
    await host.finish(id)
    return { host, id }
  }

  it('marks a waiting loop after a quit and continues it only when asked, once', async () => {
    const { host, id } = await waiting()
    await host.quit()

    const next = await launch()
    const marked = await next.sessions.reconcileInterruptedOnStartup(null)
    expect(marked).toEqual([id])
    expect(next.sessions.summary(id).interrupted).toMatchObject({
      reason: 'restart',
      waitingBackground: true,
      scheduled: true,
    })
    await next.sessions.autoResumeAfterUpdate(marked)
    await next.sessions.open(id)
    expect(next.prompts).toEqual([])

    const results = await Promise.all([
      next.sessions.resumeInterrupted(id),
      next.sessions.resumeInterrupted(id),
    ])
    expect(results.filter((result) => result.resumed)).toHaveLength(1)
    await vi.waitFor(() => expect(next.prompts).toHaveLength(1))
    expect(next.prompts[0]).toContain('do it once now, however many were missed')
    expect(next.sessions.summary(id).interrupted).toBeUndefined()
  })

  it('continues a waiting loop by itself after an update', async () => {
    const { host, id } = await waiting()
    const sessions = host.sessions.interruptedByUpdate()
    expect(sessions).toEqual([
      { sessionId: id, waitingForUser: false, waitingBackground: true, scheduled: true },
    ])
    await host.quit()

    const next = await launch()
    const marked = await next.sessions.reconcileInterruptedOnStartup({
      version: 1,
      createdAt: Date.now(),
      fromVersion: '0.1.0',
      sessions,
    })
    expect(next.sessions.summary(id).interrupted).toMatchObject({
      reason: 'update',
      scheduled: true,
    })
    await next.sessions.autoResumeAfterUpdate(marked)
    await vi.waitFor(() => expect(next.prompts).toHaveLength(1))
  })

  it('tells the restart of a host that hung from a crash, over a second start too', async () => {
    const host = await launch()
    const id = await host.start()
    // It hangs and is killed, so it never notes that it ends.
    await host.flush()

    const next = await launch()
    expect(await next.sessions.reconcileInterruptedOnStartup(null, true)).toEqual([id])
    const marker = { reason: 'restart', hostOnly: true }
    expect(next.sessions.summary(id).interrupted).toMatchObject(marker)
    await next.quit()

    const third = await launch()
    await third.sessions.reconcileInterruptedOnStartup(null)
    expect(third.sessions.summary(id).interrupted).toMatchObject(marker)
  })

  it('keeps the marker over a second restart, and never turns it into an update', async () => {
    const { host, id } = await waiting()
    await host.quit()
    const second = await launch()
    await second.sessions.reconcileInterruptedOnStartup(null)
    await second.quit()

    const third = await launch()
    const marked = await third.sessions.reconcileInterruptedOnStartup({
      version: 1,
      createdAt: Date.now(),
      fromVersion: '0.1.0',
      sessions: [],
    })
    expect(marked).toEqual([])
    expect(third.sessions.summary(id).interrupted).toMatchObject({
      reason: 'restart',
      scheduled: true,
    })
    await third.sessions.autoResumeAfterUpdate([id])
    expect(third.prompts).toEqual([])
  })

  it('records the waiting loop at once, so a crash finds it', async () => {
    const { host, id } = await waiting()
    await vi.waitFor(async () => {
      expect((await host.snapshot()).sessions).toEqual([
        expect.objectContaining({ sessionId: id, waitingBackground: true, scheduled: true }),
      ])
    })
    const left = await host.snapshot()
    expect(left.gracefulShutdown).toBe(false)
    await host.quit()
    await writeFile(path.join(dir, 'state', 'running-sessions.json'), JSON.stringify(left))

    const next = await launch()
    await next.sessions.reconcileInterruptedOnStartup(null)
    expect(next.sessions.summary(id).interrupted).toMatchObject({
      reason: 'crash',
      scheduled: true,
    })
  })

  it('records nothing once the loop or goal is over', async () => {
    const { host, id } = await waiting()
    host.apply(id, NO_JOBS)
    await vi.waitFor(async () => expect((await host.snapshot()).sessions).toEqual([]))
    await host.quit()

    const next = await launch()
    expect(await next.sessions.reconcileInterruptedOnStartup(null)).toEqual([])
    expect(next.sessions.summary(id).interrupted).toBeUndefined()
  })

  it('counts a stopped wakeup as over, and a repeating job as still set', async () => {
    const host = await launch()
    const id = await host.start()
    host.apply(id, WAKEUP)
    await host.sessions.cancel(id)
    await vi.waitFor(() => expect(host.sessions.summary(id).status).toBe('ready'))
    expect(host.sessions.interruptedByUpdate()).toEqual([])
    host.apply(id, LOOP)
    expect(host.sessions.interruptedByUpdate()).toHaveLength(1)
  })

  it('leaves an archived session alone', async () => {
    const { host, id } = await waiting()
    await host.sessions.archive(id)
    expect(host.sessions.interruptedByUpdate()).toEqual([])
    await host.quit()

    const next = await launch()
    expect(await next.sessions.reconcileInterruptedOnStartup(null)).toEqual([])
  })

  it('drops the marker when the user sends a message instead', async () => {
    const { host, id } = await waiting()
    await host.quit()
    const next = await launch()
    await next.sessions.reconcileInterruptedOnStartup(null)
    await next.sessions.queue(id, [{ type: 'text', text: 'Do something else' }])
    await vi.waitFor(() => expect(next.prompts).toHaveLength(1))
    expect(next.prompts[0]).toContain('Do something else')
    expect(next.sessions.summary(id).interrupted).toBeUndefined()
    expect(await next.sessions.resumeInterrupted(id)).toEqual({ resumed: false })
  })
})

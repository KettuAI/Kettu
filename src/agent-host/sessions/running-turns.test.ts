// What a restart makes of the messages the last run had not handed to their agents. The app is
// ended at every write: the files as they stood then are what the next start finds.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, FromSession, QueuedPrompt, StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { JsonFile, parseSessionsFile, returnedFile, type SessionRecord } from '../storage'
import type { SessionsFile } from '../storage'
import type { StoredThread, ThreadWrite } from '../threads/model'
import type { SessionEvents, SessionManagerDeps } from './deps'
import { runningSessionsFile, type RunningSessionSnapshot } from './running-file'

type Result = { stopReason: StopReason; tokens: null }
type Threads = Map<string, StoredThread>

/** What is on disk at one moment. */
interface Disk {
  index: string | null
  snapshot: string | null
  threads: Threads
}

const ID = 'caller'
const words = (text: string) => [{ type: 'text' as const, text }]
const by = (n: number): FromSession => ({
  sessionId: `child-${n}`,
  title: `Child ${n}`,
  ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: n },
})
const REPORTS = [1, 2, 3]
const textOf = (n: number) => `Report number ${n}.`

function record(id: string, changes: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    agentId: 'codex',
    acpSessionId: `acp-${id}`,
    projectPath: '/repo',
    title: 'Work',
    createdAt: 1,
    updatedAt: 1,
    lastViewedAt: 1,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
    ...changes,
  }
}

const thread = (id: string, ...more: ThreadEntry[]): StoredThread => ({
  head: { agentId: 'codex', acpSessionId: `acp-${id}` } as StoredThread['head'],
  session: { config: [], commands: [], plan: null } as unknown as StoredThread['session'],
  entries: [
    { kind: 'user' as const, id: 'u:1', content: words('First words') },
    { kind: 'agent' as const, id: 'a:1', markdown: 'Done.', attachments: [], streaming: false },
    ...more,
  ].map((entry, pos) => ({ pos, entry })),
  setAside: [],
})

const index = (...sessions: SessionRecord[]) => JSON.stringify({ version: 1, sessions })
const snapshotOf = (...sessions: RunningSessionSnapshot[]) =>
  JSON.stringify({ version: 1, updatedAt: 5, gracefulShutdown: false, sessions })

describe('messages the end of the app kept from their agents', () => {
  let root: string
  const running: { sessions: SessionManager }[] = []

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'kettu-running-turns-'))
  })

  afterEach(async () => {
    for (const { sessions } of running.splice(0)) {
      sessions.shutdown()
      await sessions.flush()
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })

  /** A start of the host on these files, which notes the disk after every write. */
  async function launch(from: Disk, checkpointMs = 60_000) {
    const dir = await mkdtemp(path.join(root, 'run-'))
    const indexPath = path.join(dir, 'state', 'sessions.json')
    const snapshotPath = path.join(dir, 'state', 'running-sessions.json')
    await mkdir(path.dirname(indexPath), { recursive: true })
    if (from.index !== null) await writeFile(indexPath, from.index)
    if (from.snapshot !== null) await writeFile(snapshotPath, from.snapshot)
    const stored: Threads = structuredClone(from.threads)

    const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : null)
    const disk = (): Disk => ({
      index: read(indexPath),
      snapshot: read(snapshotPath),
      threads: structuredClone(stored),
    })
    const moments: Disk[] = []
    const note = () => void moments.push(disk())

    const threads = {
      load: async (id: string) => structuredClone(stored.get(id) ?? null),
      page: async (id: string) => {
        const found = structuredClone(stored.get(id))
        if (!found) return null
        const entries = found.entries.map((item) => item.entry)
        return { ...found, entries, from: 0, older: null, plan: null }
      },
      write: async (id: string, change: ThreadWrite) => {
        // Threads are written seconds after the snapshot, which goes at once.
        await runningSessions.flush()
        const before = stored.get(id)
        const kept = change.replace ? [] : (before?.entries ?? [])
        const byPos = new Map([...kept, ...change.entries].map((item) => [item.pos, item]))
        for (const item of kept) if (item.pos >= (change.cut ?? Infinity)) byPos.delete(item.pos)
        for (const item of change.entries) byPos.set(item.pos, item)
        stored.set(id, {
          head: change.head,
          session: structuredClone((change.session ?? before?.session)!),
          entries: structuredClone([...byPos.values()].sort((a, b) => a.pos - b.pos)),
          setAside: [],
        })
        note()
      },
      putOrigin: async () => undefined,
      origins: async () => [],
      tail: async () => null,
      entry: async () => null,
      remove: async () => undefined,
    } as unknown as SessionManagerDeps['threads']

    const turns = new Map<string, (result: Result) => void>()
    const prompts: string[] = []
    const capabilities = { resumeSession: true, loadSession: false, steering: false }
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      resumeSession: async () => ({ config: [] }),
      prompt: (id: string, blocks: { text?: string }[]) => {
        prompts.push(blocks.map((block) => block.text ?? '').join('\n'))
        return new Promise<Result>((resolve) => turns.set(id, resolve))
      },
      cancel: async () => {},
      close: () => {},
    }
    const runtime = { agentId: 'codex', init: { capabilities, agentInfo: null }, connection }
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
      hasContext: () => false,
      refreshLimits: async () => {},
      onExit: () => () => {},
      onSignedIn: () => () => {},
      onAccountChanged: () => () => {},
    } as unknown as AgentManager

    const failing = { index: false }
    let indexWrites = 0
    const file = new JsonFile<SessionsFile>({
      file: indexPath,
      version: 1,
      migrations: {},
      parse: parseSessionsFile,
      empty: () => ({ version: 1, sessions: [] }),
      log: () => {},
      debounceMs: 60_000,
      retryMs: 60_000,
      writeFile: async (to, contents) => {
        if (failing.index) throw new Error('ENOSPC')
        indexWrites++
        await writeFile(to, contents)
      },
    })
    const runningSessions = runningSessionsFile(dir, () => {})
    file.onWrite(note)
    runningSessions.onWrite(note)
    const project = { path: '/repo', name: 'repo', addedAt: 1, lastOpenedAt: 1 }
    const sessions = new SessionManager({
      platform: 'darwin',
      agents,
      projects: {
        list: () => [project],
        find: () => project,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file,
      returned: returnedFile(dir, () => {}),
      runningSessions,
      portOpen: () => true,
      threads,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      timings: { checkpointMs },
      settings: () =>
        ({
          startModes: {},
          startedSessions: { working: null, reports: null, unarchived: null },
        }) as never,
    })
    running.push({ sessions })
    await sessions.load()
    return {
      sessions,
      file,
      runningSessions,
      prompts,
      moments,
      disk,
      failing,
      indexWrites: () => indexWrites,
      reconcile: () => sessions.reconcileInterruptedOnStartup(null),
      finish: (id: string) => turns.get(`acp-${id}`)!({ stopReason: 'end_turn', tokens: null }),
      records: () => (JSON.parse(read(indexPath)!) as SessionsFile).sessions,
    }
  }

  type Host = Awaited<ReturnType<typeof launch>>
  const holding = (items: readonly QueuedPrompt[] | undefined, n: number) =>
    (items ?? []).filter((item) => JSON.stringify(item.content).includes(textOf(n)))

  /** Every report is in one place, still its session's, and none is a message of the user's. */
  async function inOnePlace(host: Host, stage: 'waits' | 'unsure' | 'done'): Promise<void> {
    const { entries, session } = await host.sessions.open(ID)
    const pending = host.sessions.pendingInterSessionOf(ID)
    expect(session.queue).toEqual([])
    for (const n of REPORTS) {
      const waits = holding(pending, n)
      const said = entries.filter(
        (entry) => entry.kind === 'user' && JSON.stringify(entry.content).includes(textOf(n)),
      )
      expect(waits).toHaveLength(stage === 'waits' ? 1 : 0)
      expect(waits.length + said.length).toBeLessThanOrEqual(1)
      if (stage === 'done') expect(said).toHaveLength(1)
      for (const item of [...waits, ...said]) {
        expect((item as QueuedPrompt).from?.sessionId).toBe(`child-${n}`)
        expect((item as QueuedPrompt).content).toEqual(words(textOf(n)))
      }
    }
  }

  const seen = (prompt: string | undefined, n: number) => (prompt ?? '').split(textOf(n)).length - 1

  it('keeps each merged report once and as its session sent it, whenever the app ends', async () => {
    const first = await launch(
      { index: index(record(ID)), snapshot: null, threads: new Map([[ID, thread(ID)]]) },
      1,
    )
    const { sessions } = first
    await sessions.prompt(ID, words('Second words'))
    await vi.waitFor(() => expect(first.prompts).toHaveLength(1))
    for (const n of REPORTS) {
      await sessions.queue(ID, words(textOf(n)), undefined, undefined, undefined, {
        kettu: true,
        from: by(n),
      })
    }
    await first.file.flush()

    // Stops right before the merged message is noted as going to the agent.
    const give = sessions.runningTurns.give.bind(sessions.runningTurns)
    const gate = Promise.withResolvers<void>()
    vi.spyOn(sessions.runningTurns, 'give').mockImplementation(async (live, turn) => {
      await gate.promise
      await give(live, turn)
    })
    const waiting = first.disk()
    first.moments.length = 0
    first.finish(ID)
    const stored = (disk: Disk) => JSON.stringify(disk.threads.get(ID)?.entries)
    await vi.waitFor(() => expect(stored(first.disk())).toContain(textOf(3)))
    await first.runningSessions.flush()
    await first.file.flush()
    const before = [waiting, ...first.moments]
    // The thread may be behind the other two files by any of its writes.
    const late = { ...first.disk(), threads: waiting.threads }
    const partly = structuredClone(first.disk())
    partly.threads.get(ID)!.entries.splice(-1)
    before.push(late, partly)

    first.moments.length = 0
    gate.resolve()
    await vi.waitFor(() => expect(first.prompts).toHaveLength(2))
    const giving = first.disk()
    first.finish(ID)
    await vi.waitFor(() => expect(sessions.summary(ID).status).toBe('ready'))
    await sessions.flush()
    await vi.waitFor(() => expect(JSON.parse(first.disk().snapshot!).sessions).toEqual([]))
    const done = first.disk()

    const states = new Map(before.map((disk) => [JSON.stringify([disk, stored(disk)]), disk]))
    expect(states.size).toBeGreaterThan(3)
    for (const disk of states.values()) {
      const next = await launch(disk)
      await next.reconcile()
      // Ends again at every write of that start.
      for (const again of [...next.moments, next.disk()]) {
        const host = await launch(again)
        await host.reconcile()
        await inOnePlace(host, 'waits')
      }
      await inOnePlace(next, 'waits')
    }

    // The fullest of them goes on: one message with each report once.
    const next = await launch(before.at(-1)!)
    await next.reconcile()
    await next.sessions.resumeInterrupted(ID)
    await vi.waitFor(() => expect(next.prompts).toHaveLength(1))
    for (const n of REPORTS) expect(seen(next.prompts[0], n)).toBe(1)
    await inOnePlace(next, 'done')

    const unsure = await launch(giving)
    await unsure.reconcile()
    await inOnePlace(unsure, 'unsure')
    await unsure.sessions.resumeInterrupted(ID)
    await vi.waitFor(() => expect(unsure.prompts).toHaveLength(1))
    for (const n of REPORTS) expect(seen(unsure.prompts[0], n)).toBe(1)

    const after = await launch(done)
    await after.reconcile()
    await inOnePlace(after, 'done')
  }, 60_000)

  const held = (id: string, changes: Partial<RunningSessionSnapshot>): RunningSessionSnapshot => ({
    sessionId: id,
    startedAt: 1,
    waitingForUser: false,
    message: { item: { id: 'u:2', at: 1, content: words(`Next for ${id}`) }, entryId: 'u:2' },
    took: ['q1'],
    ...changes,
  })
  const queued: QueuedPrompt = { id: 'q1', at: 1, content: words('Taken') }

  it('writes what it put back in any session before the snapshot goes, in one write', async () => {
    const kinds: Partial<SessionRecord>[] = [
      { origin: 'routine' },
      { origin: 'task' },
      { origin: 'subagent' },
      { archivedAt: 2 },
    ]
    const ids = Array.from({ length: 40 }, (_, i) => `s${i}`)
    const records = ids.map((id, i) => record(id, { ...kinds[i % 4], queue: [queued] }))
    const host = await launch({
      index: index(...records),
      snapshot: snapshotOf(...ids.map((id) => held(id, {}))),
      threads: new Map(),
    })
    expect(await host.reconcile()).toEqual([])
    expect(host.indexWrites()).toBe(1)
    expect(host.moments).toHaveLength(2)

    for (const disk of host.moments) {
      const next = await launch(disk)
      await next.reconcile()
      const queues = next.records().map((item) => item.queue?.map((prompt) => prompt.content))
      expect(queues).toEqual(ids.map((id) => [words(`Next for ${id}`)]))
    }
  })

  it('keeps the snapshot until the index is written', async () => {
    const from: Disk = {
      index: index(record('s1', { origin: 'routine', queue: [queued] })),
      snapshot: snapshotOf(held('s1', {})),
      threads: new Map(),
    }
    const host = await launch(from)
    host.failing.index = true
    await host.reconcile()
    await host.runningSessions.flush()
    expect(host.disk()).toEqual(from)

    host.failing.index = false
    await host.file.flush()
    await host.runningSessions.flush()
    expect(host.records()[0]?.queue).toMatchObject([{ content: words('Next for s1') }])
    expect(JSON.parse(host.disk().snapshot!)).toMatchObject({ sessions: [] })
  })

  it("reads the merged reports of an older version's snapshot", async () => {
    const reports = REPORTS.map((n) => ({ id: `r${n}`, at: 1, content: words(textOf(n)) }))
    const merged = { id: 'u:4', at: 1, content: words(REPORTS.map(textOf).join('\n')), from: by(3) }
    const host = await launch({
      index: index(record(ID, { pendingInterSession: reports })),
      snapshot: snapshotOf(
        held(ID, { took: ['r1', 'r2', 'r3'], message: { item: merged, entryId: 'u:4' } }),
      ),
      threads: new Map([[ID, thread(ID)]]),
    })
    await host.reconcile()
    const { queue, pendingInterSession } = host.records()[0]!
    expect(queue).toBeUndefined()
    expect(pendingInterSession).toMatchObject([{ content: merged.content, from: merged.from }])
    expect(await readFile(host.runningSessions.file, 'utf8')).not.toContain('Report')
  })
})

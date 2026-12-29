import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, PatchBatch, StopReason, ThreadEntry } from '@shared/thread'
import type { SessionSummary } from '@shared/agent-host'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, SessionSetup, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { claudeOutside, type OutsideReader } from '../outside-sessions'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { StoredThread, ThreadPage, ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'
import type { SessionEvents } from './deps'

const AGY_SESSION_ID = '11111111-2222-3333-4444-555555555555'

function agyDefaults(): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
  ]
}

function createMemoryThreadStore() {
  const stored = new Map<string, StoredThread>()
  const store = {
    async load(sessionId: string): Promise<StoredThread | null> {
      return stored.get(sessionId) ?? null
    },
    async page(sessionId: string): Promise<ThreadPage | null> {
      const thread = stored.get(sessionId)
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
    async write(sessionId: string, change: ThreadWrite): Promise<void> {
      const existing = stored.get(sessionId)
      const byPos = new Map<number, StoredThread['entries'][number]>()
      if (existing && !change.replace) {
        for (const item of existing.entries) byPos.set(item.pos, item)
      }
      for (const item of change.entries) byPos.set(item.pos, item)
      const entries = [...byPos.values()].sort((a, b) => a.pos - b.pos)
      stored.set(sessionId, {
        head: change.head,
        session: change.session ??
          existing?.session ?? {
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
        entries,
        setAside: change.setAside ?? existing?.setAside ?? [],
      })
    },
    async remove(sessionIds: readonly string[]): Promise<void> {
      for (const id of sessionIds) stored.delete(id)
    },
    async origins() {
      return []
    },
    async putOrigin() {},
    async tail() {
      return null
    },
    async entry() {
      return null
    },
  } as unknown as ThreadStore
  return { store, stored }
}

function makeTurnEntries(turn: number, userText: string, assistantText: string): ThreadEntry[] {
  return [
    {
      kind: 'user',
      id: `u-${turn}`,
      content: [{ type: 'text', text: userText }],
      at: turn * 1_000,
    },
    {
      kind: 'agent',
      id: `a-${turn}`,
      markdown: assistantText,
      attachments: [],
      streaming: false,
    },
  ]
}

function createFakeAgyConnection(hooks: {
  getEntries: () => ThreadEntry[]
  repo: string
  onLoad?: (sessionId: string) => Promise<void>
  onPrompt?: (sessionId: string, text: string, target: SessionTarget | undefined) => Promise<void>
}) {
  const targets = new Map<string, SessionTarget>()
  const loadCalls: string[] = []
  const closeCalls: string[] = []
  const promptTexts: string[] = []

  const connection = {
    isClosed: false,
    register(sessionId: string, target: SessionTarget) {
      targets.set(sessionId, target)
    },
    unregister(sessionId: string, target?: SessionTarget) {
      if (target && targets.get(sessionId) !== target) return
      targets.delete(sessionId)
    },
    reopen() {},
    rootOf: (id: string) => id,
    async listSessions() {
      return {
        sessions: [
          {
            sessionId: AGY_SESSION_ID,
            title: 'Antigravity external thread',
            updatedAt: new Date(1_000).toISOString(),
            cwd: hooks.repo,
          },
        ],
        nextCursor: null,
      }
    },
    async newSession() {
      return { sessionId: AGY_SESSION_ID, config: agyDefaults() }
    },
    async loadSession(sessionId: string): Promise<SessionSetup> {
      loadCalls.push(sessionId)
      await hooks.onLoad?.(sessionId)
      const target = targets.get(sessionId)
      if (target) {
        for (const entry of hooks.getEntries()) {
          target.apply({ patches: [{ op: 'entry.add', entry }], effects: [] })
        }
      }
      return { config: agyDefaults() }
    },
    async resumeSession(): Promise<SessionSetup> {
      return { config: agyDefaults() }
    },
    async closeSession(sessionId: string) {
      closeCalls.push(sessionId)
    },
    async setConfigOption() {
      return agyDefaults()
    },
    async prompt(
      sessionId: string,
      blocks: readonly PromptBlock[],
    ): Promise<{ stopReason: StopReason }> {
      const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
      promptTexts.push(text)
      const target = targets.get(sessionId)
      if (hooks.onPrompt) {
        await hooks.onPrompt(sessionId, text, target)
      } else {
        target?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: target.context().nextId(),
                markdown: `Reply to ${text}`,
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      }
      return { stopReason: 'end_turn' }
    },
    async cancel() {},
  } as unknown as AgentConnection

  return { connection, loadCalls, closeCalls, promptTexts }
}

let dir = ''
let repo = ''
let sourceHome = ''
let transcriptFile = ''
const managers: SessionManager[] = []

async function appendAgyStep(stepIndex: number, text: string) {
  await appendFile(
    transcriptFile,
    `${JSON.stringify({ step_index: stepIndex, type: 'PLANNER_RESPONSE', text })}\n`,
    'utf8',
  )
}

function buildManager(options: {
  connection: AgentConnection
  threads: ThreadStore
  home?: string
  outside?: OutsideReader
}) {
  const log = () => {}
  const diagnostics = new Diagnostics()
  const projects = {
    list: () => [],
    resolveDirectory: async (folder: string) => folder,
    add: async () => {},
  } as unknown as Projects
  const file = sessionsFile(dir, log)
  const returned = returnedFile(dir, log)
  const scratch = {
    contains: () => false,
    create: async () => repo,
    removeIfEmpty: async () => {},
  } as unknown as ScratchFolders

  const runtime = {
    agentId: 'antigravity' as AgentId,
    connection: options.connection,
    init: {
      capabilities: {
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
      },
    },
  }

  const agents = {
    has: (agentId: AgentId) => agentId === 'antigravity',
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Antigravity',
    status: () => ({
      id: 'antigravity',
      state: 'ready',
      capabilities: runtime.init.capabilities,
      limits: [],
    }),
    runtime: (agentId: AgentId) => (agentId === 'antigravity' ? runtime : null),
    ensureReady: async () => runtime,
    runningConfig: () => null,
    environmentConfig: () => null,
    signedIn: () => {},
    authRequired: () => {},
    sessionsChanged: () => {},
    whileOpening: <T>(_agentId: AgentId, p: Promise<T>) => p,
    restoreConfig: (_agentId: AgentId, config: ConfigOption[]) => config,
    hasContext: () => false,
    onExit: () => () => {},
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager

  const summaryEvents: SessionSummary[] = []
  const patchBatches: PatchBatch[] = []
  const events = new Proxy(
    {
      summary: (summary: SessionSummary) => {
        summaryEvents.push(summary)
      },
      patches: (batch: PatchBatch) => {
        patchBatches.push(batch)
      },
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        return prop in target ? target[prop] : () => {}
      },
    },
  ) as unknown as SessionEvents
  const outside =
    options.outside ??
    claudeOutside({
      platform: 'darwin',
      home: options.home ?? dir,
      env: async () => ({}),
      log: () => {},
    })

  const sessions = new SessionManager({
    file,
    returned,
    agents,
    projects,
    scratch,
    diagnostics,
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
    threads: options.threads,
    outside,
  })
  managers.push(sessions)
  return { sessions, file, summaryEvents, patchBatches }
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-agy-outside-sync-'))
  repo = path.join(dir, 'repo')
  sourceHome = path.join(dir, 'external-home')
  transcriptFile = path.join(
    sourceHome,
    '.gemini',
    'antigravity-cli',
    'brain',
    AGY_SESSION_ID,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  )
  await mkdir(repo, { recursive: true })
  await mkdir(path.dirname(transcriptFile), { recursive: true })
  await writeFile(
    transcriptFile,
    `${JSON.stringify({ step_index: 1, type: 'USER_INPUT', text: 'Turn 1' })}\n`,
    'utf8',
  )
})

afterEach(async () => {
  vi.useRealTimers()
  const created = managers.splice(0)
  for (const mgr of created) mgr.shutdown()
  await Promise.all(created.map((mgr) => mgr.flush()))
  await rm(dir, { recursive: true, force: true })
})

describe('Antigravity outside-session tail-baseline sync (#12976)', () => {
  it('replays external transcript updates on reopen using importInfo.sourceConfigDir fallback and on de-duplicated re-import', async () => {
    let entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1 external', 'Reply 1 external')
    const agy = createFakeAgyConnection({ getEntries: () => entries, repo })
    const threads = createMemoryThreadStore()
    // Host default home is `dir`, while transcript lives under `sourceHome/.gemini` via importInfo.sourceConfigDir.
    const { sessions } = buildManager({ connection: agy.connection, threads: threads.store })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
      configDir: path.join(sourceHome, '.gemini'),
    })

    // First open loads initial entries and records outsideTail.
    const snap1 = await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(1)
    expect(snap1.entries.map((e) => e.id)).toEqual(['u-1', 'a-1'])

    // Close/release the session cleanly, then verify unchanged reopen serves cached thread with no replay.
    await sessions.close(imported.id)
    const snapCached = await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(1)
    expect(snapCached.entries.map((e) => e.id)).toEqual(['u-1', 'a-1'])

    // External tool appends step 2 while Kettu session is closed.
    entries = [...entries, ...makeTurnEntries(2, 'Turn 2 external', 'Reply 2 external')]
    await appendAgyStep(2, 'Reply 2 external')

    // Reopen detects the changed tail via importInfo.sourceConfigDir and replays turn 2.
    const snap2 = await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(2)
    expect(snap2.entries.map((e) => e.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])

    // External tool appends step 3 while Kettu session is live and idle; de-duplicated re-import syncs it.
    entries = [...entries, ...makeTurnEntries(3, 'Turn 3 external', 'Reply 3 external')]
    await appendAgyStep(3, 'Reply 3 external')

    const reimported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
      configDir: path.join(sourceHome, '.gemini'),
    })
    expect(reimported.id).toBe(imported.id)
    expect(agy.loadCalls).toHaveLength(3)
    const snap3 = await sessions.open(imported.id)
    expect(snap3.entries.map((e) => e.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2', 'u-3', 'a-3'])
  })

  it('preserves un-replayed external appends across idle close so subsequent reopen replays them', async () => {
    let entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const agy = createFakeAgyConnection({ getEntries: () => entries, repo })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager({
      connection: agy.connection,
      threads: threads.store,
      home: sourceHome,
    })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })
    const snap1 = await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(1)
    expect(snap1.entries.map((e) => e.id)).toEqual(['u-1', 'a-1'])

    // External tool appends step 2 BEFORE Kettu's idle close runs.
    entries = [...entries, ...makeTurnEntries(2, 'Turn 2 concurrent', 'Reply 2 concurrent')]
    await appendAgyStep(2, 'Reply 2 concurrent')

    // Idle close must NOT advance outsideTail over un-replayed step 2.
    await sessions.close(imported.id)

    // Reopening must still detect step 2 and replay it.
    const snap2 = await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(2)
    expect(snap2.entries.map((e) => e.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])
  })

  it('polls visible idle Antigravity sessions and automatically replays external transcript appends', async () => {
    let entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const agy = createFakeAgyConnection({ getEntries: () => entries, repo })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager({
      connection: agy.connection,
      threads: threads.store,
      home: sourceHome,
    })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })
    await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(1)

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    sessions.show([imported.id], 'port-1', true)
    // Wait for the initial enter followPass to settle while transcript is unchanged.
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(agy.loadCalls).toHaveLength(1)

    entries = [...entries, ...makeTurnEntries(2, 'Turn 2 live poll', 'Reply 2 live poll')]
    await appendAgyStep(2, 'Reply 2 live poll')

    // Advance past FOLLOW_MS (3s) so visible-session polling checks transcript.jsonl and replays.
    vi.advanceTimersByTime(3_500)
    await vi.waitFor(() => expect(agy.loadCalls).toHaveLength(2))

    const snap = await sessions.open(imported.id)
    expect(snap.entries.map((e) => e.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])
  })

  it('resyncs external updates seamlessly via silentReplay without flashing starting status or empty reset batches', async () => {
    let entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    let releaseLoad!: () => void
    let loadStarted!: () => void
    let holdLoad = false
    const agy = createFakeAgyConnection({
      getEntries: () => entries,
      repo,
      onLoad: async () => {
        if (!holdLoad) return
        loadStarted()
        await new Promise<void>((resolve) => {
          releaseLoad = resolve
        })
      },
    })
    const threads = createMemoryThreadStore()
    const { sessions, summaryEvents, patchBatches } = buildManager({
      connection: agy.connection,
      threads: threads.store,
      home: sourceHome,
    })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })
    await sessions.open(imported.id)
    sessions.watch(imported.id, 'port-1')
    expect(agy.loadCalls).toHaveLength(1)

    // Append an external turn and hold loadSession open to inspect mid-replay broadcasts.
    entries = [...entries, ...makeTurnEntries(2, 'Turn 2 silent', 'Reply 2 silent')]
    await appendAgyStep(2, 'Reply 2 silent')
    summaryEvents.length = 0
    patchBatches.length = 0
    holdLoad = true
    const started = new Promise<void>((resolve) => {
      loadStarted = resolve
    })

    const resync = sessions.open(imported.id)
    await started
    await new Promise((resolve) => setTimeout(resolve, 40))

    // Neither summaries nor patches may flash `status: 'starting'` or an isolated empty `thread.reset`.
    expect(summaryEvents.some((s) => s.id === imported.id && s.status === 'starting')).toBe(false)
    expect(
      patchBatches.some((batch) =>
        batch.patches.some(
          (patch) =>
            patch.op === 'thread.reset' ||
            (patch.op === 'session.update' && patch.changes.status === 'starting'),
        ),
      ),
    ).toBe(false)

    // Release loadSession: watcher receives a single atomic batch with reset + all entries + ready.
    releaseLoad()
    const snap = await resync
    expect(snap.session.status).toBe('ready')
    expect(snap.entries.map((e) => e.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])
    expect(summaryEvents.some((s) => s.id === imported.id && s.status === 'starting')).toBe(false)
    const resetBatches = patchBatches.filter((batch) =>
      batch.patches.some((patch) => patch.op === 'thread.reset'),
    )
    expect(resetBatches).toHaveLength(1)
    const atomic = resetBatches[0]!.patches
    expect(atomic[0]).toEqual({ op: 'thread.reset' })
    expect(atomic.filter((p) => p.op === 'entry.add')).toHaveLength(4)
    expect(atomic.some((p) => p.op === 'session.update' && p.changes.status === 'ready')).toBe(true)
  })

  it('ignores non-conversational transcript lines (CHECKPOINT, SYSTEM_MESSAGE, bare /compact) and absorbs async flush lag', async () => {
    const entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const agy = createFakeAgyConnection({
      getEntries: () => entries,
      repo,
      onPrompt: async (_sessionId, text, target) => {
        target?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: target.context().nextId(),
                markdown: `Reply to ${text}`,
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
        // Simulate agy flushing its PLANNER_RESPONSE 50ms after ACP end_turn.
        setTimeout(() => {
          void appendAgyStep(2, `Reply to ${text}`)
        }, 50)
      },
    })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager({
      connection: agy.connection,
      threads: threads.store,
      home: sourceHome,
    })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })
    await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(1)

    // Run a Kettu turn whose transcript write arrives 50ms after end_turn.
    await sessions.prompt(imported.id, [{ type: 'text', text: 'Follow up' }])
    await vi.waitFor(() => expect(sessions.summary(imported.id).status).toBe('ready'))

    // Wait past the 200ms post-turn settle window, then also append bare /compact + CHECKPOINT.
    await new Promise((resolve) => setTimeout(resolve, 260))
    await appendFile(
      transcriptFile,
      [
        JSON.stringify({
          step_index: 3,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
        }),
        JSON.stringify({ step_index: 4, type: 'CHECKPOINT', content: '# Resuming' }),
        JSON.stringify({ step_index: 5, type: 'SYSTEM_MESSAGE', content: 'note' }),
        JSON.stringify({ step_index: 6, type: 'GENERIC', content: 'tool log' }),
      ].join('\n') + '\n',
      'utf8',
    )

    // Reopening or refocusing must NOT trigger a spurious replay.
    await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(1)
  })

  it('preserves compaction trigger metadata across replay without shifting turn_end entries', async () => {
    let entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const agy = createFakeAgyConnection({ getEntries: () => entries, repo })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager({
      connection: agy.connection,
      threads: threads.store,
      home: sourceHome,
    })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })
    await sessions.open(imported.id)

    // Simulate a prior threshold compaction divider recorded after turn 1 in the stored thread.
    const existing = threads.stored.get(imported.id)!
    const turn1Compaction: ThreadEntry = {
      kind: 'compaction',
      id: 'c:prior-1',
      status: 'completed',
      summary: '',
      trigger: 'threshold',
    }
    threads.stored.set(imported.id, {
      ...existing,
      entries: [...existing.entries, { pos: existing.entries.length, entry: turn1Compaction }],
    })
    await sessions.close(imported.id)

    // External turn 2 arrives; replay sends the compaction divider without a trigger (like agy).
    entries = [
      ...makeTurnEntries(1, 'Turn 1', 'Reply 1'),
      { kind: 'compaction', id: 'c:replayed-1', status: 'completed', summary: '' },
      ...makeTurnEntries(2, 'Turn 2', 'Reply 2'),
    ]
    await appendAgyStep(2, 'Reply 2')

    const snap = await sessions.open(imported.id)
    const compactions = snap.entries.filter((e) => e.kind === 'compaction')
    expect(compactions).toHaveLength(1)
    expect(compactions[0]).toMatchObject({
      kind: 'compaction',
      status: 'completed',
      trigger: 'threshold',
    })
  })
})

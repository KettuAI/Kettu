import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import {
  AgentRequestError,
  type AgentConnection,
  type PromptBlock,
  type SessionSetup,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import { t } from '../i18n'
import { claudeOutside, type OutsideReader } from '../outside-sessions'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'
import type { StoredThread, ThreadPage, ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'

const THREAD_ID = '019b1234-5678-7abc-8def-1234567890ab'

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

function codexDefaults(): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'auto',
      choices: [
        { value: 'read-only', name: 'Read only' },
        { value: 'auto', name: 'Auto' },
        { value: 'full-access', name: 'Full access' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5',
      choices: [{ value: 'gpt-5', name: 'GPT-5' }],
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

interface FakeCodexHooks {
  getEntries: () => ThreadEntry[]
  onLoad?: (sessionId: string) => Promise<void>
  onResume?: (sessionId: string) => Promise<void>
  onPrompt?: (sessionId: string, text: string, target: SessionTarget | undefined) => Promise<void>
}

function createFakeCodexConnection(hooks: FakeCodexHooks) {
  const targets = new Map<string, SessionTarget>()
  const loadCalls: string[] = []
  const resumeCalls: string[] = []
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
            sessionId: THREAD_ID,
            title: 'Codex CLI thread',
            updatedAt: new Date(1_000).toISOString(),
            cwd: repo,
          },
        ],
        nextCursor: null,
      }
    },
    async newSession() {
      return { sessionId: THREAD_ID, config: codexDefaults() }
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
      return { config: codexDefaults() }
    },
    async resumeSession(sessionId: string): Promise<SessionSetup> {
      resumeCalls.push(sessionId)
      await hooks.onResume?.(sessionId)
      return { config: codexDefaults() }
    },
    async closeSession(sessionId: string) {
      closeCalls.push(sessionId)
    },
    async setConfigOption() {
      return codexDefaults()
    },
    async prompt(
      sessionId: string,
      blocks: readonly PromptBlock[],
    ): Promise<{ stopReason: StopReason }> {
      const text = blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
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
    async steer() {
      return 'promptRequired' as const
    },
    async cancel() {},
  } as unknown as AgentConnection

  return { connection, loadCalls, resumeCalls, closeCalls, promptTexts }
}

let dir = ''
let repo = ''
let codexHomeDir = ''
let rolloutFile = ''
const managers: SessionManager[] = []

async function writeRolloutTurn(turn: number, userText: string, assistantText: string) {
  const lines = [
    JSON.stringify({
      timestamp: `2026-12-20T10:0${turn}:00.000Z`,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: userText }],
      },
    }),
    JSON.stringify({
      timestamp: `2026-12-20T10:0${turn}:01.000Z`,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: assistantText }],
      },
    }),
    JSON.stringify({
      timestamp: `2026-12-20T10:0${turn}:02.000Z`,
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: `turn-${turn}` },
    }),
  ]
  await appendFile(rolloutFile, `${lines.join('\n')}\n`, 'utf8')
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

function buildManager(options: {
  connection: AgentConnection
  threads: ThreadStore
  outside?: OutsideReader
  now?: () => number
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
    agentId: 'codex' as AgentId,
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
    has: (agentId: AgentId) => agentId === 'codex',
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Codex',
    status: () => ({
      id: 'codex',
      state: 'ready',
      capabilities: runtime.init.capabilities,
      limits: [],
    }),
    runtime: (agentId: AgentId) => (agentId === 'codex' ? runtime : null),
    ensureReady: async () => runtime,
    runningConfig: () => ({ folder: codexHomeDir, chosen: null }),
    environmentConfig: () => codexHomeDir,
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

  const events = new Proxy({}, { get: () => () => {} }) as SessionEvents
  const outside =
    options.outside ??
    claudeOutside({
      platform: 'darwin',
      home: dir,
      env: async () => ({}),
      codexEnv: async () => ({ CODEX_HOME: codexHomeDir }),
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
    ...(options.now ? { now: options.now } : {}),
  })
  managers.push(sessions)
  return { sessions, file }
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-codex-outside-sync-'))
  repo = path.join(dir, 'repo')
  codexHomeDir = path.join(dir, 'codex-home')
  const dayDir = path.join(codexHomeDir, 'sessions', '2026', '12', '20')
  await mkdir(repo, { recursive: true })
  await mkdir(dayDir, { recursive: true })
  rolloutFile = path.join(dayDir, `rollout-2026-12-20T10-00-00-${THREAD_ID}.jsonl`)
  await writeFile(
    rolloutFile,
    `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD_ID, cwd: repo } })}\n`,
    'utf8',
  )
  await writeRolloutTurn(1, 'Turn 1 from CLI', 'Reply 1 from CLI')
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const mgr of created) mgr.shutdown()
  await Promise.all(created.map((mgr) => mgr.flush()))
  await rm(dir, { recursive: true, force: true })
})

describe('Codex external-continuation rollout sync (#4011)', () => {
  it('replays external Codex rollout appends on open (closed and live) and stays no-op when unchanged', async () => {
    let entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1 from CLI', 'Reply 1 from CLI')
    const codex = createFakeCodexConnection({ getEntries: () => entries })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager({ connection: codex.connection, threads: threads.store })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'codex',
      projectPath: repo,
      acpSessionId: THREAD_ID,
    })

    // Initial open loads turn 1 and records the rollout tail baseline.
    const snap1 = await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(1)
    expect(snap1.entries).toHaveLength(2)

    // Unchanged reopen (while live and after closing) must NOT trigger redundant loadSession.
    await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(1)
    await sessions.close(imported.id)
    const cachedSnap = await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(1)
    expect(cachedSnap.entries).toHaveLength(2)

    // External CLI appends turn 2 while session is closed on disk -> next open replays turn 2.
    await writeRolloutTurn(2, 'Turn 2 from external CLI', 'Reply 2 from external CLI')
    entries = [
      ...entries,
      ...makeTurnEntries(2, 'Turn 2 from external CLI', 'Reply 2 from external CLI'),
    ]
    const syncedClosed = await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(2)
    expect(syncedClosed.entries).toHaveLength(4)
    expect(syncedClosed.entries[3]).toMatchObject({
      kind: 'agent',
      markdown: 'Reply 2 from external CLI',
    })

    // External CLI appends turn 3 while session is already live and idle -> next open replays turn 3.
    await writeRolloutTurn(3, 'Turn 3 from external CLI', 'Reply 3 from external CLI')
    entries = [
      ...entries,
      ...makeTurnEntries(3, 'Turn 3 from external CLI', 'Reply 3 from external CLI'),
    ]
    const syncedLive = await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(3)
    expect(syncedLive.entries).toHaveLength(6)
    expect(syncedLive.entries[5]).toMatchObject({
      kind: 'agent',
      markdown: 'Reply 3 from external CLI',
    })

    // Subsequent open with no further rollout writes is a no-op.
    await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(3)
  })

  it('auto-resyncs on window focus return without losing baseline during live close', async () => {
    let entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const codex = createFakeCodexConnection({ getEntries: () => entries })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager({ connection: codex.connection, threads: threads.store })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'codex',
      projectPath: repo,
      acpSessionId: THREAD_ID,
    })
    await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(1)

    // Showing the focused session when unchanged triggers no extra replay.
    sessions.show([imported.id], 'win-1', true)
    await vi.waitFor(() => expect(codex.loadCalls).toHaveLength(1))

    // Blur window -> external CLI writes turn 2 -> refocus window -> auto-replays turn 2.
    sessions.show([imported.id], 'win-1', false)
    await writeRolloutTurn(2, 'External after blur', 'External reply after blur')
    entries = [
      ...entries,
      ...makeTurnEntries(2, 'External after blur', 'External reply after blur'),
    ]

    sessions.show([imported.id], 'win-1', true)
    await vi.waitFor(() => expect(codex.loadCalls).toHaveLength(2), { timeout: 10_000 })

    const snap = await sessions.open(imported.id)
    expect(snap.entries).toHaveLength(4)
    expect(snap.entries[3]).toMatchObject({
      kind: 'agent',
      markdown: 'External reply after blur',
    })
    // Refocusing again without further external writes is a no-op.
    sessions.show([imported.id], 'win-1', false)
    sessions.show([imported.id], 'win-1', true)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(codex.loadCalls).toHaveLength(2)
  })

  it('auto-resyncs before sending via prompt, queue, and sendFromTool (both live and closed)', async () => {
    let entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    let turnNum = 1
    const codex = createFakeCodexConnection({
      getEntries: () => entries,
      onPrompt: async (_sessionId, text, target) => {
        turnNum += 1
        const reply = `Kettu reply to ${text}`
        await writeRolloutTurn(turnNum, text, reply)
        entries = [...entries, ...makeTurnEntries(turnNum, text, reply)]
        target?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: target.context().nextId(),
                markdown: reply,
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      },
    })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager({ connection: codex.connection, threads: threads.store })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'codex',
      projectPath: repo,
      acpSessionId: THREAD_ID,
    })
    await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(1)

    // 1. Live session: external CLI appends turn 2 -> user sends via queue() -> resyncs first.
    turnNum += 1
    await writeRolloutTurn(turnNum, 'CLI before queue', 'CLI reply before queue')
    entries = [
      ...entries,
      ...makeTurnEntries(turnNum, 'CLI before queue', 'CLI reply before queue'),
    ]

    await sessions.queue(imported.id, [{ type: 'text', text: 'Kettu queued follow-up' }])
    await vi.waitFor(() => expect(codex.promptTexts).toContain('Kettu queued follow-up'), {
      timeout: 10_000,
    })
    // The text is recorded as the turn starts; its reply is there once the turn has ended.
    const turnEnded = () =>
      vi.waitFor(() => expect(sessions.summary(imported.id).status).toBe('ready'))
    await turnEnded()
    expect(codex.loadCalls).toHaveLength(2)

    const afterQueue = await sessions.open(imported.id)
    const afterQueueTexts = afterQueue.entries.map((entry) =>
      entry.kind === 'agent' ? entry.markdown : entry.kind === 'user' ? entry.content[0] : null,
    )
    expect(afterQueueTexts).toContain('CLI reply before queue')
    expect(afterQueueTexts).toContain('Kettu reply to Kettu queued follow-up')

    // 2. Sending again immediately with no external write does NOT trigger loadSession.
    await sessions.prompt(imported.id, [{ type: 'text', text: 'Kettu unchanged prompt' }])
    await vi.waitFor(() => expect(codex.promptTexts).toContain('Kettu unchanged prompt'), {
      timeout: 10_000,
    })
    await turnEnded()
    expect(codex.loadCalls).toHaveLength(2)

    // 3. Closed session: external CLI appends turn -> sendFromTool() resyncs before sending.
    await sessions.close(imported.id)
    turnNum += 1
    await writeRolloutTurn(turnNum, 'CLI before tool send', 'CLI reply before tool send')
    entries = [
      ...entries,
      ...makeTurnEntries(turnNum, 'CLI before tool send', 'CLI reply before tool send'),
    ]

    await sessions.sendFromTool(
      imported.id,
      'Tool follow-up',
      { sessionId: 'caller-1', title: 'Caller' },
      false,
    )
    await vi.waitFor(() => expect(codex.promptTexts).toContain('Tool follow-up'), {
      timeout: 10_000,
    })
    expect(codex.loadCalls).toHaveLength(3)
    const afterTool = await sessions.open(imported.id)
    expect(
      afterTool.entries.some(
        (entry) => entry.kind === 'agent' && entry.markdown === 'CLI reply before tool send',
      ),
    ).toBe(true)
  })

  it('handles Codex single-writer lock errors gracefully on open, focus, and pre-send without losing sync, and recovers on retry', async () => {
    let entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    let locked = false
    const lockErrorMessage = t('codex.heldElsewhere')
    const codex = createFakeCodexConnection({
      getEntries: () => entries,
      onLoad: async () => {
        if (locked) {
          throw new AgentRequestError('agent_error', lockErrorMessage, -32600)
        }
      },
    })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager({ connection: codex.connection, threads: threads.store })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'codex',
      projectPath: repo,
      acpSessionId: THREAD_ID,
    })
    await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(1)

    // External CLI writes turn 2 while still holding the writer lock -> open fails cleanly.
    await writeRolloutTurn(2, 'Turn 2 locked', 'Reply 2 locked')
    entries = [...entries, ...makeTurnEntries(2, 'Turn 2 locked', 'Reply 2 locked')]
    locked = true

    const failedOnOpen = await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(2)
    expect(failedOnOpen.session.status).toBe('failed')
    expect(failedOnOpen.session.error?.message).toBe(lockErrorMessage)
    // Prior cached turns stay visible instead of blanking out the thread.
    expect(failedOnOpen.entries).toHaveLength(2)
    expect(failedOnOpen.entries[1]).toMatchObject({ kind: 'agent', markdown: 'Reply 1' })

    // Pre-send while still failed reports the lock error cleanly without sending a prompt.
    await expect(
      sessions.queue(imported.id, [{ type: 'text', text: 'Should wait for retry' }]),
    ).rejects.toMatchObject({
      code: 'busy',
      message: expect.stringContaining(lockErrorMessage),
    })
    expect(codex.promptTexts).toHaveLength(0)

    // Once external CLI exits and lock clears, retry replays turn 1 + turn 2 and restores ready.
    locked = false
    await sessions.retry(imported.id)
    const recovered = await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(3)
    expect(recovered.session.status).toBe('ready')
    expect(recovered.session.error).toBeNull()
    expect(recovered.entries).toHaveLength(4)
    expect(recovered.entries[3]).toMatchObject({ kind: 'agent', markdown: 'Reply 2 locked' })

    // Focus resync hitting a writer lock enters retryable failed state cleanly and recovers on retry.
    sessions.show([imported.id], 'win-1', false)
    await writeRolloutTurn(3, 'Turn 3 focus lock', 'Reply 3 focus lock')
    entries = [...entries, ...makeTurnEntries(3, 'Turn 3 focus lock', 'Reply 3 focus lock')]
    locked = true

    sessions.show([imported.id], 'win-1', true)
    await vi.waitFor(
      async () => expect((await sessions.open(imported.id)).session.status).toBe('failed'),
      { timeout: 10_000 },
    )
    const failedOnFocus = await sessions.open(imported.id)
    expect(failedOnFocus.session.error?.message).toBe(lockErrorMessage)
    expect(failedOnFocus.entries).toHaveLength(4)

    locked = false
    await sessions.retry(imported.id)
    const recoveredFocus = await sessions.open(imported.id)
    expect(recoveredFocus.session.status).toBe('ready')
    expect(recoveredFocus.entries).toHaveLength(6)
    expect(recoveredFocus.entries[5]).toMatchObject({
      kind: 'agent',
      markdown: 'Reply 3 focus lock',
    })

    // Pre-send hitting a writer lock on an idle session fails cleanly without sending a prompt.
    await writeRolloutTurn(4, 'Turn 4 presend lock', 'Reply 4 presend lock')
    entries = [...entries, ...makeTurnEntries(4, 'Turn 4 presend lock', 'Reply 4 presend lock')]
    locked = true

    await expect(
      sessions.prompt(imported.id, [{ type: 'text', text: 'Blocked pre-send' }]),
    ).rejects.toMatchObject({
      code: 'busy',
      message: expect.stringContaining(lockErrorMessage),
    })
    expect(codex.promptTexts).toHaveLength(0)

    locked = false
    await sessions.retry(imported.id)
    const recoveredPreSend = await sessions.open(imported.id)
    expect(recoveredPreSend.session.status).toBe('ready')
    expect(recoveredPreSend.entries).toHaveLength(8)
    expect(recoveredPreSend.entries[7]).toMatchObject({
      kind: 'agent',
      markdown: 'Reply 4 presend lock',
    })
  })

  it('resyncs external writes before resending when retry recovers from a resumeSession lock failure', async () => {
    let entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    let resumeLocked = true
    const lockErrorMessage = t('codex.heldElsewhere')
    const codex = createFakeCodexConnection({
      getEntries: () => entries,
      onResume: async () => {
        if (resumeLocked) {
          throw new AgentRequestError('agent_error', lockErrorMessage, -32600)
        }
      },
    })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager({ connection: codex.connection, threads: threads.store })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'codex',
      projectPath: repo,
      acpSessionId: THREAD_ID,
    })
    await sessions.open(imported.id)
    await sessions.close(imported.id)

    // External CLI holds lock without having written yet -> prompt fails in failConnect.
    await sessions.prompt(imported.id, [{ type: 'text', text: 'Follow up after lock' }])
    await vi.waitFor(
      async () => expect((await sessions.open(imported.id)).session.status).toBe('failed'),
      { timeout: 10_000 },
    )
    expect(codex.promptTexts).toHaveLength(0)

    // External CLI finishes writing turn 2 and releases the lock before the user clicks Retry.
    await writeRolloutTurn(2, 'Written while locked', 'Reply while locked')
    entries = [...entries, ...makeTurnEntries(2, 'Written while locked', 'Reply while locked')]
    resumeLocked = false

    await sessions.retry(imported.id)
    await vi.waitFor(() => expect(codex.promptTexts).toEqual(['Follow up after lock']), {
      timeout: 10_000,
    })
    const snap = await sessions.open(imported.id)
    expect(
      snap.entries.some(
        (entry) => entry.kind === 'agent' && entry.markdown === 'Reply while locked',
      ),
    ).toBe(true)
    expect(
      snap.entries.some(
        (entry) => entry.kind === 'agent' && entry.markdown === 'Reply to Follow up after lock',
      ),
    ).toBe(true)
  })

  it('backfills baseline without spurious replay for legacy cached Codex sessions unless rollout mtime is newer', async () => {
    let entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const codex = createFakeCodexConnection({ getEntries: () => entries })
    const threads = createMemoryThreadStore()
    const nowMs = 1_800_000_000_000

    // Seed a legacy cached session record that has no outsideTail yet.
    const { sessions, file } = buildManager({
      connection: codex.connection,
      threads: threads.store,
      now: () => nowMs,
    })
    await sessions.load()
    const imported = await sessions.importSession({
      agentId: 'codex',
      projectPath: repo,
      acpSessionId: THREAD_ID,
    })
    await sessions.open(imported.id)
    await sessions.close(imported.id)
    await sessions.flush()

    // Strip outsideTail from sessions.json to simulate upgrading from a prior version.
    const raw = await file.load()
    expect(raw?.sessions).toHaveLength(1)
    delete raw!.sessions[0]!.outsideTail
    raw!.sessions[0]!.updatedAt = nowMs
    await file.save(raw!)

    // Set rollout mtime older than updatedAt -> reload & open must backfill baseline with 0 replays.
    const older = new Date(nowMs - 60_000)
    await utimes(rolloutFile, older, older)

    const second = buildManager({
      connection: codex.connection,
      threads: threads.store,
      now: () => nowMs,
    })
    await second.sessions.load()
    const loadsBefore = codex.loadCalls.length
    await second.sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(loadsBefore)

    // Now strip outsideTail again and make rollout mtime newer than updatedAt -> must replay.
    await second.sessions.close(imported.id)
    await second.sessions.flush()
    const raw2 = await file.load()
    delete raw2!.sessions[0]!.outsideTail
    raw2!.sessions[0]!.updatedAt = nowMs - 60_000
    await file.save(raw2!)
    await writeRolloutTurn(2, 'Newer rollout turn', 'Newer rollout reply')
    entries = [...entries, ...makeTurnEntries(2, 'Newer rollout turn', 'Newer rollout reply')]
    const newer = new Date(nowMs + 60_000)
    await utimes(rolloutFile, newer, newer)

    const third = buildManager({
      connection: codex.connection,
      threads: threads.store,
      now: () => nowMs,
    })
    await third.sessions.load()
    const snap = await third.sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(loadsBefore + 1)
    expect(snap.entries).toHaveLength(4)
    expect(snap.entries[3]).toMatchObject({ kind: 'agent', markdown: 'Newer rollout reply' })
  })

  it('does not interrupt an actively running Codex turn on refocus or open', async () => {
    const entries: ThreadEntry[] = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const turnGate = deferred<void>()
    const turnStarted = deferred<void>()
    const codex = createFakeCodexConnection({
      getEntries: () => entries,
      onPrompt: async (_sessionId, text, target) => {
        turnStarted.resolve()
        await turnGate.promise
        target?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: target.context().nextId(),
                markdown: `Finished ${text}`,
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      },
    })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager({ connection: codex.connection, threads: threads.store })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'codex',
      projectPath: repo,
      acpSessionId: THREAD_ID,
    })
    await sessions.open(imported.id)
    expect(codex.loadCalls).toHaveLength(1)

    await sessions.prompt(imported.id, [{ type: 'text', text: 'Long running turn' }])
    await turnStarted.promise

    // Even if rollout bytes appear mid-turn (written by Codex itself), focus/open must NOT reload.
    await writeRolloutTurn(2, 'Mid-turn flush', 'Partial flush')
    sessions.show([imported.id], 'win-1', false)
    sessions.show([imported.id], 'win-1', true)
    const duringTurn = await sessions.open(imported.id)
    expect(duringTurn.session.status).toBe('running')
    expect(codex.loadCalls).toHaveLength(1)

    turnGate.resolve()
    await vi.waitFor(
      async () => expect((await sessions.open(imported.id)).session.status).toBe('ready'),
      { timeout: 10_000 },
    )
    expect(codex.loadCalls).toHaveLength(1)
  })
})

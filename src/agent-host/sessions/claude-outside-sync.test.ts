// Tests for resyncing Claude Code sessions continued from external sdk-cli clients (#11818).

import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigOption, Patch, PatchBatch, StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, SessionSetup, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { claudeOutside } from '../outside-sessions'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'
import type { StoredThread, ThreadPage, ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'

const CLAUDE_SESSION_ID = '11111111-2222-3333-4444-555555555555'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function claudeDefaults(): ConfigOption[] {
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

function encodeClaudeProjectDir(projectPath: string): string {
  return projectPath.replace(/[^a-zA-Z0-9]/g, '-')
}

let tempRoot = ''
let repo = ''
let claudeConfigDir = ''
let transcriptFile = ''
let sessionsLockDir = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), 'kettu-claude-outside-'))
  repo = path.join(tempRoot, 'repo')
  claudeConfigDir = path.join(tempRoot, 'claude-config')
  const projectTranscriptDir = path.join(claudeConfigDir, 'projects', encodeClaudeProjectDir(repo))
  sessionsLockDir = path.join(claudeConfigDir, 'sessions')
  await mkdir(repo, { recursive: true })
  await mkdir(projectTranscriptDir, { recursive: true })
  await mkdir(sessionsLockDir, { recursive: true })
  transcriptFile = path.join(projectTranscriptDir, `${CLAUDE_SESSION_ID}.jsonl`)
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const mgr of created) mgr.shutdown()
  await Promise.all(created.map((mgr) => mgr.flush()))
  await rm(tempRoot, { recursive: true, force: true })
})

function setupHarness(options: {
  getEntries: () => ThreadEntry[]
  promptGate?: () => Promise<{ stopReason: StopReason }>
  memoryStore?: ReturnType<typeof createMemoryThreadStore>
  /** The login shell's read, which says where Claude Code keeps its files. */
  shell?: Promise<void>
}) {
  const memory = options.memoryStore ?? createMemoryThreadStore()
  const targets = new Map<string, SessionTarget>()
  const loadCalls: string[] = []
  const resumeCalls: string[] = []
  /** What reached the agent, in order. */
  const agentCalls: ('load' | 'prompt')[] = []
  const patches: Patch[] = []
  let shell = options.shell ?? null
  void shell?.then(() => {
    shell = null
  })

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
    async newSession() {
      return { sessionId: CLAUDE_SESSION_ID, config: claudeDefaults() }
    },
    async loadSession(sessionId: string): Promise<SessionSetup> {
      loadCalls.push(sessionId)
      agentCalls.push('load')
      const target = targets.get(sessionId)
      if (target) {
        for (const entry of options.getEntries()) {
          target.apply({ patches: [{ op: 'entry.add', entry }], effects: [] })
        }
      }
      return { config: claudeDefaults() }
    },
    async resumeSession(sessionId: string): Promise<SessionSetup> {
      resumeCalls.push(sessionId)
      return { config: claudeDefaults() }
    },
    async closeSession() {},
    async setConfigOption() {
      return claudeDefaults()
    },
    async prompt(): Promise<{ stopReason: StopReason }> {
      agentCalls.push('prompt')
      if (options.promptGate) return options.promptGate()
      return { stopReason: 'end_turn' }
    },
    async steer() {
      return 'promptRequired' as const
    },
    async cancel() {},
  } as unknown as AgentConnection

  const capabilities = {
    steering: false,
    stepSteering: false,
    listSessions: false,
    loadSession: true,
    resumeSession: true,
    closeSession: true,
  }
  const runtime = {
    agentId: 'claude-code' as const,
    kettu: false,
    init: { capabilities },
    connection,
  }
  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Claude Code',
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_agentId: string, config: unknown[]) => config,
    status: () => ({ id: 'claude-code', name: 'Claude Code', capabilities, limits: [] }),
    whileOpening: (_agentId: string, start: Promise<unknown>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    authRequired: () => {},
    offersFullAccess: () => true,
    hasContext: () => false,
    refreshLimits: async () => {},
  } as unknown as AgentManager

  const events = new Proxy(
    {},
    {
      get(_target, name) {
        if (name === 'patches') return (batch: PatchBatch) => void patches.push(...batch.patches)
        return () => {}
      },
    },
  ) as unknown as SessionEvents

  const outside = claudeOutside({
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    home: tempRoot,
    env: async () => {
      await shell
      return { CLAUDE_CONFIG_DIR: claudeConfigDir }
    },
    waiting: () => shell,
    ownPids: () => new Set(),
    log: () => {},
  })

  const sessions = new SessionManager({
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    agents,
    projects: {
      list: () => [{ path: repo, name: 'repo' }],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false, removeIfEmpty: async () => {} } as unknown as ScratchFolders,
    file: sessionsFile(tempRoot, () => {}),
    returned: returnedFile(tempRoot, () => {}),
    portOpen: () => false,
    threads: memory.store,
    outside,
    reportsDir: path.join(tempRoot, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events,
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
  })
  managers.push(sessions)

  return { sessions, memory, loadCalls, resumeCalls, agentCalls, patches }
}

/** A stored session of Claude Code's, as an earlier run of the host left it. */
async function storedSession(id: string, entries: readonly ThreadEntry[]) {
  const memory = createMemoryThreadStore()
  await memory.store.write(id, {
    head: { agentId: 'claude-code', acpSessionId: CLAUDE_SESSION_ID },
    replace: true,
    session: {
      title: 'Stored session',
      config: claudeDefaults(),
      commands: [],
      usage: null,
      subagent: null,
      context: null,
      sideChat: null,
      speed: null,
      lastRequest: null,
    },
    entries: entries.map((entry, pos) => ({ pos, entry })),
    setAside: [],
  })
  const file = sessionsFile(tempRoot, () => {})
  file.save({
    version: 1,
    sessions: [
      {
        id,
        agentId: 'claude-code',
        acpSessionId: CLAUDE_SESSION_ID,
        projectPath: repo,
        parentId: null,
        origin: 'user',
        title: 'Stored session',
        description: null,
        createdAt: 1_000,
        updatedAt: 1_500,
        lastViewedAt: 1_500,
        branch: null,
        hasMessages: true,
      },
    ],
  })
  await file.flush()
  return memory
}

function transcriptMessage(uuid: string, type: 'user' | 'assistant', entrypoint: string): string {
  return JSON.stringify({
    type,
    uuid,
    entrypoint,
    message: { role: type, content: uuid },
  })
}

describe('Claude Code outside-write resync for sdk-cli sessions (#11818)', () => {
  it('replays a legacy session without outsideTail once after sdk-cli writes, preserving Kettu notices and plans without duplicating messages', async () => {
    const initialEntries: ThreadEntry[] = [
      { kind: 'user', id: '1', content: [{ type: 'text', text: 'First prompt' }], at: 1_000 },
      { kind: 'agent', id: '2', markdown: 'First reply', attachments: [], streaming: false },
      {
        kind: 'notice',
        id: '3',
        severity: 'info',
        title: 'Kettu notice kept across replay',
        after: '2',
      },
      {
        kind: 'plan',
        id: '4',
        items: [{ content: 'Step 1', status: 'in_progress', priority: 'medium' }],
      },
    ]
    const updatedEntries: ThreadEntry[] = [
      { kind: 'user', id: '1', content: [{ type: 'text', text: 'First prompt' }], at: 1_000 },
      { kind: 'agent', id: '2', markdown: 'First reply', attachments: [], streaming: false },
      {
        kind: 'plan',
        id: '4',
        items: [{ content: 'Step 1', status: 'in_progress', priority: 'medium' }],
      },
      {
        kind: 'user',
        id: '5',
        content: [{ type: 'text', text: 'Continued in sdk-cli' }],
        at: 2_000,
      },
      { kind: 'agent', id: '6', markdown: 'Reply from sdk-cli', attachments: [], streaming: false },
    ]

    // Transcript in temp folder now ends with a message written by an external sdk-cli client.
    await writeFile(
      transcriptFile,
      [
        transcriptMessage('uuid-1', 'user', 'kettu'),
        transcriptMessage('uuid-2', 'assistant', 'kettu'),
        transcriptMessage('uuid-3', 'user', 'sdk-cli'),
        transcriptMessage('uuid-4', 'assistant', 'sdk-cli'),
      ].join('\n') + '\n',
    )

    // Seed a legacy stored session with NO outsideTail recorded yet.
    const memory = createMemoryThreadStore()
    const head = { agentId: 'claude-code' as const, acpSessionId: CLAUDE_SESSION_ID }
    await memory.store.write('sess-legacy', {
      head,
      replace: true,
      session: {
        title: 'Imported Claude session',
        config: claudeDefaults(),
        commands: [],
        usage: null,
        subagent: null,
        context: null,
        sideChat: null,
        speed: null,
        lastRequest: null,
      },
      entries: initialEntries.map((entry, pos) => ({ pos, entry })),
      setAside: [],
    })
    const sf = sessionsFile(tempRoot, () => {})
    sf.save({
      version: 1,
      sessions: [
        {
          id: 'sess-legacy',
          agentId: 'claude-code',
          acpSessionId: CLAUDE_SESSION_ID,
          projectPath: repo,
          parentId: null,
          origin: 'user',
          title: 'Imported Claude session',
          description: null,
          createdAt: 1_000,
          updatedAt: 1_500,
          lastViewedAt: 1_500,
          branch: null,
          hasMessages: true,
        },
      ],
    })
    await sf.flush()

    const h = setupHarness({ getEntries: () => updatedEntries, memoryStore: memory })
    await h.sessions.load()

    // First open detects sdk-cli tail change and replays once.
    const first = await h.sessions.open('sess-legacy')
    expect(h.loadCalls).toHaveLength(1)
    const entries = first.entries
    const userTexts = entries
      .filter((e) => e.kind === 'user')
      .map((e) => e.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
    const agentTexts = entries.filter((e) => e.kind === 'agent').map((e) => e.markdown)
    expect(userTexts).toEqual(['First prompt', 'Continued in sdk-cli'])
    expect(agentTexts).toEqual(['First reply', 'Reply from sdk-cli'])
    expect(
      entries.some((e) => e.kind === 'notice' && e.title === 'Kettu notice kept across replay'),
    ).toBe(true)
    expect(entries.some((e) => e.kind === 'plan')).toBe(true)

    // Opening again while live does NOT replay a second time.
    const second = await h.sessions.open('sess-legacy')
    expect(h.loadCalls).toHaveLength(1)
    expect(second.entries.filter((e) => e.kind === 'user')).toHaveLength(2)

    // After closing and reopening, outsideTail was recorded so it STILL does not replay again.
    await h.sessions.close('sess-legacy')
    const third = await h.sessions.open('sess-legacy')
    expect(h.loadCalls).toHaveLength(1)
    expect(third.entries.filter((e) => e.kind === 'user')).toHaveLength(2)
  })

  it('does not replay while a turn is actively running in Kettu', async () => {
    const promptDone = deferred<{ stopReason: StopReason }>()
    const entries: ThreadEntry[] = [
      { kind: 'user', id: '1', content: [{ type: 'text', text: 'Initial' }], at: 1_000 },
      { kind: 'agent', id: '2', markdown: 'Initial reply', attachments: [], streaming: false },
    ]
    await writeFile(
      transcriptFile,
      [
        transcriptMessage('uuid-1', 'user', 'kettu'),
        transcriptMessage('uuid-2', 'assistant', 'kettu'),
      ].join('\n') + '\n',
    )

    const h = setupHarness({
      getEntries: () => entries,
      promptGate: () => promptDone.promise,
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      title: 'Running session',
      prompt: [{ type: 'text', text: 'Run work' }],
    })
    expect(h.sessions.summary(created.id).status).toBe('running')

    // Even if an sdk-cli entry appears in the JSONL while Kettu is running a turn, open() must not replay.
    await appendFile(transcriptFile, `${transcriptMessage('uuid-3', 'assistant', 'sdk-cli')}\n`)
    await h.sessions.open(created.id)
    expect(h.loadCalls).toHaveLength(0)

    promptDone.resolve({ stopReason: 'end_turn' })
    await h.sessions.flush()
  })

  it('treats an alive sdk-cli process as holding the session and replays once it exits', async () => {
    const initialEntries: ThreadEntry[] = [
      { kind: 'user', id: '1', content: [{ type: 'text', text: 'First prompt' }], at: 1_000 },
      { kind: 'agent', id: '2', markdown: 'First reply', attachments: [], streaming: false },
    ]
    const updatedEntries: ThreadEntry[] = [
      ...initialEntries,
      {
        kind: 'user',
        id: '3',
        content: [{ type: 'text', text: 'External sdk-cli prompt' }],
        at: 2_000,
      },
      {
        kind: 'agent',
        id: '4',
        markdown: 'External sdk-cli reply',
        attachments: [],
        streaming: false,
      },
    ]
    await writeFile(
      transcriptFile,
      [
        transcriptMessage('uuid-1', 'user', 'kettu'),
        transcriptMessage('uuid-2', 'assistant', 'kettu'),
        transcriptMessage('uuid-3', 'user', 'sdk-cli'),
        transcriptMessage('uuid-4', 'assistant', 'sdk-cli'),
      ].join('\n') + '\n',
    )
    const holderFile = path.join(sessionsLockDir, `${process.pid}.json`)
    await writeFile(
      holderFile,
      JSON.stringify({
        pid: process.pid,
        sessionId: CLAUDE_SESSION_ID,
        entrypoint: 'sdk-cli',
        status: 'busy',
      }),
    )

    const memory = createMemoryThreadStore()
    await memory.store.write('sess-held', {
      head: { agentId: 'claude-code', acpSessionId: CLAUDE_SESSION_ID },
      replace: true,
      session: {
        title: 'Held Claude session',
        config: claudeDefaults(),
        commands: [],
        usage: null,
        subagent: null,
        context: null,
        sideChat: null,
        speed: null,
        lastRequest: null,
      },
      entries: initialEntries.map((entry, pos) => ({ pos, entry })),
      setAside: [],
    })
    const sf = sessionsFile(tempRoot, () => {})
    sf.save({
      version: 1,
      sessions: [
        {
          id: 'sess-held',
          agentId: 'claude-code',
          acpSessionId: CLAUDE_SESSION_ID,
          projectPath: repo,
          parentId: null,
          origin: 'user',
          title: 'Held Claude session',
          description: null,
          createdAt: 1_000,
          updatedAt: 1_500,
          lastViewedAt: 1_500,
          branch: null,
          hasMessages: true,
        },
      ],
    })
    await sf.flush()

    const h = setupHarness({ getEntries: () => updatedEntries, memoryStore: memory })
    await h.sessions.load()

    // While the sdk-cli process holds the session, Kettu marks heldOutside and does not replay.
    const whileHeld = await h.sessions.open('sess-held')
    expect(whileHeld.session.heldOutside).toBe(true)
    expect(h.loadCalls).toHaveLength(0)

    // Once the sdk-cli process exits and removes its lock file, Kettu replays once.
    await rm(holderFile)
    await h.sessions.close('sess-held')
    const afterRelease = await h.sessions.open('sess-held')
    expect(afterRelease.session.heldOutside).not.toBe(true)
    expect(h.loadCalls).toHaveLength(1)
  })
})

describe('A stored session shown while the login shell is still read', () => {
  const stored: ThreadEntry[] = [
    { kind: 'user', id: '1', content: [{ type: 'text', text: 'First prompt' }], at: 1_000 },
    { kind: 'agent', id: '2', markdown: 'First reply', attachments: [], streaming: false },
  ]
  const continued: ThreadEntry[] = [
    ...stored,
    { kind: 'user', id: '3', content: [{ type: 'text', text: 'In the terminal' }], at: 2_000 },
    { kind: 'agent', id: '4', markdown: 'Terminal reply', attachments: [], streaming: false },
  ]

  it('sends nothing to the agent before it has what a terminal wrote', async () => {
    await writeFile(
      transcriptFile,
      [
        transcriptMessage('uuid-1', 'user', 'kettu'),
        transcriptMessage('uuid-2', 'assistant', 'kettu'),
        transcriptMessage('uuid-3', 'user', 'cli'),
        transcriptMessage('uuid-4', 'assistant', 'cli'),
      ].join('\n') + '\n',
    )
    const shell = deferred<void>()
    const h = setupHarness({
      getEntries: () => continued,
      memoryStore: await storedSession('sess-early', stored),
      shell: shell.promise,
    })
    await h.sessions.load()

    const shown = await h.sessions.openStored('sess-early')
    expect(shown?.entries.map((entry) => entry.id)).toEqual(['1', '2'])

    const sent = h.sessions.prompt('sess-early', [{ type: 'text', text: 'Go on' }])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.agentCalls).toEqual([])

    shell.resolve()
    await sent
    await vi.waitFor(() => expect(h.agentCalls).toContain('prompt'))
    expect(h.agentCalls).toEqual(['load', 'prompt'])
    const { entries } = await h.sessions.snapshot('sess-early')
    expect(entries.filter((entry) => entry.kind === 'user')).toHaveLength(3)
  })

  it('says that a terminal has the session as soon as that can be told', async () => {
    await writeFile(transcriptFile, `${transcriptMessage('uuid-1', 'user', 'kettu')}\n`)
    await writeFile(
      path.join(sessionsLockDir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: CLAUDE_SESSION_ID, entrypoint: 'cli' }),
    )
    const shell = deferred<void>()
    const h = setupHarness({
      getEntries: () => stored,
      memoryStore: await storedSession('sess-held', stored),
      shell: shell.promise,
    })
    await h.sessions.load()
    // As a client that only follows the session, without saying that it shows it.
    h.sessions.watch('sess-held', 'phone')

    const shown = await h.sessions.openStored('sess-held')
    expect(shown?.entries).toHaveLength(2)
    expect(shown?.session.heldOutside).not.toBe(true)

    shell.resolve()
    await vi.waitFor(() =>
      expect(h.patches).toContainEqual(
        expect.objectContaining({
          op: 'session.update',
          changes: expect.objectContaining({ heldOutside: true }),
        }),
      ),
    )
    // From now on the session opens as ever, with who has it.
    expect(await h.sessions.openStored('sess-held')).toBeNull()
    expect((await h.sessions.open('sess-held')).session.heldOutside).toBe(true)
  })
})

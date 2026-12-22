import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentSessionHooks } from '../agent-manager/deps'
import type { AgentConnection } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents, SessionManagerDeps } from './deps'
import { JsonFile, parseSessionsFile, returnedFile, type SessionsFile } from '../storage'

const WINDOW = 'window-1'
const PHONE = 'phone-1'

// Antigravity's harness takes an agent without models for broken and retries its turns.
const CONFIG: ConfigOption[] = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'gemini-4-neon',
    choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
  },
]

let dir: string
let managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-manual-unread-'))
  managers = []
})

afterEach(async () => {
  for (const sessions of managers.splice(0)) {
    sessions.shutdown()
    await sessions.flush()
  }
  await rm(dir, { recursive: true, force: true })
})

/** A manager over the test's own sessions file, so a second one is the app started again. */
function host() {
  let settle: { resolve(): void; reject(error: unknown): void } | null = null
  let started = 0
  const connection: Partial<AgentConnection> = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    rootOf: (id: string) => id,
    register: () => {},
    unregister: () => {},
    newSession: async () => ({ sessionId: `acp-${++started}`, config: CONFIG }),
    prompt: () =>
      new Promise((resolve, reject) => {
        settle = {
          resolve: () => resolve({ stopReason: 'end_turn', tokens: null, models: [] }),
          reject,
        }
      }),
    cancel: async () => {},
    closeSession: async () => {},
    close: () => {},
  }
  const init = {
    capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
  }
  const agents = {
    hooks: null as AgentSessionHooks | null,
    has: () => true,
    name: () => 'Google Antigravity',
    assertEnabled: () => {},
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_agentId: AgentId, config: unknown[]) => config,
    status: () => ({ ...init, limits: [] }),
    whileOpening: (_agentId: AgentId, start: Promise<unknown>) => start,
    runtime: () => null,
    ensureReady: async () => ({
      agentId: 'antigravity' as AgentId,
      connection: connection as AgentConnection,
      init,
      kettu: false,
    }),
    exitContext: () => ({ info: null, stderr: '' }),
    signedIn: () => {},
    authRequired: () => {},
    context: () => false,
    contextEstimates: () => false,
    usesRouter: () => false,
  } as unknown as AgentManager
  const file = new JsonFile<SessionsFile>({
    file: path.join(dir, 'state', 'sessions.json'),
    version: 1,
    migrations: {},
    parse: parseSessionsFile,
    empty: () => ({ version: 1, sessions: [] }),
    log: () => {},
    debounceMs: 0,
  })
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file,
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as unknown as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
    timings: { flushMs: 0 },
  } satisfies SessionManagerDeps)
  managers.push(sessions)

  /** Runs a turn to its end, or to its failure; `during` acts while it runs. */
  async function turn(sessionId: string, error?: Error, during?: () => void): Promise<void> {
    settle = null
    await sessions.prompt(sessionId, [{ type: 'text', text: 'hello' }], WINDOW)
    await vi.waitFor(() => expect(settle).not.toBeNull())
    during?.()
    if (error) settle!.reject(error)
    else settle!.resolve()
    await vi.waitFor(() => expect(sessions.summary(sessionId).status).not.toBe('running'))
  }

  return { sessions, file, turn }
}

/** A host with a session that ran one turn in view of the window. */
async function shownSession() {
  const h = host()
  await h.sessions.load()
  const { id } = await h.sessions.create({ agentId: 'antigravity', projectPath: '/repo' }, WINDOW)
  h.sessions.show([id], WINDOW, true, [id])
  await h.sessions.open(id)
  await h.turn(id)
  expect(h.sessions.summary(id).attention).toBe('none')
  return { ...h, id, look: () => h.sessions.summary(id) }
}

const UNREAD = { attention: 'unread', manualUnread: true }

describe("the user's own unread mark", () => {
  it('stays on a session in view through a reply and the window coming back', async () => {
    const { sessions, turn, id, look } = await shownSession()
    sessions.markUnread(id, true, true)
    expect(look()).toMatchObject(UNREAD)

    await turn(id)
    expect(look()).toMatchObject(UNREAD)

    // The window loses the focus and gets it back, then hides and returns.
    sessions.show([id], WINDOW, false, [])
    sessions.show([id], WINDOW, true, [])
    sessions.show([], WINDOW)
    sessions.show([id], WINDOW, true, [])
    expect(look()).toMatchObject(UNREAD)

    sessions.show([], WINDOW)
    sessions.show([id], WINDOW, true, [id])
    expect(look().attention).toBe('none')
    expect(look().manualUnread).toBeUndefined()
  })

  it('ends when the user writes in the session', async () => {
    const { sessions, id, look } = await shownSession()
    sessions.markUnread(id, true, true)
    sessions.dropUnreadMark(id)
    expect(look().attention).toBe('none')
  })

  it('leaves unread that nobody marked to being in view', async () => {
    const { sessions, turn, id, look } = await shownSession()
    sessions.show([], WINDOW)
    await turn(id)
    expect(look().attention).toBe('unread')
    expect(look().manualUnread).toBeUndefined()
    sessions.show([id], WINDOW, true, [])
    expect(look().attention).toBe('none')
  })

  it('counts a session that comes into view as opened for a client that does not say', async () => {
    const { sessions, id, look } = await shownSession()
    sessions.markUnread(id, true, true)
    sessions.show([id], WINDOW)
    expect(look()).toMatchObject(UNREAD)
    sessions.show([id], PHONE)
    expect(look().attention).toBe('none')
  })

  it('waits under a failure and shows once that was seen', async () => {
    const { sessions, turn, id, look } = await shownSession()
    sessions.show([], WINDOW)
    await turn(id, new Error('The model refused the request'))
    expect(look().attention).toBe('error')

    sessions.markUnread(id, true, true)
    expect(look()).toMatchObject({ attention: 'error', manualUnread: true })

    // Opening it sees the failure; the mark it hid shows until the next opening.
    sessions.show([id], WINDOW, true, [id])
    expect(look()).toMatchObject(UNREAD)
    sessions.show([], WINDOW)
    sessions.show([id], WINDOW, true, [id])
    expect(look().attention).toBe('none')
  })

  it('can be taken back under a failure without counting that as seen', async () => {
    const { sessions, turn, id, look } = await shownSession()
    sessions.show([], WINDOW)
    await turn(id, new Error('The model refused the request'))
    sessions.markUnread(id, true, true)
    sessions.markUnread(id, false, true)
    expect(look().attention).toBe('error')
    expect(look().manualUnread).toBeUndefined()
  })

  it('is kept from an agent that marks the session read', async () => {
    const { sessions, id, look } = await shownSession()
    sessions.markUnread(id, true, true)
    expect(() => sessions.markReadFromTool(id)).toThrow('marked')
    expect(look()).toMatchObject(UNREAD)
  })

  it('survives a restart that shows the session again', async () => {
    const first = await shownSession()
    first.sessions.markUnread(first.id, true, true)
    await first.file.flushWritten()

    const { sessions } = host()
    await sessions.load()
    sessions.show([first.id], WINDOW, true, [])
    expect(sessions.summary(first.id)).toMatchObject(UNREAD)
  })

  it('set while a turn runs is still there once it ends', async () => {
    const { sessions, turn, id, look } = await shownSession()
    await turn(id, undefined, () => {
      expect(look().status).toBe('running')
      sessions.markUnread(id, true, true)
      expect(look()).toMatchObject(UNREAD)
    })
    expect(look()).toMatchObject(UNREAD)
  })

  it('holds for an imported session that never had a reply here, through a restart', async () => {
    const first = host()
    await first.sessions.load()
    const { id } = await first.sessions.create(
      { agentId: 'antigravity', projectPath: '/repo' },
      WINDOW,
    )
    await first.file.flushWritten()
    const index = path.join(dir, 'state', 'sessions.json')
    const saved = JSON.parse(await readFile(index, 'utf8')) as SessionsFile
    const record = saved.sessions.find((session) => session.id === id)!
    record.imported = true
    record.importInfo = { tier: 'native', sourceHarness: 'antigravity', sourceSessionId: 'old' }
    record.lastViewedAt = null
    await writeFile(index, JSON.stringify(saved))

    const second = host()
    await second.sessions.load()
    expect(second.sessions.summary(id)).toMatchObject({ status: 'closed', attention: 'none' })
    expect(second.sessions.summary(id).lastTurn).toBeNull()
    second.sessions.markUnread(id, true, true)
    expect(second.sessions.summary(id)).toMatchObject(UNREAD)
    await second.file.flushWritten()

    const third = host()
    await third.sessions.load()
    expect(third.sessions.summary(id)).toMatchObject(UNREAD)
    third.sessions.show([id], WINDOW, true, [id])
    expect(third.sessions.summary(id).attention).toBe('none')
  })
})

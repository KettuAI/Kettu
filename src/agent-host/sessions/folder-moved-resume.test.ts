// A session whose project was given another folder keeps its agent's session until the agent says
// that it does not have it: a temporary error or one that cannot be told apart costs no context.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentManager } from '../agents'
import {
  AgentRequestError,
  type AgentConnection,
  type PromptBlock,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import { setLocale } from '../i18n'
import type { Projects } from '../projects'
import { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { JsonFile, parseSessionsFile, returnedFile, type SessionsFile } from '../storage'
import type { SessionEvents, SessionManagerDeps } from './deps'
import type { StoredThread } from '../threads/model'
import type { ThreadStore } from '../threads/store'

const CONFIG = (): ConfigOption[] => []

let dir: string
let managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-folder-moved-'))
  managers = []
  setLocale('en')
})

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.shutdown()
    await manager.flush()
  }
  await rm(dir, { recursive: true, force: true })
})

interface Script {
  resume?: () => Error | null
  prompt?: (sessionId: string) => Error | null
  create?: () => Error | null
}

/** A manager over files in `dir`, whose agent opens, resumes and answers as `script` says. */
async function start(agentId: AgentId, script: Script) {
  const targets = new Map<string, SessionTarget>()
  const prompts: { sessionId: string; text: string }[] = []
  const resumed: string[] = []
  let made = 0
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    ownInstructions: false,
    rootOf: (id: string) => id,
    register: (id: string, target: SessionTarget) => {
      targets.set(id, target)
    },
    unregister: (id: string) => {
      targets.delete(id)
    },
    reopen: () => {},
    injectHistory: async () => false,
    newSession: async () => {
      const failure = script.create?.()
      if (failure) throw failure
      return { sessionId: `new-${++made}`, config: CONFIG() }
    },
    resumeSession: async (sessionId: string) => {
      resumed.push(sessionId)
      const failure = script.resume?.()
      if (failure) throw failure
      return { config: CONFIG() }
    },
    setConfigOption: async () => CONFIG(),
    prompt: async (sessionId: string, prompt: readonly PromptBlock[]) => {
      const failure = script.prompt?.(sessionId)
      if (failure) throw failure
      prompts.push({
        sessionId,
        text: prompt.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      })
      const target = targets.get(sessionId)
      target?.apply({
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'agent',
              id: target.context().nextId(),
              markdown: `Reply on ${sessionId}`,
              attachments: [],
              streaming: false,
              at: Date.now(),
            },
          },
        ],
        effects: [],
      })
      return { stopReason: 'end_turn', tokens: null, models: [] }
    },
    cancel: async () => {},
    closeSession: async () => {},
    close: () => {},
  } as Partial<AgentConnection> as AgentConnection

  const runtime = {
    agentId,
    connection,
    init: {
      name: 'Agent',
      version: '1.0.0',
      capabilities: {
        loadSession: false,
        resumeSession: true,
        closeSession: true,
        deleteSession: false,
        forkSession: false,
        listSessions: false,
        steering: false,
        prompt: { image: false, audio: false, embeddedContext: false },
        ownTitles: null,
      },
      authMethods: [],
    },
    kettu: false,
  }

  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Agent',
    runningConfig: () => null,
    environmentConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_id: AgentId, config: ConfigOption[]) => config,
    status: () => ({
      id: agentId,
      state: 'ready',
      capabilities: runtime.init.capabilities,
      limits: [],
    }),
    whileOpening: <T>(_id: AgentId, start: Promise<T>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    authRequired: () => {},
    context: () => false,
    contextEstimates: () => false,
    usesRouter: () => false,
    onExit: () => () => {},
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager

  const scratch = new ScratchFolders(path.join(dir, 'scratch'), process.platform)
  await mkdir(path.join(dir, 'scratch'), { recursive: true })
  await scratch.ready()

  const projects = {
    add: async () => ({ path: '', name: '' }),
    list: () => [],
    find: () => null,
    resolveDirectory: async (folder: string) => folder,
    has: () => false,
    git: () => null,
    onChanged: () => () => {},
  } as unknown as Projects

  const threads: Partial<ThreadStore> = {
    load: async (id) => storedThreads.get(id) ?? null,
    origins: async () => [],
    putOrigin: async () => {},
    page: async (id) => {
      const stored = storedThreads.get(id)
      if (!stored) return null
      return {
        head: stored.head,
        session: stored.session,
        entries: stored.entries.map((item) => item.entry),
        from: 0,
        older: null,
        total: stored.entries.length,
        hasTool: false,
        plan: null,
      }
    },
    write: async (id, change) => {
      const prev = storedThreads.get(id)
      const byId = new Map<string, StoredThread['entries'][number]>()
      if (!change.replace && prev) {
        for (const item of prev.entries) byId.set(item.entry.id, item)
      }
      for (const item of change.entries) byId.set(item.entry.id, item)
      storedThreads.set(id, {
        head: change.head,
        session: change.session ??
          prev?.session ?? {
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
        entries: [...byId.values()].sort((a, b) => a.pos - b.pos),
        setAside: change.setAside ?? prev?.setAside ?? [],
      })
    },
    flush: async () => {},
  }

  const file = new JsonFile<SessionsFile>({
    file: path.join(dir, 'state', 'sessions.json'),
    version: 1,
    migrations: {},
    parse: parseSessionsFile,
    empty: () => ({ version: 1, sessions: [] }),
    log: () => {},
    debounceMs: 0,
    retryMs: 60_000,
  })

  const diagnostics = new Diagnostics()
  const events = new Proxy(
    {},
    {
      get: (target, prop) => (prop in target ? target[prop as keyof typeof target] : () => {}),
    },
  ) as unknown as SessionEvents

  const deps: SessionManagerDeps = {
    file,
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: threads as ThreadStore,
    agents,
    projects,
    scratch,
    diagnostics,
    git: () => null,
    events,
    platform: process.platform,
    reportsDir: path.join(dir, 'reports'),
    settings: () =>
      ({
        locale: 'en',
        startModes: {},
        sessionTitles: false,
        promptSuggestions: false,
        startedSessions: { working: 5, reports: 10, unarchived: null },
        lightModel: { agent: null, model: null },
      }) as unknown as ReturnType<SessionManagerDeps['settings']>,
  }

  const sessions = new SessionManager(deps)
  managers.push(sessions)
  await sessions.load()
  return { sessions, prompts, resumed }
}

const storedThreads = new Map<string, StoredThread>()
const stateFile = (): string => path.join(dir, 'state', 'sessions.json')

interface StoredRecord {
  acpSessionId: string
  folderMoved?: true
}

async function record(sessions: SessionManager): Promise<StoredRecord> {
  await sessions.flush()
  return (JSON.parse(await readFile(stateFile(), 'utf8')) as { sessions: StoredRecord[] })
    .sessions[0]!
}

const text = (value: string) => [{ type: 'text' as const, text: value }]

/** A session with one answered turn whose project then got another folder. */
async function moved(agentId: AgentId, script: Script) {
  const before = await start(agentId, {})
  const { id } = await before.sessions.create({ agentId, projectPath: null })
  await before.sessions.prompt(id, text('First turn'))
  await waitForStatus(before.sessions, id, ['ready'])
  before.sessions.shutdown()
  await before.sessions.flush()
  managers = []
  const stored = JSON.parse(await readFile(stateFile(), 'utf8')) as { sessions: StoredRecord[] }
  stored.sessions[0]!.folderMoved = true
  await writeFile(stateFile(), JSON.stringify(stored))
  return { ...(await start(agentId, script)), id }
}

const failed = (message: string, code: number | null = null) =>
  new AgentRequestError('agent_error', message, code)

async function waitForStatus(
  sessions: SessionManager,
  sessionId: string,
  wanted: readonly string[],
  timeoutMs = 5_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = await sessions.open(sessionId)
    if (wanted.includes(snap.session.status)) return snap.session.status
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  const snap = await sessions.open(sessionId)
  throw new Error(
    `Timed out waiting for status in [${wanted.join(', ')}], got ${snap.session.status} (${snap.session.error?.message ?? 'no error'})`,
  )
}

describe('the first resume after a project got another folder', () => {
  it('goes on with the same agent session and is then done with the change', async () => {
    const h = await moved('pi', {})
    await h.sessions.prompt(h.id, text('Second turn'))
    await waitForStatus(h.sessions, h.id, ['ready'])
    expect(h.prompts).toMatchObject([{ sessionId: 'new-1', text: 'Second turn' }])
    expect(await record(h.sessions)).not.toHaveProperty('folderMoved')
  })

  it('starts a new conversation with the saved one when the agent has no such session', async () => {
    const h = await moved('pi', { resume: () => failed('No session new-1', -32002) })
    await h.sessions.prompt(h.id, text('Second turn'))
    await waitForStatus(h.sessions, h.id, ['ready'])
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]!.text).toContain('First turn')
    expect(await record(h.sessions)).not.toHaveProperty('folderMoved')
  })

  it('keeps the agent session when the new conversation cannot be opened either', async () => {
    const h = await moved('pi', {
      resume: () => failed('No session new-1', -32002),
      create: () => failed('fetch failed'),
    })
    await h.sessions.prompt(h.id, text('Second turn'))
    await waitForStatus(h.sessions, h.id, ['failed'])
    expect(await record(h.sessions)).toMatchObject({ acpSessionId: 'new-1', folderMoved: true })
  })

  it.each([
    ['network', failed('fetch failed: connect ECONNREFUSED')],
    ['sign-in', new AgentRequestError('auth_required', 'Sign in')],
    ['limit', failed('You have hit your usage limit')],
    ['timeout', failed('Request timed out')],
    ['start', failed('spawn /bin/agent ENOENT')],
  ])(
    'keeps the agent session after a temporary error (%s) and takes it up later',
    async (_, error) => {
      let down = true
      const h = await moved('pi', { resume: () => (down ? error : null) })
      await h.sessions.prompt(h.id, text('Second turn'))
      await waitForStatus(h.sessions, h.id, ['failed', 'auth_required'])
      expect((await h.sessions.open(h.id)).session.error?.canStartOver).toBeUndefined()
      expect(await record(h.sessions)).toMatchObject({ acpSessionId: 'new-1', folderMoved: true })
      expect(h.prompts).toEqual([])

      down = false
      await h.sessions.retry(h.id)
      await waitForStatus(h.sessions, h.id, ['ready'])
      expect(h.prompts).toMatchObject([{ sessionId: 'new-1', text: 'Second turn' }])
    },
  )

  it('leaves an error it cannot tell to the user, who may go on in a new conversation', async () => {
    const exited = new AgentRequestError('agent_error', 'Pi exited before replying', null, {
      piResumeExited: true,
    })
    const h = await moved('pi', { resume: () => exited })
    await h.sessions.prompt(h.id, text('Second turn'))
    await waitForStatus(h.sessions, h.id, ['failed'])
    expect((await h.sessions.open(h.id)).session.error).toMatchObject({ canStartOver: true })
    expect(await record(h.sessions)).toMatchObject({ acpSessionId: 'new-1', folderMoved: true })

    await h.sessions.retry(h.id)
    await waitForStatus(h.sessions, h.id, ['failed'])
    expect(h.resumed).toEqual(['new-1', 'new-1'])
    expect(await record(h.sessions)).toMatchObject({ acpSessionId: 'new-1' })

    await h.sessions.startOver(h.id)
    await waitForStatus(h.sessions, h.id, ['ready'])
    expect(h.resumed).toHaveLength(2)
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]!.text).toContain('First turn')
    expect(h.prompts[0]!.text).toContain('Second turn')
    expect(await record(h.sessions)).not.toHaveProperty('folderMoved')
  })

  it('does not start over a session whose folder did not change', async () => {
    const h = await moved('pi', {})
    await h.sessions.prompt(h.id, text('Second turn'))
    await waitForStatus(h.sessions, h.id, ['ready'])
    await expect(h.sessions.startOver(h.id)).rejects.toMatchObject({ code: 'busy' })
    expect((await h.sessions.open(h.id)).session.acpSessionId).toBe('new-1')
  })

  describe('of Claude Code, which can find a session missing only at its first message', () => {
    const gone = failed('No conversation found with session ID: new-1', -32002)

    it('starts a new conversation with the saved one', async () => {
      let first = true
      const h = await moved('claude-code', {
        prompt: () => {
          const failure = first ? gone : null
          first = false
          return failure
        },
      })
      await h.sessions.prompt(h.id, text('Second turn'))
      await waitForStatus(h.sessions, h.id, ['ready'])
      expect(h.prompts).toHaveLength(1)
      expect(h.prompts[0]!.text).toContain('First turn')
      expect(await record(h.sessions)).not.toHaveProperty('folderMoved')
    })

    it('keeps the agent session after a temporary error', async () => {
      const h = await moved('claude-code', { prompt: () => failed('fetch failed') })
      await h.sessions.prompt(h.id, text('Second turn'))
      await waitForStatus(h.sessions, h.id, ['ready', 'failed'])
      expect(await record(h.sessions)).toMatchObject({ acpSessionId: 'new-1', folderMoved: true })
    })

    it('leaves an error it cannot tell to the user', async () => {
      const h = await moved('claude-code', {
        prompt: () => failed('Query closed before response received', -32002),
      })
      await h.sessions.prompt(h.id, text('Second turn'))
      await waitForStatus(h.sessions, h.id, ['failed'])
      expect((await h.sessions.open(h.id)).session.error).toMatchObject({ canStartOver: true })
      expect(await record(h.sessions)).toMatchObject({ acpSessionId: 'new-1', folderMoved: true })
    })
  })
})

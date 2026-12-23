// Regression tests for #5827:
// When a released Pi session (including scratch sessions with third-party extensions) exits before
// completing its RPC startup handshake on resume -- whether triggered by a workflow completion
// inter-session wakeup, retry, new message, or restarting a dead child process on prompt --
// SessionManager must renew cleanly with carried history instead of stranding the session in an
// unrecoverable failed loop, and cancelling mid-attach must abort the in-flight attach cleanly.

import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId, ConfigOption, FromSession, PatchBatch } from '@shared/thread'
import type { AgentManager } from '../agents'
import {
  AgentRequestError,
  type AgentConnection,
  type PromptBlock,
  type PromptResult,
  type SessionOptions,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import { setLocale } from '../i18n'
import type { Projects } from '../projects'
import { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents, SessionManagerDeps } from './deps'
import { JsonFile, parseSessionsFile, returnedFile, type SessionsFile } from '../storage'
import type { StoredThread } from '../threads/model'
import type { ThreadStore } from '../threads/store'

const PI_CONFIG = (): ConfigOption[] => [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'example/sonnet',
    choices: [{ value: 'example/sonnet', name: 'Sonnet' }],
  },
]

let dir: string
let managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-pi-resume-recovery-'))
  managers = []
  setLocale('en')
})

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  setLocale('en')
  await rm(dir, { recursive: true, force: true })
})

interface PiHarnessOptions {
  onNewSession?: (attempt: number, cwd: string, options: SessionOptions) => Promise<string>
  onResumeSession?: (
    attempt: number,
    sessionId: string,
    cwd: string,
    options: SessionOptions,
  ) => Promise<void>
  onPrompt?: (args: {
    attempt: number
    sessionId: string
    prompt: readonly PromptBlock[]
    target: SessionTarget | undefined
  }) => Promise<PromptResult>
}

async function createPiHarness(options: PiHarnessOptions = {}) {
  const agentId: AgentId = 'pi'
  const targets = new Map<string, SessionTarget>()
  const patches: PatchBatch[] = []
  const promptCalls: Array<{ sessionId: string; text: string }> = []
  const resumeAttempts: Array<{ sessionId: string; cwd: string; signal?: AbortSignal }> = []
  const newAttempts: Array<{ cwd: string; signal?: AbortSignal }> = []
  let newSeq = 0
  let resumeSeq = 0
  let promptSeq = 0
  let closeSessionCalls = 0

  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    ownInstructions: false,
    rootOf: (id: string) => id,
    register: (id: string, target: SessionTarget) => {
      targets.set(id, target)
    },
    unregister: (id: string, target?: SessionTarget) => {
      if (!target || targets.get(id) === target) targets.delete(id)
    },
    reopen: () => {},
    injectHistory: async () => false,
    newSession: async (cwd: string, opts: SessionOptions = {}) => {
      newSeq++
      newAttempts.push({ cwd, signal: opts.signal })
      const sessionId = options.onNewSession
        ? await options.onNewSession(newSeq, cwd, opts)
        : `pi-acp-${newSeq}`
      return { sessionId, config: PI_CONFIG() }
    },
    resumeSession: async (sessionId: string, cwd: string, opts: SessionOptions = {}) => {
      resumeSeq++
      resumeAttempts.push({ sessionId, cwd, signal: opts.signal })
      if (options.onResumeSession) {
        await options.onResumeSession(resumeSeq, sessionId, cwd, opts)
      }
      return { config: PI_CONFIG() }
    },
    setConfigOption: async () => PI_CONFIG(),
    prompt: async (sessionId: string, prompt: readonly PromptBlock[]) => {
      promptSeq++
      const text = prompt
        .map((block) => (block.type === 'text' ? block.text : ''))
        .filter(Boolean)
        .join('\n')
      promptCalls.push({ sessionId, text })
      const target = targets.get(sessionId)
      if (options.onPrompt) {
        return options.onPrompt({ attempt: promptSeq, sessionId, prompt, target })
      }
      target?.apply({
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'agent',
              id: target.context().nextId(),
              markdown: `Reply #${promptSeq} on ${sessionId}`,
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
    closeSession: async () => {
      closeSessionCalls++
    },
    close: () => {},
  } as Partial<AgentConnection> as AgentConnection

  const runtime = {
    agentId,
    connection,
    init: {
      name: 'Pi',
      version: '1.10.0',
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
    name: () => 'Pi',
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

  const scratchRoot = path.join(dir, 'scratch')
  await mkdir(scratchRoot, { recursive: true })
  const scratch = new ScratchFolders(scratchRoot, process.platform)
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

  const storedThreads = new Map<string, StoredThread>()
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
    {
      patches: (batch: PatchBatch) => patches.push(batch),
    },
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

  return {
    sessions,
    connection,
    promptCalls,
    resumeAttempts,
    newAttempts,
    get closeSessionCalls() {
      return closeSessionCalls
    },
  }
}

async function waitForStatus(
  sessions: SessionManager,
  sessionId: string,
  wanted: readonly string[],
  timeoutMs = 10_000,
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

describe('Pi released-session resume recovery (#5827)', () => {
  it('renews a released scratch Pi session with carried history when workflow inter-session wakeup hits piResumeExited', async () => {
    const h = await createPiHarness({
      onResumeSession: async () => {
        throw new AgentRequestError('agent_error', 'Pi exited before replying', null, {
          piResumeExited: true,
        })
      },
    })

    // 1. Create a scratch Pi session and complete an initial turn.
    const created = await h.sessions.create({ agentId: 'pi', projectPath: null })
    const sessionId = created.id
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Run the report workflow' }])
    await waitForStatus(h.sessions, sessionId, ['ready'])
    expect(h.promptCalls).toHaveLength(1)
    expect(h.promptCalls[0]!.sessionId).toBe('pi-acp-1')

    // 2. Simulate idle release while the workflow runs out of view.
    await h.sessions.close(sessionId)
    expect(h.closeSessionCalls).toBe(1)

    // 3. Deliver the workflow completion report over the inter-session channel.
    const reportFrom: FromSession = {
      sessionId: 'wf-step-report',
      title: 'Daily report · Report',
      ended: { agent: 'Pi', stopReason: 'end_turn', completedAt: Date.now() },
    }
    await h.sessions.deliverWorkflowReport(
      sessionId,
      'Kettu: Workflow "Report" completed. Summarize findings for the user.',
      reportFrom,
    )

    // 4. Resume exited before replying -> automatically renewed on a fresh Pi session with carried history.
    await waitForStatus(h.sessions, sessionId, ['ready'])
    expect(h.resumeAttempts).toHaveLength(1)
    expect(h.resumeAttempts[0]!.sessionId).toBe('pi-acp-1')
    expect(h.newAttempts).toHaveLength(2)
    expect(h.promptCalls).toHaveLength(2)
    expect(h.promptCalls[1]!.sessionId).toBe('pi-acp-2')
    expect(h.promptCalls[1]!.text).toContain('Run the report workflow')
    expect(h.promptCalls[1]!.text).toContain('Workflow "Report" completed')

    const snap = await h.sessions.open(sessionId)
    expect(snap.session.status).toBe('ready')
    expect(snap.session.error).toBeNull()
  })

  it('recovers on retry after a transient failure where both resume and renew failed initially', async () => {
    let allowRenew = false
    const h = await createPiHarness({
      onNewSession: async (attempt) => {
        if (attempt === 1) return 'pi-acp-1'
        if (!allowRenew) {
          throw new AgentRequestError('agent_error', 'Pi exited before replying')
        }
        return `pi-acp-recovered-${attempt}`
      },
      onResumeSession: async () => {
        throw new AgentRequestError('agent_error', 'Pi exited before replying', null, {
          piResumeExited: true,
        })
      },
    })

    const created = await h.sessions.create({ agentId: 'pi', projectPath: null })
    const sessionId = created.id
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'First turn' }])
    await waitForStatus(h.sessions, sessionId, ['ready'])
    await h.sessions.close(sessionId)

    // First attempt: both resume and fallback renew fail -> session enters failed, keeping original acpSessionId.
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'Second turn' }])
    await waitForStatus(h.sessions, sessionId, ['failed'])
    const failedSnap = await h.sessions.open(sessionId)
    expect(failedSnap.session.error?.message).toContain('Pi exited before replying')
    expect(failedSnap.session.acpSessionId).toBe('pi-acp-1')

    // Retry once Pi can start fresh sessions again -> renews smoothly with carried context.
    allowRenew = true
    await h.sessions.retry(sessionId)
    await waitForStatus(h.sessions, sessionId, ['ready'])

    expect(h.promptCalls).toHaveLength(2)
    expect(h.promptCalls[1]!.sessionId).toBe('pi-acp-recovered-3')
    expect(h.promptCalls[1]!.text).toContain('First turn')
    expect(h.promptCalls[1]!.text).toContain('Second turn')
  })

  it('recovers when a live-attached Pi session hits piResumeExited while restarting its dead process on prompt', async () => {
    let promptAttempt = 0
    const h = await createPiHarness({
      onResumeSession: async () => {
        throw new AgentRequestError('agent_error', 'Pi exited before replying', null, {
          piResumeExited: true,
        })
      },
      onPrompt: async ({ sessionId, target }) => {
        promptAttempt++
        if (promptAttempt === 2 && sessionId === 'pi-acp-1') {
          throw new AgentRequestError('agent_error', 'Pi exited before replying', null, {
            piResumeExited: true,
          })
        }
        target?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: target.context().nextId(),
                markdown: `Answer #${promptAttempt} on ${sessionId}`,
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
    })

    const created = await h.sessions.create({ agentId: 'pi', projectPath: null })
    const sessionId = created.id
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Initial message' }])
    await waitForStatus(h.sessions, sessionId, ['ready'])

    // Second turn on the still-attached session hits piResumeExited inside prompt() -> detaches, renews, and succeeds.
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Follow-up after child exit' }])
    await waitForStatus(h.sessions, sessionId, ['ready'])

    expect(h.promptCalls).toHaveLength(3)
    expect(h.promptCalls[2]!.sessionId).toBe('pi-acp-2')
    expect(h.promptCalls[2]!.text).toContain('Initial message')
    expect(h.promptCalls[2]!.text).toContain('Follow-up after child exit')
  })

  it('aborts an in-flight attach on cancel (no_connection) and recreates a missing scratch folder on next send', async () => {
    let firstResumeSignal: AbortSignal | undefined
    let resumeResolve!: () => void
    const firstResumeStarted = new Promise<void>((resolve) => {
      resumeResolve = resolve
    })

    const h = await createPiHarness({
      onResumeSession: async (attempt, _sessionId, _cwd, opts) => {
        if (attempt === 1) {
          firstResumeSignal = opts.signal
          resumeResolve()
          await new Promise<void>((_res, rej) => {
            opts.signal?.addEventListener(
              'abort',
              () => rej(opts.signal?.reason ?? new Error('Aborted')),
              {
                once: true,
              },
            )
          })
          return
        }
        throw new AgentRequestError('agent_error', 'Pi exited before replying', null, {
          piResumeExited: true,
        })
      },
    })

    const created = await h.sessions.create({ agentId: 'pi', projectPath: null })
    const sessionId = created.id
    const scratchPath = created.projectPath
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Before release' }])
    await waitForStatus(h.sessions, sessionId, ['ready'])
    await h.sessions.close(sessionId)

    // Remove the scratch folder externally before waking the session.
    await rm(scratchPath, { recursive: true, force: true })

    // Start a turn that hangs during attach, then cancel it while !live.connection.
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'Stuck turn' }])
    await firstResumeStarted
    await h.sessions.cancel(sessionId)

    expect(firstResumeSignal?.aborted).toBe(true)
    await waitForStatus(h.sessions, sessionId, ['ready'])

    // Verify the missing scratch directory was recreated and the next queue succeeds cleanly.
    const info = await stat(scratchPath)
    expect(info.isDirectory()).toBe(true)

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'Fresh message after cancel' }])
    await waitForStatus(h.sessions, sessionId, ['ready'])
    expect(h.promptCalls.at(-1)?.sessionId).toBe('pi-acp-2')
    expect(h.promptCalls.at(-1)?.text).toContain('Fresh message after cancel')
  })
})

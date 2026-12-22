// Regression tests for #6071: mid-stream OpenCode process crash (e.g. Windows exit 1073807364)
// must durably flush received assistant output alongside the agent_stopped notice into threads.db
// and search-3.db, and recover any persisted reply OpenCode saved before dying upon resume/Continue.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, PatchBatch, ThreadEntry } from '@shared/thread'
import { queryWords } from '@shared/search-fold'
import type { ExitInfo } from '../agent-process'
import type { AgentManager } from '../agents'
import type { AgentSessionHooks } from '../agent-manager/deps'
import {
  AgentRequestError,
  type AgentConnection,
  type LatestTurnReply,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import { setLocale } from '../i18n'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents, SessionManagerDeps } from './deps'
import { JsonFile, parseSessionsFile, returnedFile, type SessionsFile } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { ThreadStore } from '../threads/store'

const WINDOWS_DBG_TERMINATE = 1073807364 // 0x40010004 (DBG_TERMINATE_PROCESS)

let dir: string
let managers: SessionManager[] = []
let stores: ThreadStore[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-opencode-crash-'))
  managers = []
  stores = []
  setLocale('en')
})

afterEach(async () => {
  for (const sessions of managers.splice(0)) {
    sessions.shutdown()
    await sessions.flush()
  }
  for (const store of stores.splice(0)) {
    await store.close()
  }
  setLocale('en')
  await rm(dir, { recursive: true, force: true })
})

interface CrashHarnessOptions {
  latestTurnReplies?: () => Promise<LatestTurnReply[] | null>
  checkpointMs?: number
  /** Prompt attempt number (1-indexed) that hangs until crashOpenCode() is called. */
  hangOnAttempt?: number
}

function createOpenCodeHarness(options: CrashHarnessOptions = {}) {
  let hooks: AgentSessionHooks | null = null
  let exitInfo: ExitInfo | null = null
  let currentTarget: SessionTarget | null = null
  let promptAttempt = 0
  let rejectPrompt: ((error: unknown) => void) | null = null
  const hangOnAttempt = options.hangOnAttempt ?? 1
  const patches: PatchBatch[] = []
  const promptCalls: string[] = []
  const resumeCalls: string[] = []

  const threads = new ThreadStore({
    file: path.join(dir, 'state', 'threads.db'),
    createWorker: inThreadWorker,
    log: () => {},
  })
  stores.push(threads)

  const makeConnection = (): AgentConnection => {
    const conn: Partial<AgentConnection> = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: true,
      unpromptedSessions: true,
      rootOf: (id: string) => id,
      reopen: () => {},
      register: (_id: string, target: SessionTarget) => {
        currentTarget = target
      },
      unregister: (_id: string, target?: SessionTarget) => {
        if (!target || currentTarget === target) currentTarget = null
      },
      newSession: async () => ({ sessionId: 'ses_oc_1', config: [] }),
      resumeSession: async (sessionId: string) => {
        resumeCalls.push(sessionId)
        return { config: [] }
      },
      prompt: (_sessionId, blocks) => {
        promptAttempt++
        const text = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')
        promptCalls.push(text)
        if (promptAttempt === hangOnAttempt) {
          return new Promise((_resolve, reject) => {
            rejectPrompt = reject
          })
        }
        currentTarget?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: `m:turn_${promptAttempt}`,
                markdown: `Completed reply #${promptAttempt}`,
                attachments: [],
                streaming: false,
                at: Date.now(),
              },
            },
          ],
          effects: [],
        })
        return Promise.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
      },
      cancel: async () => {},
      closeSession: async () => {},
      close: () => {},
      ...(options.latestTurnReplies
        ? { readLatestTurnReplies: () => options.latestTurnReplies!() }
        : {}),
    }
    return conn as AgentConnection
  }

  let connection = makeConnection()

  const agents = {
    get hooks() {
      return hooks!
    },
    set hooks(next: AgentSessionHooks) {
      hooks = next
    },
    has: () => true,
    name: () => 'OpenCode',
    assertEnabled: () => {},
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_agentId: AgentId, config: unknown[]) => config,
    status: () => ({
      capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
      limits: [],
    }),
    whileOpening: (_agentId: AgentId, start: Promise<unknown>) => start,
    runtime: () => null,
    ensureReady: async () => ({
      agentId: 'opencode' as AgentId,
      connection,
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      kettu: false,
    }),
    exitContext: () => ({ info: exitInfo, stderr: '' }),
    signedIn: () => {},
    authRequired: () => {},
    context: () => false,
    contextEstimates: () => false,
    usesRouter: () => false,
  } as unknown as AgentManager

  const sessionsJson = new JsonFile<SessionsFile>({
    file: path.join(dir, 'state', 'sessions.json'),
    version: 1,
    migrations: {},
    parse: parseSessionsFile,
    empty: () => ({ version: 1, sessions: [] }),
    log: () => {},
    debounceMs: 0,
    retryMs: 60_000,
  })

  const events = new Proxy(
    {
      patches: (batch: PatchBatch) => patches.push(batch),
    },
    {
      get: (target, prop) => (prop in target ? target[prop as keyof typeof target] : () => {}),
    },
  ) as unknown as SessionEvents

  const deps = {
    platform: 'win32',
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsJson,
    returned: returnedFile(dir, () => {}),
    threads,
    reportsDir: path.join(dir, 'reports'),
    git: () => null,
    portOpen: () => true,
    settings: () => ({ startModes: {} }) as never,
    diagnostics: new Diagnostics(),
    events,
    timings: {
      checkpointMs: options.checkpointMs ?? 5_000,
      flushMs: 0,
    },
  } satisfies SessionManagerDeps

  const sessions = new SessionManager(deps)
  managers.push(sessions)

  return {
    sessions,
    threads,
    patches,
    promptCalls,
    resumeCalls,
    target: () => currentTarget,
    waitForHangingPrompt: () => vi.waitFor(() => expect(rejectPrompt).not.toBeNull()),
    crashOpenCode: (code = WINDOWS_DBG_TERMINATE) => {
      exitInfo = { code, signal: null }
      const reject = rejectPrompt
      rejectPrompt = null
      ;(connection as { isClosed: boolean }).isClosed = true
      reject?.(new AgentRequestError('closed', 'OpenCode stopped'))
      hooks?.agentExited('opencode' as AgentId, exitInfo)
      // Simulate OpenCode restarting with a fresh connection on next attach.
      connection = makeConnection()
    },
  }
}

describe('OpenCode mid-stream crash flush and resume recovery (#6071)', () => {
  it('durably flushes streamed assistant output before/alongside agent_stopped on exit 1073807364 and keeps it visible across Continue', async () => {
    const h = createOpenCodeHarness({ checkpointMs: 60_000 })
    await h.sessions.load()
    const summary = await h.sessions.create(
      { agentId: 'opencode' as AgentId, projectPath: dir },
      'port-1',
    )
    h.sessions.watch(summary.id, 'port-1')
    h.sessions.show([summary.id], 'port-1')
    await h.sessions.open(summary.id)
    await h.sessions.prompt(
      summary.id,
      [{ type: 'text', text: 'Explain SQLite WAL behavior' }],
      'port-1',
    )
    await h.waitForHangingPrompt()

    // Thought completes, then assistant streams reply text right before abrupt exit.
    h.target()!.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'thought',
            id: 'm:msg_turn1#thought',
            markdown: 'Analyzing WAL durability...',
            streaming: false,
            durationMs: 6_400,
          },
        },
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: 'm:msg_turn1',
            markdown: 'Here is the streamed assistant reply before exit 1073807364.',
            attachments: [],
            streaming: true,
            at: Date.now(),
          },
        },
      ],
      effects: [],
    })

    // Abrupt OpenCode process exit (exit 1073807364) mid-turn while checkpoint timer has NOT fired yet.
    h.crashOpenCode(WINDOWS_DBG_TERMINATE)
    await vi.waitFor(() => expect(h.sessions.summary(summary.id).status).toBe('closed'))

    // Verify committed threads.db entries contain user -> thought -> settled agent -> agent_stopped notice.
    const stored = await h.threads.load(summary.id)
    expect(stored).not.toBeNull()
    expect(stored!.entries.map((e) => e.entry.kind)).toEqual(['user', 'thought', 'agent', 'notice'])
    const storedAgent = stored!.entries[2]!.entry as Extract<ThreadEntry, { kind: 'agent' }>
    expect(storedAgent.markdown).toBe(
      'Here is the streamed assistant reply before exit 1073807364.',
    )
    expect(storedAgent.streaming).toBe(false)
    const storedNotice = stored!.entries[3]!.entry as Extract<ThreadEntry, { kind: 'notice' }>
    expect(storedNotice.cause).toBe('agent_stopped')
    expect(storedNotice.description).toContain('1073807364')

    // Search index matches committed thread entries immediately.
    const hits = await h.threads.search(queryWords('streamed assistant reply'))
    expect(hits.candidates.map((c) => c.sessionId)).toContain(summary.id)

    // Clicking "Continue" revives from threads.db, resumes OpenCode, and keeps the interrupted reply visible.
    await h.sessions.queue(summary.id, [{ type: 'text', text: 'Continue' }])
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(summary.id).status).toBe('ready'))

    const reopened = await h.sessions.open(summary.id)
    const agents = reopened.entries.filter(
      (e): e is Extract<ThreadEntry, { kind: 'agent' }> => e.kind === 'agent',
    )
    expect(agents.map((a) => a.markdown)).toEqual([
      'Here is the streamed assistant reply before exit 1073807364.',
      'Completed reply #2',
    ])
  })

  it('recovers a persisted OpenCode assistant reply missing from threads.db on Continue without duplicating on later resumes', async () => {
    const remoteReplies: LatestTurnReply[] = [
      {
        messageKey: 'msg_persisted_1',
        markdown: 'Full reply persisted by OpenCode right before exit 1073807364.',
        at: 12_345,
        promptText: 'Summarize architecture',
      },
    ]
    const h = createOpenCodeHarness({
      checkpointMs: 60_000,
      latestTurnReplies: async () => remoteReplies,
    })

    await h.sessions.load()
    const summary = await h.sessions.create(
      { agentId: 'opencode' as AgentId, projectPath: dir },
      'port-1',
    )
    h.sessions.watch(summary.id, 'port-1')
    h.sessions.show([summary.id], 'port-1')
    await h.sessions.open(summary.id)
    await h.sessions.prompt(
      summary.id,
      [{ type: 'text', text: 'Summarize architecture' }],
      'port-1',
    )
    await h.waitForHangingPrompt()

    // Only the thought reached Kettu before OpenCode died abruptly; the agent text was saved on
    // OpenCode's side but never reached Kettu's thread before crash.
    h.target()!.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'thought',
            id: 'm:msg_persisted_1#thought',
            markdown: 'Planning architecture summary...',
            streaming: false,
            durationMs: 6_400,
          },
        },
      ],
      effects: [],
    })

    h.crashOpenCode(WINDOWS_DBG_TERMINATE)
    await vi.waitFor(() => expect(h.sessions.summary(summary.id).status).toBe('closed'))

    // Before Continue: threads.db only has user -> thought -> notice (agent_stopped).
    const beforeResume = await h.threads.load(summary.id)
    expect(beforeResume!.entries.map((e) => e.entry.kind)).toEqual(['user', 'thought', 'notice'])

    // User clicks "Continue" -> attachStored reconciles the interrupted turn from OpenCode before
    // sending the new turn, inserting the missing assistant reply right before agent_stopped.
    await h.sessions.queue(summary.id, [{ type: 'text', text: 'Continue' }])
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(summary.id).status).toBe('ready'))

    const afterContinue = await h.sessions.open(summary.id)
    expect(afterContinue.entries.map((e) => e.kind)).toEqual([
      'user',
      'thought',
      'agent',
      'notice',
      'user',
      'agent',
      'turn_end',
    ])
    const recovered = afterContinue.entries[2] as Extract<ThreadEntry, { kind: 'agent' }>
    expect(recovered.id).toBe('m:msg_persisted_1')
    expect(recovered.markdown).toBe(
      'Full reply persisted by OpenCode right before exit 1073807364.',
    )
    expect(recovered.streaming).toBe(false)

    // Verify both threads.db and search-3.db persisted the recovered reply in exact order.
    await h.sessions.close(summary.id)
    const persisted = await h.threads.load(summary.id)
    expect(persisted!.entries.map((e) => e.entry.kind)).toEqual([
      'user',
      'thought',
      'agent',
      'notice',
      'user',
      'agent',
      'turn_end',
    ])
    const hits = await h.threads.search(queryWords('persisted by OpenCode'))
    expect(hits.candidates.map((c) => c.sessionId)).toContain(summary.id)

    // Sending another message after closing does not duplicate the recovered reply.
    await h.sessions.prompt(summary.id, [{ type: 'text', text: 'Next question' }], 'port-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(3))
    await vi.waitFor(() => expect(h.sessions.summary(summary.id).status).toBe('ready'))
    const finalSnapshot = await h.sessions.open(summary.id)
    const matchingRecovered = finalSnapshot.entries.filter(
      (e) =>
        e.kind === 'agent' &&
        e.markdown === 'Full reply persisted by OpenCode right before exit 1073807364.',
    )
    expect(matchingRecovered).toHaveLength(1)
  })

  it('does not duplicate an earlier turn reply if OpenCode crashed before persisting the interrupted prompt', async () => {
    const h = createOpenCodeHarness({
      checkpointMs: 60_000,
      hangOnAttempt: 2,
      // OpenCode still only has Turn 1's reply (m:turn_1), not Turn 2's prompt.
      latestTurnReplies: async () => [
        {
          messageKey: 'turn_1',
          markdown: 'Completed reply #1',
          at: 1000,
          promptText: 'Turn one question',
        },
      ],
    })

    await h.sessions.load()
    const summary = await h.sessions.create(
      { agentId: 'opencode' as AgentId, projectPath: dir },
      'port-1',
    )
    h.sessions.watch(summary.id, 'port-1')
    h.sessions.show([summary.id], 'port-1')
    await h.sessions.open(summary.id)

    // Turn 1 succeeds normally.
    await h.sessions.prompt(summary.id, [{ type: 'text', text: 'Turn one question' }], 'port-1')
    await vi.waitFor(() => expect(h.sessions.summary(summary.id).status).toBe('ready'))

    // Turn 2 crashes immediately before OpenCode persists Turn 2.
    await h.sessions.prompt(summary.id, [{ type: 'text', text: 'Turn two question' }], 'port-1')
    await h.waitForHangingPrompt()
    h.crashOpenCode(WINDOWS_DBG_TERMINATE)
    await vi.waitFor(() => expect(h.sessions.summary(summary.id).status).toBe('closed'))

    // Resuming on Continue must NOT copy Turn 1's reply into Turn 2.
    await h.sessions.queue(summary.id, [{ type: 'text', text: 'Continue' }])
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(3))
    await vi.waitFor(() => expect(h.sessions.summary(summary.id).status).toBe('ready'))

    const snapshot = await h.sessions.open(summary.id)
    const turn1Replies = snapshot.entries.filter(
      (e) => e.kind === 'agent' && e.markdown === 'Completed reply #1',
    )
    expect(turn1Replies).toHaveLength(1)
  })
})

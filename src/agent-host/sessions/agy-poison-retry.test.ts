import path from 'node:path'
import { agent, methods } from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, PatchBatch, ThreadEntry } from '@shared/thread'
import type { StoredThread } from '../threads/model'
import type { ThreadStore } from '../threads/store'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import {
  AgentRequestError,
  type AgentConnection,
  type PromptBlock,
  type PromptResult,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import { setLocale } from '../i18n'
import type { PluginHooks } from '../plugin-runtime/hooks'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents, SessionManagerDeps, SessionTimings } from './deps'
import { JsonFile, parseSessionsFile, returnedFile, type SessionsFile } from '../storage'
import { tempFolder } from '../testing/temp'

const AGY_HEALTHY_CONFIG = (): ConfigOption[] => [
  {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value: 'default',
    choices: [{ value: 'default', name: 'Default' }],
  },
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'gemini-4-neon',
    choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
  },
]

const AGY_OMITTED_MODEL_CONFIG = (): ConfigOption[] => [
  {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value: 'default',
    choices: [{ value: 'default', name: 'Default' }],
  },
]

const POISONED_MODEL_ERROR =
  'unknown model key MODEL_PLACEHOLDER_M532: model not found in available models'
const POISONED_M535_ERROR =
  'failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found'

let dir: string
let managers: Array<{ sessions: SessionManager; activeTurns: () => number }> = []
let connections: AcpConnection[] = []

beforeEach(async () => {
  dir = await tempFolder('kettu-agy-poison-retry-')
  managers = []
  connections = []
  setLocale('en')
})

afterEach(async () => {
  for (const { sessions, activeTurns } of managers.splice(0)) {
    // Shutdown leaves a running turn as it is, and one still going after the flush would write to
    // the state folder as it is removed.
    await vi.waitFor(() => expect(activeTurns()).toBe(0), { timeout: 10_000 })
    sessions.shutdown()
    await sessions.flush()
  }
  for (const connection of connections.splice(0)) {
    connection.close()
  }
  setLocale('en')
})

interface HarnessOptions {
  agentId?: AgentId
  timings?: Partial<SessionTimings>
  closeSession?: boolean
  recycleUnhealthy?: (agentId: AgentId, reason: string) => Promise<void>
  initialPoisoned?: boolean
  optionsStore?: AgentOptionsStore
  onNewSession?: (attempt: number) => {
    sessionId?: string
    config: ConfigOption[]
    poisoned?: boolean
  }
  onResume?: (attempt: number) => {
    config: ConfigOption[]
    poisoned?: boolean
  }
  onSetConfigOption?: (
    optionId: string,
    value: string | boolean,
    resumeCount: number,
  ) => ConfigOption[]
  onPrompt: (args: {
    attempt: number
    sessionId: string
    prompt: readonly PromptBlock[]
    target: SessionTarget | undefined
  }) => Promise<PromptResult>
  connection?: AgentConnection
  pluginAttachments?: () => ReturnType<PluginHooks['attachments']>
  mcpGuide?: string
  memoryText?: string
}

function createHarness(options: HarnessOptions) {
  const agentId: AgentId = options.agentId ?? 'antigravity'
  const targets = new Map<string, SessionTarget>()
  const patches: PatchBatch[] = []
  const promptBlocksSent: Array<readonly PromptBlock[]> = []
  let newSessionCount = 0
  let resumeCount = 0
  let closeSessionCount = 0
  let promptCount = 0
  let currentPoisoned = options.initialPoisoned === true
  const closedSessionIds: string[] = []
  const poisonedSessions = new Set<string>()

  const connection =
    options.connection ??
    ({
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
      newSession: async () => {
        newSessionCount++
        const state = options.onNewSession?.(newSessionCount)
        const sessionId = state?.sessionId ?? `acp-agy-${newSessionCount}`
        if (state?.poisoned) poisonedSessions.add(sessionId)
        return { sessionId, config: state?.config ?? AGY_HEALTHY_CONFIG() }
      },
      resumeSession: async () => {
        resumeCount++
        const state = options.onResume?.(resumeCount) ?? {
          config: AGY_HEALTHY_CONFIG(),
          poisoned: false,
        }
        currentPoisoned = state.poisoned === true
        return { config: state.config }
      },
      setConfigOption: async (_sessionId, optionId, value) => {
        if (options.onSetConfigOption) {
          return options.onSetConfigOption(optionId, value, resumeCount)
        }
        return AGY_HEALTHY_CONFIG()
      },
      isAgySessionPoisoned: (sessionId: string) =>
        currentPoisoned || poisonedSessions.has(sessionId),
      prompt: async (sessionId, prompt) => {
        promptCount++
        promptBlocksSent.push(prompt)
        return options.onPrompt({
          attempt: promptCount,
          sessionId,
          prompt,
          target: targets.get(sessionId),
        })
      },
      cancel: async () => {},
      closeSession: async (sessionId: string) => {
        closeSessionCount++
        closedSessionIds.push(sessionId)
        poisonedSessions.delete(sessionId)
        currentPoisoned = false
      },
      close: () => {},
    } as Partial<AgentConnection> as AgentConnection)

  const runtime = {
    agentId,
    connection,
    init: {
      name: 'Test Agent',
      version: '1.0.0',
      capabilities: {
        loadSession: false,
        resumeSession: true,
        closeSession: options.closeSession ?? true,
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
    name: () => (agentId === 'claude-code' ? 'Claude Code' : 'Google Antigravity'),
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
    ...(options.recycleUnhealthy ? { recycleUnhealthy: options.recycleUnhealthy } : {}),
    signedIn: () => {},
    authRequired: () => {},
    context: () => false,
    contextEstimates: () => false,
    usesRouter: () => false,
    onExit: () => () => {},
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager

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
  const diagnosticEvents: Array<{ agentId: string; event: string; detail?: string }> = []
  const origEvent = diagnostics.event.bind(diagnostics)
  diagnostics.event = (agentId, event, detail) => {
    diagnosticEvents.push({ agentId, event, detail })
    origEvent(agentId, event, detail)
  }
  const events = new Proxy(
    {
      patches: (batch: PatchBatch) => patches.push(batch),
    },
    {
      get: (target, prop) => (prop in target ? target[prop as keyof typeof target] : () => {}),
    },
  ) as unknown as SessionEvents

  const plugins: Partial<PluginHooks> | undefined = options.pluginAttachments
    ? {
        wants: (event) => event === 'session.beforeSend',
        mentions: async () => [],
        rewrite: async (_session, { text }) => ({
          held: null,
          text,
          by: [],
          attached: [],
          asked: new Set(),
        }),
        attachments: async () => options.pluginAttachments!(),
        emit: () => {},
      }
    : undefined

  const storedThreads = new Map<string, StoredThread>()
  const threads: Partial<ThreadStore> = {
    load: async (id) => storedThreads.get(id) ?? null,
    origins: async () => [],
    page: async (id) => {
      const stored = storedThreads.get(id)
      if (!stored) return null
      return {
        head: stored.head,
        session: stored.session,
        entries: stored.entries.map((item) => item.entry),
        from: stored.entries[0]?.pos ?? 0,
        older: null,
        plan: null,
      }
    },
    write: async (id, change) => {
      const prev = storedThreads.get(id)
      const map = new Map<string, { pos: number; entry: ThreadEntry }>()
      if (!change.replace && prev) {
        for (const item of prev.entries) {
          if (change.cut !== undefined && item.pos >= change.cut) continue
          map.set(item.entry.id, item)
        }
      }
      for (const item of change.entries) map.set(item.entry.id, item)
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
        entries: [...map.values()].sort((a, b) => a.pos - b.pos),
        setAside: change.setAside ?? prev?.setAside ?? [],
      })
    },
  }

  const deps: SessionManagerDeps = {
    platform: 'darwin',
    agents,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file,
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: threads as ThreadStore,
    diagnostics,
    git: () => null,
    events,
    reportsDir: path.join(dir, 'reports'),
    settings: () =>
      ({
        startModes: {},
        sessionTitles: false,
        promptSuggestions: false,
        startedSessions: { working: 5, reports: 10, unarchived: null },
      }) as ReturnType<SessionManagerDeps['settings']>,
    ...(options.optionsStore ? { options: options.optionsStore } : {}),
    ...(plugins ? { plugins: plugins as PluginHooks } : {}),
    ...(options.mcpGuide
      ? {
          mcp: {
            servers: () => [
              { name: 'kettu', type: 'http', url: 'http://127.0.0.1:1', headers: [] },
            ],
            library: () => [],
            guide: () => options.mcpGuide!,
            detached: () => {},
            turnEnded: () => {},
          } as unknown as NonNullable<SessionManagerDeps['mcp']>,
        }
      : {}),
    ...(options.memoryText
      ? {
          memory: {
            enabled: true,
            index: async () => options.memoryText!,
          } as unknown as NonNullable<SessionManagerDeps['memory']>,
        }
      : {}),
    timings: {
      checkpointMs: 10,
      agyPoisonRetryBackoffMs: [10, 20],
      ...options.timings,
    },
  }

  const sessions = new SessionManager(deps)
  managers.push({ sessions, activeTurns: () => agents.hooks.activeTurnSessions!(agentId) })

  return {
    sessions,
    agents,
    diagnostics,
    diagnosticEvents,
    patches,
    promptBlocksSent,
    closedSessionIds,
    storedThreads,
    newSessionCount: () => newSessionCount,
    counts: () => ({ resumeCount, closeSessionCount, promptCount }),
    setPoisoned: (poisoned: boolean) => {
      currentPoisoned = poisoned
    },
  }
}

describe('Antigravity poisoned process eviction and bounded auto-retry (#5834)', () => {
  it('evicts a poisoned process and reconnects cleanly before prompting', async () => {
    const h = createHarness({
      onResume: (attempt) =>
        attempt === 1
          ? { config: AGY_OMITTED_MODEL_CONFIG(), poisoned: true }
          : { config: AGY_HEALTHY_CONFIG(), poisoned: false },
      onSetConfigOption: (optionId, _value, resumeCount) => {
        if (optionId === 'model' && resumeCount === 1) {
          throw new AgentRequestError('agent_error', POISONED_MODEL_ERROR)
        }
        return AGY_HEALTHY_CONFIG()
      },
      onPrompt: async ({ attempt }) => {
        expect(attempt).toBeLessThanOrEqual(2)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await h.sessions.load()

    // Complete turn 1 so the stored thread is non-empty, just like an idle-released active session.
    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Initial turn' }],
    })
    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.entries.filter((e) => e.kind === 'turn_end')).toHaveLength(1)
    })

    // Close the live connection so turn 2 revives as closed and enters runTurn() -> connect() -> attachStored().
    await h.sessions.close(created.id)

    await h.sessions.queue(created.id, [{ type: 'text', text: 'Hello after poison' }])
    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(
        snap.entries.filter((e) => e.kind === 'turn_end' && e.stopReason === 'end_turn'),
      ).toHaveLength(2)
      expect(snap.session.error).toBeNull()
    })

    // First attachStored saw poisoned process -> runTurn pre-prompt eviction -> clean reconnect -> single turn-2 prompt.
    expect(h.counts()).toEqual({
      resumeCount: 2,
      closeSessionCount: 2, // 1 from sessions.close + 1 from runTurn pre-prompt eviction
      promptCount: 2, // 1 from turn 1 + 1 from turn 2 (poisoned process never prompted)
    })
    expect(
      h.diagnosticEvents.some(
        (item) =>
          item.event === 'agy poisoned process evicted' &&
          item.detail?.includes('pre-prompt poisoned agy process'),
      ),
    ).toBe(true)
  })

  it('evicts an already-attached poisoned process before prompting and recycles single-process agents on retry', async () => {
    const recycled: Array<{ agentId: AgentId; reason: string }> = []
    const h = createHarness({
      closeSession: false,
      initialPoisoned: true,
      recycleUnhealthy: async (agentId, reason) => {
        recycled.push({ agentId, reason })
      },
      onResume: () => ({ config: AGY_HEALTHY_CONFIG(), poisoned: false }),
      onPrompt: async ({ attempt }) => {
        if (attempt === 1) {
          throw new AgentRequestError('agent_error', POISONED_MODEL_ERROR)
        }
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Recover single-process agy' }],
    })

    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.entries.some((e) => e.kind === 'turn_end' && e.stopReason === 'end_turn')).toBe(
        true,
      )
    })

    expect(h.counts().resumeCount).toBe(2)
    expect(h.counts().promptCount).toBe(2)
    expect(recycled).toEqual([
      { agentId: 'antigravity', reason: 'pre-prompt poisoned agy process' },
      { agentId: 'antigravity', reason: 'prompt poisoned agy process retry' },
    ])
  })

  it('retries poisoned zero-output prompt errors with bounded backoff without duplicating attachments or preamble', async () => {
    let pluginHookCalls = 0
    const h = createHarness({
      mcpGuide: 'KETTU_GUIDE_MARKER',
      memoryText: 'KETTU_MEMORY_MARKER',
      pluginAttachments: async () => {
        pluginHookCalls++
        return [
          {
            pluginId: 'p1',
            plugin: 'Context Plugin',
            title: 'Extra',
            text: 'PLUGIN_CONTEXT_ONCE',
          },
        ]
      },
      onPrompt: async ({ attempt }) => {
        if (attempt <= 2) {
          throw new AgentRequestError('agent_error', POISONED_MODEL_ERROR)
        }
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Run unattended step' }],
    })

    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.entries.some((e) => e.kind === 'turn_end' && e.stopReason === 'end_turn')).toBe(
        true,
      )
    })

    expect(h.counts().promptCount).toBe(3)
    expect(h.counts().closeSessionCount).toBe(2)
    expect(h.counts().resumeCount).toBe(2)
    expect(pluginHookCalls).toBe(1)

    const textOf = (blocks: readonly PromptBlock[]) =>
      blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')

    // Attempt 1 carries the one-shot preamble; retries on the same session must not duplicate it.
    expect(textOf(h.promptBlocksSent[0]!)).toContain('KETTU_MEMORY_MARKER')
    expect(textOf(h.promptBlocksSent[1]!)).not.toContain('KETTU_MEMORY_MARKER')
    expect(textOf(h.promptBlocksSent[2]!)).not.toContain('KETTU_MEMORY_MARKER')
    // Plugin attachment text is preserved once per wire attempt and never duplicated on the user entry.
    for (const blocks of h.promptBlocksSent) {
      const matches = textOf(blocks).match(/PLUGIN_CONTEXT_ONCE/g) ?? []
      expect(matches).toHaveLength(1)
    }

    const snap = await h.sessions.snapshot(created.id)
    const userEntry = snap.entries.find(
      (entry): entry is Extract<ThreadEntry, { kind: 'user' }> => entry.kind === 'user',
    )
    expect(userEntry?.attached).toHaveLength(1)
    expect(snap.session.error).toBeNull()
  })

  it('falls through to normal failTurn once max poison retries are exhausted', async () => {
    const h = createHarness({
      onPrompt: async () => {
        throw new AgentRequestError('agent_error', POISONED_MODEL_ERROR)
      },
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Always poisoned' }],
    })

    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.error?.message).toContain('MODEL_PLACEHOLDER_M532')
    })

    // 1 initial attempt + 2 retries = 3 prompt calls total.
    expect(h.counts().promptCount).toBe(3)
  })

  it('does not retry after visible output has already been emitted', async () => {
    const h = createHarness({
      onPrompt: async ({ target }) => {
        target?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'a-1',
                markdown: 'Partial reply already shown',
                attachments: [],
                streaming: true,
              },
            },
          ],
          effects: [],
        })
        throw new AgentRequestError('agent_error', POISONED_MODEL_ERROR)
      },
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Emit then fail' }],
    })

    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.error).not.toBeNull()
    })

    expect(h.counts().promptCount).toBe(1)
  })

  it('does not auto-retry non-Antigravity or custom provider sessions on poisoned model errors', async () => {
    const claude = createHarness({
      agentId: 'claude-code',
      onPrompt: async () => {
        throw new AgentRequestError('agent_error', POISONED_MODEL_ERROR)
      },
    })
    await claude.sessions.load()
    const createdClaude = await claude.sessions.create({
      agentId: 'claude-code',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Not agy' }],
    })
    await vi.waitFor(async () => {
      const snap = await claude.sessions.snapshot(createdClaude.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.error).not.toBeNull()
    })
    expect(claude.counts().promptCount).toBe(1)

    const customProvider = createHarness({
      agentId: 'antigravity',
      onPrompt: async () => {
        throw new AgentRequestError('agent_error', POISONED_MODEL_ERROR)
      },
    })
    await customProvider.sessions.load()
    const createdProvider = await customProvider.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      provider: { providerId: 'custom', protocol: 'anthropic', model: 'm1' },
      prompt: [{ type: 'text', text: 'Custom provider' }],
    })
    await vi.waitFor(async () => {
      const snap = await customProvider.sessions.snapshot(createdProvider.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.error).not.toBeNull()
    })
    expect(customProvider.counts().promptCount).toBe(1)
  })

  it('aborts the retry backoff immediately when the turn is cancelled', async () => {
    const h = createHarness({
      timings: { agyPoisonRetryBackoffMs: [30_000, 60_000] },
      onPrompt: async () => {
        throw new AgentRequestError('agent_error', POISONED_MODEL_ERROR)
      },
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Cancel during backoff' }],
    })

    // Wait until attempt 1 failed and evicted the poisoned process into the 30s backoff wait.
    await vi.waitFor(() => {
      expect(h.counts().promptCount).toBe(1)
      expect(h.counts().closeSessionCount).toBe(1)
    })

    const started = performance.now()
    await h.sessions.cancel(created.id)
    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.entries.some((e) => e.kind === 'turn_end' && e.stopReason === 'cancelled')).toBe(
        true,
      )
    })

    expect(performance.now() - started).toBeLessThan(2_000)
    expect(h.counts().promptCount).toBe(1)
  })

  it('retries poisoned errors when a connection emitted an error notice entry, clearing stale notices (#7586)', async () => {
    const h = createHarness({
      onPrompt: async ({ attempt, target }) => {
        if (attempt <= 2) {
          const noticeId = `n-poison-${attempt}`
          target?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'notice',
                  id: noticeId,
                  severity: 'error',
                  title: POISONED_M535_ERROR,
                },
              },
            ],
            effects: [],
          })
          throw new AgentRequestError('agent_error', POISONED_M535_ERROR, null, undefined, noticeId)
        }
        target?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'a-recovered',
                markdown: 'Recovered cleanly after notice cleanup.',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Retry after error notice' }],
    })

    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.entries.some((e) => e.kind === 'turn_end' && e.stopReason === 'end_turn')).toBe(
        true,
      )
    })
    await h.sessions.flush()

    expect(h.counts()).toEqual({
      resumeCount: 2,
      closeSessionCount: 2,
      promptCount: 3,
    })
    expect(
      h.diagnosticEvents.filter((item) => item.event === 'agy poisoned prompt retry'),
    ).toHaveLength(2)

    const snap = await h.sessions.snapshot(created.id)
    expect(snap.session.error).toBeNull()
    expect(snap.entries.filter((e) => e.kind === 'notice')).toEqual([])
    expect(
      snap.entries
        .filter((e): e is Extract<ThreadEntry, { kind: 'agent' }> => e.kind === 'agent')
        .map((e) => e.markdown),
    ).toEqual(['Recovered cleanly after notice cleanup.'])
    expect(
      h.storedThreads.get(created.id)?.entries.filter((item) => item.entry.kind === 'notice') ?? [],
    ).toEqual([])
  })

  async function createRealAgyAcpHarness(
    onPrompt: (
      attempt: number,
      notify: (text: string) => Promise<void>,
    ) => Promise<{ stopReason: 'end_turn' }>,
  ) {
    let promptCalls = 0
    let resumeCalls = 0
    let closeCalls = 0
    const healthyOptions = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        currentValue: 'default',
        options: [{ value: 'default', name: 'Default' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ]

    const fakeAgy = agent({ name: 'agy' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
        },
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'acp-real-agy-1',
        configOptions: healthyOptions,
      }))
      .onRequest(methods.agent.session.resume, () => {
        resumeCalls += 1
        return { configOptions: healthyOptions }
      })
      .onRequest(methods.agent.session.close, () => {
        closeCalls += 1
        return {}
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        promptCalls += 1
        const notify = async (text: string): Promise<void> => {
          await ctx.client.notify(methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
            },
          })
        }
        return await onPrompt(promptCalls, notify)
      })
      .onNotification(methods.agent.session.cancel, () => {})

    const connection = AcpConnection.connect(inProcessTransport(fakeAgy), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
      agyTailReader: null,
    })
    connections.push(connection)
    await connection.initialize('1.0.0')

    const harness = createHarness({
      connection,
      closeSession: true,
      onPrompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
    })
    await harness.sessions.load()

    return {
      ...harness,
      acpCounts: () => ({ promptCalls, resumeCalls, closeCalls }),
    }
  }

  it('retries agy inline agent_message_chunk M535 warning and recovers without residual notice (#7586)', async () => {
    const h = await createRealAgyAcpHarness(async (attempt, notify) => {
      if (attempt <= 2) {
        await notify(`\n\u26a0 ${POISONED_M535_ERROR}\n`)
        return { stopReason: 'end_turn' }
      }
      await notify('Recovered after inline M535 retry.')
      return { stopReason: 'end_turn' }
    })

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Run after proxy glitch' }],
    })

    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.entries.some((e) => e.kind === 'turn_end' && e.stopReason === 'end_turn')).toBe(
        true,
      )
    })

    expect(h.acpCounts()).toEqual({
      promptCalls: 3,
      resumeCalls: 2,
      closeCalls: 2,
    })
    expect(
      h.diagnosticEvents.filter((item) => item.event === 'agy poisoned prompt retry'),
    ).toHaveLength(2)

    const snap = await h.sessions.snapshot(created.id)
    expect(snap.session.error).toBeNull()
    expect(snap.entries.filter((e) => e.kind === 'notice')).toEqual([])
    expect(
      snap.entries
        .filter((e): e is Extract<ThreadEntry, { kind: 'agent' }> => e.kind === 'agent')
        .map((e) => e.markdown),
    ).toEqual(['Recovered after inline M535 retry.'])
    expect(
      h.patches
        .flatMap((batch) => batch.patches)
        .filter((patch) => patch.op === 'entry.add' && patch.entry.kind === 'notice'),
    ).toEqual([])
  })

  it('surfaces a single turn_failed notice once inline M535 retries are exhausted (#7586)', async () => {
    const h = await createRealAgyAcpHarness(async (_attempt, notify) => {
      await notify(`\n\u26a0 ${POISONED_M535_ERROR}\n`)
      return { stopReason: 'end_turn' }
    })

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Still poisoned' }],
    })

    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.error?.message).toContain('MODEL_PLACEHOLDER_M535')
    })

    expect(h.acpCounts().promptCalls).toBe(3)
    expect(
      h.diagnosticEvents.filter((item) => item.event === 'agy poisoned prompt retry'),
    ).toHaveLength(2)

    const snap = await h.sessions.snapshot(created.id)
    const notices = snap.entries.filter(
      (e): e is Extract<ThreadEntry, { kind: 'notice' }> => e.kind === 'notice',
    )
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      severity: 'error',
      cause: 'turn_failed',
    })
    expect(notices[0]?.description).toContain('MODEL_PLACEHOLDER_M535')
    expect(h.sessions.takeReturned(created.id)).toEqual([
      {
        sessionId: created.id,
        content: [{ type: 'text', text: 'Still poisoned' }],
      },
    ])
  })

  it('does not retry inline M535 warning when real output was already emitted in the turn (#7586)', async () => {
    const h = await createRealAgyAcpHarness(async (_attempt, notify) => {
      await notify('Partial reply before failure.')
      await notify(`\n\u26a0 ${POISONED_M535_ERROR}\n`)
      return { stopReason: 'end_turn' }
    })

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Stream then fail' }],
    })

    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.error?.message).toContain('MODEL_PLACEHOLDER_M535')
    })

    expect(h.acpCounts().promptCalls).toBe(1)
    expect(h.diagnosticEvents.filter((item) => item.event === 'agy poisoned prompt retry')).toEqual(
      [],
    )

    const snap = await h.sessions.snapshot(created.id)
    expect(
      snap.entries
        .filter((e): e is Extract<ThreadEntry, { kind: 'agent' }> => e.kind === 'agent')
        .map((e) => e.markdown),
    ).toEqual(['Partial reply before failure.'])
    const notices = snap.entries.filter(
      (e): e is Extract<ThreadEntry, { kind: 'notice' }> => e.kind === 'notice',
    )
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      severity: 'error',
      cause: 'turn_failed',
    })
    expect(notices[0]?.description).toContain('MODEL_PLACEHOLDER_M535')
  })
})

describe('Antigravity degraded mode-only session/new protection (#6524)', () => {
  async function seededOptionsStore(): Promise<AgentOptionsStore> {
    const store = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    const healthy = AGY_HEALTHY_CONFIG()
    store.started('antigravity', healthy, '/repo')
    const modelOpt = healthy.find((o) => o.category === 'model')!
    store.chose('antigravity', modelOpt, 'gemini-4-neon', healthy)
    return store
  }

  it('retries prepare once when Antigravity returns a mode-only config and recovers without unmet model notices', async () => {
    const optionsStore = await seededOptionsStore()
    const recycled: string[] = []
    const h = createHarness({
      closeSession: false,
      optionsStore,
      recycleUnhealthy: async (_agentId, reason) => {
        recycled.push(reason)
      },
      onNewSession: (attempt) =>
        attempt === 1
          ? { sessionId: 'acp-prep-1', config: AGY_OMITTED_MODEL_CONFIG(), poisoned: true }
          : { sessionId: 'acp-prep-2', config: AGY_HEALTHY_CONFIG(), poisoned: false },
      onPrompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
    })
    await h.sessions.load()

    const prepared = await h.sessions.prepare(
      { agentId: 'antigravity', projectPath: '/repo' },
      'win-1',
    )
    expect(h.newSessionCount()).toBe(2)
    expect(recycled).toEqual(['empty model table on session/new'])
    expect(prepared.acpSessionId).toBe('acp-prep-2')
    expect(prepared.status).toBe('ready')
    expect(prepared.prepared?.config.find((o) => o.category === 'model')?.value).toBe(
      'gemini-4-neon',
    )
    expect(prepared.prepared?.notices).toEqual([])
    expect(
      optionsStore.get('antigravity')?.config.find((o) => o.category === 'model')?.choices,
    ).toHaveLength(1)
  })

  it('aborts prepare cleanly when Antigravity remains mode-only after retry, preserving cached models', async () => {
    const optionsStore = await seededOptionsStore()
    const h = createHarness({
      closeSession: true,
      optionsStore,
      onNewSession: (attempt) => ({
        sessionId: `acp-prep-bad-${attempt}`,
        config: AGY_OMITTED_MODEL_CONFIG(),
        poisoned: true,
      }),
      onPrompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
    })
    await h.sessions.load()

    await expect(
      h.sessions.prepare({ agentId: 'antigravity', projectPath: '/repo' }, 'win-1'),
    ).rejects.toThrow(/plan model not specified|valid model/i)

    expect(h.newSessionCount()).toBe(2)
    expect(h.closedSessionIds).toEqual(['acp-prep-bad-1', 'acp-prep-bad-2'])
    expect(h.sessions.list()).toEqual([])
    expect(
      optionsStore.get('antigravity')?.config.find((o) => o.category === 'model')?.choices,
    ).toEqual([{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }])
    expect(optionsStore.rememberedOf('antigravity')).toEqual({ model: 'gemini-4-neon' })
  })

  it('retries interactive sessions.create once on a mode-only Antigravity session/new and sends the first prompt cleanly', async () => {
    const optionsStore = await seededOptionsStore()
    const recycled: string[] = []
    const promptedSessions: string[] = []
    const h = createHarness({
      closeSession: false,
      optionsStore,
      recycleUnhealthy: async (_agentId, reason) => {
        recycled.push(reason)
      },
      onNewSession: (attempt) =>
        attempt === 1
          ? { sessionId: 'acp-create-1', config: AGY_OMITTED_MODEL_CONFIG(), poisoned: true }
          : { sessionId: 'acp-create-2', config: AGY_HEALTHY_CONFIG(), poisoned: false },
      onPrompt: async ({ sessionId }) => {
        promptedSessions.push(sessionId)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      options: { model: 'gemini-4-neon' },
      prompt: [{ type: 'text', text: 'Interactive recovery' }],
    })

    expect(h.newSessionCount()).toBe(2)
    expect(recycled).toEqual(['empty model table on session/new'])
    await vi.waitFor(() => {
      expect(promptedSessions).toEqual(['acp-create-2'])
      expect(h.sessions.summary(created.id).status).toBe('ready')
    })
    const snap = await h.sessions.snapshot(created.id)
    expect(snap.session.queuePaused).toBe(false)
    expect(snap.session.queue).toEqual([])
    expect(snap.session.config.find((o) => o.category === 'model')?.value).toBe('gemini-4-neon')
  })

  it('rejects an interactive start if the retry still has no model table (#13646)', async () => {
    const optionsStore = await seededOptionsStore()
    const h = createHarness({
      optionsStore,
      onNewSession: (attempt) => ({
        config: attempt === 1 ? AGY_OMITTED_MODEL_CONFIG() : [],
      }),
      onPrompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
    })
    await h.sessions.load()

    await expect(
      h.sessions.create({
        agentId: 'antigravity',
        projectPath: '/repo',
        prompt: [{ type: 'text', text: 'Interactive start' }],
      }),
    ).rejects.toMatchObject({
      code: 'agent_error',
      message: expect.stringMatching(/plan model not specified|valid model/i),
    })
    expect(h.newSessionCount()).toBe(2)
    expect(h.closedSessionIds).toEqual(['acp-agy-1', 'acp-agy-2'])
    expect(h.counts().promptCount).toBe(0)
    expect(h.sessions.list()).toEqual([])
    expect(optionsStore.get('antigravity')?.config).toEqual(AGY_HEALTHY_CONFIG())
    expect(optionsStore.rememberedOf('antigravity')).toEqual({ model: 'gemini-4-neon' })
  })

  it.each([
    { during: 'initial newSession', attempts: 1 },
    { during: 'retry ensureReady', attempts: 1 },
    { during: 'retry newSession', attempts: 2 },
  ])('discards mode-only sessions on shutdown during $during', async ({ during, attempts }) => {
    const h = createHarness({
      onNewSession: (attempt) => {
        if (during !== 'retry ensureReady' && attempt === attempts) h.sessions.shutdown()
        return { config: AGY_OMITTED_MODEL_CONFIG() }
      },
      onPrompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
    })
    await h.sessions.load()
    const ensureReady = h.agents.ensureReady.bind(h.agents)
    vi.spyOn(h.agents, 'ensureReady').mockImplementation(async (agentId) => {
      if (during === 'retry ensureReady' && h.newSessionCount() === 1) h.sessions.shutdown()
      return ensureReady(agentId)
    })

    await expect(
      h.sessions.create({
        agentId: 'antigravity',
        projectPath: '/repo',
        options: { model: 'gemini-4-neon' },
        prompt: [{ type: 'text', text: 'Interrupted start' }],
      }),
    ).rejects.toMatchObject({ code: 'agent_error' })
    await h.sessions.startsSettled()
    expect(h.newSessionCount()).toBe(attempts)
    expect(h.closedSessionIds).toEqual(['acp-agy-1', 'acp-agy-2'].slice(0, attempts))
    expect(h.sessions.list()).toEqual([])
    expect(h.storedThreads.size).toBe(0)
  })

  it('recycles both mode-only attempts when a model is explicitly requested without a cache', async () => {
    const recycleUnhealthy = vi.fn(async () => {})
    const h = createHarness({
      closeSession: false,
      recycleUnhealthy,
      onNewSession: () => ({ config: AGY_OMITTED_MODEL_CONFIG() }),
      onPrompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
    })
    await h.sessions.load()

    await expect(
      h.sessions.create({
        agentId: 'antigravity',
        projectPath: '/repo',
        options: { model: 'gemini-4-neon' },
      }),
    ).rejects.toMatchObject({ code: 'agent_error' })
    expect(h.newSessionCount()).toBe(2)
    expect(recycleUnhealthy).toHaveBeenCalledTimes(2)
    expect(h.sessions.list()).toEqual([])
  })

  it('ignores degraded mode-only Antigravity configs from optionsSeen and retry rebuilds without wiping cached models', async () => {
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    const h = createHarness({
      closeSession: true,
      optionsStore,
      timings: { agyPoisonRetryBackoffMs: [] },
      onNewSession: (attempt) => ({
        sessionId: `acp-degraded-${attempt}`,
        config: AGY_OMITTED_MODEL_CONFIG(),
        poisoned: true,
      }),
      onResume: () => ({ config: AGY_OMITTED_MODEL_CONFIG(), poisoned: true }),
      onPrompt: async () => {
        throw new AgentRequestError(
          'agent_error',
          'failed to construct executor: plan model not specified; you must specify a valid model',
        )
      },
    })
    await h.sessions.load()

    // Start before the first healthy probe so the session still needs a model on retry.
    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: '/repo' })
    h.agents.hooks.optionsSeen('antigravity', AGY_HEALTHY_CONFIG(), '/repo')
    h.agents.hooks.optionsSeen('antigravity', AGY_OMITTED_MODEL_CONFIG(), '/repo')
    expect(
      optionsStore.get('antigravity')?.config.find((o) => o.category === 'model')?.choices,
    ).toEqual([{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }])

    // 2. Retry rebuild when newSession still returns mode-only discards the degraded setup and
    //    preserves the cached model list.
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Fails while degraded' }])
    await vi.waitFor(() => {
      expect(h.sessions.summary(created.id).lastTurn?.reason).toBe('failed')
    })

    const countBeforeRetry = h.newSessionCount()
    await h.sessions.retry(created.id)
    await vi.waitFor(() => {
      expect(h.newSessionCount()).toBeGreaterThan(countBeforeRetry)
    })
    expect(h.closedSessionIds).toContain(`acp-degraded-${countBeforeRetry + 1}`)
    expect(
      optionsStore.get('antigravity')?.config.find((o) => o.category === 'model')?.choices,
    ).toEqual([{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }])
  })
})

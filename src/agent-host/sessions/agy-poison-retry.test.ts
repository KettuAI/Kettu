import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, PatchBatch, ThreadEntry } from '@shared/thread'
import type { StoredThread } from '../threads/model'
import type { ThreadStore } from '../threads/store'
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
import {
  SessionManager,
  type SessionEvents,
  type SessionManagerDeps,
  type SessionTimings,
} from '../sessions'
import { JsonFile, parseSessionsFile, returnedFile, type SessionsFile } from '../storage'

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

let dir: string
let managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-agy-poison-retry-'))
  managers = []
  setLocale('en')
})

afterEach(async () => {
  for (const sessions of managers.splice(0)) {
    sessions.shutdown()
    await sessions.flush()
  }
  setLocale('en')
  await rm(dir, { recursive: true, force: true })
})

interface HarnessOptions {
  agentId?: AgentId
  timings?: Partial<SessionTimings>
  closeSession?: boolean
  recycleUnhealthy?: (agentId: AgentId, reason: string) => Promise<void>
  initialPoisoned?: boolean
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
  pluginAttachments?: () => ReturnType<PluginHooks['attachments']>
  mcpGuide?: string
  memoryText?: string
}

function createHarness(options: HarnessOptions) {
  const agentId: AgentId = options.agentId ?? 'antigravity'
  const targets = new Map<string, SessionTarget>()
  const patches: PatchBatch[] = []
  const promptBlocksSent: Array<readonly PromptBlock[]> = []
  let resumeCount = 0
  let closeSessionCount = 0
  let promptCount = 0
  let currentPoisoned = options.initialPoisoned === true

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
    newSession: async () => ({ sessionId: 'acp-agy-1', config: AGY_HEALTHY_CONFIG() }),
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
    isAgySessionPoisoned: () => currentPoisoned,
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
    closeSession: async () => {
      closeSessionCount++
      currentPoisoned = false
    },
    close: () => {},
  } as Partial<AgentConnection> as AgentConnection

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
        for (const item of prev.entries) map.set(item.entry.id, item)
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
  managers.push(sessions)

  return {
    sessions,
    diagnostics,
    diagnosticEvents,
    patches,
    promptBlocksSent,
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
})

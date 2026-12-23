// What the process that runs Cline's SDK decides itself, against a stand-in SDK: which provider a
// session runs on, when a core starts and what it carries, and which tool calls ask the user.

import { describe, expect, it } from 'vitest'
import { Host, HostError, mcpToolName, type HostPeer } from './host-sessions'
import {
  ERROR,
  METHOD,
  type ClineModelApi,
  type OpenParams,
  type OpenResult,
  type TurnResult,
} from './protocol'
import type {
  Sdk,
  SdkCompactionPass,
  SdkCoreOptions,
  SdkMessage,
  SdkModelInfo,
  SdkProviderSettings,
  SdkSessionEvent,
  SdkStartInput,
} from './sdk'

type Approval = { approved: boolean; reason?: string }

type ScriptTool = string | { name: string; input?: Record<string, unknown> }

/** What a stand-in core does when prompted: the calls it asks approval for, and how it ends. */
interface Script {
  tools?: ScriptTool[]
  fatal?: string
  finishReason?: string
}

class FakeCore {
  started: SdkStartInput | null = null
  disposed: string | null = null
  sent: { prompt: string; mode?: string; delivery?: string }[] = []
  approvals: Approval[] = []
  models: string[] = []
  /** The working contexts a compaction kept for the session. */
  compacted: unknown[] = []
  private listener: ((event: SdkSessionEvent) => void) | null = null
  messages: SdkMessage[] = []

  constructor(
    readonly options: SdkCoreOptions,
    private readonly world: World,
  ) {}

  async start(input: SdkStartInput): Promise<{ sessionId: string }> {
    this.started = input
    this.messages = [...(input.initialMessages ?? [])]
    const sessionId = String(input.config.sessionId)
    if (this.messages.length > 0) {
      this.world.stored[sessionId] = [...this.messages]
      this.world.rows[sessionId] = {
        sessionId,
        provider: String(input.config.providerId ?? 'anthropic'),
        model: String(input.config.modelId ?? 'model-a'),
        cwd: String(input.config.cwd ?? '/work/app'),
      }
    }
    return { sessionId }
  }

  async send(input: {
    sessionId: string
    prompt: string
    mode?: string
    delivery?: 'queue' | 'steer'
  }) {
    this.sent.push({ prompt: input.prompt, mode: input.mode, delivery: input.delivery })
    if (input.delivery === 'steer') return undefined
    const script = this.world.script
    for (const [index, entry] of (script.tools ?? []).entries()) {
      const toolName = typeof entry === 'string' ? entry : entry.name
      const toolInput = typeof entry === 'string' ? {} : (entry.input ?? {})
      this.approvals.push(
        await this.options.capabilities!.requestToolApproval!({
          sessionId: input.sessionId,
          toolCallId: `call_${index}`,
          toolName,
          input: toolInput,
        }),
      )
    }
    if (script.fatal) {
      this.listener?.({
        type: 'agent_event',
        payload: {
          sessionId: input.sessionId,
          event: {
            type: 'error',
            error: new Error(script.fatal),
            recoverable: false,
            iteration: 1,
          },
        },
      } as unknown as SdkSessionEvent)
    }
    this.messages.push(
      { role: 'user', content: input.prompt },
      { role: 'assistant', content: 'ok' },
    )
    return {
      finishReason: script.finishReason ?? 'completed',
      model: { id: 'model-a' },
      usage: { inputTokens: 10, outputTokens: 2, totalCost: 0.5 },
    }
  }

  async abort(): Promise<void> {}
  async dispose(reason?: string): Promise<void> {
    this.disposed = reason ?? ''
  }
  async get(sessionId: string) {
    return this.world.rows[sessionId]
  }
  async readMessages(sessionId: string): Promise<SdkMessage[]> {
    return this.started ? this.messages : (this.world.stored[sessionId] ?? [])
  }
  async readSessionCompactionState(sessionId: string): Promise<unknown> {
    return this.world.compactionStates?.[sessionId]
  }
  async updateSessionCompactionState(
    _sessionId: string,
    state: unknown,
  ): Promise<{ updated: boolean }> {
    this.compacted.push(state)
    return { updated: true }
  }
  subscribe(listener: (event: SdkSessionEvent) => void): () => void {
    this.listener = listener
    return () => (this.listener = null)
  }
  async updateSessionModel(_sessionId: string, modelId: string): Promise<void> {
    this.models.push(modelId)
  }
  async updateSessionConnection(): Promise<void> {}
}

interface World {
  settings: Record<string, SdkProviderSettings>
  lastUsed: string | null
  rows: Record<string, { sessionId: string; provider: string; model: string; cwd: string }>
  stored: Record<string, SdkMessage[]>
  compactionStates?: Record<
    string,
    { sourceCount: number; messages: SdkMessage[]; system_prompt?: string }
  >
  /** The compaction the user chose in Cline; undefined for one who never chose. */
  compaction?: 'basic' | 'agentic' | 'off'
  script: Script
  cores: FakeCore[]
  down: string[]
  /** What a compaction by hand was made with and given, and how it ends. */
  compactions: { config: Record<string, unknown>; input?: Parameters<SdkCompactionPass>[0] }[]
  compactEnds?: 'fails' | 'waits'
}

function world(overrides: Partial<World> = {}): World {
  return {
    settings: { anthropic: { provider: 'anthropic', apiKey: 'key', model: 'model-a' } },
    lastUsed: 'anthropic',
    rows: {},
    stored: {},
    script: {},
    cores: [],
    down: [],
    compactions: [],
    ...overrides,
  }
}

function fakeSdk(w: World): Sdk {
  const models: Record<string, Record<string, SdkModelInfo>> = {
    anthropic: {
      'model-a': {
        id: 'model-a',
        name: 'Model A',
        contextWindow: 400_000,
        maxInputTokens: 258_400,
        capabilities: ['reasoning', 'images'],
      },
      'model-b': { id: 'model-b', name: 'Model B', contextWindow: 128_000, capabilities: [] },
    },
    cline: { 'cline/default': { id: 'cline/default', name: 'Default', capabilities: [] } },
  }
  const sdk: Partial<Sdk> = {
    CORE_BUILD_VERSION: '0.2.0',
    ClineCore: {
      create: async (options) => {
        const core = new FakeCore(options, w)
        w.cores.push(core)
        return core
      },
    },
    ProviderSettingsManager: class {
      getProviderSettings(id: string) {
        return w.settings[id]
      }
      getLastUsedProviderSettings() {
        return w.lastUsed ? w.settings[w.lastUsed] : undefined
      }
      read() {
        return { providers: w.settings }
      }
    },
    InMemoryMcpManager: class {
      async registerServer() {}
      async dispose() {}
    },
    Llms: {
      getModelsForProvider: async (id) => models[id] ?? {},
      getProvider: async (id) => ({
        name: id === 'cline' ? 'Cline' : id,
        defaultModelId: id === 'cline' ? 'cline/default' : 'model-b',
      }),
    },
    createDefaultMcpServerClientFactory: () => ({}),
    // A server is first reached when its tools are listed.
    createMcpTools: async ({ serverName }) => {
      if (w.down.includes(serverName)) throw new Error('connection refused')
      return [{ name: `${serverName}__set_plan` }]
    },
    isProviderSettingsUsable: (_id, settings) => !!settings?.apiKey,
    isOAuthProvider: (id) => id === 'cline' || id === 'cline-pass' || id === 'openai-codex',
    getPersistedProviderApiKey: (_id, settings) => settings?.apiKey,
    getClineDefaultSystemPrompt: (options) =>
      `mode=${String(options.mode)} rules=${String(options.rules ?? '')}`,
    buildWorkspaceMetadata: async () => '',
    readCompactionModeGlobally: () => w.compaction,
    projectSessionCompactionState: (state, messages) => {
      const s = state as { sourceCount?: number; messages?: SdkMessage[] } | undefined
      if (!s || typeof s.sourceCount !== 'number' || s.sourceCount > messages.length) {
        return undefined
      }
      return [...(s.messages ?? []), ...messages.slice(s.sourceCount)]
    },
    createSessionCompactionState: (input) => ({ kept: input }),
    toProviderConfig: (settings) => ({ fromSettings: settings }),
    // Like the SDK's, a pass says when it starts and ends; it is undefined for a config that
    // does not compact.
    createContextCompactionPrepareTurn: (config, options) => {
      const made: World['compactions'][number] = { config: { ...config, options } }
      w.compactions.push(made)
      if ((config.compaction as { enabled?: boolean }).enabled !== true) return undefined
      return async (input) => {
        made.input = input
        const notice = (phase: string) =>
          input.emitStatusNotice?.(phase === 'started' ? 'compacting' : 'compacted', {
            kind: 'manual_compaction',
            reason: 'manual_compaction',
            phase,
          })
        notice('started')
        if (w.compactEnds === 'fails') throw new Error('401 unauthorized')
        if (w.compactEnds === 'waits') {
          await new Promise((_, reject) =>
            input.abortSignal.addEventListener('abort', () => reject(new Error('aborted'))),
          )
        }
        notice('completed')
        return { messages: [{ role: 'user', content: 'summary' }] }
      }
    },
    loginAndSaveLocalProviderOAuthCredentials: async (_manager, id, openUrl) => {
      openUrl('https://sign-in.test/page')
      w.settings[id] = { provider: id, apiKey: 'token' }
      return w.settings[id]
    },
  }
  return sdk as Sdk
}

function setup(
  w: World = world(),
  answer: (params: unknown) => unknown = () => ({ approved: true }),
) {
  const asked: { method: string; params: unknown }[] = []
  const events: unknown[] = []
  const peer: HostPeer = {
    ask: async <T>(method: string, params: unknown) => {
      asked.push({ method, params })
      return answer(params) as T
    },
    notify: (_method, params) => void events.push(params),
    log: () => {},
  }
  const host = new Host(fakeSdk(w), peer)
  const open = (params: Partial<OpenParams> = {}) =>
    host.serve(METHOD.open, {
      sessionId: 's1',
      cwd: '/work/app',
      resume: false,
      settings: {},
      mcpServers: [],
      instructions: null,
      ...params,
    }) as Promise<OpenResult>
  const prompt = (text = 'hello') =>
    host.serve(METHOD.prompt, {
      sessionId: 's1',
      text,
      images: [],
      files: [],
    }) as Promise<TurnResult>
  const set = (settings: Record<string, unknown>) =>
    host.serve(METHOD.set, { sessionId: 's1', settings })
  const compact = () => host.serve(METHOD.compact, { sessionId: 's1' })
  /** The cores of sessions; the first core only reads the store. */
  const sessionCores = () => w.cores.filter((core) => core.options.capabilities)
  return { host, w, asked, events, open, prompt, set, compact, sessionCores }
}

describe('Cline host sessions', () => {
  it('asks for a sign-in while Cline holds none', async () => {
    const { open } = setup(world({ settings: {}, lastUsed: null }))
    await expect(open()).rejects.toMatchObject({ code: ERROR.authRequired })
  })

  it('starts a session on the provider and model Cline last ran with', async () => {
    const { open } = setup()
    const opened = await open()
    expect(opened).toMatchObject({
      stored: false,
      settings: { provider: 'anthropic', model: 'model-a', mode: 'act', autoApprove: false },
    })
    expect(opened.providers.map((provider) => [provider.id, provider.ready])).toEqual([
      ['anthropic', true],
      ['cline', false],
      ['cline-pass', false],
      ['openai-codex', false],
    ])
  })

  it('reports the input a model takes as its window, which Cline compacts against', async () => {
    const { open } = setup()
    const opened = await open()
    expect(opened.models.map((model) => [model.id, model.contextWindow])).toEqual([
      ['model-a', 258_400],
      ['model-b', 128_000],
    ])
  })

  it('compacts a session unless the user turned that off in Cline, as its own CLI does', async () => {
    const started = async (compaction?: World['compaction']) => {
      const { open, prompt, sessionCores } = setup(world({ compaction }))
      await open()
      await prompt()
      return sessionCores()[0]!.started!.config.compaction
    }
    expect(await started()).toEqual({ enabled: true })
    expect(await started('basic')).toEqual({ enabled: true, strategy: 'basic' })
    expect(await started('off')).toEqual({ enabled: false })
  })

  it('starts no core until the first prompt, then one under the id Kettu holds', async () => {
    const { open, prompt, sessionCores } = setup()
    await open({ instructions: 'Kettu paragraph.' })
    expect(sessionCores()).toHaveLength(0)
    const result = await prompt()
    expect(result).toEqual({
      finishReason: 'completed',
      model: 'model-a',
      userRef: '1',
      usage: {
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cost: 0.5,
      },
    })
    const [core] = sessionCores()
    expect(core!.options).toMatchObject({ clientName: 'kettu', backendMode: 'local' })
    expect(core!.started).toMatchObject({
      source: 'cli',
      interactive: true,
      config: {
        sessionId: 's1',
        providerId: 'anthropic',
        modelId: 'model-a',
        apiKey: 'key',
        mode: 'act',
        cwd: '/work/app',
        systemPrompt: 'mode=act rules=Kettu paragraph.',
      },
    })
    expect(core!.started!.initialMessages).toBeUndefined()
  })

  it('carries on a stored session with its own provider, model and conversation', async () => {
    const stored: SdkMessage[] = [
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: 'reply' },
    ]
    const { open, prompt, sessionCores } = setup(
      world({
        rows: {
          s1: { sessionId: 's1', provider: 'anthropic', model: 'model-b', cwd: '/work/app' },
        },
        stored: { s1: stored },
      }),
    )
    const opened = await open({ resume: true })
    expect(opened).toMatchObject({ stored: true, settings: { model: 'model-b' } })
    await prompt()
    expect(sessionCores()[0]!.started).toMatchObject({
      config: { sessionId: 's1', modelId: 'model-b' },
      initialMessages: stored,
    })
  })

  it('says whether a session to resume is not there or could not be read', async () => {
    expect(await setup(world()).open({ resume: true })).toMatchObject({ missing: 'none' })
    const row = { sessionId: 's1', provider: 'anthropic', model: 'model-b', cwd: '/work/app' }
    expect(await setup(world({ rows: { s1: row } })).open({ resume: true })).toMatchObject({
      missing: 'unread',
    })
    expect(await setup(world()).open()).not.toHaveProperty('missing')
  })

  it('lets safe tools run, asks for the others, and remembers an answer for the session', async () => {
    const answers = [{ approved: true }, { approved: true, always: true }, { approved: false }]
    const { open, prompt, asked, w, sessionCores } = setup(world(), () => answers.shift())
    await open()
    w.script = { tools: ['run_commands', 'editor', 'editor', 'run_commands'] }
    await prompt()
    const [core] = sessionCores()
    // Reads and questions never reach the approval, by the policies the core starts with.
    expect(core!.started!.toolPolicies).toMatchObject({
      '*': { autoApprove: false },
      read_files: { autoApprove: true },
      ask_question: { autoApprove: true },
    })
    expect(core!.started!.toolPolicies!.run_commands).toBeUndefined()
    // run_commands once, editor always, then editor again unasked, and run_commands denied.
    expect(asked.map((ask) => (ask.params as { toolName: string }).toolName)).toEqual([
      'run_commands',
      'editor',
      'run_commands',
    ])
    expect(core!.approvals).toEqual([
      { approved: true },
      { approved: true },
      { approved: true },
      {
        approved: false,
        reason: 'This tool call was rejected by the user and not executed.',
      },
    ])
  })

  it('asks for nothing once tools are approved automatically', async () => {
    const { open, prompt, set, asked, w } = setup()
    await open()
    await set({ autoApprove: true })
    w.script = { tools: ['run_commands'] }
    await prompt()
    expect(asked).toEqual([])
  })

  it("runs an MCP server's tools it may run unasked, and asks for the server's other tools", async () => {
    const { open, prompt, asked, w, sessionCores } = setup(world({ down: ['down'] }))
    await open({
      mcpServers: [
        {
          name: 'kettu',
          type: 'streamableHttp',
          url: 'http://k',
          headers: {},
          autoAllow: ['set_plan'],
        },
        { name: 'down', type: 'streamableHttp', url: 'http://d', headers: {}, autoAllow: [] },
      ],
    })
    w.script = { tools: ['kettu__set_plan', 'kettu__create_artifact'] }
    await prompt()
    expect(asked.map((ask) => (ask.params as { toolName: string }).toolName)).toEqual([
      'kettu__create_artifact',
    ])
    // The server that could not be reached is left out; the session runs without it.
    expect(sessionCores()[0]!.started!.config.extraTools).toEqual([{ name: 'kettu__set_plan' }])
  })

  it('unwraps kettu__call_kettu_tool for schema lookups and autoAllow tools while scoping always-allow to the target tool', async () => {
    const { open, prompt, asked, w } = setup(world(), () => ({ approved: true, always: true }))
    await open({
      mcpServers: [
        {
          name: 'kettu',
          type: 'streamableHttp',
          url: 'http://k',
          headers: {},
          autoAllow: ['list_memories'],
        },
      ],
    })
    w.script = {
      tools: [
        // Read-only schema lookup (no arguments) -> auto-allowed
        { name: 'kettu__call_kettu_tool', input: { tool: 'terminal_run' } },
        // Target tool is in autoAllow -> auto-allowed
        { name: 'kettu__call_kettu_tool', input: { tool: 'list_memories', arguments: {} } },
        // Privileged target tool -> asks user and caches always-allow only for `terminal_run`
        {
          name: 'kettu__call_kettu_tool',
          input: { tool: 'terminal_run', arguments: { command: 'ls' } },
        },
        // Repeated call to the same granted target tool -> auto-allowed
        {
          name: 'kettu__call_kettu_tool',
          input: { tool: 'terminal_run', arguments: { command: 'pwd' } },
        },
        // Different privileged target tool -> still asks user (gateway itself was not blanket-allowed)
        {
          name: 'kettu__call_kettu_tool',
          input: { tool: 'device_tap', arguments: { x: 1, y: 2 } },
        },
        // External server via gateway -> asks user even without arguments, and never blanket-allows gateway
        { name: 'kettu__call_kettu_tool', input: { server: 'ext', tool: 'run' } },
        { name: 'kettu__call_kettu_tool', input: { server: 'ext', tool: 'other' } },
      ],
    }
    await prompt()
    expect(asked.map((ask) => ask.params)).toEqual([
      expect.objectContaining({
        toolName: 'kettu__call_kettu_tool',
        input: { tool: 'terminal_run', arguments: { command: 'ls' } },
      }),
      expect.objectContaining({
        toolName: 'kettu__call_kettu_tool',
        input: { tool: 'device_tap', arguments: { x: 1, y: 2 } },
      }),
      expect.objectContaining({
        toolName: 'kettu__call_kettu_tool',
        input: { server: 'ext', tool: 'run' },
      }),
      expect.objectContaining({
        toolName: 'kettu__call_kettu_tool',
        input: { server: 'ext', tool: 'other' },
      }),
    ])
  })

  it('fails the turn with what the runtime could not go on from, a sign-in as one', async () => {
    const { open, prompt, w, events } = setup()
    await open()
    w.script = { fatal: '401 Unauthorized' }
    await expect(prompt()).rejects.toMatchObject({
      code: ERROR.authRequired,
      message: '401 Unauthorized',
    })
    expect(events.at(-1)).toMatchObject({
      sessionId: 's1',
      event: { type: 'error', error: { message: '401 Unauthorized' }, recoverable: false },
    })
    w.script = { fatal: 'The provider is down' }
    await expect(prompt()).rejects.toMatchObject({ code: ERROR.failed })
    w.script = { fatal: 'aborted', finishReason: 'aborted' }
    await expect(prompt()).resolves.toMatchObject({ finishReason: 'aborted' })
  })

  it('starts a new core with the conversation so far when the mode changes', async () => {
    const { open, prompt, set, sessionCores } = setup()
    await open()
    await prompt('first')
    await set({ mode: 'plan' })
    expect(sessionCores()[0]!.disposed).toBe('kettu_mode_change')
    await prompt('second')
    const [, second] = sessionCores()
    expect(second!.started).toMatchObject({
      config: { sessionId: 's1', mode: 'plan', systemPrompt: 'mode=plan rules=' },
      initialMessages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok' },
      ],
    })
    expect(second!.sent).toEqual([{ prompt: 'second', mode: 'plan', delivery: undefined }])
  })

  it('changes the model of a live session in place, and of a provider to one it lists', async () => {
    const w = world()
    w.settings.cline = { provider: 'cline', apiKey: 'token' }
    const { open, prompt, set, sessionCores } = setup(w)
    await open()
    await prompt()
    await set({ model: 'model-b' })
    expect(sessionCores()[0]!.models).toEqual(['model-b'])
    expect(sessionCores()[0]!.disposed).toBeNull()
    const changed = (await set({ provider: 'cline' })) as { settings: { model: string } }
    expect(changed.settings).toMatchObject({ provider: 'cline', model: 'cline/default' })
    expect(sessionCores()[0]!.disposed).toBe('kettu_provider_change')
  })

  it('compacts the whole conversation by hand, as its CLI does, into the working context', async () => {
    const { w, events, open, prompt, compact, sessionCores } = setup()
    await open()
    await prompt()
    const [core] = sessionCores()
    core!.messages.push({ role: 'assistant', content: 'shown', metadata: { displayOnly: true } })
    events.length = 0
    expect(await compact()).toEqual({ finishReason: 'completed', empty: false })
    const [made] = w.compactions
    expect(made!.config).toMatchObject({
      providerConfig: { fromSettings: { provider: 'anthropic', model: 'model-a', apiKey: 'key' } },
      providerId: 'anthropic',
      modelId: 'model-a',
      compaction: { enabled: true },
      sessionId: 's1',
      options: { mode: 'manual' },
    })
    expect(made!.input).toMatchObject({
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'ok' },
      ],
      model: { id: 'model-a', provider: 'anthropic', info: { maxInputTokens: 258_400 } },
    })
    expect(made!.input!.messages).toHaveLength(2)
    expect(events).toEqual(
      ['started', 'completed'].map((phase) => ({
        sessionId: 's1',
        event: expect.objectContaining({
          type: 'notice',
          reason: 'manual_compaction',
          metadata: expect.objectContaining({ phase }),
        }),
      })),
    )
    expect(core!.compacted).toEqual([
      expect.objectContaining({
        kept: expect.objectContaining({
          sourceMessages: core!.messages,
          compactedMessages: [{ role: 'user', content: 'summary' }],
        }),
      }),
    ])
    expect(sessionCores()).toHaveLength(1)
  })

  it('has nothing to compact before the first prompt, and refuses while Cline compacts not', async () => {
    const fresh = setup()
    await fresh.open()
    expect(await fresh.compact()).toEqual({ finishReason: 'completed', empty: true })
    expect(fresh.sessionCores()).toHaveLength(0)
    const off = setup(world({ compaction: 'off' }))
    await off.open()
    await off.prompt()
    await expect(off.compact()).rejects.toMatchObject({
      code: ERROR.failed,
      reason: 'compactionOff',
    })
    expect(off.w.compactions).toHaveLength(0)
  })

  it('stops a compaction the user stopped, and fails one the provider refused', async () => {
    const stopped = setup(world({ compactEnds: 'waits' }))
    await stopped.open()
    await stopped.prompt()
    const running = stopped.compact()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await expect(stopped.prompt()).rejects.toMatchObject({ code: ERROR.failed })
    await stopped.host.serve(METHOD.cancel, { sessionId: 's1' })
    expect(await running).toEqual({ finishReason: 'aborted', empty: false })
    expect(stopped.sessionCores()[0]!.compacted).toEqual([])

    const refused = setup(world({ compactEnds: 'fails' }))
    await refused.open()
    await refused.prompt()
    await expect(refused.compact()).rejects.toMatchObject({ code: ERROR.authRequired })
    expect(refused.events.at(-1)).toEqual({
      sessionId: 's1',
      event: {
        type: 'error',
        error: { message: '401 unauthorized' },
        recoverable: false,
        iteration: 0,
      },
    })
  })

  it('signs in through the page Cline hands over', async () => {
    const { host, asked, w } = setup(world({ settings: {}, lastUsed: null }))
    const result = (await host.serve(METHOD.signIn, { provider: 'cline' })) as {
      providers: { id: string; ready: boolean }[]
    }
    expect(asked).toEqual([
      { method: METHOD.openUrl, params: { url: 'https://sign-in.test/page' } },
    ])
    expect(result.providers.find((provider) => provider.id === 'cline')?.ready).toBe(true)
    expect(w.settings.cline?.apiKey).toBe('token')
  })

  it('answers an unknown session and an unknown method as errors', async () => {
    const { host } = setup()
    await expect(
      host.serve(METHOD.prompt, { sessionId: 'none', text: 'x', images: [], files: [] }),
    ).rejects.toMatchObject({ code: ERROR.noSession })
    await expect(host.serve('nope', {})).rejects.toBeInstanceOf(HostError)
  })

  it('rewinds a session to a trimmed fork, leaving the source intact, and handles first-turn rewind', async () => {
    const history: SdkMessage[] = [
      { role: 'user', content: 'first prompt' },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'second prompt' },
      { role: 'assistant', content: 'second reply' },
      { role: 'user', content: 'third prompt' },
      { role: 'assistant', content: 'third reply' },
    ]
    const w = world({
      rows: {
        s1: { sessionId: 's1', provider: 'anthropic', model: 'model-a', cwd: '/work/app' },
      },
      stored: { s1: [...history] },
    })
    const { host } = setup(w)

    // Middle message: creates a new persisted session seeded with the prefix before run 2.
    const mid = (await host.serve(METHOD.rewind, {
      sessionId: 's1',
      cwd: '/work/app',
      ref: '2',
      text: 'second prompt',
      occurrence: 1,
    })) as { sessionId: string }
    expect(mid.sessionId).toMatch(/^\d+_[0-9a-f]{8}_kettu$/)
    expect(mid.sessionId).not.toBe('s1')
    expect(w.stored[mid.sessionId]).toEqual(history.slice(0, 2))
    expect(w.stored.s1).toEqual(history)
    const forkCore = w.cores.at(-1)!
    expect(forkCore.started?.config).toMatchObject({
      sessionId: mid.sessionId,
      enableTools: false,
      enableSpawnAgent: false,
      enableAgentTeams: false,
    })
    expect(forkCore.disposed).toBe('kettu_rewind')

    // First message: returns empty session id without creating a new core.
    const coresBefore = w.cores.length
    const first = (await host.serve(METHOD.rewind, {
      sessionId: 's1',
      cwd: '/work/app',
      ref: '1',
      text: 'first prompt',
      occurrence: 1,
    })) as { sessionId: string }
    expect(first).toEqual({ sessionId: '' })
    expect(w.cores).toHaveLength(coresBefore)
  })

  it('falls back to text + occurrence when ref is shifted and preserves or drops compaction state accurately', async () => {
    const history: SdkMessage[] = [
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'r1' },
      { role: 'user', content: 'steered note' },
      { role: 'user', content: 'beta' },
      { role: 'assistant', content: 'r2' },
      { role: 'user', content: 'gamma' },
      { role: 'assistant', content: 'r3' },
    ]
    const w = world({
      rows: { s1: { sessionId: 's1', provider: 'anthropic', model: 'model-a', cwd: '/work/app' } },
      stored: { s1: history },
      compactionStates: {
        s1: {
          sourceCount: 5,
          messages: [{ role: 'user', content: 'summary of alpha+beta' }],
          system_prompt: 'sys',
        },
      },
    })
    const { host } = setup(w)

    // Rewinding after the compaction boundary preserves projected compaction state rebound to new id.
    const afterCompaction = (await host.serve(METHOD.rewind, {
      sessionId: 's1',
      cwd: '/work/app',
      ref: '3', // shifted by the steered note; text matching still finds 'gamma' (run 4)
      text: 'gamma',
      occurrence: 1,
    })) as { sessionId: string }
    expect(w.stored[afterCompaction.sessionId]).toEqual(history.slice(0, 5))
    expect(w.cores.at(-1)!.started?.initialCompactionState).toEqual({
      kept: expect.objectContaining({
        conversationId: afterCompaction.sessionId,
        systemPrompt: 'sys',
      }),
    })

    // Rewinding before the compaction boundary drops the stale compaction state.
    const beforeCompaction = (await host.serve(METHOD.rewind, {
      sessionId: 's1',
      cwd: '/work/app',
      ref: null,
      text: 'beta',
      occurrence: 1,
    })) as { sessionId: string }
    expect(w.stored[beforeCompaction.sessionId]).toEqual(history.slice(0, 3))
    expect(w.cores.at(-1)!.started?.initialCompactionState).toBeUndefined()
  })

  it('refuses rewind when the message is missing or folded into a compacted summary', async () => {
    const w = world({
      rows: { s1: { sessionId: 's1', provider: 'anthropic', model: 'model-a', cwd: '/work/app' } },
      stored: {
        s1: [
          {
            role: 'user',
            content: 'compacted summary of turns 1-2',
            metadata: { kind: 'compaction_summary', userRunSpan: 2 },
          },
          { role: 'user', content: 'turn 3' },
          { role: 'assistant', content: 'reply 3' },
        ],
      },
    })
    const { host } = setup(w)

    await expect(
      host.serve(METHOD.rewind, {
        sessionId: 's1',
        cwd: '/work/app',
        ref: '1',
        text: 'turn 1',
        occurrence: 1,
      }),
    ).rejects.toMatchObject({ code: ERROR.failed, reason: 'compacted' })

    await expect(
      host.serve(METHOD.rewind, {
        sessionId: 's1',
        cwd: '/work/app',
        ref: null,
        text: 'nonexistent',
        occurrence: 1,
      }),
    ).rejects.toMatchObject({ code: ERROR.failed, reason: 'noPoint' })
  })

  it('routes autoApprove, allowed, autoAllowed, and lookupOnly approvals through preflight when permission plugins are active (#6227)', async () => {
    const { host, open, set, asked, w, sessionCores } = setup(world(), (raw) => {
      const p = raw as { toolName: string; input?: Record<string, unknown>; autoApproved?: boolean }
      if (!p.autoApproved && p.toolName === 'editor') {
        return { approved: true, always: true }
      }
      if (p.toolName === 'run_commands') {
        return { approved: false, reason: 'Denied by plugin: no shell' }
      }
      if (p.toolName === 'kettu__call_kettu_tool' && p.input?.tool === 'terminal_run') {
        return { approved: false, reason: 'Denied by plugin: no lookup' }
      }
      return { approved: true }
    })

    await open({
      hasPermissionPlugins: true,
      mcpServers: [
        {
          name: 'kettu',
          type: 'streamableHttp',
          url: 'http://k',
          headers: {},
          autoAllow: ['set_plan'],
        },
      ],
    })

    // 1. Test allowed (after always-allow), autoAllowed, and gateway lookupOnly with plugins active.
    w.script = {
      tools: [
        'editor',
        'editor',
        'kettu__set_plan',
        { name: 'kettu__call_kettu_tool', input: { tool: 'terminal_run' } },
      ],
    }
    await host.serve(METHOD.prompt, {
      sessionId: 's1',
      text: 'first',
      images: [],
      files: [],
      hasPermissionPlugins: true,
    })

    expect(asked.map((a) => a.params)).toEqual([
      expect.objectContaining({ toolName: 'editor' }),
      expect.objectContaining({ toolName: 'editor', autoApproved: true }),
      expect.objectContaining({ toolName: 'kettu__set_plan', autoApproved: true }),
      expect.objectContaining({
        toolName: 'kettu__call_kettu_tool',
        input: { tool: 'terminal_run' },
        autoApproved: true,
      }),
    ])
    // Interactive first editor call must not set autoApproved.
    expect((asked[0]!.params as { autoApproved?: boolean }).autoApproved).toBeUndefined()
    const [core] = sessionCores()
    expect(core!.approvals).toEqual([
      { approved: true },
      { approved: true },
      { approved: true },
      { approved: false, reason: 'Denied by plugin: no lookup' },
    ])

    // 2. Test autoApprove mode with permission plugins active: denying plugin blocks run_commands.
    asked.length = 0
    core!.approvals.length = 0
    await set({ autoApprove: true })
    w.script = { tools: ['run_commands', 'editor'] }
    await host.serve(METHOD.prompt, {
      sessionId: 's1',
      text: 'second',
      images: [],
      files: [],
      hasPermissionPlugins: true,
    })
    expect(asked.map((a) => a.params)).toEqual([
      expect.objectContaining({ toolName: 'run_commands', autoApproved: true }),
      expect.objectContaining({ toolName: 'editor', autoApproved: true }),
    ])
    expect(core!.approvals).toEqual([
      { approved: false, reason: 'Denied by plugin: no shell' },
      { approved: true },
    ])

    // 3. Disabling permission plugins on a subsequent prompt restores zero-IPC auto-approve.
    asked.length = 0
    core!.approvals.length = 0
    w.script = { tools: ['run_commands'] }
    await host.serve(METHOD.prompt, {
      sessionId: 's1',
      text: 'third',
      images: [],
      files: [],
      hasPermissionPlugins: false,
    })
    expect(asked).toEqual([])
    expect(core!.approvals).toEqual([{ approved: true }])
  })
})

const KEY = 'sk-test-key-0123456789'

const modelApi: ClineModelApi = {
  providerId: 'openai-compatible',
  name: 'Example',
  baseUrl: 'http://127.0.0.1:9/v1',
  apiKey: KEY,
  headers: { 'X-Team': 'blue' },
  model: 'api-a',
  models: [
    {
      id: 'api-a',
      name: 'API A',
      contextWindow: 32_000,
      maxTokens: 4096,
      reasoning: false,
      images: true,
    },
    { id: 'api-b', name: 'API B', reasoning: true, images: false },
  ],
}

describe('Cline host sessions on a model API', () => {
  it('starts on the endpoint, key and headers it is given, with no sign-in and no saved provider', async () => {
    const { open, prompt, sessionCores } = setup(world({ settings: {}, lastUsed: null }))
    const opened = await open({ modelApi })
    await prompt()

    expect(opened.settings).toMatchObject({ provider: 'openai-compatible', model: 'api-a' })
    expect(opened.providers).toEqual([
      { id: 'openai-compatible', name: 'Example', ready: true, oauth: false },
    ])
    expect(opened.models.map((model) => model.id)).toEqual(['api-a', 'api-b'])
    const [core] = sessionCores()
    expect(core!.started!.config).toMatchObject({
      providerId: 'openai-compatible',
      modelId: 'api-a',
      apiKey: KEY,
      baseUrl: 'http://127.0.0.1:9/v1',
      headers: { 'X-Team': 'blue' },
      knownModels: {
        'api-a': { contextWindow: 32_000, maxInputTokens: 32_000, maxTokens: 4096 },
        'api-b': { capabilities: expect.arrayContaining(['reasoning']) },
      },
    })
  })

  it('sends its own headers, never the ones Cline saved for the same provider', async () => {
    const { open, prompt, sessionCores } = setup(
      world({
        settings: {
          'openai-compatible': {
            provider: 'openai-compatible',
            apiKey: 'saved-key',
            baseUrl: 'https://saved.example',
            headers: { 'X-Saved': '1' },
          },
        },
      }),
    )
    await open({ modelApi: { ...modelApi, headers: {} } })
    await prompt()

    const config = sessionCores()[0]!.started!.config
    expect(config.apiKey).toBe(KEY)
    expect(config.baseUrl).toBe('http://127.0.0.1:9/v1')
    expect(config.headers).toEqual({})
  })

  it('fails a refused turn as an error of the API, never as a sign-in Cline lost, and keeps the key out of it', async () => {
    const { w, open, prompt } = setup()
    await open({ modelApi })
    w.script = { fatal: `401 unauthorized: Bearer ${KEY}` }

    const error = (await prompt().catch((reason: unknown) => reason)) as HostError

    expect(error).toBeInstanceOf(HostError)
    expect(error.code).toBe(ERROR.failed)
    expect(error.message).toContain('401 unauthorized')
    expect(error.message).not.toContain(KEY)
  })

  it('compacts against its own endpoint, not the provider’s own host', async () => {
    const { w, open, prompt, compact } = setup()
    await open({ modelApi })
    await prompt()
    await compact()

    expect(w.compactions[0]!.config).toMatchObject({
      providerConfig: {
        fromSettings: {
          provider: 'openai-compatible',
          apiKey: KEY,
          baseUrl: 'http://127.0.0.1:9/v1',
          headers: { 'X-Team': 'blue' },
          contextWindow: 32_000,
        },
      },
    })
  })

  it('moves between the models of its API in place, and keeps the one provider it was given', async () => {
    const { open, prompt, set, sessionCores } = setup()
    await open({ modelApi })
    await prompt()

    const changed = (await set({ model: 'api-b', provider: 'anthropic' })) as {
      settings: { provider: string; model: string }
      models: { id: string }[]
    }

    expect(sessionCores()[0]!.models).toEqual(['api-b'])
    expect(changed.settings).toMatchObject({ provider: 'openai-compatible', model: 'api-b' })
    expect(changed.models.map((model) => model.id)).toEqual(['api-a', 'api-b'])
    expect(sessionCores()).toHaveLength(1)
  })

  it('starts a new core when the same session is attached to another API', async () => {
    const { open, prompt, sessionCores } = setup()
    await open({ modelApi })
    await prompt()
    await open({ modelApi: { ...modelApi, apiKey: 'sk-another-key-0123456789' } })
    await prompt()

    const cores = sessionCores()
    expect(cores).toHaveLength(2)
    expect(cores[0]!.disposed).toBe('kettu_model_api_change')
    expect(cores[1]!.started!.config.apiKey).toBe('sk-another-key-0123456789')
  })
})

describe('Cline MCP tool names', () => {
  it('keeps a plain name and shortens one a provider would refuse', () => {
    expect(mcpToolName('kettu', 'set_plan')).toBe('kettu__set_plan')
    const long = mcpToolName('server', 'x'.repeat(80))
    expect(long).toHaveLength(64)
    expect(long).toMatch(/^server__x+_[0-9a-f]{8}$/)
    expect(mcpToolName('my server', 'a.b')).toMatch(/^my_server__a_b_[0-9a-f]{8}$/)
  })
})

// Regression tests for #12785: clear or bypass dangling deleted-provider bindings across all
// harnesses in setConfigOption, setProvider, and switchAgent (skipping old-provider attach/rewind
// in applyRewind / handOver when the bound provider no longer exists).

import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption, SessionUsage, ThreadEntry } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import { configBackupsLedgerFile, SealedConfigBackups } from '../config-backup'
import {
  type AgentConnection,
  type PromptBlock,
  type PromptResult,
  type SessionOptions,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import { setLocale } from '../i18n'
import type { Projects } from '../projects'
import { AgentProviderManager } from '../providers/manager'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'
import type { ThreadWrite } from '../threads/model'

const tempDirs: string[] = []
const managers: SessionManager[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  setLocale('en')
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeProvider(id: string, name: string, modelId: string): ModelProvider {
  return {
    id,
    name,
    icon: 'openai',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints: {
      responses: `https://${id}.example.com/v1`,
      anthropic: `https://${id}.example.com`,
      chat: `https://${id}.example.com/v1`,
    },
    authKind: 'bearer',
    headers: {},
    isLocal: false,
    key: { set: true, last4: '4321' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    models: [
      {
        id: modelId,
        name: modelId,
        contextWindow: 200_000,
        price: null,
        enabled: true,
        source: 'custom',
      },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
    createdAt: 1,
    updatedAt: 1,
  }
}

function makeConfig(agentId: AgentId, model: string, extraModels: string[] = []): ConfigOption[] {
  const officialModels =
    agentId === 'codex'
      ? ['gpt-5.4', 'gpt-5.3-codex']
      : agentId === 'claude-code'
        ? ['claude-sonnet-4-6', 'claude-opus-4-6']
        : agentId === 'opencode'
          ? ['openai/gpt-5', 'anthropic/claude-sonnet-4']
          : ['gemini-3-pro']
  const models = [...new Set([...officialModels, ...extraModels])]
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: agentId === 'codex' ? 'agent' : 'default',
      choices:
        agentId === 'codex'
          ? [
              { value: 'read-only', name: 'Read only' },
              { value: 'agent', name: 'Agent' },
              { value: 'agent-full-access', name: 'Full access' },
            ]
          : [
              { value: 'default', name: 'Default' },
              { value: 'plan', name: 'Plan' },
            ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: model,
      choices: models.map((value) => ({ value, name: value })),
    },
    {
      id: 'thought_level',
      name: 'Reasoning',
      category: 'thought_level',
      type: 'select',
      value: 'medium',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
}

interface RecordedPrompt {
  agentId: AgentId
  sessionId: string
  text: string
  options?: SessionOptions
}

async function createMultiHarness(params?: {
  reportCost?: boolean
  providers?: ModelProvider[]
  agentConfigs?: Partial<Record<AgentId, AgentProvidersConfig>>
  seedSessions?: (repoDir: string) => SessionRecord[]
  seedThreads?: Record<
    string,
    {
      entries: ThreadEntry[]
      setAside?: ThreadEntry[]
      config?: ConfigOption[]
      usage?: SessionUsage
    }
  >
}) {
  setLocale('en')
  const dir = await makeTempDir('kettu-dangling-provider-')
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  const liveProviders = [...(params?.providers ?? [])]
  const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
    ...(params?.agentConfigs ?? {}),
  }
  const key = randomBytes(32)
  const agentProviders = new AgentProviderManager({
    agents: {
      harnessOf: (id) =>
        id === 'codex' || id === 'claude-code' || id === 'opencode' || id === 'antigravity'
          ? id
          : null,
      nameOf: (id) => id,
      envOf: () => ({}),
      configDirOf: () => null,
      listAgentIds: () => ['codex', 'claude-code', 'opencode', 'antigravity'],
    },
    persistence: {
      read: (id) => persisted[id] ?? { bindings: [] },
      write: async (id, cfg) => {
        persisted[id] = cfg
      },
      readAll: () => ({ ...persisted }),
    },
    platform: 'darwin',
    home: dir,
    port: {
      listProviders: async () => liveProviders,
      getProvider: async (id) => liveProviders.find((p) => p.id === id) ?? null,
      getProviderSync: (id) => liveProviders.find((p) => p.id === id) ?? null,
      listPresets: async () => [],
      readProviderKey: async (id) => `sk-${id}`,
      importProvider: async () => liveProviders[0]!,
    },
    backups: new SealedConfigBackups({
      folder: path.join(dir, 'backups'),
      ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
      log: () => {},
      key: () => key,
    }),
  })

  const prompts: RecordedPrompt[] = []
  const rewinds: { agentId: AgentId; sessionId: string }[] = []
  const configCalls: { agentId: AgentId; sessionId: string; optionId: string; value: unknown }[] =
    []
  const openOptions = new Map<string, SessionOptions>()
  let seq = 0

  const makeConn = (agentId: AgentId): AgentConnection => {
    const targets = new Map<string, SessionTarget>()
    const sessionConfigs = new Map<string, ConfigOption[]>()
    const defaultModel =
      agentId === 'codex'
        ? 'gpt-5.4'
        : agentId === 'claude-code'
          ? 'claude-sonnet-4-6'
          : agentId === 'opencode'
            ? 'openai/gpt-5'
            : 'gemini-3-pro'
    return {
      isClosed: false,
      rewindsOpen: agentId === 'codex',
      register: (id: string, target: SessionTarget) => targets.set(id, target),
      unregister: (id: string) => targets.delete(id),
      reopen: () => {},
      newSession: async (_cwd: string, options?: SessionOptions) => {
        const sessionId = `${agentId}-new-${++seq}`
        openOptions.set(sessionId, options ?? {})
        const model = options?.initialModel ?? defaultModel
        const config = makeConfig(agentId, model)
        sessionConfigs.set(sessionId, config)
        return { sessionId, config }
      },
      resumeSession: async (sessionId: string, _cwd: string, options?: SessionOptions) => {
        openOptions.set(sessionId, options ?? {})
        const config = sessionConfigs.get(sessionId) ?? makeConfig(agentId, defaultModel)
        sessionConfigs.set(sessionId, config)
        return { config }
      },
      loadSession: async (sessionId: string, _cwd: string, options?: SessionOptions) => {
        openOptions.set(sessionId, options ?? {})
        const config = sessionConfigs.get(sessionId) ?? makeConfig(agentId, defaultModel)
        sessionConfigs.set(sessionId, config)
        return { config }
      },
      closeSession: async () => {},
      rewindSession: async (sessionId: string) => {
        rewinds.push({ agentId, sessionId })
        return { sessionId }
      },
      setMode: async () => {},
      setConfigOption: async (sessionId: string, optionId: string, value: string | boolean) => {
        configCalls.push({ agentId, sessionId, optionId, value })
        const current = sessionConfigs.get(sessionId) ?? makeConfig(agentId, defaultModel)
        const next = current.map((o) => (o.id === optionId ? { ...o, value } : o))
        sessionConfigs.set(sessionId, next)
        return next
      },
      prompt: async (sessionId: string, blocks: readonly PromptBlock[]): Promise<PromptResult> => {
        const text = blocks
          .filter((b): b is Extract<PromptBlock, { type: 'text' }> => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
        prompts.push({ agentId, sessionId, text, options: openOptions.get(sessionId) })
        const target = targets.get(sessionId)
        if (target) {
          const ctx = target.context()
          if (params?.reportCost && (agentId === 'claude-code' || agentId === 'opencode')) {
            const cost = { amount: 3, currency: 'USD' }
            const usage = { used: 100, size: 200_000, cost, tokens: null }
            target.apply({ patches: [{ op: 'session.update', changes: { usage } }], effects: [] })
          }
          target.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: ctx.nextId(),
                  markdown: `ok from ${agentId}`,
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
        }
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
      cancel: async () => {},
      close: () => {},
    } as unknown as AgentConnection
  }

  const supported: AgentId[] = ['codex', 'claude-code', 'opencode', 'antigravity']
  const runtimes = new Map(
    supported.map((agentId) => [
      agentId,
      {
        agentId,
        kettu: true,
        init: {
          capabilities: {
            loadSession: true,
            resumeSession: true,
            closeSession: true,
            rewind: true,
            mcpHttp: false,
            mcpStdio: false,
          },
        },
        connection: makeConn(agentId),
      },
    ]),
  )

  const seededRecords = params?.seedSessions ? params.seedSessions(repoDir) : []
  const seededById = new Map(seededRecords.map((r) => [r.id, r]))
  const stored = new Map<
    string,
    {
      head: { agentId: AgentId; acpSessionId: string; projectPath: string }
      entries: { pos: number; entry: ThreadEntry }[]
      setAside: { pos: number; entry: ThreadEntry }[]
      session: { config: ConfigOption[]; commands: []; usage: SessionUsage | null }
    }
  >()
  for (const [sid, seed] of Object.entries(params?.seedThreads ?? {})) {
    const rec = seededById.get(sid)
    const entries = seed.entries.map((entry, pos) => ({ pos, entry }))
    const setAside = (seed.setAside ?? []).map((entry, idx) => ({
      pos: entries.length + idx,
      entry,
    }))
    stored.set(sid, {
      head: {
        agentId: rec?.agentId ?? 'codex',
        acpSessionId: rec?.acpSessionId ?? '',
        projectPath: rec?.projectPath ?? repoDir,
      },
      entries,
      setAside,
      session: { config: seed.config ?? [], commands: [], usage: seed.usage ?? null },
    })
  }

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await optionsStore.load()
  for (const id of supported) {
    optionsStore.opened(id, makeConfig(id, makeConfig(id, '')[1]!.choices![0]!.value))
  }

  const file = sessionsFile(dir, () => {})
  if (seededRecords.length > 0) {
    file.save({ version: 1, sessions: seededRecords })
    await file.flush()
  }

  const writes: ThreadWrite[] = []
  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => runtimes.has(id),
      name: (id: AgentId) => id,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: AgentId, config: ConfigOption[]) => config,
      status: (id: AgentId) => ({
        id,
        name: id,
        capabilities: runtimes.get(id)!.init.capabilities,
        signIn: 'signed-in',
        account: { kind: 'account', label: 'Signed in' },
      }),
      whileOpening: (_id: AgentId, start: Promise<unknown>) => start,
      runtime: (id: AgentId) => runtimes.get(id),
      ensureReady: async (id: AgentId) => runtimes.get(id)!,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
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
    threads: {
      load: async (id: string) => stored.get(id) ?? null,
      loadWindow: async (id: string) => {
        const s = stored.get(id)
        return s ? { ...s, left: [], from: 0 } : null
      },
      write: async (_id: string, change: ThreadWrite) => {
        writes.push(change)
      },
      remove: async () => {},
      flush: async () => {},
      close: () => {},
    } as never,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    options: optionsStore,
    agentProviders,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  return {
    sessions,
    writes,
    repoDir,
    prompts,
    rewinds,
    configCalls,
    deleteProvider: (providerId: string) => {
      const idx = liveProviders.findIndex((p) => p.id === providerId)
      if (idx >= 0) liveProviders.splice(idx, 1)
    },
  }
}

describe('dangling deleted-provider recovery across harnesses (#12785)', () => {
  it.each(['claude-code', 'opencode'] as const)(
    'clears and keeps ignoring totals after %s loses a provider (#13097)',
    async (agentId) => {
      const id = 'removed'
      const h = await createMultiHarness({
        reportCost: true,
        seedSessions: (projectPath) => [
          {
            id,
            agentId,
            projectPath,
            acpSessionId: 'native',
            title: 'Removed provider',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: 1,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
            provider: {
              providerId: 'deleted',
              model: 'deleted-model',
              protocol: agentId === 'claude-code' ? 'anthropic' : 'chat',
            },
          },
        ],
        seedThreads: {
          [id]: {
            entries: [{ kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'Start' }] }],
            config: makeConfig(agentId, 'deleted-model', ['deleted-model']),
            usage: { used: 42, size: 100_000, tokens: null, cost: { amount: 8, currency: 'USD' } },
          },
        },
      })
      await h.sessions.setConfigOption(
        id,
        'model',
        agentId === 'claude-code' ? 'claude-sonnet-4-6' : 'openai/gpt-5',
      )
      const cleared = await h.sessions.open(id)
      expect(cleared.session.provider).toBeNull()
      expect.soft(cleared.session.usage?.cost).toBeNull()
      expect
        .soft(cleared.entries)
        .toContainEqual(expect.objectContaining({ kind: 'notice', runsOn: { providerId: null } }))
      await h.sessions['checkpoints'].flushed(h.sessions['live'].get(id)!)
      expect(h.writes.some((change) => change.session?.usage?.cost === null)).toBe(true)
      expect(
        h.writes
          .flatMap((change) => change.entries)
          .some(({ entry }) => entry.kind === 'notice' && entry.runsOn?.providerId === null),
      ).toBe(true)
      await h.sessions.prompt(id, [{ type: 'text', text: 'Continue' }])
      await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
      expect((await h.sessions.open(id)).session.usage).toMatchObject({ used: 100, cost: null })
    },
  )

  it.each([100_000, 200_000])(
    'drops a managed provider total on switch and reload from a %i window (#13097)',
    async (size) => {
      const id = 'managed-switch'
      const model = 'claude-sonnet-4-6'
      const relay = makeProvider('relay', 'Relay', model)
      const official = makeProvider('official', 'Anthropic', model)
      official.endpoints.anthropic = 'https://api.anthropic.com'
      const providers = [relay, official]
      const target = { providerId: official.id, model, protocol: 'anthropic' as const }
      const legacyUsage = {
        used: 42,
        size,
        tokens: null,
        cost: { amount: 8, currency: 'USD' },
      }
      const load = (providerId: string, entries: ThreadEntry[]) =>
        createMultiHarness({
          reportCost: true,
          providers,
          agentConfigs: {
            'claude-code': {
              bindings: providers.map((p) => ({ providerId: p.id, mainModel: model })),
            },
          },
          seedSessions: (projectPath) => [
            {
              id,
              projectPath,
              agentId: 'claude-code',
              acpSessionId: 'native',
              provider: { ...target, providerId },
              title: 'Managed switch',
              createdAt: 1,
              updatedAt: 1,
              lastViewedAt: 1,
              parentId: null,
              origin: 'user',
              description: null,
              branch: null,
            },
          ],
          seedThreads: {
            [id]: { entries, usage: legacyUsage },
          },
        })
      const first = await load(relay.id, [
        { kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'Start' }] },
        { kind: 'agent', id: 'e:2', markdown: 'Done', attachments: [], streaming: false },
      ])
      await first.sessions.setProvider(id, target, true)
      const switched = await first.sessions.open(id)
      expect(switched.session.provider?.providerId).toBe(official.id)
      expect.soft(switched.session.usage).toMatchObject({ used: 42, size: 200_000, cost: null })

      // A pre-fix snapshot may still carry the first provider's total.
      const restored = await load(official.id, switched.entries)
      await restored.sessions.attachEarly(id)
      expect(legacyUsage.cost).toEqual({ amount: 8, currency: 'USD' })
      expect
        .soft((await restored.sessions.open(id)).session.usage)
        .toMatchObject({ used: 42, cost: null })
      for (const h of [first, restored]) {
        await h.sessions.prompt(id, [{ type: 'text', text: 'Continue' }])
        await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
        expect
          .soft((await h.sessions.open(id)).session.usage)
          .toMatchObject({ used: 100, cost: null })
      }
    },
  )

  it.each(['deleted source', 'stored takeover', 'provider switch'] as const)(
    'ignores a partial Claude total after %s (#13097)',
    async (scenario) => {
      const stored = scenario === 'stored takeover'
      const switching = scenario === 'provider switch'
      const gateway = makeProvider('gateway', 'Gateway', 'custom-model')
      const id = 'deleted-source'
      const entries: ThreadEntry[] = [
        { kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'Start' }] },
        { kind: 'agent', id: 'e:2', markdown: 'Done', attachments: [], streaming: false },
      ]
      if (stored) {
        entries.push({
          kind: 'takeover',
          id: 'e:3',
          agentId: 'claude-code',
          turns: 1,
          omitted: 0,
          carried: '',
          after: null,
        })
      }
      const h = await createMultiHarness({
        reportCost: true,
        providers: [gateway],
        agentConfigs: {
          'claude-code': { bindings: [{ providerId: gateway.id, mainModel: 'custom-model' }] },
        },
        seedSessions: (projectPath) => [
          {
            id,
            projectPath,
            agentId: stored || switching ? 'claude-code' : 'codex',
            acpSessionId: 'native-id',
            title: 'Handoff',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: 1,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
            provider: stored
              ? undefined
              : switching
                ? { providerId: gateway.id, model: 'custom-model', protocol: 'anthropic' }
                : { providerId: 'deleted', model: 'custom-gpt', protocol: 'responses' },
          },
        ],
        seedThreads: { [id]: { entries } },
      })
      const content = [{ type: 'text' as const, text: 'Continue' }]
      if (switching) await h.sessions.setProvider(id, null, true)
      if (stored || switching) await h.sessions.prompt(id, content)
      else await h.sessions.switchAgent({ sessionId: id, agentId: 'claude-code', content })
      await vi.waitFor(() => expect(h.prompts[0]?.agentId).toBe('claude-code'))
      const snapshot = await h.sessions.open(id)
      expect(snapshot.entries.some((entry) => entry.kind === 'takeover')).toBe(!switching)
      expect(snapshot.session.usage?.cost).toBeNull()
    },
  )

  it('allows setConfigOption and switchAgent (with pending rewind + summarize) on a Codex session after its provider is deleted', async () => {
    const h = await createMultiHarness({
      providers: [],
      agentConfigs: {
        codex: { bindings: [], officialDisabled: true },
      },
      seedSessions: (repoDir) => [
        {
          id: 'sess-codex-rewound',
          agentId: 'codex',
          acpSessionId: 'thr-deleted-1',
          projectPath: repoDir,
          title: 'Codex Rewound',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          provider: { providerId: 'removed-prov', model: 'custom-gpt', protocol: 'responses' },
          rewound: {
            entryId: 'e:2',
            turns: 1,
            draft: [],
            used: null,
            point: { ref: 'turn-2', text: 'edited prompt', occurrence: 1 },
          },
        },
        {
          id: 'sess-codex-config',
          agentId: 'codex',
          acpSessionId: 'thr-deleted-2',
          projectPath: repoDir,
          title: 'Codex Config',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          provider: { providerId: 'removed-prov', model: 'custom-gpt', protocol: 'responses' },
        },
      ],
      seedThreads: {
        'sess-codex-rewound': {
          entries: [
            { kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'first kept question' }] },
            {
              kind: 'agent',
              id: 'e:1a',
              markdown: 'first kept answer',
              attachments: [],
              streaming: false,
            },
          ],
          setAside: [
            { kind: 'user', id: 'e:2', content: [{ type: 'text', text: 'discarded edit' }] },
          ],
          config: makeConfig('codex', 'custom-gpt', ['custom-gpt']),
        },
        'sess-codex-config': {
          entries: [{ kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'prior prompt' }] }],
          config: makeConfig('codex', 'custom-gpt', ['custom-gpt']),
        },
      },
    })

    // 1. Even with officialDisabled=true and non-model option changes, setConfigOption clears
    //    the dangling provider instead of throwing "Provider removed-prov not found".
    await h.sessions.setConfigOption('sess-codex-config', 'thought_level', 'high')
    await h.sessions.setConfigOption('sess-codex-config', 'model', 'gpt-5.4')
    expect(h.sessions.summary('sess-codex-config').provider).toBeNull()

    // 2. switchAgent to antigravity with summarize=true and a pending rewind skips old-provider
    //    attach/rewind, commits the rewind cut, and hands over cleanly carrying the kept turn.
    await h.sessions.switchAgent({
      sessionId: 'sess-codex-rewound',
      agentId: 'antigravity',
      summarize: true,
      content: [{ type: 'text', text: 'continue on antigravity' }],
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    expect(h.rewinds).toHaveLength(0)
    expect(h.prompts[0]?.agentId).toBe('antigravity')
    expect(h.prompts[0]?.text).toContain('first kept question')
    expect(h.prompts[0]?.text).not.toContain('discarded edit')
    expect(h.sessions.summary('sess-codex-rewound').agentId).toBe('antigravity')
    expect(h.sessions.summary('sess-codex-rewound').provider).toBeNull()
  })

  it('clears dangling deleted-provider bindings on non-Codex harnesses (claude-code, opencode) in setConfigOption, setProvider, and switchAgent', async () => {
    const backupProvider = makeProvider('prov-b', 'Backup Provider', 'backup-model')
    const h = await createMultiHarness({
      providers: [backupProvider],
      agentConfigs: {
        'claude-code': { bindings: [{ providerId: backupProvider.id, mainModel: 'backup-model' }] },
        opencode: { bindings: [] },
      },
      seedSessions: (repoDir) => [
        {
          id: 'sess-claude-model',
          agentId: 'claude-code',
          acpSessionId: 'cc-deleted-1',
          projectPath: repoDir,
          title: 'Claude Deleted Provider',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          provider: {
            providerId: 'deleted-claude-prov',
            model: 'deleted-model',
            protocol: 'anthropic',
          },
        },
        {
          id: 'sess-claude-provider',
          agentId: 'claude-code',
          acpSessionId: 'cc-deleted-2',
          projectPath: repoDir,
          title: 'Claude Switch Provider',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          provider: {
            providerId: 'deleted-claude-prov',
            model: 'deleted-model',
            protocol: 'anthropic',
          },
        },
        {
          id: 'sess-opencode-switch',
          agentId: 'opencode',
          acpSessionId: 'oc-deleted-1',
          projectPath: repoDir,
          title: 'OpenCode Switch',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          provider: {
            providerId: 'deleted-oc-prov',
            model: 'deleted-oc-model',
            protocol: 'chat',
          },
          rewound: {
            entryId: 'e:2',
            turns: 1,
            draft: [],
            used: null,
            point: { ref: 't-2', text: 'edited', occurrence: 1 },
          },
        },
      ],
      seedThreads: {
        'sess-claude-model': {
          entries: [{ kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'hi' }] }],
          // Provider-only model list that omits official models.
          config: [
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              value: 'default',
              choices: [
                { value: 'default', name: 'Default' },
                { value: 'plan', name: 'Plan' },
              ],
            },
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              value: 'deleted-model',
              choices: [{ value: 'deleted-model', name: 'deleted-model' }],
            },
          ],
        },
        'sess-claude-provider': {
          entries: [{ kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'hi' }] }],
          config: makeConfig('claude-code', 'deleted-model', ['deleted-model']),
        },
        'sess-opencode-switch': {
          entries: [{ kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'kept oc turn' }] }],
          setAside: [{ kind: 'user', id: 'e:2', content: [{ type: 'text', text: 'cut oc turn' }] }],
          config: makeConfig('opencode', 'deleted-oc-model', ['deleted-oc-model']),
        },
      },
    })

    // 1. Claude Code: switch to an official model via setConfigOption (even when the stored
    //    session config only listed the deleted provider's model) and change mode cleanly.
    await h.sessions.setConfigOption('sess-claude-model', 'model', 'claude-sonnet-4-6')
    expect(h.sessions.summary('sess-claude-model').provider).toBeNull()
    await h.sessions.setConfigOption('sess-claude-model', 'mode', 'plan')
    expect(
      h.configCalls.some(
        (c) => c.agentId === 'claude-code' && c.optionId === 'mode' && c.value === 'plan',
      ),
    ).toBe(true)

    // 2. Claude Code: switch to another valid provider via setProvider after a failed open/send.
    await h.sessions.setProvider(
      'sess-claude-provider',
      { providerId: backupProvider.id, model: 'backup-model', protocol: 'anthropic' },
      false,
    )
    expect(h.sessions.summary('sess-claude-provider').provider?.providerId).toBe(backupProvider.id)

    // 3. OpenCode: switchAgent to same agent without explicit provider bypasses the deleted
    //    provider in applyRewind and handOver instead of carrying the deleted provider forward.
    await h.sessions.switchAgent({
      sessionId: 'sess-opencode-switch',
      agentId: 'opencode',
      options: { model: 'openai/gpt-5' },
      content: [{ type: 'text', text: 'continue after provider deletion' }],
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    expect(h.rewinds).toHaveLength(0)
    expect(h.prompts[0]?.agentId).toBe('opencode')
    expect(h.prompts[0]?.text).toContain('kept oc turn')
    expect(h.sessions.summary('sess-opencode-switch').provider).toBeNull()
  })
})

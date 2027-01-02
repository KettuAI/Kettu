// Regression tests for #13475 and #13376: Grok ACP reports available models and per-model
// reasoning effort metadata in `initialize` `_meta.modelState` while advertising
// `closeSession: true` and `deleteSession: false`. AgentManager must populate, backfill, and
// refresh options from `initialize` without opening hidden sessions.

import { agent, methods } from '@agentclientprotocol/sdk/unstable'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import { AgentOptionsStore, hasModelOption, type AgentOptionsFile } from '../agent-options'
import type { ExitInfo, SpawnedAgent } from '../agent-process'
import { AgentManager } from '../agents'
import { GROK } from '../agents/grok'
import { Diagnostics } from '../diagnostics'
import type { AgentDriver } from '../driver'
import { EnvironmentService } from '../shell-env'
import type { JsonFile } from '../storage'
import { tempFolder } from '../testing/temp'

const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface GrokModelFixture {
  modelId: string
  name: string
  _meta?: Record<string, unknown>
}

interface SetupGrokOptions {
  currentModelId?: string
  models?: GrokModelFixture[]
  version?: string
}

async function setupGrok(options: SetupGrokOptions = {}) {
  const dir = await tempFolder('kettu-grok-init-models-')
  let now = Date.now()
  const version = options.version ?? '1.0.116'
  const vendor = {
    signedIn: true,
    currentModelId: options.currentModelId ?? 'grok-4.6',
    models: options.models ?? [
      { modelId: 'grok-4.6', name: 'Grok 4.6' },
      { modelId: 'grok-4.7', name: 'Grok 4.7' },
    ],
  }
  const seen = { launches: 0, newSessions: 0 }
  let saved: AgentOptionsFile = { version: 1, agents: {} as AgentOptionsFile['agents'] }
  const store = new AgentOptionsStore({
    file: {
      load: async () => saved,
      save: (next: AgentOptionsFile) => {
        saved = next
      },
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>,
    changed: () => {},
    now: () => ++now,
  })
  await store.load()

  const app = () =>
    agent({ name: 'grok' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'grok', title: 'Grok', version },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
        },
        authMethods: [{ id: 'grok-oauth', name: 'Sign in with xAI' }],
        _meta: {
          modelState: {
            currentModelId: vendor.currentModelId,
            availableModels: vendor.models,
          },
        },
      }))
      .onRequest(
        '_x.ai/auth/info',
        (params: unknown) => params,
        () =>
          vendor.signedIn
            ? { authenticated: true, auth_type: 'oauth', email: 'dev@example.com' }
            : { authenticated: false },
      )
      .onRequest(methods.agent.session.new, () => {
        seen.newSessions++
        return { sessionId: `unexpected-${seen.newSessions}`, configOptions: [] }
      })

  const driver: AgentDriver = {
    kind: 'process',
    connect: (_transport, { def, hooks }) =>
      AcpConnection.connect(inProcessTransport(app()), {
        ...hooks,
        agentId: def.id,
        name: def.name,
      }),
  }

  const settings = {
    ...DEFAULT_SETTINGS,
    initialSetupDone: true,
    agents: { grok: { enabled: true } },
  } as unknown as HostSettings

  const program = path.join(dir, 'grok')
  const agents = new AgentManager({
    catalog: [GROK],
    platform: process.platform === 'win32' ? 'win32' : process.platform,
    nodeRuntime: { command: process.execPath, env: {} },
    appVersion: '0.2.4',
    env: new EnvironmentService({
      platform: process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: { PATH: dir, HOME: dir },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: '24.0.0', npmPath: null, nodePath: process.execPath }),
    }),
    diagnostics: new Diagnostics(),
    detect: async () => ({
      state: 'available',
      spec: {
        command: program,
        args: ['agent', 'stdio'],
        env: {},
        shell: false,
        display: { command: program, args: ['agent', 'stdio'], env: {} },
      },
      adapter: null,
      cli: { path: program, version, variable: null, problem: null },
    }),
    launcher: {
      launch: (): SpawnedAgent => {
        seen.launches++
        let end!: (info: ExitInfo) => void
        const exited = new Promise<ExitInfo>((resolve) => (end = resolve))
        const stop = async (): Promise<ExitInfo> => {
          end({ code: 0, signal: null })
          return exited
        }
        return {
          pid: 12_000 + seen.launches,
          startedAt: Date.now(),
          transport: {},
          child: {},
          exited,
          hasExited: false,
          stop,
          kill: async () => void (await stop()),
        } as unknown as SpawnedAgent
      },
    },
    drivers: { acp: driver, 'acp-providers': driver, 'acp-folders': driver },
    settings: () => settings,
    reportsDir: path.join(dir, 'reports'),
    adaptersDir: dir,
    probeCli: async () => ({ version }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  agents.hooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: () => {},
    optionsKnown: (agentId: AgentId) => store.known(agentId),
    optionsMeta: (agentId: AgentId) => {
      const entry = store.get(agentId)
      return entry
        ? {
            observedAt: entry.observedAt,
            configFingerprint: store.configFingerprint(agentId),
            hasModelOption: hasModelOption(entry.config),
            config: entry.config,
            levels: entry.levels,
            noLevels: entry.noLevels,
          }
        : null
    },
    optionsFingerprintSeen: (agentId, mark) => store.setConfigFingerprint(agentId, mark),
    optionsSeen: (agentId, config, folder, levels, speeds, options) => {
      store.started(agentId, config, folder, levels, speeds, options)
    },
    configChanged: () => {},
  }
  cleanups.push(() => agents.stopAll())

  return { dir, agents, store, vendor, seen }
}

describe('Grok initialize _meta.modelState options discovery (#13475)', () => {
  it('populates Grok models from initialize without opening hidden sessions and refreshes cleanly', async () => {
    const h = await setupGrok()

    await h.agents.readFirstOptions('grok')
    expect(h.seen.newSessions).toBe(0)
    expect(h.store.known('grok')).toBe(true)
    const initialModel = h.store.get('grok')?.config.find((o) => o.category === 'model')
    expect(initialModel).toEqual({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'grok-4.6',
      choices: [
        { value: 'grok-4.6', name: 'Grok 4.6' },
        { value: 'grok-4.7', name: 'Grok 4.7' },
      ],
    })

    // Older Grok CLIs without reasoningEfforts must not repeatedly re-probe after going idle.
    await h.agents.stop('grok')
    expect(await h.agents.hasStaleConfigOptions('grok')).toBe(false)

    // Simulate a live session having taught Kettu Grok's reasoning_effort option.
    const withEffort: ConfigOption[] = [
      ...h.store.get('grok')!.config,
      {
        id: 'reasoning_effort',
        name: 'Reasoning Effort',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'high', name: 'High' },
          { value: 'low', name: 'Low' },
        ],
      },
    ]
    h.store.started('grok', withEffort, '/repo')

    // Manual refresh restarts the idle Grok process, picks up the newly advertised model,
    // preserves reasoning_effort, opens zero hidden sessions, and reports 'read'.
    h.vendor.currentModelId = 'grok-4.8'
    h.vendor.models = [
      { modelId: 'grok-4.6', name: 'Grok 4.6' },
      { modelId: 'grok-4.7', name: 'Grok 4.7' },
      { modelId: 'grok-4.8', name: 'Grok 4.8' },
    ]
    expect(await h.agents.refreshOptions('grok')).toBe('read')
    expect(h.seen.newSessions).toBe(0)

    const refreshed = h.store.get('grok')?.config ?? []
    expect(refreshed.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'grok-4.6',
      'grok-4.7',
      'grok-4.8',
    ])
    expect(refreshed.find((o) => o.id === 'reasoning_effort')?.value).toBe('high')

    // Background readOptions also reads initialize modelState when hidden sessions are unsupported.
    await h.agents.readOptions('grok')
    expect(h.seen.newSessions).toBe(0)
  })

  it('extracts per-model reasoningEfforts from initialize _meta.modelState and backfills cached slots', async () => {
    const h = await setupGrok({
      version: '1.0.122',
      currentModelId: 'grok-4.7',
      models: [
        {
          modelId: 'grok-4.7',
          name: 'Grok 4.7',
          _meta: {
            supportsReasoningEffort: true,
            reasoningEffort: 'high',
            reasoningEfforts: [
              { value: 'xhigh', label: 'Extra High', description: 'Max reasoning' },
              { value: 'high', label: 'High', default: true },
              { value: 'medium', label: 'Medium' },
              { value: 'low', label: 'Low' },
            ],
          },
        },
        {
          modelId: 'grok-4.5',
          name: 'Grok 4.5',
          _meta: {
            supportsReasoningEffort: true,
            reasoningEfforts: [
              { value: 'high', label: 'High', default: true },
              { value: 'medium', label: 'Medium' },
              { value: 'low', label: 'Low' },
            ],
          },
        },
        {
          modelId: 'grok-non-reasoning',
          name: 'Grok Plain',
          _meta: { supportsReasoningEffort: false },
        },
      ],
    })

    // Simulate a pre-existing cached Grok entry missing thought_level and per-model levels.
    h.store.started(
      'grok',
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'grok-4.7',
          choices: [
            { value: 'grok-4.7', name: 'Grok 4.7' },
            { value: 'grok-4.5', name: 'Grok 4.5' },
          ],
        },
      ],
      h.dir,
    )
    expect(h.store.get('grok')?.levels['grok-4.7']).toBeUndefined()
    expect(h.store.get('grok')?.noLevels).toContain('grok-4.7')
    expect(await h.agents.hasStaleConfigOptions('grok')).toBe(true)

    await h.agents.ensureReady('grok')

    const entry = h.store.get('grok')
    const effort = entry?.config.find((o) => o.category === 'thought_level')
    expect(effort).toEqual({
      id: 'reasoning_effort',
      name: 'Reasoning Effort',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'xhigh', name: 'Extra High', description: 'Max reasoning' },
        { value: 'high', name: 'High' },
        { value: 'medium', name: 'Medium' },
        { value: 'low', name: 'Low' },
      ],
    })
    expect(entry?.levels['grok-4.7']?.choices?.map((c) => c.value)).toEqual([
      'xhigh',
      'high',
      'medium',
      'low',
    ])
    expect(entry?.levels['grok-4.5']?.choices?.map((c) => c.value)).toEqual([
      'high',
      'medium',
      'low',
    ])
    expect(entry?.noLevels).toEqual(['grok-non-reasoning'])
    expect(await h.agents.hasStaleConfigOptions('grok')).toBe(false)
  })

  it('backfills partial caches, missing noLevels markers, changed choices, and newly unsupported models', async () => {
    const h = await setupGrok({
      version: '1.0.122',
      currentModelId: 'grok-4.7',
      models: [
        {
          modelId: 'grok-4.7',
          name: 'Grok 4.7',
          _meta: {
            supportsReasoningEffort: true,
            reasoningEffort: 'high',
            reasoningEfforts: [
              { value: 'xhigh', label: 'Extra High' },
              { value: 'high', label: 'High', default: true },
            ],
          },
        },
        {
          modelId: 'grok-4.5',
          name: 'Grok 4.5',
          _meta: {
            supportsReasoningEffort: true,
            reasoningEfforts: [
              { value: 'high', label: 'High', default: true },
              { value: 'low', label: 'Low' },
            ],
          },
        },
        {
          modelId: 'grok-non-reasoning',
          name: 'Grok Plain',
          _meta: { supportsReasoningEffort: false },
        },
      ],
    })

    // Case 1: All supported models are cached, but a non-active unsupported model lacks its noLevels marker.
    h.store.started(
      'grok',
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'grok-4.7',
          choices: [
            { value: 'grok-4.7', name: 'Grok 4.7' },
            { value: 'grok-4.5', name: 'Grok 4.5' },
            { value: 'grok-non-reasoning', name: 'Grok Plain' },
          ],
        },
        {
          id: 'reasoning_effort',
          name: 'Reasoning Effort',
          category: 'thought_level',
          type: 'select',
          value: 'high',
          choices: [
            { value: 'xhigh', name: 'Extra High' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      h.dir,
      {
        'grok-4.5': {
          id: 'reasoning_effort',
          name: 'Reasoning Effort',
          category: 'thought_level',
          type: 'select',
          value: 'high',
          choices: [
            { value: 'high', name: 'High' },
            { value: 'low', name: 'Low' },
          ],
        },
      },
    )
    expect(h.store.get('grok')?.noLevels).toBeUndefined()
    expect(await h.agents.hasStaleConfigOptions('grok')).toBe(true)

    await h.agents.ensureReady('grok')
    expect(h.store.get('grok')?.noLevels).toEqual(['grok-non-reasoning'])
    expect(await h.agents.hasStaleConfigOptions('grok')).toBe(false)

    // Case 2: Server updates effort choices for grok-4.5; startup backfill refreshes cached levels.
    await h.agents.stop('grok')
    h.vendor.models[1] = {
      modelId: 'grok-4.5',
      name: 'Grok 4.5',
      _meta: {
        supportsReasoningEffort: true,
        reasoningEfforts: [
          { value: 'high', label: 'High', default: true },
          { value: 'medium', label: 'Medium' },
          { value: 'low', label: 'Low' },
        ],
      },
    }
    await h.agents.ensureReady('grok')
    expect(h.store.get('grok')?.levels['grok-4.5']?.choices?.map((c) => c.value)).toEqual([
      'high',
      'medium',
      'low',
    ])

    // Case 3: Active model switches to supportsReasoningEffort: false; startup clears stale thought_level.
    await h.agents.stop('grok')
    h.vendor.models[0] = {
      modelId: 'grok-4.7',
      name: 'Grok 4.7',
      _meta: { supportsReasoningEffort: false },
    }
    await h.agents.ensureReady('grok')

    const updated = h.store.get('grok')
    expect(updated?.config.some((o) => o.category === 'thought_level')).toBe(false)
    expect(updated?.levels['grok-4.7']).toBeUndefined()
    expect(updated?.noLevels).toContain('grok-4.7')
  })

  it('treats complete non-reasoning Grok caches as fresh across cold restarts (slot.init === null)', async () => {
    // Mixed catalog where active model legitimately does not support reasoning effort.
    const mixed = await setupGrok({ version: '1.0.122' })
    mixed.store.started(
      'grok',
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'grok-non-reasoning',
          choices: [
            { value: 'grok-non-reasoning', name: 'Grok Plain' },
            { value: 'grok-4.5', name: 'Grok 4.5' },
          ],
        },
      ],
      mixed.dir,
      {
        'grok-non-reasoning': null,
        'grok-4.5': {
          id: 'reasoning_effort',
          name: 'Reasoning Effort',
          category: 'thought_level',
          type: 'select',
          value: 'high',
          choices: [
            { value: 'high', name: 'High' },
            { value: 'low', name: 'Low' },
          ],
        },
      },
    )
    expect(await mixed.agents.hasStaleConfigOptions('grok')).toBe(false)

    // All-non-reasoning catalog with empty levels map and all models recorded in noLevels.
    const plainOnly = await setupGrok({ version: '1.0.122' })
    plainOnly.store.started(
      'grok',
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'grok-plain-a',
          choices: [
            { value: 'grok-plain-a', name: 'Grok Plain A' },
            { value: 'grok-plain-b', name: 'Grok Plain B' },
          ],
        },
      ],
      plainOnly.dir,
      {
        'grok-plain-a': null,
        'grok-plain-b': null,
      },
    )
    expect(Object.keys(plainOnly.store.get('grok')?.levels ?? {})).toEqual([])
    expect(await plainOnly.agents.hasStaleConfigOptions('grok')).toBe(false)
  })
})

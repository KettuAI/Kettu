// Behavioral matrix tests for per-harness model-options freshness across first read, background
// refresh, expiry check, external sync, and observed-options recording. Uses temp directories and
// in-process fake agents only; never reads real user configs or spawns real CLIs.

import { agent, methods, RequestError } from '@agentclientprotocol/sdk/unstable'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import { AgentOptionsStore, hasModelOption, type AgentOptionsFile } from '../agent-options'
import type { ExitInfo, SpawnedAgent } from '../agent-process'
import { AgentManager } from '../agents'
import { CLAUDE_CODE } from '../agents/claude-code'
import { CODEX } from '../agents/codex'
import { CURSOR } from '../agents/cursor'
import { DROID } from '../agents/droid'
import { HERMES } from '../agents/hermes'
import { OPENCODE } from '../agents/opencode'
import { QODER } from '../agents/qoder'
import { ZCODE } from '../agents/zcode'
import type { AgentDefinition } from '../catalog'
import type { AgentDriver } from '../driver'
import { Diagnostics } from '../diagnostics'
import { setLocale } from '../i18n'
import { EnvironmentService } from '../shell-env'
import type { JsonFile } from '../storage'
import { tempFolder } from '../testing/temp'

const cleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
})

const acpModelOption = (models: readonly string[]) => ({
  type: 'select' as const,
  id: 'model',
  name: 'Model',
  category: 'model' as const,
  currentValue: models[0]!,
  options: models.map((value) => ({ value, name: value })),
})

async function setupHarness(options: {
  def: AgentDefinition
  initialModels?: readonly string[]
  rememberedModel?: string
  observedAt?: number
  deletes?: boolean
  detected?: boolean
  version?: string
  enableAuthStatus?: boolean
  authMethods?: Array<{ id: string; name: string; description?: string }>
  beforeDetect?: (dir: string) => Promise<void>
}) {
  const dir = await tempFolder(`kettu-freshness-${options.def.id}-`)
  const program = path.join(
    dir,
    process.platform === 'win32' ? `${options.def.id}.cmd` : options.def.id,
  )
  await writeFile(program, '#!/bin/sh\nexit 0\n')
  await chmod(program, 0o755)

  const vendor = {
    models: ['m-1', 'm-2'] as string[],
    empty: false,
    fail: null as null | 'auth_required' | 'network',
    onSessionNew: null as null | (() => Promise<void> | void),
    authStatus: null as
      | null
      | (() =>
          | Promise<{
              state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown'
              accounts?: Array<{ active?: boolean; label: string; email?: string }>
            }>
          | {
              state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown'
              accounts?: Array<{ active?: boolean; label: string; email?: string }>
            }),
  }
  const counts = {
    launches: 0,
    stops: 0,
    opened: 0,
    deleted: 0,
    liveSessions: 0,
    activeSessions: 0,
    busySessions: 0,
    seenOptions: [] as Array<{ keepChoices?: boolean; externalConfigChanged?: boolean }>,
  }

  let saved: AgentOptionsFile = {
    version: 1,
    agents: options.initialModels
      ? ({
          [options.def.id]: {
            agentId: options.def.id,
            config: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                value: options.initialModels[0]!,
                choices: options.initialModels.map((value) => ({ value, name: value })),
              },
            ],
            levels: {},
            remembered: options.rememberedModel ? { model: options.rememberedModel } : {},
            pinned: [],
            observedAt: options.observedAt ?? Date.now(),
          },
        } as AgentOptionsFile['agents'])
      : {},
  }

  const store = new AgentOptionsStore({
    file: {
      load: async () => saved,
      save: (next: AgentOptionsFile) => {
        saved = next
      },
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>,
    changed: () => {},
  })
  await store.load()

  const deletes = options.deletes ?? true
  const version = options.version ?? '2.0.0'
  const app = () => {
    const base = agent({ name: options.def.id })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: options.def.id, version },
        agentCapabilities: {
          auth: { logout: {}, ...(options.enableAuthStatus ? { status: {} } : {}) },
          sessionCapabilities: { close: {}, list: {}, ...(deletes ? { delete: {} } : {}) },
        },
        authMethods: options.authMethods ?? [],
      }))
      .onRequest(methods.agent.authenticate, () => ({}))
      .onRequest(methods.agent.logout, () => ({}))
      .onRequest(methods.agent.session.new, async () => {
        if (vendor.onSessionNew) await vendor.onSessionNew()
        if (vendor.fail === 'auth_required') throw RequestError.authRequired()
        if (vendor.fail === 'network') throw new RequestError(-32603, 'fetch failed')
        counts.opened++
        return {
          sessionId: `s-${counts.opened}`,
          configOptions: vendor.empty ? [] : [acpModelOption(vendor.models)],
        }
      })
      .onRequest(methods.agent.session.delete, () => {
        counts.deleted++
        return {}
      })
      .onRequest(methods.agent.session.close, () => ({}))
    if (options.enableAuthStatus) {
      base.onRequest(methods.agent.auth.status, async () =>
        vendor.authStatus ? await vendor.authStatus() : { state: 'authenticated' },
      )
    }
    return base
  }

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
    agents: { [options.def.id]: { enabled: true } },
  } as unknown as HostSettings

  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const extraEnv: Record<string, string> = {}
  const baseEnv = {
    PATH: '',
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: path.join(dir, '.config'),
    XDG_DATA_HOME: path.join(dir, '.local', 'share'),
    CODEX_HOME: path.join(dir, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(dir, '.claude'),
    HERMES_HOME: path.join(dir, '.hermes'),
    ZCODE_DATA_BASE_DIR: dir,
  }

  const agents = new AgentManager({
    catalog: [options.def],
    platform,
    homeDir: dir,
    nodeRuntime: { command: process.execPath, env: {} },
    appVersion: '0.1.100',
    env: new EnvironmentService({
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv,
      resolve: async ({ baseEnv: resolved }) => ({
        env: resolved,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: '24.0.0', npmPath: null, nodePath: process.execPath }),
    }),
    diagnostics: new Diagnostics(),
    detect: async () =>
      options.detected === false
        ? { state: 'not-installed', detail: 'missing', reason: { kind: 'not-installed' } }
        : {
            state: 'available',
            spec: {
              command: program,
              args: ['acp'],
              env: {},
              shell: false,
              display: { command: program, args: ['acp'], env: {} },
            },
            adapter: null,
            cli: { path: program, version, variable: null, problem: null },
          },
    launcher: {
      launch: (): SpawnedAgent => {
        counts.launches++
        let end!: (info: ExitInfo) => void
        const exited = new Promise<ExitInfo>((resolve) => (end = resolve))
        const stop = async (): Promise<ExitInfo> => {
          counts.stops++
          end({ code: 0, signal: null })
          return exited
        }
        return {
          pid: 12_000 + counts.launches,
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
    drivers: {
      acp: driver,
      'acp-providers': driver,
      'acp-folders': driver,
      'claude-sdk': driver,
      'codex-app-server': driver,
      'opencode-server': driver,
      'zcode-cli': driver,
    },
    settings: () => settings,
    launchEnv: (_agentId, base) => ({ ...base, ...extraEnv }),
    reportsDir: path.join(dir, 'reports'),
    adaptersDir: dir,
    probeCli: async () => ({ version }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  agents.hooks = {
    liveSessions: () => counts.liveSessions,
    activeSessions: () => counts.activeSessions,
    busySessions: () => counts.busySessions,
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
            program: store.programOf(agentId),
            hasModelOption: hasModelOption(entry.config),
            config: entry.config,
          }
        : null
    },
    optionsFingerprintSeen: (agentId, mark) => store.setConfigFingerprint(agentId, mark),
    optionsProgramSeen: (agentId, mark) => store.setProgram(agentId, mark),
    clearCachedOptions: (agentId) => store.clearCachedConfig(agentId),
    optionsSeen: (agentId, config, folder, levels, speeds, seenOpts) => {
      counts.seenOptions.push({
        keepChoices: seenOpts?.keepChoices,
        externalConfigChanged: seenOpts?.externalConfigChanged,
      })
      store.started(agentId, config, folder, levels, speeds, seenOpts)
    },
    configChanged: () => {},
  }

  cleanup.push(() => agents.stopAll())
  if (options.beforeDetect) await options.beforeDetect(dir)
  await agents.detectAll()

  const models = () =>
    store
      .get(options.def.id)
      ?.config.find((option) => option.category === 'model')
      ?.choices?.map((choice) => choice.value)

  return { dir, agents, store, vendor, counts, settings, extraEnv, models }
}

describe('opencode options freshness paths', () => {
  it('tracks user/project opencode.json changes across first read, background refresh, stale check, sync, and noteObserved', async () => {
    const h = await setupHarness({ def: OPENCODE })
    const userConfigDir = path.join(h.dir, '.config', 'opencode')
    const projectDir = path.join(h.dir, 'project-oc')
    await mkdir(userConfigDir, { recursive: true })
    await mkdir(projectDir, { recursive: true })
    await writeFile(path.join(userConfigDir, 'opencode.json'), '{"model":"m-1"}')

    // First read populates models and baselines fingerprints.
    await h.agents.readFirstOptions('opencode')
    expect(h.models()).toEqual(['m-1', 'm-2'])
    expect(h.counts.seenOptions.at(-1)?.keepChoices).toBeUndefined()
    expect(await h.agents.hasStaleConfigOptions('opencode')).toBe(false)
    expect(await h.agents.syncExternalConfig('opencode')).toBe(false)

    // Edit user config while idle -> stale; syncExternalConfig stops old runtime; background read refreshes.
    await writeFile(path.join(userConfigDir, 'opencode.json'), '{"model":"m-3","extra":true}')
    expect(await h.agents.hasStaleConfigOptions('opencode')).toBe(true)
    expect(await h.agents.syncExternalConfig('opencode')).toBe(true)
    expect(h.agents.runtime('opencode')).toBeNull()

    h.vendor.models = ['m-1', 'm-2', 'm-3']
    await h.agents.readOptions('opencode')
    expect(h.models()).toEqual(['m-1', 'm-2', 'm-3'])
    expect(await h.agents.hasStaleConfigOptions('opencode')).toBe(false)

    // Edit user config while an active session is running -> defers restart and suppresses repeated stale probe.
    h.counts.liveSessions = 1
    h.counts.activeSessions = 1
    await writeFile(path.join(userConfigDir, 'opencode.json'), '{"model":"m-4","more":"content"}')
    expect(await h.agents.hasStaleConfigOptions('opencode')).toBe(true)
    await h.agents.noteOptionsObserved('opencode')
    expect(await h.agents.hasStaleConfigOptions('opencode')).toBe(false)

    // Project config edit makes folder stale even when user config is already recorded.
    h.counts.liveSessions = 0
    h.counts.activeSessions = 0
    await h.agents.stop('opencode')
    await h.agents.readOptions('opencode', projectDir)
    expect(await h.agents.hasStaleConfigOptions('opencode', projectDir)).toBe(false)
    await writeFile(path.join(projectDir, 'opencode.json'), '{"provider":{"local":{}}}')
    expect(await h.agents.hasStaleConfigOptions('opencode', projectDir)).toBe(true)
  })
})

describe('claude-code options freshness paths', () => {
  it('defers background refresh while busy but still reads on first read, and tracks settings.json changes', async () => {
    const h = await setupHarness({ def: CLAUDE_CODE })
    const claudeDir = path.join(h.dir, '.claude')
    await mkdir(claudeDir, { recursive: true })
    await writeFile(path.join(claudeDir, 'settings.json'), '{"model":"m-1"}')

    await h.agents.readFirstOptions('claude-code')
    expect(h.models()).toEqual(['m-1', 'm-2'])
    expect(h.counts.seenOptions.at(-1)?.keepChoices).toBeUndefined()
    expect(await h.agents.hasStaleConfigOptions('claude-code')).toBe(false)
    expect(await h.agents.syncExternalConfig('claude-code')).toBe(false)

    // Modify settings.json while a session is busy -> background readOptions defers without probing.
    await writeFile(path.join(claudeDir, 'settings.json'), '{"model":"m-3","env":{"X":"1"}}')
    expect(await h.agents.hasStaleConfigOptions('claude-code')).toBe(true)
    h.counts.liveSessions = 1
    h.counts.activeSessions = 1
    h.counts.busySessions = 1
    const openedBefore = h.counts.opened
    await h.agents.readOptions('claude-code')
    expect(h.counts.opened).toBe(openedBefore)
    // Probed fingerprint recorded during deferral suppresses repeated stale true while busy.
    expect(await h.agents.hasStaleConfigOptions('claude-code')).toBe(false)

    // First read does NOT defer when busy (preserved behavior difference vs background refresh).
    h.vendor.models = ['m-1', 'm-2', 'm-3']
    await h.agents.readFirstOptions('claude-code', true)
    expect(h.counts.opened).toBe(openedBefore + 1)
    expect(h.models()).toEqual(['m-1', 'm-2', 'm-3'])

    // Idle syncExternalConfig reconciles and stops runtime when stale.
    h.counts.liveSessions = 0
    h.counts.activeSessions = 0
    h.counts.busySessions = 0
    await writeFile(path.join(claudeDir, 'settings.json'), '{"model":"m-4"}')
    expect(await h.agents.syncExternalConfig('claude-code')).toBe(true)
    expect(h.agents.runtime('claude-code')).toBeNull()
    await h.agents.noteOptionsObserved('claude-code')
    expect(await h.agents.hasStaleConfigOptions('claude-code')).toBe(false)
  })

  it('returns later from refreshOptions when claudeRefreshPending or claudeRestartPending is active (#11612)', async () => {
    const h = await setupHarness({ def: CLAUDE_CODE })
    const claudeDir = path.join(h.dir, '.claude')
    await mkdir(claudeDir, { recursive: true })
    await writeFile(path.join(claudeDir, 'settings.json'), '{"model":"m-1"}')

    await h.agents.readFirstOptions('claude-code')
    expect(h.models()).toEqual(['m-1', 'm-2'])

    // 1. Busy session + settings.json change -> claudeRefreshPending -> refreshOptions reports 'later'.
    h.counts.liveSessions = 1
    h.counts.activeSessions = 1
    h.counts.busySessions = 1
    await writeFile(path.join(claudeDir, 'settings.json'), '{"model":"m-3","env":{"A":"1"}}')
    expect(await h.agents.refreshOptions('claude-code')).toBe('later')

    // Once busy turns finish (idle session still open, no configDir change), refreshOptions completes and reports 'read'.
    h.counts.busySessions = 0
    h.vendor.models = ['m-1', 'm-2', 'm-3']
    expect(await h.agents.refreshOptions('claude-code')).toBe('read')
    expect(h.models()).toEqual(['m-1', 'm-2', 'm-3'])

    // 2. CLAUDE_CONFIG_DIR change while an active session is open -> claudeRestartPending -> refreshOptions reports 'later'.
    const altClaudeDir = path.join(h.dir, '.claude-alt')
    await mkdir(altClaudeDir, { recursive: true })
    await writeFile(path.join(altClaudeDir, 'settings.json'), '{"model":"m-4"}')
    h.settings.agents['claude-code'] = {
      enabled: true,
      configDir: altClaudeDir,
    }
    expect(await h.agents.refreshOptions('claude-code')).toBe('later')

    // Once all sessions close, refreshOptions restarts the runtime and reports 'read'.
    h.counts.liveSessions = 0
    h.counts.activeSessions = 0
    h.vendor.models = ['m-1', 'm-2', 'm-3', 'm-4']
    expect(await h.agents.refreshOptions('claude-code')).toBe('read')
    expect(h.models()).toEqual(['m-1', 'm-2', 'm-3', 'm-4'])
  })
})

describe('codex options freshness paths', () => {
  it('passes externalConfigChanged when config.toml changes and handles syncExternalConfig and noteOptionsObserved', async () => {
    const h = await setupHarness({ def: CODEX })
    const codexDir = path.join(h.dir, '.codex')
    await mkdir(codexDir, { recursive: true })
    await writeFile(path.join(codexDir, 'config.toml'), 'model = "m-1"\n')

    await h.agents.readFirstOptions('codex')
    expect(h.models()).toEqual(['m-1', 'm-2'])
    expect(await h.agents.hasStaleConfigOptions('codex')).toBe(false)
    expect(await h.agents.syncExternalConfig('codex')).toBe(false)

    await writeFile(path.join(codexDir, 'config.toml'), 'model = "m-3"\nreasoning = "high"\n')
    expect(await h.agents.hasStaleConfigOptions('codex')).toBe(true)
    expect(await h.agents.syncExternalConfig('codex')).toBe(true)
    expect(h.agents.runtime('codex')).toBeNull()

    h.vendor.models = ['m-1', 'm-2', 'm-3']
    await h.agents.readOptions('codex')
    expect(h.counts.seenOptions.at(-1)?.externalConfigChanged).toBe(true)
    expect(h.models()).toEqual(['m-1', 'm-2', 'm-3'])
    expect(await h.agents.hasStaleConfigOptions('codex')).toBe(false)

    // noteOptionsObserved updates fingerprint directly when idle.
    await writeFile(path.join(codexDir, 'config.toml'), 'model = "m-4"\n')
    expect(await h.agents.hasStaleConfigOptions('codex')).toBe(true)
    await h.agents.stop('codex')
    await h.agents.noteOptionsObserved('codex')
    expect(await h.agents.hasStaleConfigOptions('codex')).toBe(false)
  })
})

describe('direct-read harnesses (hermes, zcode, cursor) freshness paths', () => {
  it('preserves Hermes force-skip on readFirstOptions, start-read on readConfig, and binary-free stale check', async () => {
    const h = await setupHarness({ def: HERMES, detected: false })
    const hermesDir = path.join(h.dir, '.hermes')
    await mkdir(hermesDir, { recursive: true })
    await writeFile(path.join(hermesDir, 'config.yaml'), 'model:\n  default: hermes-a\n')

    await h.agents.readFirstOptions('hermes')
    expect(h.models()).toEqual(['hermes-a'])
    expect(await h.agents.hasStaleConfigOptions('hermes')).toBe(false)
    expect(await h.agents.syncExternalConfig('hermes')).toBe(false)

    // Even with force=true, unchanged config.yaml skips re-reading in readFirstOptions and refreshOptions reports 'read'.
    const seenBefore = h.counts.seenOptions.length
    await h.agents.readFirstOptions('hermes', true)
    expect(h.counts.seenOptions.length).toBe(seenBefore)
    expect(await h.agents.refreshOptions('hermes')).toBe('read')

    // readConfig (start=true) still reads directly even when unchanged.
    const cfg = await h.agents.readConfig('hermes', h.dir)
    expect(cfg?.find((option) => option.category === 'model')?.value).toBe('hermes-a')
    expect(h.counts.seenOptions.length).toBe(seenBefore + 1)

    // Changing config.yaml makes hasStaleConfigOptions true even with detected=false, and noteOptionsObserved clears it.
    await writeFile(path.join(hermesDir, 'config.yaml'), 'model:\n  default: hermes-b\n')
    expect(await h.agents.hasStaleConfigOptions('hermes')).toBe(true)
    await h.agents.noteOptionsObserved('hermes')
    expect(await h.agents.hasStaleConfigOptions('hermes')).toBe(false)
  })

  it('preserves ZCode force-skip on readFirstOptions and no-ensureReady on readConfig when undetected', async () => {
    const h = await setupHarness({ def: ZCODE, detected: false })
    const zcodeDir = path.join(h.dir, '.zcode', 'v2')
    await mkdir(zcodeDir, { recursive: true })
    await writeFile(
      path.join(zcodeDir, 'provider_config.json'),
      JSON.stringify({ defaultModelSelection: { provider: 'zai', model: 'glm-5' } }),
    )

    // Without detected spec or runtime, readConfig returns null without starting ZCode.
    expect(await h.agents.readConfig('zcode', h.dir)).toBeNull()
    expect(h.counts.launches).toBe(0)
    expect(await h.agents.syncExternalConfig('zcode')).toBe(false)

    // With detected spec, readFirstOptions reads from provider_config.json; unchanged force=true skips re-read.
    const zcodeConfig = (modelId: string) =>
      JSON.stringify({
        schemaVersion: 1,
        config: {
          defaultModelSelection: { providerId: 'magpie', modelId },
          providerConfigRules: {
            providerRules: [
              {
                providerId: 'magpie',
                providerName: 'Magpie',
                config: {
                  access: { type: 'api-key', apiKey: 'sk-zcode-test' },
                  personalModelIds: [modelId],
                },
              },
            ],
          },
        },
      })
    const detected = await setupHarness({
      def: ZCODE,
      detected: true,
      beforeDetect: async (root) => {
        const detectedDir = path.join(root, '.zcode', 'v2')
        await mkdir(detectedDir, { recursive: true })
        await writeFile(path.join(detectedDir, 'provider_config.json'), zcodeConfig('group/glm-5'))
      },
    })
    const detectedDir = path.join(detected.dir, '.zcode', 'v2')
    await detected.agents.readFirstOptions('zcode')
    expect(await detected.agents.hasStaleConfigOptions('zcode')).toBe(false)
    const seenBefore = detected.counts.seenOptions.length
    await detected.agents.readFirstOptions('zcode', true)
    expect(detected.counts.seenOptions.length).toBe(seenBefore)
    expect(await detected.agents.refreshOptions('zcode')).toBe('read')

    // Editing provider_config.json makes it stale; noteOptionsObserved updates fingerprint.
    await writeFile(path.join(detectedDir, 'provider_config.json'), zcodeConfig('group/glm-6'))
    expect(await detected.agents.hasStaleConfigOptions('zcode')).toBe(true)
    await detected.agents.noteOptionsObserved('zcode')
    expect(await detected.agents.hasStaleConfigOptions('zcode')).toBe(false)
  })

  it('skips Cursor readConfig when cursor options are not due and returns false for syncExternalConfig', async () => {
    const h = await setupHarness({
      def: CURSOR,
      initialModels: ['cursor-a'],
      observedAt: Date.now(),
    })
    await h.agents.noteOptionsObserved('cursor')
    expect(await h.agents.hasStaleConfigOptions('cursor')).toBe(false)
    expect(await h.agents.syncExternalConfig('cursor')).toBe(false)
    expect(await h.agents.readConfig('cursor', h.dir)).toBeNull()
    expect(h.counts.launches).toBe(0)
  })
})

describe('generic options freshness path', () => {
  it('keeps default-folder choices, skips busy background refresh, and leaves optionsFailures unchanged on auth_required', async () => {
    const h = await setupHarness({
      def: QODER,
      initialModels: ['m-1', 'm-2'],
      rememberedModel: 'm-2',
      observedAt: Date.now() - 8 * 60 * 60_000,
    })

    expect(await h.agents.syncExternalConfig('qoder')).toBe(false)
    expect(await h.agents.hasStaleConfigOptions('qoder')).toBe(true)

    // Busy generic agent is skipped by refreshStaleConfigOptions.
    h.counts.busySessions = 1
    await h.agents.refreshStaleConfigOptions()
    expect(h.counts.launches).toBe(0)
    h.counts.busySessions = 0

    // Default-folder read passes keepChoices: true to preserve remembered selection.
    await h.agents.readOptions('qoder')
    expect(h.counts.seenOptions.at(-1)?.keepChoices).toBe(true)
    expect(await h.agents.hasStaleConfigOptions('qoder')).toBe(false)

    // auth_required error during stale read sets signIn='required' without bumping optionsFailures.
    const inner = h.agents as unknown as {
      slots: Map<string, { optionsFailures: number; genericOptionsFingerprint: string | null }>
    }
    const slot = inner.slots.get('qoder')!
    slot.genericOptionsFingerprint = 'runtime:0.0.1|bin:/old'
    h.vendor.fail = 'auth_required'
    await h.agents.readOptions('qoder')
    expect(h.agents.status('qoder').signIn).toBe('required')
    expect(slot.optionsFailures).toBe(0)
  })

  it('does not mark lists unread on unsupported or empty readFirstOptions for config-watched harnesses', async () => {
    const h = await setupHarness({
      def: OPENCODE,
      initialModels: ['m-1'],
      observedAt: Date.now() - 8 * 60 * 60_000,
    })
    h.vendor.empty = true
    const inner = h.agents as unknown as { slots: Map<string, { optionsFailures: number }> }
    const slot = inner.slots.get('opencode')!

    // readFirstOptions with empty config [] does NOT call lists.unread (preserved difference vs readOptions).
    await h.agents.readFirstOptions('opencode')
    expect(slot.optionsFailures).toBe(0)

    // Background readOptions with empty config [] DOES call lists.unread when list was stale.
    await h.agents.readOptions('opencode')
    expect(slot.optionsFailures).toBe(1)

    // Also verify unsupported runtime in readFirstOptions vs readOptions.
    const unsupported = await setupHarness({
      def: OPENCODE,
      initialModels: ['m-1'],
      observedAt: Date.now() - 8 * 60 * 60_000,
      deletes: false,
    })
    const uSlot = (
      unsupported.agents as unknown as {
        slots: Map<string, { optionsFailures: number; modelListHeldUntil: number }>
      }
    ).slots.get('opencode')!
    await unsupported.agents.readFirstOptions('opencode')
    expect(uSlot.optionsFailures).toBe(0)
    await unsupported.agents.readOptions('opencode')
    expect(uSlot.optionsFailures).toBe(1)
    expect(uSlot.modelListHeldUntil).toBe(Number.POSITIVE_INFINITY)
  })

  it('dispatches a custom harness optionsFreshness policy without branching on harness id', async () => {
    const calls: string[] = []
    let stale = true
    const customDef: AgentDefinition = {
      ...QODER,
      optionsFreshness: {
        async inspect() {
          calls.push('inspect')
          return { needsRead: stale }
        },
        async reconcile(_ctx, _slot, _folder, _check, { mode }) {
          calls.push(`reconcile:${mode}`)
          return 'continue'
        },
        record(_ctx, _slot, _folder, _check, config) {
          calls.push(`record:${config.length}`)
          stale = false
        },
        async isStale() {
          calls.push('isStale')
          return stale
        },
        async syncExternal() {
          calls.push('syncExternal')
          return stale
        },
        async noteObserved() {
          calls.push('noteObserved')
          stale = false
        },
      },
    }
    const h = await setupHarness({ def: customDef })
    expect(await h.agents.hasStaleConfigOptions('qoder')).toBe(true)
    expect(await h.agents.syncExternalConfig('qoder')).toBe(true)
    await h.agents.readOptions('qoder')
    expect(h.counts.seenOptions.at(-1)?.keepChoices).toBeUndefined()
    expect(await h.agents.hasStaleConfigOptions('qoder')).toBe(false)
    await h.agents.noteOptionsObserved('qoder')
    expect(calls).toEqual([
      'isStale',
      'syncExternal',
      'inspect',
      'reconcile:background',
      'record:1',
      'isStale',
      'noteObserved',
    ])
  })

  it('handles Droid cold-start OAuth manual refresh, idle subscribed stale background refresh, and unread manual probes', async () => {
    const h = await setupHarness({
      def: DROID,
      beforeDetect: async (dir) => {
        await mkdir(path.join(dir, '.factory'), { recursive: true })
        await writeFile(
          path.join(dir, '.factory', 'settings.json'),
          JSON.stringify({
            customModels: [
              {
                id: 'custom:cold-a',
                model: 'qwen-coder',
                displayName: 'Qwen Coder',
                baseUrl: 'https://relay.example.com/v1',
                provider: 'generic-chat-completion-api',
              },
            ],
          }),
          'utf8',
        )
      },
    })
    h.vendor.models = ['claude-opus-4-6', 'gpt-5.4']

    // 1. Cold start imports customModels without launching Droid.
    await h.agents.readFirstOptions('droid')
    expect(h.counts.launches).toBe(0)
    expect(h.models()).toEqual(['custom:cold-a'])

    // 2. Manual refresh (`refreshOptions`) on an OAuth account that does NOT emit `auth/status_update`
    //    during `initialize` still probes `session/new`, merges official + custom models, and returns `'read'`.
    expect(await h.agents.refreshOptions('droid')).toBe('read')
    expect(h.counts.launches).toBe(1)
    expect(h.counts.opened).toBe(1)
    expect(h.models()).toEqual(['claude-opus-4-6', 'gpt-5.4', 'custom:cold-a'])

    // 3. Subscribed idle slot whose options age out refreshes in `readOptions('droid')` (`start: false`).
    const droidSlot = (
      h.agents as unknown as {
        slots: Map<string, { account: unknown; runtime: unknown }>
        stopProcess: (slot: unknown) => Promise<void>
      }
    ).slots.get('droid')!
    droidSlot.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
    await (h.agents as unknown as { stopProcess: (slot: unknown) => Promise<void> }).stopProcess(
      droidSlot,
    )
    expect(droidSlot.runtime).toBeNull()

    // Force age-out on stored `observedAt`:
    const currentEntry = h.store.get('droid')!
    ;(currentEntry as { observedAt: number }).observedAt = 1
    expect(await h.agents.hasStaleConfigOptions('droid')).toBe(true)

    h.vendor.models = ['claude-opus-4-6', 'gpt-5.4', 'gemini-3.1-pro']
    await h.agents.readOptions('droid')
    expect(h.models()).toEqual(['claude-opus-4-6', 'gpt-5.4', 'gemini-3.1-pro', 'custom:cold-a'])
    expect(await h.agents.hasStaleConfigOptions('droid')).toBe(false)

    // 4. When hidden session deletion is unsupported (`unpromptedSessions === false`) and cached
    //    options already exist, manual refresh reports `'unread'` instead of falsely reporting `'read'`.
    const unsupported = await setupHarness({
      def: DROID,
      deletes: false,
      initialModels: ['claude-opus-4-6'],
    })
    const uSlot = (
      unsupported.agents as unknown as { slots: Map<string, { account: unknown }> }
    ).slots.get('droid')!
    uSlot.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
    expect(await unsupported.agents.refreshOptions('droid')).toBe('unread')
  })

  it('reconciles open sessions on applyVendorUsage plan promotion, prunes removed non-custom: models after probe, and clears balances on env credential change', async () => {
    const h = await setupHarness({
      def: DROID,
      beforeDetect: async (dir) => {
        const factoryDir = path.join(dir, '.factory')
        await mkdir(factoryDir, { recursive: true })
        await writeFile(
          path.join(factoryDir, 'settings.json'),
          JSON.stringify({
            customModels: [
              {
                id: 'local-qwen',
                model: 'qwen-2.5-coder',
                displayName: 'Local Qwen',
                baseUrl: 'https://relay.example.com/v1',
                provider: 'generic-chat-completion-api',
              },
            ],
          }),
          'utf8',
        )
      },
    })
    h.vendor.models = ['claude-opus-4-6', 'gpt-5.4']

    const internal = h.agents as unknown as {
      slots: Map<
        string,
        {
          signIn: string
          account: unknown
          launched: unknown
          authenticatedRun: unknown
          droidConfigFingerprint: string | null
          droidNoPlanConfirmed: boolean
          droidAuthEpoch: number
          balances: unknown[]
          limits: Map<string, unknown>
          droidReconcilers: Set<() => Promise<void>>
        }
      >
      usageLimits: {
        applyVendorUsage: (
          slot: unknown,
          usage: unknown,
          now: number,
          options?: { skipOptionsRefresh?: boolean },
        ) => void
        droid: {
          hasPlan: (slot: unknown) => boolean
          hasFactoryKey: (slot: unknown) => boolean
          planFlag: (slot: unknown) => boolean | null
          noteAuthState: (
            slot: unknown,
            state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown',
          ) => boolean | 'stale'
          syncLocalConfig: (slot: unknown) => Promise<unknown>
        }
      }
    }
    const slot = internal.slots.get('droid')!

    // 1. Must-Fix 1: When a slot starts in confirmed no-plan mode without a `droid:custom:*` cached
    //    fingerprint (e.g. cleared cache) and `applyVendorUsage` populates `slot.balances` / `slot.limits`,
    //    `prevPlanFlag` is captured BEFORE mutation so registered open-session reconcilers fire.
    h.store.clearCachedConfig('droid')
    slot.droidConfigFingerprint = null
    slot.account = null
    slot.signIn = 'required'
    slot.droidNoPlanConfirmed = true
    let reconcileCalls = 0
    const reconciler = async () => {
      reconcileCalls++
    }
    slot.droidReconcilers.add(reconciler)

    expect(internal.usageLimits.droid.hasFactoryKey(slot)).toBe(false)
    h.extraEnv.FACTORY_API_KEY = 'fk-subscribed-test-key'
    expect(internal.usageLimits.droid.hasFactoryKey(slot)).toBe(true)
    internal.usageLimits.applyVendorUsage(
      slot,
      {
        account: { kind: 'api_key', label: 'API key', email: null },
        limits: [],
        balances: [{ label: 'Extra usage', remaining: 25, total: 50, unit: 'USD' }],
        billingQueried: true,
      },
      Date.now(),
      { skipOptionsRefresh: true },
    )
    await vi.waitFor(() => expect(reconcileCalls).toBe(1))
    expect(slot.balances).toHaveLength(1)
    slot.droidReconcilers.delete(reconciler)

    // 2. Must-Fix 2: Probe live options via `refreshOptions('droid')` without manually touching
    //    `slot.droidAppliedCustomIds`, then remove `local-qwen` from `.factory/settings.json`.
    //    `syncDroidLocalConfig` must prune `local-qwen` from cached options while keeping official models.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ extraUsageBalanceCents: 2500 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    try {
      h.counts.liveSessions = 1
      expect(await h.agents.refreshOptions('droid')).toBe('read')
      expect(h.models()).toEqual(['claude-opus-4-6', 'gpt-5.4', 'local-qwen'])

      await writeFile(
        path.join(h.dir, '.factory', 'settings.json'),
        JSON.stringify({
          customModels: [
            {
              id: 'custom:fallback-only',
              model: 'deepseek-v3',
              displayName: 'Fallback DeepSeek',
              baseUrl: 'https://relay.example.com/v1',
              provider: 'generic-chat-completion-api',
            },
          ],
        }),
        'utf8',
      )
      await internal.usageLimits.droid.syncLocalConfig(slot)
      expect(h.models()).toEqual(['claude-opus-4-6', 'gpt-5.4', 'custom:fallback-only'])

      // 3. Must-Fix 1 & 4: WITHOUT manually clearing cached official models (`claude-opus-4-6`,
      //    `gpt-5.4`), removing `FACTORY_API_KEY` from the effective environment via
      //    `agentEnvChanged('droid')` invalidates the key-backed official catalog, clears
      //    `slot.balances` and key-sourced `authenticatedRun` (even while `liveSessions > 0`),
      //    increments `slot.droidAuthEpoch`, and falls back to `customModels`, while preserving
      //    OAuth-sourced `authenticatedRun` markers recorded without a key.
      expect(slot.launched).not.toBeNull()
      internal.usageLimits.droid.noteAuthState(slot, 'authenticated')
      expect(slot.authenticatedRun).toBe(slot.launched)
      expect(internal.usageLimits.droid.hasFactoryKey(slot)).toBe(true)
      expect(h.models()).toEqual(['claude-opus-4-6', 'gpt-5.4', 'custom:fallback-only'])

      expect(slot.balances).toHaveLength(1)
      const prevAuthEpoch = slot.droidAuthEpoch
      delete h.extraEnv.FACTORY_API_KEY
      await h.agents.agentEnvChanged('droid')
      expect(internal.usageLimits.droid.hasFactoryKey(slot)).toBe(false)
      expect(slot.authenticatedRun).toBeNull()
      expect(slot.balances).toEqual([])
      expect(slot.droidAuthEpoch).toBeGreaterThan(prevAuthEpoch)
      expect(h.models()).toEqual(['custom:fallback-only'])

      // CodeRabbit 5107336517: A retained live runtime that launched WITH the removed `FACTORY_API_KEY`
      // cannot restore plan state via `authenticated`, nor via forced `refreshOptions('droid')`.
      expect(internal.usageLimits.droid.noteAuthState(slot, 'authenticated')).toBe('stale')
      expect(slot.authenticatedRun).toBeNull()
      expect(internal.usageLimits.droid.hasPlan(slot)).toBe(false)
      expect(await h.agents.refreshOptions('droid')).toBe('read')
      expect(internal.usageLimits.droid.hasPlan(slot)).toBe(false)
      expect(h.models()).toEqual(['custom:fallback-only'])

      // Once stopped and relaunched WITHOUT `FACTORY_API_KEY`, an OAuth-only `authenticated` marker
      // is accepted and preserved across `agentEnvChanged('droid')`, and `noteOptionsObserved`
      // replaces `droidAppliedCustomIds` (clearing deleted IDs) and clears any stale `Custom models`
      // placeholder account once official models are observed.
      h.counts.liveSessions = 0
      await h.agents.agentEnvChanged('droid')
      h.counts.liveSessions = 1
      await h.agents.refreshOptions('droid')
      expect(internal.usageLimits.droid.noteAuthState(slot, 'authenticated')).toBe(false)
      expect(slot.authenticatedRun).toBe(slot.launched)
      await h.agents.agentEnvChanged('droid')
      expect(slot.authenticatedRun).toBe(slot.launched)
      expect(internal.usageLimits.droid.hasPlan(slot)).toBe(true)

      await writeFile(
        path.join(h.dir, '.factory', 'settings.json'),
        JSON.stringify({ customModels: [] }),
        'utf8',
      )
      slot.account = { kind: 'api_key', label: 'Custom models', localConfig: true, email: null }
      expect(await h.agents.refreshOptions('droid')).toBe('read')
      expect(slot.account).toBeNull()
      expect(
        (slot as unknown as { droidAppliedCustomIds: ReadonlySet<string> }).droidAppliedCustomIds
          .size,
      ).toBe(0)

      // 4. Must-Fix 2 & 3: Explicit `logout('droid')` without `FACTORY_API_KEY` preserves confirmed
      //    no-plan state (`droidPlanFlag === false`) while importing configured `customModels`,
      //    and forced `refreshOptions('droid')` when hidden `session/new` would return built-in
      //    official models WITHOUT an `authenticated` signal keeps no-plan state and `customModels`
      //    instead of promoting static built-in models to `droid:live:`.
      await writeFile(
        path.join(h.dir, '.factory', 'settings.json'),
        JSON.stringify({
          customModels: [
            {
              id: 'custom:post-logout',
              model: 'deepseek-v3',
              displayName: 'Post Logout Custom',
              baseUrl: 'https://relay.example.com/v1',
              provider: 'generic-chat-completion-api',
            },
          ],
        }),
        'utf8',
      )
      await h.agents.logout('droid')
      expect(slot.droidNoPlanConfirmed).toBe(true)
      expect(internal.usageLimits.droid.planFlag(slot)).toBe(false)
      expect(h.models()).toEqual(['custom:post-logout'])

      // Must-Fix 2: Forced refresh while `vendor.models` has built-in official models (`claude-opus-4-6`,
      // `gpt-5.4`) and NO `authenticated` event arrives keeps `droidNoPlanConfirmed === true` and `customModels`.
      h.vendor.fail = null
      expect(await h.agents.refreshOptions('droid')).toBe('read')
      expect(slot.droidNoPlanConfirmed).toBe(true)
      expect(internal.usageLimits.droid.planFlag(slot)).toBe(false)
      expect(h.models()).toEqual(['custom:post-logout'])

      // Signed-out keyless slot (`signIn === 'required'`, `droidNoPlanConfirmed === false`) whose
      // runtime does not emit `auth/status_update` still imports `customModels` on `readFirstOptions(..., true)`,
      // and `refreshOptions('droid')` against an unauthenticated `session/new` (`auth_required`) also
      // confirms `droidNoPlanConfirmed = true` and returns `'read'`.
      slot.signIn = 'required'
      slot.droidNoPlanConfirmed = false
      await h.agents.readFirstOptions('droid', true)
      expect(slot.droidNoPlanConfirmed).toBe(true)
      expect(h.models()).toEqual(['custom:post-logout'])

      slot.droidNoPlanConfirmed = false
      h.vendor.fail = 'auth_required'
      expect(await h.agents.refreshOptions('droid')).toBe('read')
      expect(slot.droidNoPlanConfirmed).toBe(true)
      expect(h.models()).toEqual(['custom:post-logout'])
    } finally {
      h.counts.liveSessions = 0
      fetchSpy.mockRestore()
    }
  })

  it('guards Droid readBackground, mid-auth key removal, stale account hooks, and keyless-to-key unauthenticated replies', async () => {
    const h = await setupHarness({
      def: DROID,
      initialModels: ['claude-opus-4-6', 'gpt-5.4'],
      rememberedModel: 'gpt-5.4',
      enableAuthStatus: true,
      beforeDetect: async (dir) => {
        await mkdir(path.join(dir, '.factory'), { recursive: true })
        await writeFile(
          path.join(dir, '.factory', 'settings.json'),
          JSON.stringify({
            customModels: [
              {
                id: 'custom:fallback-safe',
                model: 'deepseek-v3',
                displayName: 'Safe Fallback',
                baseUrl: 'https://relay.example.com/v1',
                provider: 'generic-chat-completion-api',
              },
            ],
          }),
          'utf8',
        )
      },
    })
    h.vendor.models = ['claude-opus-4-6', 'gpt-5.4']

    const internal = h.agents as unknown as {
      slots: Map<
        string,
        {
          signIn: string
          runGeneration: number
          account: { kind: string; label?: string } | null
          runtime: {
            connection: { readAuthStatus?: (opts?: { force?: boolean }) => Promise<void> }
          } | null
          droidNoPlanConfirmed: boolean
          droidConfigFingerprint: string | null
          limits: Map<string, unknown>
        }
      >
      usageLimits: {
        droid: {
          hasPlan: (slot: unknown) => boolean
          handleAuthState: (
            slot: unknown,
            generation: number,
            state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown',
          ) => void
        }
      }
      guardAuthFlip: (slot: unknown, apply: () => void) => void
    }
    const slot = internal.slots.get('droid')!
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            limits: {
              standard: { fiveHour: { usedPercent: 15, windowEnd: '2027-12-31T00:00:00Z' } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    )

    try {
      // 1. Launch Droid WITH keyA while liveSessions keeps the runtime alive.
      //    CodeRabbit 5115607740: Runtime-only hidden refreshes pass `keepChoices: true` so a
      //    remembered model choice (`gpt-5.4`) is preserved when the CLI default changes.
      h.extraEnv.FACTORY_API_KEY = 'fk-key-a-live'
      h.counts.liveSessions = 1
      h.vendor.authStatus = () => ({
        state: 'authenticated',
        accounts: [{ active: true, label: 'Factory Pro', email: 'pro@example.com' }],
      })
      expect(await h.agents.refreshOptions('droid')).toBe('read')
      expect(h.models()).toEqual(['claude-opus-4-6', 'gpt-5.4', 'custom:fallback-safe'])
      h.vendor.models = ['claude-sonnet-4-6', 'gpt-5.4']
      h.counts.seenOptions.length = 0
      expect(await h.agents.refreshOptions('droid')).toBe('read')
      expect(h.counts.seenOptions.some((o) => o.keepChoices === true)).toBe(true)
      expect(h.store.rememberedOf('droid').model).toBe('gpt-5.4')
      h.vendor.models = ['claude-opus-4-6', 'gpt-5.4']

      // 2. Rotate to keyB while runtime stays on keyA: readBackground must NOT probe keyA's runtime
      //    even when keyB has a plan, and an auth/status report carrying an account from the stale
      //    runtime must NOT restore slot.account or re-enable hasDroidPlan once limits are absent.
      h.extraEnv.FACTORY_API_KEY = 'fk-key-b-rotated'
      await h.agents.agentEnvChanged('droid')
      slot.droidConfigFingerprint = 'droid:live:stale-trigger'
      const openedBeforeBg = h.counts.opened
      await h.agents.readOptions('droid')
      expect(h.counts.opened).toBe(openedBeforeBg)

      slot.limits.clear()
      await slot.runtime?.connection.readAuthStatus?.({ force: true })
      expect(slot.account).toBeNull()
      expect(internal.usageLimits.droid.hasPlan(slot)).toBe(false)

      // 3. CodeRabbit 5110279537: Remove FACTORY_API_KEY DURING the forced `readAuthStatus` wait.
      //    `readFirst` must recompute staleness after the wait, skip probing, and fall back to customModels.
      h.extraEnv.FACTORY_API_KEY = 'fk-key-a-live'
      const openedBeforeMidRemove = h.counts.opened
      h.vendor.authStatus = async () => {
        delete h.extraEnv.FACTORY_API_KEY
        await h.agents.agentEnvChanged('droid')
        return {
          state: 'authenticated',
          accounts: [{ active: true, label: 'Stale Pro', email: 'stale@example.com' }],
        }
      }
      expect(await h.agents.refreshOptions('droid')).toBe('read')
      expect(h.counts.opened).toBe(openedBeforeMidRemove)
      expect(slot.account?.label).toBe('Custom models')
      expect(internal.usageLimits.droid.hasPlan(slot)).toBe(false)
      expect(h.models()).toEqual(['custom:fallback-safe'])

      // 4. CodeRabbit 5110279532: Stop and relaunch KEYLESS, then add a subscribed FACTORY_API_KEY
      //    while liveSessions keeps the keyless runtime alive. `unauthenticated` from `auth/status`
      //    and `auth_required` from `session/new` must be rejected as stale without clearing limits,
      //    confirming no-plan, or forcing sign-out.
      h.counts.liveSessions = 0
      await h.agents.agentEnvChanged('droid')
      h.vendor.authStatus = () => ({ state: 'unauthenticated' })
      h.vendor.fail = 'auth_required'
      await h.agents.ensureReady('droid')
      h.counts.liveSessions = 1

      h.extraEnv.FACTORY_API_KEY = 'fk-new-subscribed-key'
      await h.agents.agentEnvChanged('droid')
      await h.agents.refreshOptions('droid')
      expect(slot.limits.size).toBe(1)
      expect(internal.usageLimits.droid.hasPlan(slot)).toBe(true)
      expect(slot.droidNoPlanConfirmed).toBe(false)
      expect(slot.signIn).not.toBe('required')

      // Valid keyless OAuth `authenticated` on that same keyless runtime is still accepted.
      h.vendor.authStatus = () => ({
        state: 'authenticated',
        accounts: [{ active: true, label: 'Factory OAuth', email: 'oauth@example.com' }],
      })
      await slot.runtime?.connection.readAuthStatus?.({ force: true })
      expect(slot.account?.label).toBe('Factory OAuth')
      expect(internal.usageLimits.droid.hasPlan(slot)).toBe(true)

      // 5. CodeRabbit 5115607744: Deferred `guardAuthFlip` callback rechecks `slot.runGeneration`
      //    before applying `unauthenticated`, discarding stale generation-1 events on generation 2.
      delete h.extraEnv.FACTORY_API_KEY
      let deferredFlip: (() => void) | null = null
      const origGuard = internal.guardAuthFlip
      internal.guardAuthFlip = (_s, apply) => {
        deferredFlip = apply
      }
      try {
        const oldGen = slot.runGeneration
        internal.usageLimits.droid.handleAuthState(slot, oldGen, 'unauthenticated')
        expect(deferredFlip).not.toBeNull()
        slot.runGeneration = oldGen + 1
        deferredFlip!()
        expect(slot.account?.label).toBe('Factory OAuth')
        expect(internal.usageLimits.droid.hasPlan(slot)).toBe(true)
        expect(slot.droidNoPlanConfirmed).toBe(false)
        expect(slot.signIn).not.toBe('required')
      } finally {
        internal.guardAuthFlip = origGuard
      }

      // 6. CodeRabbit 5117369749 & 5117610930: Patch `runtimeA.connection` directly so
      //    `slot.runtime === runtimeA` holds on entry:
      //    (a) no-replacement control accepts A's options and cleans up its hidden session;
      //    (b) replacing runtime A with runtime B AFTER `newSession` starts discards A's
      //        obsolete result without overwriting B's catalog while still removing A's session.
      h.vendor.fail = null
      h.extraEnv.FACTORY_API_KEY = 'fk-runtime-a'
      h.counts.liveSessions = 0
      await h.agents.agentEnvChanged('droid')
      const runtimeA = await h.agents.ensureReady('droid')
      const readInHiddenSession = (
        h.agents as unknown as {
          readInHiddenSession: (
            s: unknown,
            r: unknown,
            log: (msg: string) => void,
            folder: string | undefined,
          ) => Promise<unknown>
        }
      ).readInHiddenSession.bind(h.agents)

      const origNewSession = runtimeA.connection.newSession.bind(runtimeA.connection)
      const origRemoveHidden = runtimeA.connection.removeHidden.bind(runtimeA.connection)
      const removedHiddenIds: string[] = []
      const runtimeConn = runtimeA.connection as unknown as {
        newSession: () => Promise<{
          sessionId: string
          config: Array<{
            id: string
            name: string
            category: 'model'
            type: 'select'
            value: string
            choices: Array<{ value: string; name: string }>
          }>
        }>
        removeHidden: (sessionId: string) => Promise<void>
      }

      // (a) No-replacement control: runtime A stays active on `slot.runtime`, so options are accepted.
      runtimeConn.newSession = async () => ({
        sessionId: 's-control-a',
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'a-control-model',
            choices: [{ value: 'a-control-model', name: 'A Control' }],
          },
        ],
      })
      runtimeConn.removeHidden = async (sessionId: string) => {
        removedHiddenIds.push(sessionId)
      }
      const controlResult = await readInHiddenSession(slot, runtimeA, () => {}, undefined)
      expect(controlResult).not.toBeNull()
      expect(h.models()).toEqual(['a-control-model'])
      expect(removedHiddenIds).toEqual(['s-control-a'])

      // (b) In-flight replacement: wait until `newSession` starts on active `runtimeA`, then swap
      //     to `runtimeB` before releasing A's answer.
      let signalNewSessionStarted!: () => void
      const newSessionStarted = new Promise<void>((resolve) => {
        signalNewSessionStarted = resolve
      })
      let releaseRuntimeAFinalize!: () => void
      const runtimeAFinalizeGate = new Promise<void>((resolve) => {
        releaseRuntimeAFinalize = resolve
      })
      runtimeConn.newSession = async () => {
        signalNewSessionStarted()
        await runtimeAFinalizeGate
        return {
          sessionId: 's-stale-a',
          config: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              value: 'a-only-stale-model',
              choices: [{ value: 'a-only-stale-model', name: 'A Stale' }],
            },
          ],
        }
      }
      const hiddenProbeA = readInHiddenSession(slot, runtimeA, () => {}, undefined)
      await newSessionStarted
      expect(slot.runtime).toBe(runtimeA)

      // Replace runtime A with runtime B under a fresh key B while A's setup is in flight.
      h.extraEnv.FACTORY_API_KEY = 'fk-runtime-b'
      h.vendor.models = ['b-fresh-model']
      await h.agents.agentEnvChanged('droid')
      const runtimeB = await h.agents.ensureReady('droid')
      expect(runtimeB).not.toBe(runtimeA)
      expect(await h.agents.refreshOptions('droid')).toBe('read')
      expect(h.models()).toEqual(['b-fresh-model', 'custom:fallback-safe'])

      // Release obsolete setup from runtime A: must return null, keep B's catalog, and clean up.
      releaseRuntimeAFinalize()
      const staleResult = await hiddenProbeA
      expect(staleResult).toBeNull()
      expect(h.models()).toEqual(['b-fresh-model', 'custom:fallback-safe'])
      expect(removedHiddenIds).toEqual(['s-control-a', 's-stale-a'])
      runtimeConn.newSession = origNewSession as typeof runtimeConn.newSession
      runtimeConn.removeHidden = origRemoveHidden as typeof runtimeConn.removeHidden
    } finally {
      h.counts.liveSessions = 0
      delete h.extraEnv.FACTORY_API_KEY
      await h.agents.stopAll()
      await (slot as unknown as { limitsRun: Promise<unknown> | null }).limitsRun?.catch(() => {})
      await new Promise((resolve) => setTimeout(resolve, 20))
      await (slot as unknown as { limitsRun: Promise<unknown> | null }).limitsRun?.catch(() => {})
      fetchSpy.mockRestore()
    }
  })

  it('keeps Droid sign-in available after logout with customModels and restores plan access on authenticate without auth/status', async () => {
    const h = await setupHarness({
      def: DROID,
      enableAuthStatus: false,
      authMethods: [
        { id: 'device-pairing', name: 'Login' },
        { id: 'factory-api-key', name: 'Factory API Key' },
      ],
      beforeDetect: async (dir) => {
        await mkdir(path.join(dir, '.factory'), { recursive: true })
        await writeFile(
          path.join(dir, '.factory', 'settings.json'),
          JSON.stringify({
            customModels: [
              {
                id: 'custom:local-only',
                model: 'deepseek-v3',
                displayName: 'Local Only',
                baseUrl: 'https://relay.example.com/v1',
                provider: 'generic-chat-completion-api',
              },
            ],
          }),
          'utf8',
        )
      },
    })
    h.vendor.models = ['claude-opus-4-6', 'gpt-5.4']

    const internal = h.agents as unknown as {
      slots: Map<
        string,
        {
          droidNoPlanConfirmed: boolean
          droidConfirmedNoPlanKey: string | null
          optionsRun: Promise<unknown> | null
        }
      >
      usageLimits: {
        droid: {
          planFlag: (slot: unknown) => boolean | null
        }
      }
    }
    const slot = internal.slots.get('droid')!

    try {
      // 1. Cold start with customModels and no Factory credentials: usable with `localConfig: true`,
      //    `canLogout: false`, and fallback `device-pairing` sign-in method exposed before launch.
      const coldStatus = h.agents.status('droid')
      expect(coldStatus.signIn).toBe('signed-in')
      expect(coldStatus.canLogout).toBe(false)
      expect(coldStatus.account).toEqual({
        kind: 'api_key',
        label: 'Custom models',
        localConfig: true,
        email: null,
      })
      expect(coldStatus.authMethods.some((m) => m.id === 'device-pairing' && m.delegated)).toBe(
        true,
      )
      expect(h.models()).toEqual(['custom:local-only'])

      // Locale changes translate the synthetic account label dynamically on status reads.
      setLocale('zh-CN')
      expect(h.agents.status('droid').account?.label).toBe('\u81ea\u5b9a\u4e49\u6a21\u578b')
      expect(h.agents.status('droid').canLogout).toBe(false)
      setLocale('en')

      // 2. Sign in via interactive `authenticate()` -> launches Droid (no `auth/status` support),
      //    clears `localConfig` account, enables `canLogout`, and loads official + custom models.
      await h.agents.authenticate('droid', 'device-pairing', {
        device: false,
        openLink: () => {},
      })
      await slot.optionsRun?.catch(() => {})
      expect(slot.droidNoPlanConfirmed).toBe(false)
      expect(internal.usageLimits.droid.planFlag(slot)).toBe(true)
      const signedInStatus = h.agents.status('droid')
      expect(signedInStatus.canLogout).toBe(true)
      expect(signedInStatus.account?.localConfig).toBeUndefined()
      expect(h.models()).toEqual(['claude-opus-4-6', 'gpt-5.4', 'custom:local-only'])

      // 3. Must-Fix 1: Sign out while `customModels` exist and `FACTORY_API_KEY` is unset.
      //    Droid stays usable with custom models, but `canLogout` becomes false, `account.localConfig`
      //    is true, and `device-pairing` remains in `authMethods` so Settings can sign back in.
      await h.agents.logout('droid')
      expect(slot.droidNoPlanConfirmed).toBe(true)
      expect(slot.droidConfirmedNoPlanKey).toBe('')
      expect(internal.usageLimits.droid.planFlag(slot)).toBe(false)
      const afterLogoutStatus = h.agents.status('droid')
      expect(afterLogoutStatus.signIn).toBe('signed-in')
      expect(afterLogoutStatus.canLogout).toBe(false)
      expect(afterLogoutStatus.account).toEqual({
        kind: 'api_key',
        label: 'Custom models',
        localConfig: true,
        email: null,
      })
      expect(
        afterLogoutStatus.authMethods.some(
          (m) => m.id === 'device-pairing' && m.type === 'agent' && m.delegated === true,
        ),
      ).toBe(true)
      expect(h.models()).toEqual(['custom:local-only'])

      // 4. Must-Fix 2: Signing back in via `authenticate()` without `auth/status` immediately
      //    clears `droidNoPlanConfirmed` / `droidConfirmedNoPlanKey` and restores official models.
      await h.agents.authenticate('droid', 'device-pairing', {
        device: false,
        openLink: () => {},
      })
      await slot.optionsRun?.catch(() => {})
      expect(slot.droidNoPlanConfirmed).toBe(false)
      expect(slot.droidConfirmedNoPlanKey).toBeNull()
      expect(internal.usageLimits.droid.planFlag(slot)).toBe(true)
      const reSignedInStatus = h.agents.status('droid')
      expect(reSignedInStatus.canLogout).toBe(true)
      expect(reSignedInStatus.account?.localConfig).toBeUndefined()
      expect(h.models()).toEqual(['claude-opus-4-6', 'gpt-5.4', 'custom:local-only'])
    } finally {
      setLocale('en')
      await h.agents.stopAll()
    }
  })
})

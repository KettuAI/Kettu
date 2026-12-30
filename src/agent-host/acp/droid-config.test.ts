import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { ConfigOption } from '@shared/thread'
import { configLocations } from '../agent-details'
import type { AgentSessionHooks } from '../agent-manager/deps'
import {
  droidPlanState,
  formatDroidLiveFingerprint,
  hasDroidPlan,
  importDroidCustomModels,
  inspectDroidConfig,
  syncDroidLocalConfig,
  type DroidConfigSyncHost,
} from '../agent-manager/droid-config-sync'
import { Slot } from '../agent-manager/slot'
import { DROID } from '../agents/droid'
import {
  buildDroidCustomModelsOptions,
  droidConfigWatchTargets,
  DroidSessionConfig,
  extractDroidFactoryModelLevels,
  isOfficialFactoryEndpoint,
  parseDroidSettingsContent,
  readDroidSettings,
  reconcileDroidNoPlanSessionConfig,
  resolveDroidSettingsPath,
  resolveDroidSettingsPaths,
} from './droid-config'

const HOST_PLATFORM = process.platform as Platform
const HOST_HOME_VAR = HOST_PLATFORM === 'win32' ? 'USERPROFILE' : 'HOME'
const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-droid-config-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('resolveDroidSettingsPaths and configLocations', () => {
  it('resolves %USERPROFILE%\\.factory\\settings.json on Windows and ~/.factory/settings.json on POSIX', () => {
    expect(
      resolveDroidSettingsPath({
        env: { USERPROFILE: 'C:\\Users\\alice' },
        platform: 'win32',
      }),
    ).toBe('C:\\Users\\alice\\.factory\\settings.json')

    expect(
      resolveDroidSettingsPaths({
        env: { HOME: '/home/alice' },
        platform: 'linux',
      }),
    ).toEqual(['/home/alice/.factory/settings.json'])

    expect(
      resolveDroidSettingsPath({
        env: { USERPROFILE: 'C:\\Users\\alice' },
        chosen: 'D:\\Profiles\\droid-work',
        platform: 'win32',
      }),
    ).toBe('D:\\Profiles\\droid-work\\settings.json')

    expect(
      droidConfigWatchTargets({
        env: { USERPROFILE: 'C:\\Users\\alice' },
        platform: 'win32',
      }),
    ).toEqual([{ dir: 'C:\\Users\\alice\\.factory', names: ['settings.json'] }])
  })

  it('aligns agent-details configLocations with USERPROFILE on Windows and chosen overrides', () => {
    const winLocations = configLocations(
      'droid',
      (name) => (name === 'USERPROFILE' ? 'D:\\CustomUser' : undefined),
      'C:\\Users\\default',
      'win32',
    )
    expect(winLocations).toEqual([
      { id: 'folder', candidates: ['D:\\CustomUser\\.factory'], env: 'USERPROFILE' },
      { id: 'settings', candidates: ['D:\\CustomUser\\.factory\\settings.json'], env: null },
      { id: 'instructions', candidates: ['D:\\CustomUser\\.factory\\AGENTS.md'], env: null },
    ])

    const chosenLocations = configLocations(
      'droid',
      () => undefined,
      '/Users/alice',
      'darwin',
      '/Users/alice/.factory-alt',
    )
    expect(chosenLocations[0]).toEqual({
      id: 'folder',
      candidates: ['/Users/alice/.factory-alt'],
      env: null,
      chosen: true,
    })
    expect(chosenLocations[1]?.candidates).toEqual(['/Users/alice/.factory-alt/settings.json'])
  })
})

describe('parseDroidSettingsContent and readDroidSettings', () => {
  it('parses customModels, sessionDefaultSettings, modelFavorites, and skips Kettu synthetic models', async () => {
    const root = await makeTempDir()
    const factoryDir = path.join(root, '.factory')
    await mkdir(factoryDir, { recursive: true })
    await writeFile(
      path.join(factoryDir, 'settings.json'),
      JSON.stringify(
        {
          customModels: [
            {
              model: 'grok-4.20',
              id: 'custom:grok-fast-1',
              index: 0,
              baseUrl: 'https://relay.example.com/v1',
              apiKey: '${RELAY_TEST_KEY}',
              displayName: 'Grok 4.20 Fast',
              maxOutputTokens: 64000,
              maxContextLimit: 200000,
              provider: 'openai',
              extraArgs: { reasoning: { effort: 'xhigh' } },
            },
            {
              model: 'claude-sonnet-4-6',
              id: 'custom:claude-sonnet-2',
              index: 1,
              baseUrl: 'https://anthropic-proxy.example.com',
              apiKey: 'sk-test-placeholder-0000',
              displayName: 'Claude Sonnet Proxy',
              provider: 'anthropic',
            },
            {
              model: 'temp-model',
              id: 'custom:kettu-deadbeef',
              baseUrl: 'https://temp.example.com/v1',
              provider: 'generic-chat-completion-api',
            },
          ],
          sessionDefaultSettings: {
            model: 'custom:claude-sonnet-2',
            reasoningEffort: 'max',
            autonomyMode: 'auto-high',
          },
          modelFavorites: ['custom:grok-fast-1', 'custom:kettu-deadbeef', 'claude-opus-4-6'],
        },
        null,
        2,
      ),
      'utf8',
    )

    const read = await readDroidSettings({
      home: root,
      env: { RELAY_TEST_KEY: 'sk-env-placeholder-1111' },
      platform: HOST_PLATFORM,
    })

    expect(read.exists).toBe(true)
    expect(read.path).toBe(path.join(root, '.factory', 'settings.json'))
    expect(read.settings.defaultModel).toBe('custom:claude-sonnet-2')
    expect(read.settings.defaultReasoningEffort).toBe('max')
    expect(read.settings.defaultAutonomyMode).toBe('auto-high')
    expect(read.settings.customModels.map((m) => m.id)).toEqual([
      'custom:grok-fast-1',
      'custom:claude-sonnet-2',
    ])
    expect(JSON.stringify(read.settings)).not.toContain('sk-test-placeholder-0000')
    expect(JSON.stringify(read.settings)).not.toContain('sk-env-placeholder-1111')

    const built = buildDroidCustomModelsOptions(read.settings)
    expect(built).not.toBeNull()
    expect(built!.favoriteModels).toEqual(['custom:grok-fast-1'])

    const modeOpt = built!.config.find((o) => o.category === 'mode')
    expect(modeOpt).toMatchObject({
      id: 'autonomy_level',
      value: 'auto-high',
    })

    const modelOpt = built!.config.find((o) => o.category === 'model')
    expect(modelOpt).toMatchObject({
      id: 'model',
      value: 'custom:claude-sonnet-2',
    })
    expect(modelOpt?.choices).toEqual([
      {
        value: 'custom:grok-fast-1',
        name: 'Grok 4.20 Fast',
        modelId: 'grok-4.20',
        description: 'grok-4.20 \u00b7 relay.example.com',
      },
      {
        value: 'custom:claude-sonnet-2',
        name: 'Claude Sonnet Proxy',
        modelId: 'claude-sonnet-4-6',
        description: 'claude-sonnet-4-6 \u00b7 anthropic-proxy.example.com',
      },
    ])

    const effortOpt = built!.config.find((o) => o.category === 'thought_level')
    expect(effortOpt).toMatchObject({
      id: 'reasoning_effort',
      value: 'max',
    })
    expect(built!.modelLevels['custom:grok-fast-1']?.value).toBe('xhigh')
    expect(built!.modelLevels['custom:claude-sonnet-2']?.value).toBe('max')
  })

  it('degrades cleanly on missing or malformed settings.json', async () => {
    const root = await makeTempDir()
    const missing = await readDroidSettings({ home: root, env: {}, platform: HOST_PLATFORM })
    expect(missing.exists).toBe(false)
    expect(missing.settings.customModels).toEqual([])
    expect(buildDroidCustomModelsOptions(missing.settings)).toBeNull()

    expect(parseDroidSettingsContent('{ broken json').customModels).toEqual([])
    expect(isOfficialFactoryEndpoint('https://api.factory.ai/v1')).toBe(true)
    expect(isOfficialFactoryEndpoint('https://relay.example.com/v1')).toBe(false)
  })
})

describe('extractDroidFactoryModelLevels and reconcileDroidNoPlanSessionConfig', () => {
  it('extracts per-model reasoning_effort choices from _meta.factory metadata', () => {
    const rawConfigOptions = [
      {
        configId: 'model',
        category: 'model',
        type: 'select',
        currentValue: 'custom:m1',
        options: [
          {
            groupId: 'custom',
            name: 'Custom',
            options: [
              {
                value: 'custom:m1',
                name: 'Model One',
                _meta: {
                  factory: {
                    supportedReasoningEfforts: ['low', 'medium', 'high'],
                    defaultReasoningEffort: 'high',
                  },
                },
              },
              {
                value: 'custom:no-effort',
                name: 'No Effort',
                _meta: {
                  factory: {
                    supportedReasoningEfforts: [],
                  },
                },
              },
            ],
          },
        ],
      },
    ]

    const levels = extractDroidFactoryModelLevels(rawConfigOptions)
    expect(levels).toEqual({
      'custom:m1': {
        id: 'reasoning_effort',
        name: 'Reasoning Effort',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      'custom:no-effort': null,
    })
  })

  it('filters plan-only models, runs remote setModel on every session opening, and preserves remote selection on switch failure', async () => {
    const root = await makeTempDir()
    const factoryDir = path.join(root, '.factory')
    await mkdir(factoryDir, { recursive: true })
    const settingsText = JSON.stringify({
      customModels: [
        {
          id: 'custom:alpha-1',
          model: 'alpha-v1',
          displayName: 'Alpha One',
          baseUrl: 'https://alpha.example.com/v1',
          provider: 'generic-chat-completion-api',
        },
        {
          id: 'custom:beta-2',
          model: 'beta-v2',
          displayName: 'Beta Two',
          baseUrl: 'https://beta.example.com/v1',
          provider: 'openai',
        },
      ],
      sessionDefaultSettings: {
        model: 'custom:beta-2',
        reasoningEffort: 'high',
      },
    })
    await writeFile(path.join(factoryDir, 'settings.json'), settingsText, 'utf8')

    const liveConfig: ConfigOption[] = [
      {
        id: 'autonomy_level',
        name: 'Autonomy Level',
        category: 'mode',
        type: 'select',
        value: 'normal',
        choices: [{ value: 'normal', name: 'Normal' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          { value: 'gpt-5.2', name: 'GPT-5.2' },
          { value: 'custom:alpha-1', name: 'custom:alpha-1' },
        ],
      },
    ]

    const parsed = parseDroidSettingsContent(settingsText)
    const direct = reconcileDroidNoPlanSessionConfig(liveConfig, parsed)
    expect(direct.switchToModel).toBe('custom:beta-2')

    const sessionConfig = new DroidSessionConfig(() => ({
      hasDroidPlan: () => false,
      droidConfigOptions: () => ({ home: root, env: {}, platform: HOST_PLATFORM }),
      log: () => {},
    }))

    const setModel = vi.fn(async (_optionId: string, model: string): Promise<ConfigOption[]> => {
      return sessionConfig.filter([
        liveConfig[0]!,
        {
          ...liveConfig[1]!,
          value: model,
        },
      ])
    })

    // First session opens and switches remote model to custom:beta-2.
    const opened1 = await sessionConfig.onSessionOpened('s-1', liveConfig, {}, setModel)
    expect(setModel).toHaveBeenCalledTimes(1)
    expect(opened1.find((o) => o.category === 'model')?.value).toBe('custom:beta-2')

    // Second session passes through mapper `filter()` BEFORE `onSessionOpened`: `filter()` preserves
    // the remote plan-only value so `onSessionOpened` still issues `setModel` on session 2.
    const mappedBeforeOpen = sessionConfig.filter(liveConfig)
    expect(mappedBeforeOpen.find((o) => o.category === 'model')?.value).toBe('claude-opus-4-6')
    const opened2 = await sessionConfig.onSessionOpened('s-2', mappedBeforeOpen, {}, setModel)
    expect(setModel).toHaveBeenCalledTimes(2)
    expect(opened2.find((o) => o.category === 'model')?.value).toBe('custom:beta-2')

    // Rejected or unaccepted remote switch keeps the actual remote model value so UI retry works.
    const rejectedSetModel = vi.fn(async (): Promise<ConfigOption[]> => {
      throw new Error('switch rejected')
    })
    const failedOpen = await sessionConfig.onSessionOpened(
      's-3',
      mappedBeforeOpen,
      {},
      rejectedSetModel,
    )
    expect(failedOpen.find((o) => o.category === 'model')?.value).toBe('claude-opus-4-6')

    const ignoredSetModel = vi.fn(async (): Promise<ConfigOption[]> => mappedBeforeOpen)
    const ignoredOpen = await sessionConfig.onSessionOpened(
      's-4',
      mappedBeforeOpen,
      {},
      ignoredSetModel,
    )
    expect(ignoredOpen.find((o) => o.category === 'model')?.value).toBe('claude-opus-4-6')

    // When plan state is unknown (`null`) or active (`true`), live models remain untouched.
    for (const flag of [null, true] as const) {
      const inactive = new DroidSessionConfig(() => ({
        hasDroidPlan: () => flag,
        droidConfigOptions: () => ({ home: root, env: {}, platform: HOST_PLATFORM }),
        log: () => {},
      }))
      expect(await inactive.onSessionOpened('s-plan', liveConfig, {}, setModel)).toEqual(liveConfig)
    }
  })
})

describe('syncDroidLocalConfig, plan state transitions, and cache invalidation', () => {
  function makeSlot(): Slot {
    const harness = {
      def: DROID,
      detection: null,
      installing: null,
      checkedAt: null,
      attemptedAt: null,
      latest: null,
      cliLatest: null,
      skipped: null,
      cliSkipped: null,
      ran: null,
      stay: null,
      failed: null,
      moved: null,
      binaryVersion: null,
      binaryVersionFailure: null,
      binaryVersionAsked: null,
      installedCli: null,
    }
    return new Slot('droid', harness as never, null)
  }

  it('distinguishes unknown vs confirmed no-plan, imports over untracked caches, invalidates on plan appearance, and clears on removal', async () => {
    const root = await makeTempDir()
    const factoryDir = path.join(root, '.factory')
    await mkdir(factoryDir, { recursive: true })
    const settingsFile = path.join(factoryDir, 'settings.json')
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          {
            id: 'custom:m1',
            model: 'grok-4.20',
            displayName: 'Grok 4.20',
            baseUrl: 'https://relay.example.com/v1',
            provider: 'openai',
          },
          {
            id: 'custom:m2',
            model: 'claude-sonnet-4-6',
            displayName: 'Claude Sonnet 4.6',
            baseUrl: 'https://anthropic-proxy.example.com',
            provider: 'anthropic',
          },
        ],
        sessionDefaultSettings: {
          model: 'custom:m2',
          reasoningEffort: 'high',
          autonomyMode: 'auto-medium',
        },
        modelFavorites: ['custom:m1'],
      }),
      'utf8',
    )

    const slot = makeSlot()
    let cachedConfig: ConfigOption[] | undefined = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'factory:default',
        choices: [{ value: 'factory:default', name: 'Factory Default' }],
      },
    ]
    let cachedFingerprint: string | null = null
    let observedAt = Date.now() + 60_000
    let seededPins: readonly string[] = []
    let observedLevels: Record<string, ConfigOption | null> | undefined
    let runtimeFp = 'runtime:0.251.0|adapter:0.251.0'

    const sessionHooks: Partial<AgentSessionHooks> = {
      optionsKnown: () => Boolean(cachedConfig && cachedConfig.length > 0),
      optionsMeta: () =>
        cachedConfig
          ? {
              observedAt,
              configFingerprint: cachedFingerprint,
              program: null,
              hasModelOption: cachedConfig.some((o) => o.category === 'model'),
              config: cachedConfig,
            }
          : null,
      optionsSeen: (_id, cfg, _dir, levels) => {
        cachedConfig = cfg
        observedLevels = levels
      },
      optionsFingerprintSeen: (_id, fp) => {
        cachedFingerprint = fp
      },
      seedPinnedModels: (_id, models) => {
        seededPins = models
      },
      clearCachedOptions: () => {
        cachedConfig = undefined
        cachedFingerprint = null
      },
      liveSessions: () => 0,
    }

    const host: DroidConfigSyncHost = {
      deps: {
        platform: HOST_PLATFORM,
        reportsDir: root,
      },
      timings: { optionsStaleMs: 60_000 },
      hooks: () => sessionHooks as AgentSessionHooks,
      openCodeEnv: () => ({ [HOST_HOME_VAR]: root }),
      openCodeHome: () => root,
      chosenFolder: () => null,
      isOfficialDisabled: () => false,
      stopProcess: async () => {},
      setAccount: (s, acct: AgentAccount) => {
        s.account = acct
        s.signIn = 'signed-in'
      },
      signedIn: (id) => {
        if (id === slot.id) slot.signIn = 'signed-in'
      },
      signedOut: (s) => {
        s.signIn = 'required'
        s.account = null
      },
      emit: () => {},
      computeRuntimeFingerprint: async () => ({ fingerprint: runtimeFp, binaryMtimeMs: 0 }),
    }

    // 1. Fresh unprobed slot (`signIn === 'unknown'`) stays `'unknown'` and never overwrites cached options.
    expect(droidPlanState(host, slot)).toBe('unknown')
    await syncDroidLocalConfig(host, slot)
    expect(cachedConfig?.[0]?.value).toBe('factory:default')

    // 2. Once no-plan is confirmed (`signIn = 'required'`), even an untracked cache with null fingerprint
    //    and newer `observedAt` imports customModels instead of baselining the old catalog.
    slot.signIn = 'required'
    expect(droidPlanState(host, slot)).toBe('no-plan')
    const sync = await syncDroidLocalConfig(host, slot)
    expect(sync.hasCustomModels).toBe(true)
    expect(slot.signIn).toBe('signed-in')
    expect(slot.account).toEqual({ kind: 'api_key', label: 'Custom models', email: null })
    expect(cachedConfig?.find((o) => o.category === 'model')?.value).toBe('custom:m2')
    expect(cachedConfig?.find((o) => o.category === 'mode')?.value).toBe('auto-medium')
    expect(observedLevels && Object.keys(observedLevels)).toEqual(['custom:m1', 'custom:m2'])
    expect(seededPins).toEqual(['custom:m1'])
    expect((await inspectDroidConfig(host, slot)).stale).toBe(false)

    // 3. When Factory plan access appears, custom-only options are invalidated immediately.
    slot.limits.set('five_hour', {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 10,
      resetsAt: null,
      observedAt: 2_000,
      state: 'ok',
    })
    expect(hasDroidPlan(slot)).toBe(true)
    expect(await importDroidCustomModels(host, slot, () => {})).toBeNull()
    await syncDroidLocalConfig(host, slot)
    expect(slot.account).toBeNull()
    expect(cachedConfig).toBeUndefined()

    // 4. Plan-backed catalog honors runtime binary changes and `optionsStaleMs` cache expiry.
    const settingsFp = (await inspectDroidConfig(host, slot)).fingerprint
    cachedConfig = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [{ value: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
      },
    ]
    observedAt = Date.now()
    cachedFingerprint = formatDroidLiveFingerprint(settingsFp, runtimeFp)
    slot.droidConfigFingerprint = cachedFingerprint
    expect((await inspectDroidConfig(host, slot)).stale).toBe(false)

    runtimeFp = 'runtime:0.252.0|adapter:0.252.0'
    expect((await inspectDroidConfig(host, slot)).stale).toBe(true)

    cachedFingerprint = formatDroidLiveFingerprint(settingsFp, runtimeFp)
    slot.droidConfigFingerprint = cachedFingerprint
    observedAt = Date.now() - 120_000
    expect((await inspectDroidConfig(host, slot)).stale).toBe(true)

    // 5. Removing all customModels while in no-plan custom mode clears cached custom options.
    slot.limits.clear()
    slot.signIn = 'required'
    slot.droidNoPlanConfirmed = true
    await syncDroidLocalConfig(host, slot)
    expect(cachedConfig?.find((o) => o.category === 'model')?.value).toBe('custom:m2')

    await writeFile(settingsFile, JSON.stringify({ customModels: [] }), 'utf8')
    await syncDroidLocalConfig(host, slot)
    expect(cachedConfig).toBeUndefined()
    expect(slot.droidConfigFingerprint).toBeNull()
    expect(slot.signIn).toBe('required')
  })
})

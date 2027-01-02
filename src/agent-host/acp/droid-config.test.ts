import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount } from '@shared/agent-host'
import { redactLogText } from '@shared/log/process-log'
import type { Platform } from '@shared/platform'
import type { ConfigOption } from '@shared/thread'
import { configLocations } from '../agent-details'
import type { AgentSessionHooks } from '../agent-manager/deps'
import {
  droidAccountForStatus,
  droidConnectionHooks,
  droidPlanFlag,
  droidPlanState,
  formatDroidCustomFingerprint,
  formatDroidLiveFingerprint,
  hasCachedOfficialDroidModels,
  hasDroidPlan,
  importDroidCustomModels,
  inspectDroidConfig,
  noteDroidRuntimeAuthState,
  noteDroidUsageApplied,
  recordObservedDroidOptions,
  resetDroidCredentials,
  syncDroidLocalConfig,
  type DroidConfigSyncHost,
} from '../agent-manager/droid-config-sync'
import { Slot } from '../agent-manager/slot'
import { DROID } from '../agents/droid'
import { setLocale } from '../i18n'
import {
  buildDroidCustomModelsOptions,
  droidConfigWatchTargets,
  DroidSessionConfig,
  droidSettingsState,
  extractDroidFactoryModelLevels,
  isOfficialFactoryEndpoint,
  mergeDroidCustomModelsIntoConfig,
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

  it('degrades cleanly on missing or malformed settings.json and restricts log redaction to auth secrets', async () => {
    const root = await makeTempDir()
    const missing = await readDroidSettings({ home: root, env: {}, platform: HOST_PLATFORM })
    expect(missing.exists).toBe(false)
    expect(missing.settings.customModels).toEqual([])
    expect(buildDroidCustomModelsOptions(missing.settings)).toBeNull()

    expect(parseDroidSettingsContent('{ broken json').customModels).toEqual([])
    expect(isOfficialFactoryEndpoint('https://api.factory.ai/v1')).toBe(true)
    expect(isOfficialFactoryEndpoint('https://relay.example.com/v1')).toBe(false)

    const parsed = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [
          {
            id: 'custom:',
            baseUrl: 'https://ignored.example.com/v1',
          },
          {
            id: 'custom:chat-plain',
            model: 'plain-chat-v1',
            index: 0,
            baseUrl:
              'https://urluser:urlpass%ZZ-secret-7788@proxy.example.com/v1?api_key=qkey%ZZ-1234&mode=fast',
            provider: 'generic-chat-completion-api',
            extraHeaders: {
              Authorization: 'Bearer ${HDR_AUTH_ENV}',
              'X-Workspace-Key': '${UNEXPANDED_WS_SECRET}',
              'X-Client-Home': '${NON_SECRET_ENV}',
              'X-Client-Mode': 'local',
              'Content-Type': 'application/json',
            },
          },
          {
            id: 'custom:oai-default',
            model: 'gpt-custom',
            provider: 'openai',
          },
        ],
      }),
      {
        env: {
          HDR_AUTH_ENV: 'hdr-token-secret-9911',
          UNEXPANDED_WS_SECRET: 'ws-secret-should-not-expand',
          NON_SECRET_ENV: 'production-mode-flag',
        },
        platform: HOST_PLATFORM,
      },
    )

    expect(parsed.customModels.map((m) => m.id)).toEqual([
      'custom:chat-plain',
      'custom:oai-default',
    ])
    // Embedded malformed-% URL credentials and sensitive query params are stripped and redacted without throwing.
    expect(parsed.customModels[0]?.baseUrl).toBe('https://proxy.example.com/v1?mode=fast')
    expect(parsed.customModels[0]?.hostLabel).toBe('proxy.example.com')
    expect(redactLogText('leaked urlpass%ZZ-secret-7788')).not.toContain('urlpass%ZZ-secret-7788')
    expect(redactLogText('leaked qkey%ZZ-1234')).not.toContain('qkey%ZZ-1234')
    // Auth header bare token is redacted, while non-auth env vars and plain values are untouched.
    expect(redactLogText('token=hdr-token-secret-9911')).not.toContain('hdr-token-secret-9911')
    expect(redactLogText('env=production-mode-flag mode=local type=application/json')).toBe(
      'env=production-mode-flag mode=local type=application/json',
    )

    // Generic chat-completion models without reasoning config get null modelLevels; OpenAI gets base levels without xhigh/max.
    const built = buildDroidCustomModelsOptions(parsed)!
    expect(built.modelLevels['custom:chat-plain']).toBeNull()
    expect(built.modelLevels['custom:oai-default']?.choices?.map((c) => c.value)).toEqual([
      'none',
      'low',
      'medium',
      'high',
    ])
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

    // When plan state starts unknown (`null`) during session open and later flips to `false`,
    // `filter()` immediately restricts subsequent updates to `customModels` synchronously.
    let dynamicPlanFlag: boolean | null = null
    const dynamicSession = new DroidSessionConfig(() => ({
      hasDroidPlan: () => dynamicPlanFlag,
      droidConfigOptions: () => ({ home: root, env: {}, platform: HOST_PLATFORM }),
      log: () => {},
    }))
    expect(await dynamicSession.onSessionOpened('s-unknown', liveConfig, {}, setModel)).toEqual(
      liveConfig,
    )
    dynamicPlanFlag = false
    expect(
      dynamicSession
        .filter(liveConfig, 's-unknown')
        .find((o) => o.category === 'model')
        ?.choices?.map((c) => c.value),
    ).toEqual(['custom:alpha-1', 'custom:beta-2'])

    const planSession = new DroidSessionConfig(() => ({
      hasDroidPlan: () => true,
      droidConfigOptions: () => ({ home: root, env: {}, platform: HOST_PLATFORM }),
      log: () => {},
    }))
    const planOpened = await planSession.onSessionOpened('s-plan', liveConfig, {}, setModel)
    const planModelOpt = planOpened.find((o) => o.category === 'model')
    expect(planModelOpt?.value).toBe('claude-opus-4-6')
    expect(planModelOpt?.choices?.map((c) => c.value)).toEqual([
      'claude-opus-4-6',
      'gpt-5.2',
      'custom:alpha-1',
      'custom:beta-2',
    ])
    // Live plan-backed session using a removed custom:* model keeps its live value in `filter()`.
    const removedLive: ConfigOption[] = [
      liveConfig[0]!,
      { ...liveConfig[1]!, value: 'custom:removed-99' },
    ]
    expect(
      planSession.filter(removedLive, 's-plan').find((o) => o.category === 'model')?.value,
    ).toBe('custom:removed-99')

    // Live ACP sessions never fabricate a synthetic `reasoning_effort` option when Droid omitted
    // `thought_level`, and switching away from an official model (`reasoning_effort: 'max'`) to an
    // `openai` custom model (`custom:beta-2`) whose `setModel` omits `thought_level` drops stale effort.
    expect(opened1.some((o) => o.category === 'thought_level')).toBe(false)
    const liveWithStaleEffort: ConfigOption[] = [
      ...liveConfig,
      {
        id: 'reasoning_effort',
        name: 'Reasoning Effort',
        category: 'thought_level',
        type: 'select',
        value: 'max',
        choices: [{ value: 'max', name: 'Max' }],
      },
    ]
    const switchedBeta = await sessionConfig.onSessionOpened(
      's-beta-no-effort',
      liveWithStaleEffort,
      {},
      async (_id, model) => [liveConfig[0]!, { ...liveConfig[1]!, value: model }],
    )
    expect(switchedBeta.find((o) => o.category === 'model')?.value).toBe('custom:beta-2')
    expect(switchedBeta.some((o) => o.category === 'thought_level')).toBe(false)

    // Connected live sessions reconcile automatically when `no-plan` status is confirmed after open
    // or when `.factory/settings.json` replaces custom models without Droid sending `config_option_update`.
    let livePlanFlag: boolean | null = null
    let liveSettings = parsed
    let reconcileHook: (() => Promise<void>) | null = null
    let currentThreadConfig: ConfigOption[] = [...liveConfig]
    const fakeTarget = {
      context: () => ({ thread: { session: { config: currentThreadConfig } } }),
      apply: (out: { patches: { op: string; changes?: { config?: ConfigOption[] } }[] }) => {
        for (const p of out.patches) {
          if (p.changes?.config) currentThreadConfig = p.changes.config
        }
      },
    }
    const reactiveSession = new DroidSessionConfig(() => ({
      hasDroidPlan: () => livePlanFlag,
      droidConfigOptions: () => ({ home: root, env: {}, platform: HOST_PLATFORM }),
      droidSettings: () => liveSettings,
      noteDroidSettings: (s) => {
        liveSettings = s
      },
      registerDroidReconciler: (fn) => {
        reconcileHook = fn
        return () => {
          reconcileHook = null
        }
      },
      log: () => {},
    }))
    const reactiveSetModel = vi.fn(async (_id: string, model: string): Promise<ConfigOption[]> => [
      liveConfig[0]!,
      { ...liveConfig[1]!, value: model },
    ])
    await reactiveSession.onSessionOpened(
      's-reactive',
      liveConfig,
      {},
      reactiveSetModel,
      () => fakeTarget as never,
    )
    expect(reactiveSetModel).not.toHaveBeenCalled()

    // Confirming no-plan later filters choices AND calls `setModel` to switch off `claude-opus-4-6`.
    livePlanFlag = false
    await reconcileHook!()
    expect(reactiveSetModel).toHaveBeenCalledWith('model', 'custom:beta-2', expect.any(Array))
    expect(currentThreadConfig.find((o) => o.category === 'model')?.value).toBe('custom:beta-2')

    // Replacing `custom:beta-2` with `custom:gamma-3` in settings updates the open session directly.
    liveSettings = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [
          {
            id: 'custom:gamma-3',
            model: 'gamma-v3',
            displayName: 'Gamma Three',
            baseUrl: 'https://gamma.example.com/v1',
            provider: 'openai',
          },
        ],
      }),
    )
    await reconcileHook!()
    expect(currentThreadConfig.find((o) => o.category === 'model')?.value).toBe('custom:gamma-3')
    expect(
      currentThreadConfig.find((o) => o.category === 'model')?.choices?.map((c) => c.value),
    ).toEqual(['custom:gamma-3'])

    // Partial config_option_update without `model` or `thought_level` does NOT synthesize defaults.
    const partialAutonomyOnly: ConfigOption[] = [liveConfig[0]!]
    expect(sessionConfig.filter(partialAutonomyOnly, 's-1')).toEqual(partialAutonomyOnly)

    // `providerLaunch` sessions are completely isolated from host customModels filtering & modelLevels.
    sessionConfig.noteSessionOptions('s-provider', {
      providerLaunch: {
        providerId: 'p1',
        providerName: 'Managed',
        protocol: 'openai',
        baseUrl: 'https://managed.example.com/v1',
        model: 'managed-model',
      } as never,
    })
    expect(sessionConfig.filter(liveConfig, 's-provider')).toEqual(liveConfig)
    expect(sessionConfig.modelLevels([], 's-provider')).toEqual({})
    sessionConfig.forgetSession('s-provider')
    expect(
      sessionConfig.filter(liveConfig, 's-provider').find((o) => o.category === 'model')?.choices,
    ).toHaveLength(2)
    sessionConfig.clear()
    expect(sessionConfig.filter(liveConfig, 's-1')).toEqual(liveConfig)
  })
})

describe('syncDroidLocalConfig, plan state transitions, and cache invalidation', () => {
  function makeSlot(available = true): Slot {
    const harness = {
      def: DROID,
      detection: available
        ? {
            state: 'available',
            spec: { display: { command: 'droid', args: [] } },
          }
        : {
            state: 'not-installed',
            spec: null,
          },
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
    expect(slot.account).toEqual({
      kind: 'api_key',
      label: 'Custom models',
      localConfig: true,
      email: null,
    })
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

  it('skips uninstalled Droid slots, imports cold no-plan slots without spawning Droid, and preserves OAuth official models', async () => {
    const root = await makeTempDir()
    const factoryDir = path.join(root, '.factory')
    await mkdir(factoryDir, { recursive: true })
    const settingsFile = path.join(factoryDir, 'settings.json')
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          {
            id: 'custom:cold-1',
            model: 'deepseek-r1',
            displayName: 'DeepSeek R1',
            baseUrl: 'https://cold.example.com/v1',
            provider: 'openai',
          },
        ],
      }),
      'utf8',
    )

    let cachedConfig: ConfigOption[] | undefined
    let cachedFingerprint: string | null = null
    let stoppedIdle = 0
    let scheduledRefreshes = 0
    let currentFactoryApiKey = ''

    const sessionHooks: Partial<AgentSessionHooks> = {
      optionsKnown: () => Boolean(cachedConfig && cachedConfig.length > 0),
      optionsMeta: () =>
        cachedConfig
          ? {
              observedAt: Date.now(),
              configFingerprint: cachedFingerprint,
              program: null,
              hasModelOption: true,
              config: cachedConfig,
            }
          : null,
      optionsSeen: (_id, cfg) => {
        cachedConfig = cfg
      },
      optionsFingerprintSeen: (_id, fp) => {
        cachedFingerprint = fp
      },
      clearCachedOptions: () => {
        cachedConfig = undefined
        cachedFingerprint = null
      },
      liveSessions: () => 0,
    }

    const host: DroidConfigSyncHost = {
      deps: { platform: HOST_PLATFORM, reportsDir: root },
      hooks: () => sessionHooks as AgentSessionHooks,
      openCodeEnv: () => ({
        [HOST_HOME_VAR]: root,
        ...(currentFactoryApiKey ? { FACTORY_API_KEY: currentFactoryApiKey } : {}),
      }),
      openCodeHome: () => root,
      chosenFolder: () => null,
      isOfficialDisabled: () => false,
      stopProcess: async () => {
        stoppedIdle++
      },
      setAccount: (s, acct) => {
        s.account = acct
        s.signIn = 'signed-in'
      },
      signedIn: () => {},
      signedOut: (s) => {
        s.signIn = 'required'
        s.account = null
      },
      emit: () => {},
      scheduleOptionsRefresh: () => {
        scheduledRefreshes++
      },
    }

    // 1. Uninstalled Droid with leftover ~/.factory/settings.json is never marked signed-in or stale.
    const uninstalled = makeSlot(false)
    expect((await inspectDroidConfig(host, uninstalled)).stale).toBe(false)
    await syncDroidLocalConfig(host, uninstalled)
    expect(uninstalled.signIn).toBe('unknown')
    expect(uninstalled.account).toBeNull()
    expect(cachedConfig).toBeUndefined()

    // 2. Installed cold slot without FACTORY_API_KEY imports customModels directly while keeping
    //    live ACP `droidPlanFlag` neutral (`null`) until `auth/status` confirms auth state.
    const cold = makeSlot(true)
    expect(droidPlanState(host, cold)).toBe('no-plan')
    expect(droidPlanFlag(host, cold)).toBeNull()
    await syncDroidLocalConfig(host, cold)
    expect(cachedConfig?.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual(
      ['custom:cold-1'],
    )
    expect(droidPlanFlag(host, cold)).toBeNull()

    // 3. When OAuth / device-pairing runtime authenticates, custom-only catalog clears, official
    //    models stay intact, and subsequent customModels edits/removals merge cleanly & recycle idle runtime.
    cold.launched = { pid: 123 } as never
    cold.runtime = { connection: { isClosed: false } } as never
    noteDroidRuntimeAuthState(host, cold, 'authenticated')
    cold.account = { kind: 'account', label: 'Factory', email: 'dev@example.com' }
    expect(hasDroidPlan(cold)).toBe(true)
    expect(droidPlanFlag(host, cold)).toBe(true)
    expect(cachedConfig).toBeUndefined()

    const initCheck = await inspectDroidConfig(host, cold)
    cachedConfig = mergeDroidCustomModelsIntoConfig(
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'claude-opus-4-6',
          choices: [{ value: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
        },
      ],
      (await readDroidSettings({ home: root, env: {}, platform: HOST_PLATFORM })).settings,
    )
    cachedFingerprint = formatDroidLiveFingerprint(initCheck.fingerprint, null)
    cold.droidConfigFingerprint = cachedFingerprint
    expect(cachedConfig[0]?.choices?.map((c) => c.value)).toEqual([
      'claude-opus-4-6',
      'custom:cold-1',
    ])

    // Removing all customModels strips `custom:cold-1` while keeping official `claude-opus-4-6` and stops idle runtime.
    await writeFile(settingsFile, JSON.stringify({ customModels: [] }), 'utf8')
    await syncDroidLocalConfig(host, cold, { stopIdleOnChange: true })
    expect(stoppedIdle).toBe(1)
    expect(cachedConfig[0]?.choices?.map((c) => c.value)).toEqual(['claude-opus-4-6'])

    // 4. Keyless `authoritativeEmpty` usage polls do NOT reset runtime-confirmed `droidNoPlanConfirmed`,
    //    and `not_required` auth status does NOT flip `hasDroidPlan` to true.
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          {
            id: 'custom:noplan-1',
            model: 'grok-4.20',
            baseUrl: 'https://relay.example.com/v1',
            provider: 'openai',
          },
        ],
      }),
      'utf8',
    )
    const keylessSlot = makeSlot(true)
    await syncDroidLocalConfig(host, keylessSlot)
    expect(noteDroidRuntimeAuthState(host, keylessSlot, 'not_required')).toBe(false)
    expect(hasDroidPlan(keylessSlot)).toBe(false)

    expect(noteDroidRuntimeAuthState(host, keylessSlot, 'unauthenticated')).toBe(true)
    await syncDroidLocalConfig(host, keylessSlot)
    expect(keylessSlot.droidNoPlanConfirmed).toBe(true)
    expect(droidPlanFlag(host, keylessSlot)).toBe(false)

    await noteDroidUsageApplied(host, keylessSlot, { authoritativeEmpty: true }, false)
    expect(keylessSlot.droidNoPlanConfirmed).toBe(true)
    expect(droidPlanFlag(host, keylessSlot)).toBe(false)

    // 5. Adding or swapping FACTORY_API_KEY clears stale `droidNoPlanConfirmed` (`planState` -> `'unknown'`),
    //    and usage-based plan promotion clears custom-only options AND schedules an official refresh.
    currentFactoryApiKey = 'fk-free-tier'
    expect(droidPlanState(host, keylessSlot)).toBe('unknown')
    expect(keylessSlot.droidNoPlanConfirmed).toBe(false)

    await noteDroidUsageApplied(
      host,
      keylessSlot,
      { authoritativeEmpty: true, billingQueried: true },
      false,
    )
    expect(keylessSlot.droidNoPlanConfirmed).toBe(true)
    keylessSlot.limitsReadAt = 1_000

    // Swapping to a subscribed key resets `droidNoPlanConfirmed` even when `limitsReadAt > 0`.
    currentFactoryApiKey = 'fk-subscribed-tier'
    expect(droidPlanState(host, keylessSlot)).toBe('unknown')
    expect(droidPlanFlag(host, keylessSlot)).toBeNull()

    keylessSlot.limits.set('five_hour', {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 15,
      resetsAt: null,
      observedAt: 2_000,
      state: 'ok',
    })
    await noteDroidUsageApplied(host, keylessSlot, {}, true)
    expect(keylessSlot.droidNoPlanConfirmed).toBe(false)
    expect(cachedConfig).toBeUndefined()
    expect(scheduledRefreshes).toBe(1)

    // 6. Malformed JSONC mid-save flags `read.error === true` and retains cached customModels, and
    //    removing a non-`custom:` model ID works even when `inspectDroidConfig` runs before sync.
    currentFactoryApiKey = ''
    const parseSlot = makeSlot(true)
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          {
            id: 'local-non-prefixed',
            model: 'qwen-local',
            baseUrl: 'http://127.0.0.1:8080/v1',
            provider: 'generic-chat-completion-api',
          },
        ],
      }),
      'utf8',
    )
    await syncDroidLocalConfig(host, parseSlot)
    expect(cachedConfig?.find((o) => o.category === 'model')?.choices?.[0]?.value).toBe(
      'local-non-prefixed',
    )

    await writeFile(settingsFile, '{ broken mid-save json', 'utf8')
    expect((await readDroidSettings({ home: root, env: {}, platform: HOST_PLATFORM })).error).toBe(
      true,
    )
    await syncDroidLocalConfig(host, parseSlot)
    expect(cachedConfig?.find((o) => o.category === 'model')?.choices?.[0]?.value).toBe(
      'local-non-prefixed',
    )
    expect(parseSlot.signIn).toBe('signed-in')

    // Promote to plan catalog containing official + `local-non-prefixed`, remove `local-non-prefixed`,
    // run `inspectDroidConfig` first, then `syncDroidLocalConfig`: `local-non-prefixed` is still removed.
    parseSlot.account = { kind: 'account', label: 'Factory', email: 'pro@example.com' }
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          {
            id: 'local-non-prefixed',
            model: 'qwen-local',
            baseUrl: 'http://127.0.0.1:8080/v1',
            provider: 'generic-chat-completion-api',
          },
        ],
      }),
      'utf8',
    )
    const liveInit = await inspectDroidConfig(host, parseSlot)
    cachedConfig = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          { value: 'local-non-prefixed', name: 'qwen-local' },
        ],
      },
    ]
    parseSlot.droidAppliedCustomIds = new Set(['local-non-prefixed'])
    cachedFingerprint = formatDroidLiveFingerprint(liveInit.fingerprint, null)
    parseSlot.droidConfigFingerprint = cachedFingerprint

    await writeFile(settingsFile, JSON.stringify({ customModels: [] }), 'utf8')
    await inspectDroidConfig(host, parseSlot)
    await syncDroidLocalConfig(host, parseSlot)
    expect(cachedConfig[0]?.choices?.map((c) => c.value)).toEqual(['claude-opus-4-6'])

    // 6b. Across a cold restart (`droidAppliedCustomIds` empty, `droidAppliedSettingsJson === null`),
    //     a persisted `droid:live:` fingerprint encoding `custom=...` recovers the deleted explicit
    //     custom ID (`local-a`) and prunes it immediately, while a legacy `droid:live:` fingerprint
    //     without `custom=` leaves the catalog stale and schedules a live refresh.
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          {
            id: 'local-a',
            model: 'qwen-local',
            baseUrl: 'https://relay.example.com/v1',
            provider: 'generic-chat-completion-api',
          },
        ],
      }),
      'utf8',
    )
    const preRestartFp = (
      await readDroidSettings({
        env: { [HOST_HOME_VAR]: root },
        home: root,
        platform: HOST_PLATFORM,
      })
    ).fingerprint
    // User edits settings.json while Kettu is closed, removing `local-a`.
    await writeFile(settingsFile, JSON.stringify({ customModels: [] }), 'utf8')

    // Case A: Persisted fingerprint includes `custom=local-a`.
    const restartSlotA = makeSlot(true)
    restartSlotA.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
    cachedConfig = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          { value: 'local-a', name: 'qwen-local' },
        ],
      },
    ]
    cachedFingerprint = formatDroidLiveFingerprint(preRestartFp, null, ['local-a'])
    await syncDroidLocalConfig(host, restartSlotA)
    expect(cachedConfig[0]?.choices?.map((c) => c.value)).toEqual(['claude-opus-4-6'])
    expect((await inspectDroidConfig(host, restartSlotA)).stale).toBe(false)

    // Case B: Legacy persisted fingerprint lacks `custom=...`; catalog stays stale and schedules refresh.
    const restartSlotB = makeSlot(true)
    restartSlotB.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
    cachedConfig = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          { value: 'local-a', name: 'qwen-local' },
        ],
      },
    ]
    cachedFingerprint = formatDroidLiveFingerprint(preRestartFp, null)
    const refreshesBefore = scheduledRefreshes
    await syncDroidLocalConfig(host, restartSlotB)
    expect(scheduledRefreshes).toBe(refreshesBefore + 1)
    expect((await inspectDroidConfig(host, restartSlotB)).stale).toBe(true)

    // Case C: Offline rename/delete of a non-`custom:` model (`local-a` -> `local-b`) in no-plan
    // mode (`droid:custom:` fingerprint, empty `droidAppliedCustomIds` on restart) is never
    // misclassified as cached official models.
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          {
            id: 'local-b',
            model: 'qwen-b',
            baseUrl: 'https://relay.example.com/v1',
            provider: 'generic-chat-completion-api',
          },
        ],
      }),
      'utf8',
    )
    const noPlanRestartSlot = makeSlot(true)
    cachedConfig = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'local-a',
        choices: [{ value: 'local-a', name: 'local-a' }],
      },
    ]
    cachedFingerprint = formatDroidCustomFingerprint(preRestartFp)
    expect(hasCachedOfficialDroidModels(host, noPlanRestartSlot)).toBe(false)
    expect(droidPlanState(host, noPlanRestartSlot)).toBe('no-plan')
    await syncDroidLocalConfig(host, noPlanRestartSlot)
    expect(cachedConfig.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'local-b',
    ])

    // Case D: Settings paths containing `|` and custom IDs with special characters round-trip
    // cleanly through `formatDroidLiveFingerprint` without throwing or perpetually reporting stale.
    const pipeFp = 'droid:/tmp/user|name/.factory/settings.json:100:42'
    const encodedPipeLiveFp = formatDroidLiveFingerprint(pipeFp, 'runtime:1.0.0', [
      'local-b',
      'id|with,delims%20',
      'lone-\ud800-surrogate',
    ])
    expect(encodedPipeLiveFp.startsWith('droid:live:b64:')).toBe(true)
    if (HOST_PLATFORM !== 'win32') {
      const pipeHome = path.join(root, 'user|name')
      await mkdir(path.join(pipeHome, '.factory'), { recursive: true })
      await writeFile(
        path.join(pipeHome, '.factory', 'settings.json'),
        JSON.stringify({
          customModels: [{ id: 'local-pipe', model: 'm', baseUrl: 'https://relay.example.com/v1' }],
        }),
        'utf8',
      )
      const pipeRawFp = (
        await readDroidSettings({
          env: { HOME: pipeHome },
          home: pipeHome,
          platform: HOST_PLATFORM,
        })
      ).fingerprint
      const pipeHost: DroidConfigSyncHost = {
        ...host,
        openCodeEnv: () => ({ HOME: pipeHome }),
        openCodeHome: () => pipeHome,
      }
      const pipeSlot = makeSlot(true)
      pipeSlot.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
      cachedFingerprint = formatDroidLiveFingerprint(pipeRawFp, null, ['local-pipe'])
      expect((await inspectDroidConfig(pipeHost, pipeSlot)).stale).toBe(false)
    }

    // Case E (Must-Fix 1): Malformed JSONC / oversized `.factory/settings.json` on a plan-backed
    // slot records the same stat fingerprint baseline so `inspectDroidConfig` reports `stale: false`
    // until the file's `mtimeMs`/`size` changes (preventing permanent stale/probe loops).
    await writeFile(settingsFile, '{ invalid jsonc', 'utf8')
    const brokenSlot = makeSlot(true)
    brokenSlot.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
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
    await recordObservedDroidOptions(host, brokenSlot)
    expect((await inspectDroidConfig(host, brokenSlot)).stale).toBe(false)

    // Case E2 (Must-Fix 1): Unreadable `.factory/settings.json` (`EACCES` on `readFile` after `stat`
    // succeeds, or `EACCES` on `stat` itself) aligns `droidSettingsState` and `readDroidSettings`
    // fingerprints and still reports `read.fingerprint` from `DroidSessionConfig.onSessionOpened`.
    await writeFile(settingsFile, JSON.stringify({ customModels: [] }), 'utf8')
    const eaccesErr = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    const readFailLocate = {
      env: { [HOST_HOME_VAR]: root },
      home: root,
      platform: HOST_PLATFORM,
      fs: {
        readFile: (async () => {
          throw eaccesErr
        }) as unknown as NonNullable<
          import('./droid-config').DroidConfigLocateOptions['fs']
        >['readFile'],
      },
    }
    const readFailState = await droidSettingsState(readFailLocate)
    const readFailRes = await readDroidSettings(readFailLocate)
    expect(readFailState.exists).toBe(true)
    expect(readFailRes.exists).toBe(true)
    expect(readFailRes.error).toBe(true)
    expect(readFailRes.fingerprint).toBe(readFailState.fingerprint)

    const statFailLocate = {
      env: { [HOST_HOME_VAR]: root },
      home: root,
      platform: HOST_PLATFORM,
      fs: {
        stat: (async () => {
          throw eaccesErr
        }) as unknown as NonNullable<
          import('./droid-config').DroidConfigLocateOptions['fs']
        >['stat'],
      },
    }
    const statFailState = await droidSettingsState(statFailLocate)
    const statFailRes = await readDroidSettings(statFailLocate)
    expect(statFailState.exists).toBe(false)
    expect(statFailState.fingerprint).toBe(`droid:error:${settingsFile}`)
    expect(statFailRes.exists).toBe(false)
    expect(statFailRes.error).toBe(true)
    expect(statFailRes.fingerprint).toBe(statFailState.fingerprint)

    let notedErrorFp: string | null = null
    const errSessionCfg = new DroidSessionConfig(() => ({
      home: root,
      env: { [HOST_HOME_VAR]: root },
      platform: HOST_PLATFORM,
      droidConfigOptions: () => statFailLocate,
      hasDroidPlan: () => true,
      noteDroidSettings: (_settings, fp) => {
        notedErrorFp = fp ?? null
      },
      log: () => {},
    }))
    await errSessionCfg.onSessionOpened(
      's-stat-eacces',
      cachedConfig,
      {},
      async (_opt, _val, cur) => cur ?? [],
    )
    expect(notedErrorFp).toBe(statFailState.fingerprint)
    errSessionCfg.clear()

    // Case I (Must-Fix 2): `syncDroidLocalConfig` updates `slot.droidObservedSettingsFp` from `fpA`
    // to `fpB` so a subsequent `recordObservedDroidOptions` does not revert `droidConfigFingerprint`.
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          { id: 'local-obs-a', model: 'obs-a', baseUrl: 'https://relay.example.com/v1' },
        ],
      }),
      'utf8',
    )
    const obsSyncSlot = makeSlot(true)
    obsSyncSlot.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
    const fpObsA = (
      await readDroidSettings({
        env: { [HOST_HOME_VAR]: root },
        home: root,
        platform: HOST_PLATFORM,
      })
    ).fingerprint
    obsSyncSlot.droidObservedSettingsFp = fpObsA
    obsSyncSlot.droidParsedSettings = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [
          { id: 'local-obs-a', model: 'obs-a', baseUrl: 'https://relay.example.com/v1' },
        ],
      }),
    )
    obsSyncSlot.droidAppliedCustomIds = new Set(['local-obs-a'])
    cachedConfig = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          { value: 'local-obs-a', name: 'obs-a' },
        ],
      },
    ]
    cachedFingerprint = formatDroidLiveFingerprint(fpObsA, null, ['local-obs-a'])
    obsSyncSlot.droidConfigFingerprint = cachedFingerprint

    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          {
            id: 'local-obs-b-updated',
            model: 'obs-b-updated',
            baseUrl: 'https://relay.example.com/v1',
          },
        ],
      }),
      'utf8',
    )
    const fpObsB = (
      await readDroidSettings({
        env: { [HOST_HOME_VAR]: root },
        home: root,
        platform: HOST_PLATFORM,
      })
    ).fingerprint
    await syncDroidLocalConfig(host, obsSyncSlot)
    expect(obsSyncSlot.droidObservedSettingsFp).toBe(fpObsB)
    await recordObservedDroidOptions(host, obsSyncSlot)
    expect((await inspectDroidConfig(host, obsSyncSlot)).stale).toBe(false)

    // Case J (CodeRabbit 5115607737 part 1): A slow session-opening read superseded by a newer
    // `syncDroidLocalConfig` must NOT overwrite `slot.droidParsedSettings` or live choices with A.
    const settingsAJson = JSON.stringify({
      customModels: [
        { id: 'custom:snap-a', model: 'snap-a', baseUrl: 'https://relay.example.com/v1' },
      ],
    })
    const settingsBJson = JSON.stringify({
      customModels: [
        { id: 'custom:snap-b-new', model: 'snap-b-new', baseUrl: 'https://relay.example.com/v1' },
      ],
    })
    await writeFile(settingsFile, settingsAJson, 'utf8')
    const supersededSlot = makeSlot(true)
    supersededSlot.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
    await syncDroidLocalConfig(host, supersededSlot)

    let resolveDelayedRead!: (val: string) => void
    const delayedReadGate = new Promise<string>((resolve) => {
      resolveDelayedRead = resolve
    })
    let slowReadInvoked!: () => void
    const slowReadInvokedP = new Promise<void>((resolve) => {
      slowReadInvoked = resolve
    })
    const slotConnHooks = droidConnectionHooks(host, supersededSlot)
    const supersededSessionCfg = new DroidSessionConfig(() => ({
      ...slotConnHooks,
      home: root,
      env: { [HOST_HOME_VAR]: root },
      platform: HOST_PLATFORM,
      droidConfigOptions: () => ({
        home: root,
        env: { [HOST_HOME_VAR]: root },
        platform: HOST_PLATFORM,
        fs: {
          readFile: (async () => {
            slowReadInvoked()
            return await delayedReadGate
          }) as unknown as NonNullable<
            import('./droid-config').DroidConfigLocateOptions['fs']
          >['readFile'],
        },
      }),
      log: () => {},
    }))
    const openPromise = supersededSessionCfg.onSessionOpened(
      's-superseded',
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'claude-opus-4-6',
          choices: [{ value: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
        },
      ],
      {},
      async (_opt, _val, cur) => cur ?? [],
    )
    await slowReadInvokedP
    // While the opening read is in flight, settings B is synced onto the slot.
    await writeFile(settingsFile, settingsBJson, 'utf8')
    await syncDroidLocalConfig(host, supersededSlot)
    expect(supersededSlot.droidParsedSettings?.customModels.map((m) => m.id)).toEqual([
      'custom:snap-b-new',
    ])
    // Now release the superseded opening read with A.
    resolveDelayedRead(settingsAJson)
    const openedSuperseded = await openPromise
    expect(supersededSlot.droidParsedSettings?.customModels.map((m) => m.id)).toEqual([
      'custom:snap-b-new',
    ])
    expect(
      openedSuperseded.find((o) => o.category === 'model')?.choices?.map((c) => c.value),
    ).toEqual(['claude-opus-4-6', 'custom:snap-b-new'])
    supersededSessionCfg.clear()

    // Case K (CodeRabbit 5115607737 part 2): A transient `EIO` read failure on settings B keeps
    // fallback settings A without marking B as successfully applied: once `readFile` recovers on B
    // (with the exact same stat mtimeMs/size), `inspectDroidConfig` reports `stale: true`.
    const eioSlot = makeSlot(true)
    eioSlot.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
    await writeFile(settingsFile, settingsAJson, 'utf8')
    await syncDroidLocalConfig(host, eioSlot)
    await writeFile(settingsFile, settingsBJson, 'utf8')
    const statB = await droidSettingsState({
      env: { [HOST_HOME_VAR]: root },
      home: root,
      platform: HOST_PLATFORM,
    })
    const eioHooks = droidConnectionHooks(host, eioSlot)
    const eioErr = Object.assign(new Error('EIO: transient i/o error'), { code: 'EIO' })
    const eioSessionCfg = new DroidSessionConfig(() => ({
      ...eioHooks,
      home: root,
      env: { [HOST_HOME_VAR]: root },
      platform: HOST_PLATFORM,
      droidConfigOptions: () => ({
        home: root,
        env: { [HOST_HOME_VAR]: root },
        platform: HOST_PLATFORM,
        fs: {
          readFile: (async () => {
            throw eioErr
          }) as unknown as NonNullable<
            import('./droid-config').DroidConfigLocateOptions['fs']
          >['readFile'],
        },
      }),
      log: () => {},
    }))
    await eioSessionCfg.onSessionOpened(
      's-eio',
      cachedConfig,
      {},
      async (_opt, _val, cur) => cur ?? [],
    )
    expect(eioSlot.droidParsedSettings?.customModels.map((m) => m.id)).toEqual(['custom:snap-a'])
    expect(eioSlot.droidObservedSettingsFp).toBe(`droid:read-error:${statB.fingerprint}`)
    await recordObservedDroidOptions(host, eioSlot)
    // Now disk recovers (real `readFile` succeeds on settings B with unchanged statB fingerprint):
    // `inspectDroidConfig` must see `stale: true` so B replaces fallback A.
    expect((await inspectDroidConfig(host, eioSlot)).stale).toBe(true)
    await syncDroidLocalConfig(host, eioSlot)
    expect(eioSlot.droidParsedSettings?.customModels.map((m) => m.id)).toEqual([
      'custom:snap-b-new',
    ])
    expect((await inspectDroidConfig(host, eioSlot)).stale).toBe(false)
    eioSessionCfg.clear()

    // Case L (CodeRabbit 5117369741): `DroidSessionConfig.clear()` is terminal -- if the
    // connection closes before `onSessionOpened` runs (or mid-`readDroidSettings`), no reconciler
    // callback is registered on the slot and no session is retained.
    const disposedSlot = makeSlot(true)
    const disposedConnHooks = droidConnectionHooks(host, disposedSlot)
    const disposedCfg = new DroidSessionConfig(() => ({
      ...disposedConnHooks,
      home: root,
      env: { [HOST_HOME_VAR]: root },
      platform: HOST_PLATFORM,
      log: () => {},
    }))
    disposedCfg.clear()
    await disposedCfg.onSessionOpened(
      's-after-close',
      cachedConfig,
      {},
      async (_opt, _val, cur) => cur ?? [],
    )
    expect(disposedSlot.droidReconcilers.size).toBe(0)

    // Case M (CodeRabbit 5117369744): Two overlapping `onSessionOpened` reads are totally ordered
    // via `beginDroidSettingsRead` tickets so an older slower opening read A cannot overwrite a
    // newer opening read B's committed `slot.droidParsedSettings` or `slot.droidObservedSettingsFp`.
    const overlapSlot = makeSlot(true)
    overlapSlot.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
    await writeFile(settingsFile, settingsAJson, 'utf8')
    const fpSnapA = (
      await droidSettingsState({
        env: { [HOST_HOME_VAR]: root },
        home: root,
        platform: HOST_PLATFORM,
      })
    ).fingerprint
    let releaseOpenA!: (val: string) => void
    const openAGate = new Promise<string>((resolve) => {
      releaseOpenA = resolve
    })
    let openAStarted!: () => void
    const openAStartedP = new Promise<void>((resolve) => {
      openAStarted = resolve
    })
    let overlapReadCount = 0
    const overlapConnHooks = droidConnectionHooks(host, overlapSlot)
    const overlapCfg = new DroidSessionConfig(() => ({
      ...overlapConnHooks,
      home: root,
      env: { [HOST_HOME_VAR]: root },
      platform: HOST_PLATFORM,
      droidConfigOptions: () => ({
        home: root,
        env: { [HOST_HOME_VAR]: root },
        platform: HOST_PLATFORM,
        fs: {
          readFile: (async () => {
            overlapReadCount++
            if (overlapReadCount === 1) {
              openAStarted()
              return await openAGate
            }
            return settingsBJson
          }) as unknown as NonNullable<
            import('./droid-config').DroidConfigLocateOptions['fs']
          >['readFile'],
        },
      }),
      log: () => {},
    }))
    const baseOpenConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [{ value: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
      },
    ]
    const openAPromise = overlapCfg.onSessionOpened(
      's-overlap-a',
      baseOpenConfig,
      {},
      async (_opt, _val, cur) => cur ?? [],
    )
    await openAStartedP
    // Write B on disk and open B (ticket 2), which completes and commits B while A (ticket 1) waits.
    await writeFile(settingsFile, settingsBJson, 'utf8')
    const fpSnapB = (
      await droidSettingsState({
        env: { [HOST_HOME_VAR]: root },
        home: root,
        platform: HOST_PLATFORM,
      })
    ).fingerprint
    expect(fpSnapB).not.toBe(fpSnapA)
    const openedB = await overlapCfg.onSessionOpened(
      's-overlap-b',
      baseOpenConfig,
      {},
      async (_opt, _val, cur) => cur ?? [],
    )
    expect(openedB.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'claude-opus-4-6',
      'custom:snap-b-new',
    ])
    expect(overlapSlot.droidParsedSettings?.customModels.map((m) => m.id)).toEqual([
      'custom:snap-b-new',
    ])
    expect(overlapSlot.droidObservedSettingsFp).toBe(fpSnapB)

    // Now release the older opening read A; it must be rejected and return B's choices.
    releaseOpenA(settingsAJson)
    const openedA = await openAPromise
    expect(overlapSlot.droidParsedSettings?.customModels.map((m) => m.id)).toEqual([
      'custom:snap-b-new',
    ])
    expect(overlapSlot.droidObservedSettingsFp).toBe(fpSnapB)
    expect(openedA.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'claude-opus-4-6',
      'custom:snap-b-new',
    ])
    overlapCfg.clear()

    // Case F (Suggestion): Signed-out slot with no custom models reports `stale: false`.
    await writeFile(settingsFile, JSON.stringify({ customModels: [] }), 'utf8')
    const signedOutEmpty = makeSlot(true)
    signedOutEmpty.signIn = 'required'
    expect((await inspectDroidConfig(host, signedOutEmpty)).stale).toBe(false)

    // Case G (CodeRabbit 5107336504): Restored slot with existing plan limits + `FACTORY_API_KEY`
    // records `droidLastFactoryKeyToken` even when `hasDroidPlan` is true, so subsequent key removal
    // invalidates the cached official catalog cleanly.
    const restoredKeySlot = makeSlot(true)
    currentFactoryApiKey = 'fk-restored-slot-key'
    restoredKeySlot.limits.set('five_hour', {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 10,
      resetsAt: null,
      observedAt: Date.now(),
      state: 'ok',
    })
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
    cachedFingerprint = formatDroidLiveFingerprint('droid:old', null, [])
    expect(droidPlanState(host, restoredKeySlot)).toBe('has-plan')
    restoredKeySlot.limits.clear()
    currentFactoryApiKey = ''
    resetDroidCredentials(host, restoredKeySlot)
    expect(cachedConfig).toBeUndefined()

    // Case H (CodeRabbit 5107336509): In the has-plan path, a stale queued `recordObservedDroidOptions`
    // captured before a queued `syncDroidLocalConfig` installed a newer catalog is discarded so
    // `droidAppliedCustomIds` stays tied to the newer catalog (`local-b`) and later removal prunes `local-b`.
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [{ id: 'local-a', model: 'm-a', baseUrl: 'https://relay.example.com/v1' }],
      }),
      'utf8',
    )
    const raceSlot = makeSlot(true)
    raceSlot.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
    const fpA = (
      await readDroidSettings({
        env: { [HOST_HOME_VAR]: root },
        home: root,
        platform: HOST_PLATFORM,
      })
    ).fingerprint
    raceSlot.droidParsedSettings = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [{ id: 'local-a', model: 'm-a', baseUrl: 'https://relay.example.com/v1' }],
      }),
    )
    raceSlot.droidObservedSettingsFp = fpA
    raceSlot.droidAppliedCustomIds = new Set(['local-a'])
    cachedConfig = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          { value: 'local-a', name: 'm-a' },
        ],
      },
    ]
    cachedFingerprint = formatDroidLiveFingerprint(fpA, null, ['local-a'])
    raceSlot.droidConfigFingerprint = cachedFingerprint

    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          { id: 'local-b-updated', model: 'm-b-updated', baseUrl: 'https://relay.example.com/v1' },
        ],
      }),
      'utf8',
    )
    const syncB = syncDroidLocalConfig(host, raceSlot)
    const staleObsA = recordObservedDroidOptions(host, raceSlot)
    await Promise.all([syncB, staleObsA])
    expect([...raceSlot.droidAppliedCustomIds]).toEqual(['local-b-updated'])

    await writeFile(settingsFile, JSON.stringify({ customModels: [] }), 'utf8')
    await syncDroidLocalConfig(host, raceSlot)
    expect(cachedConfig.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'claude-opus-4-6',
    ])

    // 7. `droidConfirmedNoPlanKey` stores a SHA-256 hash (never raw key), resets on key removal,
    //    and ignores stale in-flight billing responses when `requestKeyToken` no longer matches.
    const hashSlot = makeSlot(true)
    currentFactoryApiKey = 'fk-secret-plaintext-key-9999'
    await noteDroidUsageApplied(
      host,
      hashSlot,
      { authoritativeEmpty: true, billingQueried: true },
      false,
    )
    expect(hashSlot.droidNoPlanConfirmed).toBe(true)
    expect(hashSlot.droidConfirmedNoPlanKey).toMatch(/^[a-f0-9]{64}$/)
    expect(hashSlot.droidConfirmedNoPlanKey).not.toContain('fk-secret-plaintext-key-9999')

    // Removing FACTORY_API_KEY resets `droidNoPlanConfirmed` and returns `droidPlanFlag` to `null`.
    currentFactoryApiKey = ''
    expect(droidPlanFlag(host, hashSlot)).toBeNull()
    expect(hashSlot.droidNoPlanConfirmed).toBe(false)
    expect(hashSlot.droidConfirmedNoPlanKey).toBeNull()

    // Stale billing reply for an old key hash is discarded when `FACTORY_API_KEY` already changed.
    currentFactoryApiKey = 'fk-new-active-key'
    await noteDroidUsageApplied(
      host,
      hashSlot,
      { authoritativeEmpty: true, billingQueried: true },
      false,
      'deadbeef'.repeat(8),
    )
    expect(hashSlot.droidNoPlanConfirmed).toBe(false)

    // 8. `authState('unauthenticated')` clears prior subscription account + cached limits/balances
    //    and falls back to configured `customModels` (`signIn: 'signed-in'`).
    currentFactoryApiKey = ''
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          {
            id: 'custom:fallback-after-signout',
            model: 'deepseek-r1',
            baseUrl: 'https://relay.example.com/v1',
            provider: 'generic-chat-completion-api',
          },
        ],
      }),
      'utf8',
    )
    const signOutSlot = makeSlot(true)
    await inspectDroidConfig(host, signOutSlot)
    signOutSlot.account = { kind: 'account', label: 'Factory Pro', email: 'pro@example.com' }
    signOutSlot.limits.set('five_hour', {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 40,
      resetsAt: null,
      observedAt: 3_000,
      state: 'ok',
    })
    signOutSlot.balances = [{ label: 'Extra usage', amount: 10, currency: 'USD' }]
    expect(hasDroidPlan(signOutSlot)).toBe(true)

    expect(noteDroidRuntimeAuthState(host, signOutSlot, 'unauthenticated')).toBe(true)
    await syncDroidLocalConfig(host, signOutSlot)
    expect(signOutSlot.limits.size).toBe(0)
    expect(signOutSlot.balances).toEqual([])
    expect(signOutSlot.droidNoPlanConfirmed).toBe(true)
    expect(signOutSlot.signIn).toBe('signed-in')
    expect(signOutSlot.account).toMatchObject({
      kind: 'api_key',
      label: 'Custom models',
      localConfig: true,
    })
    expect(cachedConfig?.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual(
      ['custom:fallback-after-signout'],
    )

    // 9. Queued `noteDroidUsageApplied` started before a newer `authenticated` runtime event never
    //    overrides the newer authentication even when `FACTORY_API_KEY` is unchanged.
    currentFactoryApiKey = 'fk-same-key-during-auth'
    const authRaceSlot = makeSlot(true)
    authRaceSlot.launched = {} as never
    const pendingSync = syncDroidLocalConfig(host, authRaceSlot)
    const queuedEmptyBilling = noteDroidUsageApplied(
      host,
      authRaceSlot,
      { authoritativeEmpty: true, billingQueried: true },
      false,
    )
    noteDroidRuntimeAuthState(host, authRaceSlot, 'authenticated')
    await Promise.all([pendingSync, queuedEmptyBilling])
    expect(authRaceSlot.droidNoPlanConfirmed).toBe(false)
    expect(droidPlanFlag(host, authRaceSlot)).toBe(true)
  })

  it('restores official choices on live plan promotion, serializes overlapping reconciles, defers busy turns, and avoids redacting short URL usernames', async () => {
    const root = await makeTempDir()
    const factoryDir = path.join(root, '.factory')
    await mkdir(factoryDir, { recursive: true })
    const settingsFile = path.join(factoryDir, 'settings.json')

    // Common short username in URL credentials (`admin`) must NOT be registered as a global log secret,
    // whereas the password (`super-secret-url-pass-1234`) MUST be redacted.
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          {
            id: 'local-qwen',
            model: 'qwen-local',
            displayName: 'Qwen Local',
            baseUrl: 'https://admin:super-secret-url-pass-1234@proxy.example.com/v1',
            provider: 'generic-chat-completion-api',
          },
        ],
      }),
      'utf8',
    )
    const parsedUrlRead = await readDroidSettings({ home: root, env: {}, platform: HOST_PLATFORM })
    expect(parsedUrlRead.settings.customModels[0]?.baseUrl).toBe('https://proxy.example.com/v1')
    expect(redactLogText('user admin used super-secret-url-pass-1234')).toBe(
      'user admin used <redacted>',
    )

    let planFlag: boolean | null = false
    let activeSettings = parsedUrlRead.settings
    let reconciler: (() => Promise<void>) | null = null
    let busy = false

    let liveConfig: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Autonomy',
        category: 'mode',
        type: 'select',
        value: 'normal',
        choices: [
          { value: 'normal', name: 'Normal' },
          { value: 'auto-high', name: 'Auto High' },
        ],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          { value: 'gpt-5.4', name: 'GPT-5.4' },
          { value: 'local-qwen', name: 'qwen-local' },
        ],
      },
    ]

    const target = {
      context: () => ({
        thread: { session: { status: busy ? 'running' : 'idle', config: liveConfig } },
      }),
      apply: (out: { patches: { op: string; changes?: { config?: ConfigOption[] } }[] }) => {
        for (const p of out.patches) {
          if (p.op === 'session.update' && p.changes?.config) liveConfig = p.changes.config
        }
      },
    }

    const setCalls: string[] = []
    let releaseFirstSet: (() => void) | null = null
    const setModel = vi.fn(
      async (_optId: string, model: string, current?: ConfigOption[]): Promise<ConfigOption[]> => {
        setCalls.push(model)
        if (model === 'custom:b') {
          await new Promise<void>((resolve) => {
            releaseFirstSet = resolve
          })
        }
        const next = (current ?? liveConfig).map((o) =>
          o.type === 'select' && o.category === 'model' ? { ...o, value: model } : o,
        )
        if (model === 'custom:b') {
          return [
            ...next.filter((o) => o.category !== 'thought_level'),
            {
              id: 'reasoning_effort',
              name: 'Reasoning Effort',
              category: 'thought_level',
              type: 'select',
              value: 'high',
              choices: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ]
        }
        return next
      },
    )

    const sessionCfg = new DroidSessionConfig(() => ({
      home: root,
      env: {},
      platform: HOST_PLATFORM,
      hasDroidPlan: () => planFlag,
      droidSettings: () => activeSettings,
      registerDroidReconciler: (fn) => {
        reconciler = fn
        return () => {
          if (reconciler === fn) reconciler = null
        }
      },
      log: () => {},
    }))

    // 1. Open while no-plan: raw official choices are snapshotted, then filtered to `['local-qwen']`.
    const filtered = sessionCfg.filter(liveConfig, 's-1')
    liveConfig = await sessionCfg.onSessionOpened(
      's-1',
      filtered,
      {},
      setModel,
      () => target as never,
      () => busy,
    )
    expect(liveConfig.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'local-qwen',
    ])

    // 2. Promote to `planFlag = true` and replace `local-qwen` with `custom:pro-extra`:
    //    official `claude-opus-4-6` and `gpt-5.4` are restored AND removed non-`custom:` `local-qwen`
    //    stays pruned across repeated reconciliations even though `local-qwen` was in raw choices!
    planFlag = true
    activeSettings = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [
          {
            id: 'custom:pro-extra',
            model: 'pro-extra',
            displayName: 'Pro Extra',
            baseUrl: 'https://relay.example.com/v1',
          },
        ],
      }),
    )
    await reconciler!()
    await reconciler!()
    expect(liveConfig.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'claude-opus-4-6',
      'gpt-5.4',
      'custom:pro-extra',
    ])

    // 3. Flip to `no-plan` while an active prompt turn is running (`busy = true`):
    //    choices filter immediately, `setModel` is deferred, and calling `onPromptEnd` right before
    //    the host microtask clears `busy` still runs the deferred switch once idle!
    liveConfig = liveConfig.map((o) =>
      o.type === 'select' && o.category === 'model' ? { ...o, value: 'claude-opus-4-6' } : o,
    )
    setCalls.length = 0
    busy = true
    planFlag = false
    await reconciler!()
    expect(setCalls).toEqual([])
    expect(liveConfig.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'custom:pro-extra',
    ])

    sessionCfg.onPromptEnd('s-1')
    void Promise.resolve().then(() => {
      busy = false
    })
    await vi.waitFor(() => expect(setCalls).toEqual(['custom:pro-extra']))
    expect(liveConfig.find((o) => o.category === 'model')?.value).toBe('custom:pro-extra')

    // 4. Overlapping settings B -> C while B's `setModel` (returning `thought_level`) is pending:
    //    user concurrently switches `mode` to `auto-high`; C wins and `model`/`mode` stay intact!
    setCalls.length = 0
    activeSettings = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [{ id: 'custom:b', model: 'b', baseUrl: 'https://relay.example.com/v1' }],
      }),
    )
    const runB = reconciler!()
    await vi.waitFor(() => expect(releaseFirstSet).not.toBeNull())

    // Concurrent user autonomy change + newer settings C while `custom:b` RPC is in flight:
    liveConfig = liveConfig.map((o) =>
      o.type === 'select' && o.category === 'mode' ? { ...o, value: 'auto-high' } : o,
    )
    activeSettings = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [{ id: 'custom:c', model: 'c', baseUrl: 'https://relay.example.com/v1' }],
      }),
    )
    const runC = reconciler!()
    releaseFirstSet!()
    await Promise.all([runB, runC])

    expect(setCalls).toEqual(['custom:b', 'custom:c'])
    expect(liveConfig.find((o) => o.category === 'model')?.value).toBe('custom:c')
    expect(liveConfig.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'custom:c',
    ])
    expect(liveConfig.find((o) => o.category === 'mode')?.value).toBe('auto-high')

    // 5. Settings change arriving before `target` is registered replays on `onTargetRegistered`.
    const lateHolder: { target?: typeof target } = {}
    let lateConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'custom:c',
        choices: [{ value: 'custom:c', name: 'c' }],
      },
    ]
    const lateTarget = {
      context: () => ({
        thread: { session: { status: 'idle', config: lateConfig } },
      }),
      apply: (out: { patches: { op: string; changes?: { config?: ConfigOption[] } }[] }) => {
        for (const p of out.patches) {
          if (p.op === 'session.update' && p.changes?.config) lateConfig = p.changes.config
        }
      },
    }
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [{ id: 'custom:c', model: 'c', baseUrl: 'https://relay.example.com/v1' }],
      }),
      'utf8',
    )
    lateConfig = await sessionCfg.onSessionOpened(
      's-late',
      lateConfig,
      {},
      setModel,
      () => lateHolder.target as never,
    )
    activeSettings = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [{ id: 'custom:d', model: 'd', baseUrl: 'https://relay.example.com/v1' }],
      }),
    )
    await reconciler!()
    expect(lateConfig.find((o) => o.category === 'model')?.value).toBe('custom:c')

    lateHolder.target = lateTarget
    sessionCfg.onTargetRegistered('s-late')
    await vi.waitFor(() =>
      expect(lateConfig.find((o) => o.category === 'model')?.value).toBe('custom:d'),
    )

    // 5b. `onTargetRegistered` fired while `target.context().thread.session.config` is still empty
    //     (matching host `attach` before `setup.config` is stored) keeps `needsTargetReconcile`
    //     pending and reconciles once `setup.config` is installed.
    const delayedHolder: { target?: typeof target } = {}
    let delayedTargetConfig: ConfigOption[] = []
    const delayedTarget = {
      context: () => ({
        thread: { session: { status: 'idle', config: delayedTargetConfig } },
      }),
      apply: (out: { patches: { op: string; changes?: { config?: ConfigOption[] } }[] }) => {
        for (const p of out.patches) {
          if (p.op === 'session.update' && p.changes?.config) delayedTargetConfig = p.changes.config
        }
      },
    }
    const initialDelayedOpenConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'custom:c',
        choices: [{ value: 'custom:c', name: 'c' }],
      },
    ]
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [{ id: 'custom:c', model: 'c', baseUrl: 'https://relay.example.com/v1' }],
      }),
      'utf8',
    )
    const openedDelayed = await sessionCfg.onSessionOpened(
      's-delayed-target',
      initialDelayedOpenConfig,
      {},
      setModel,
      () => delayedHolder.target as never,
    )
    activeSettings = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [{ id: 'custom:e', model: 'e', baseUrl: 'https://relay.example.com/v1' }],
      }),
    )
    await reconciler!()
    // Host attaches target first while `thread.session.config` is still `[]`.
    delayedHolder.target = delayedTarget
    sessionCfg.onTargetRegistered('s-delayed-target')
    expect(delayedTargetConfig).toEqual([])
    // Host installs `setup.config` on a subsequent microtask turn.
    await Promise.resolve()
    delayedTargetConfig = openedDelayed
    await vi.waitFor(() =>
      expect(delayedTargetConfig.find((o) => o.category === 'model')?.value).toBe('custom:e'),
    )

    // 5b2 (Must-Fix 3): Settings change arriving AFTER `target` is already registered while
    //     `thread.session.config` is still empty (`needsTargetReconcile` was false) still marks
    //     pending reconciliation and switches once `setup.config` is populated.
    let mountWindowConfig: ConfigOption[] = []
    const mountWindowTarget = {
      context: () => ({
        thread: { session: { status: 'idle', config: mountWindowConfig } },
      }),
      apply: (out: { patches: { op: string; changes?: { config?: ConfigOption[] } }[] }) => {
        for (const p of out.patches) {
          if (p.op === 'session.update' && p.changes?.config) mountWindowConfig = p.changes.config
        }
      },
    }
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [{ id: 'custom:e', model: 'e', baseUrl: 'https://relay.example.com/v1' }],
      }),
      'utf8',
    )
    const openedMountWindow = await sessionCfg.onSessionOpened(
      's-mount-window',
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'custom:e',
          choices: [{ value: 'custom:e', name: 'e' }],
        },
      ],
      {},
      setModel,
      () => mountWindowTarget as never,
    )
    activeSettings = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [{ id: 'custom:f', model: 'f', baseUrl: 'https://relay.example.com/v1' }],
      }),
    )
    await reconciler!()
    expect(mountWindowConfig).toEqual([])
    await Promise.resolve()
    mountWindowConfig = openedMountWindow
    await vi.waitFor(() =>
      expect(mountWindowConfig.find((o) => o.category === 'model')?.value).toBe('custom:f'),
    )

    // 5c. On a plan-backed session, deleting the last custom model still prunes stale `custom:*`
    //     and previously known non-`custom:` custom models on subsequent `filter()` updates.
    planFlag = true
    activeSettings = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [
          { id: 'local-non-prefixed', model: 'qwen', baseUrl: 'https://relay.example.com/v1' },
        ],
      }),
    )
    const withCustom = sessionCfg.filter(
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'claude-opus-4-6',
          choices: [{ value: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
        },
      ],
      's-plan-filter',
    )
    expect(withCustom.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'claude-opus-4-6',
      'local-non-prefixed',
    ])
    // User deletes all customModels; Droid's running process sends a stale `config_option_update`
    // that still includes `local-non-prefixed` and `custom:stale`.
    activeSettings = parseDroidSettingsContent(JSON.stringify({ customModels: [] }))
    const afterDelete = sessionCfg.filter(
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'claude-opus-4-6',
          choices: [
            { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
            { value: 'local-non-prefixed', name: 'Qwen' },
            { value: 'custom:stale', name: 'Stale' },
          ],
        },
      ],
      's-plan-filter',
    )
    expect(afterDelete.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'claude-opus-4-6',
    ])

    // 5d. During a single no-plan reconciliation pass, an ACP v2 autonomy (`mode`) edit completing
    //     while `setModel` is awaiting is preserved rather than overwritten by `setModel`'s snapshot.
    planFlag = false
    let releaseModeRace: (() => void) | null = null
    let singlePassConfig: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Autonomy',
        category: 'mode',
        type: 'select',
        value: 'normal',
        choices: [
          { value: 'normal', name: 'Normal' },
          { value: 'auto-high', name: 'Auto (High)' },
        ],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'custom:old-m',
        choices: [{ value: 'custom:old-m', name: 'old-m' }],
      },
    ]
    const singlePassTarget = {
      context: () => ({
        thread: { session: { status: 'idle', config: singlePassConfig } },
      }),
      apply: (out: { patches: { op: string; changes?: { config?: ConfigOption[] } }[] }) => {
        for (const p of out.patches) {
          if (p.op === 'session.update' && p.changes?.config) singlePassConfig = p.changes.config
        }
      },
    }
    const staleModeSetModel = vi.fn(
      async (_optId: string, model: string, snapshot?: ConfigOption[]): Promise<ConfigOption[]> => {
        if (model === 'custom:new-m') {
          await new Promise<void>((resolve) => {
            releaseModeRace = resolve
          })
        }
        // Echoes the pre-await `snapshot` where `mode` was still `'normal'`.
        return (snapshot ?? singlePassConfig).map((o) =>
          o.type === 'select' && o.category === 'model' ? { ...o, value: model } : o,
        )
      },
    )
    await writeFile(
      settingsFile,
      JSON.stringify({
        customModels: [
          { id: 'custom:old-m', model: 'm1', baseUrl: 'https://relay.example.com/v1' },
        ],
      }),
      'utf8',
    )
    singlePassConfig = await sessionCfg.onSessionOpened(
      's-mode-race',
      singlePassConfig,
      {},
      staleModeSetModel,
      () => singlePassTarget as never,
    )
    activeSettings = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [
          { id: 'custom:new-m', model: 'm2', baseUrl: 'https://relay.example.com/v1' },
        ],
      }),
    )
    const singlePassRun = reconciler!()
    await vi.waitFor(() => expect(releaseModeRace).not.toBeNull())
    // User concurrently changes `mode` from `'normal'` to `'auto-high'` on the live session.
    singlePassConfig = singlePassConfig.map((o) =>
      o.type === 'select' && o.category === 'mode' ? { ...o, value: 'auto-high' } : o,
    )
    releaseModeRace!()
    await singlePassRun
    expect(singlePassConfig.find((o) => o.category === 'model')?.value).toBe('custom:new-m')
    expect(singlePassConfig.find((o) => o.category === 'mode')?.value).toBe('auto-high')

    // 6. `clear()` unregisters the slot reconciler (as invoked on transport `connection.closed`).
    sessionCfg.clear()
    expect(reconciler).toBeNull()
  })

  it('rejects oversized settings.json files (>2 MiB) and scrubs credentials from malformed baseUrls', async () => {
    const root = await makeTempDir()
    const factoryDir = path.join(root, '.factory')
    await mkdir(factoryDir, { recursive: true })
    const settingsFile = path.join(factoryDir, 'settings.json')

    // Malformed URL containing userinfo credentials never retains the raw unsanitized string
    // and registers the embedded password for log redaction.
    const malformed = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [
          {
            id: 'custom:malformed-url',
            model: 'qwen',
            baseUrl: 'https://user:malformed-url-secret-xyz987@bad host/v1',
          },
        ],
      }),
    )
    expect(malformed.customModels[0]?.baseUrl).toBeNull()
    expect(JSON.stringify(malformed)).not.toContain('malformed-url-secret-xyz987')
    expect(redactLogText('url leak malformed-url-secret-xyz987')).not.toContain(
      'malformed-url-secret-xyz987',
    )

    // Oversized `.factory/settings.json` (> 2 MiB) returns `{ error: true }` without parsing.
    const padding = 'x'.repeat(2 * 1024 * 1024 + 128)
    await writeFile(
      settingsFile,
      `{"customModels":[{"id":"custom:huge","model":"m","displayName":"${padding}"}]}`,
      'utf8',
    )
    const oversized = await readDroidSettings({
      env: { [HOST_HOME_VAR]: root },
      home: root,
      platform: HOST_PLATFORM,
    })
    expect(oversized.error).toBe(true)
    expect(oversized.exists).toBe(true)
    expect(oversized.settings.customModels).toEqual([])

    // Rejects custom model IDs containing unpaired UTF-16 surrogates, control characters, or
    // prototype-polluting object keys, and falls back empty-suffix `"custom:"` to Factory Droid's
    // generated `custom:<slug>-<n>` format.
    const badUnicode = parseDroidSettingsContent(
      '{"customModels":[{"id":"local-\\ud800","model":"qwen","baseUrl":"https://relay.example.com/v1"},{"id":"__proto__","model":"bad-proto","baseUrl":"https://relay.example.com/v1"},{"id":"constructor","model":"bad-ctor","baseUrl":"https://relay.example.com/v1"},{"id":"custom:","model":"gpt-4o","baseUrl":"https://relay.example.com/v1","extraHeaders":{"__proto__":"polluted","X-Safe":"ok"}},{"id":"local-ok","model":"qwen-ok","baseUrl":"https://relay.example.com/v1"}]}',
    )
    expect(badUnicode.customModels.map((m) => m.id)).toEqual(['custom:gpt-4o-0', 'local-ok'])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // Re-enriching custom models clears stale `description` when `baseUrl` is removed, and
    // `planFlag === null` hidden options probes prune deleted custom choices when `customModels` is empty.
    const noUrlSettings = parseDroidSettingsContent(
      JSON.stringify({ customModels: [{ id: 'custom:gpt-4o', model: 'gpt-4o' }] }),
    )
    const staleDescConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'custom:gpt-4o',
        choices: [
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          { value: 'custom:gpt-4o', name: 'Old', description: 'old-host.example.com' },
        ],
      },
    ]
    const mergedCleared = mergeDroidCustomModelsIntoConfig(staleDescConfig, noUrlSettings)
    expect(
      mergedCleared
        .find((o) => o.category === 'model')
        ?.choices?.find((c) => c.value === 'custom:gpt-4o'),
    ).not.toHaveProperty('description')
    const noPlanCleared = reconcileDroidNoPlanSessionConfig(staleDescConfig, noUrlSettings).config
    expect(
      noPlanCleared
        .find((o) => o.category === 'model')
        ?.choices?.find((c) => c.value === 'custom:gpt-4o'),
    ).not.toHaveProperty('description')

    await writeFile(settingsFile, JSON.stringify({ customModels: [] }), 'utf8')
    const unknownPlanCfg = new DroidSessionConfig(() => ({
      home: root,
      env: { [HOST_HOME_VAR]: root },
      platform: HOST_PLATFORM,
      hasDroidPlan: () => null,
      log: () => {},
    }))
    const prunedHidden = await unknownPlanCfg.onSessionOpened(
      's-hidden-prune',
      staleDescConfig,
      { hidden: 'options' },
      async (_opt, _val, cur) => cur ?? [],
    )
    expect(prunedHidden.find((o) => o.category === 'model')?.choices?.map((c) => c.value)).toEqual([
      'claude-opus-4-6',
    ])
    unknownPlanCfg.clear()
  })

  it('matches Factory Droid CLI omitted-id synthesis and collision avoidance', () => {
    const parsed = parseDroidSettingsContent(
      JSON.stringify({
        customModels: [
          { model: 'm1', displayName: 'Hello World / Foo_Bar.1', index: 3 },
          { model: 'm2' },
          { model: 'm3', displayName: '  Trim   Multi   Space!  ' },
          { model: 'm4', displayName: 'Same Name' },
          { model: 'm5', displayName: 'Same Name' },
          { model: 'm6', displayName: 'Same Name' },
          { id: 'custom:Collide-0', model: 'm7', displayName: 'Collide' },
          { model: 'm8', displayName: 'Collide' },
          { model: 'm9', displayName: 'AfterExplicit' },
          { id: 'custom:AfterExplicit-0', model: 'm10', displayName: 'AfterExplicit' },
          { id: 'plain-explicit', model: 'm11', displayName: 'Plain' },
        ],
      }),
    )

    expect(parsed.customModels.map((m) => m.id)).toEqual([
      'custom:Hello-World-/-Foo_Bar.1-0',
      'custom:m2-0',
      'custom:Trim-Multi-Space!-0',
      'custom:Same-Name-0',
      'custom:Same-Name-1',
      'custom:Same-Name-2',
      'custom:Collide-0',
      'custom:Collide-1',
      'custom:AfterExplicit-1',
      'custom:AfterExplicit-0',
      'plain-explicit',
    ])
  })

  it('localizes synthetic localConfig account label without breaking detection and resyncs when both reads are overtaken', async () => {
    const root = await makeTempDir()
    const factoryDir = path.join(root, '.factory')
    await mkdir(factoryDir, { recursive: true })
    const settingsFile = path.join(factoryDir, 'settings.json')

    const v1Json = JSON.stringify({
      customModels: [{ id: 'custom:v1', model: 'm1', baseUrl: 'https://v1.example.com/v1' }],
    })
    const v2Json = JSON.stringify({
      customModels: [{ id: 'custom:v2-newer', model: 'm2', baseUrl: 'https://v2.example.com/v1' }],
    })
    const v3Json = JSON.stringify({
      customModels: [
        {
          id: 'custom:v3-final-latest',
          model: 'm3',
          displayName: 'Latest Model v3',
          baseUrl: 'https://v3.example.com/v1',
        },
      ],
    })
    await writeFile(settingsFile, v1Json, 'utf8')

    // 1. i18n: `droidAccountForStatus` translates the `localConfig` account across locales while
    //    `hasDroidPlan` stays false regardless of display language.
    try {
      setLocale('zh-CN')
      const localized = droidAccountForStatus({
        kind: 'api_key',
        label: 'Custom models',
        localConfig: true,
        email: null,
      })
      expect(localized?.label).toBe('\u81ea\u5b9a\u4e49\u6a21\u578b')
      expect(localized?.localConfig).toBe(true)

      setLocale('en')
      expect(droidAccountForStatus(localized)?.label).toBe('Custom models')
    } finally {
      setLocale('en')
    }

    // 2. CodeRabbit 5117610927: Overtake BOTH initial read and retry read in `importDroidCustomModels`
    //    and `syncDroidLocalConfig`. Neither superseded op may write stale models/fingerprint;
    //    each schedules a follow-up sync that applies the latest snapshot cleanly.
    const makeRaceCase = async () => {
      const slot = makeSlot(true)
      slot.signIn = 'required'
      slot.droidNoPlanConfirmed = true

      let cachedConfig: ConfigOption[] | undefined
      let cachedFp: string | null = null
      const seenHistory: Array<{ models: string[]; fp: string | null }> = []
      const sessionHooks: Partial<AgentSessionHooks> = {
        optionsKnown: () => Boolean(cachedConfig && cachedConfig.length > 0),
        optionsMeta: () =>
          cachedConfig
            ? {
                observedAt: Date.now(),
                configFingerprint: cachedFp,
                program: null,
                hasModelOption: true,
                config: cachedConfig,
              }
            : null,
        optionsSeen: (_id, cfg) => {
          cachedConfig = cfg
          const models = cfg.find((o) => o.category === 'model')?.choices?.map((c) => c.value) ?? []
          seenHistory.push({ models, fp: cachedFp })
        },
        optionsFingerprintSeen: (_id, fp) => {
          cachedFp = fp
        },
        clearCachedOptions: () => {
          cachedConfig = undefined
          cachedFp = null
        },
        liveSessions: () => 0,
      }

      let overtakeRemaining = 2
      let writePhase = 0
      const host: DroidConfigSyncHost = {
        deps: { platform: HOST_PLATFORM, reportsDir: root },
        hooks: () => sessionHooks as AgentSessionHooks,
        openCodeEnv: () => {
          if (overtakeRemaining > 0) {
            overtakeRemaining--
            writePhase++
            const phase = writePhase
            queueMicrotask(() => {
              const hooks = droidConnectionHooks(host, slot)
              const tok = hooks.beginDroidSettingsRead!()
              const nextJson = phase === 1 ? v2Json : v3Json
              writeFileSync(settingsFile, nextJson, 'utf8')
              const nextSettings = parseDroidSettingsContent(nextJson)
              hooks.noteDroidSettings!(nextSettings, `droid:overtake:${phase}`, { token: tok })
            })
          }
          return { [HOST_HOME_VAR]: root }
        },
        openCodeHome: () => root,
        chosenFolder: () => null,
        isOfficialDisabled: () => false,
        stopProcess: async () => {},
        setAccount: (s, acct) => {
          s.account = acct
          s.signIn = 'signed-in'
        },
        signedIn: () => {
          slot.signIn = 'signed-in'
        },
        signedOut: () => {
          slot.signIn = 'required'
          slot.account = null
        },
        emit: () => {},
      }
      return {
        slot,
        host,
        seenHistory,
        getCachedModels: () =>
          cachedConfig?.find((o) => o.category === 'model')?.choices?.map((c) => c.value) ?? [],
        getCachedFp: () => cachedFp,
      }
    }

    // 2a. `importDroidCustomModels` overtaken on both reads
    await writeFile(settingsFile, v1Json, 'utf8')
    const importCase = await makeRaceCase()
    const importResult = await importDroidCustomModels(importCase.host, importCase.slot, () => {})
    expect(importResult).toBeNull()
    expect(importCase.seenHistory).toEqual([])
    expect(importCase.getCachedFp()).toBeNull()

    // Allow the scheduled follow-up resync to finish and apply v3.
    const latestState = await droidSettingsState({
      env: { [HOST_HOME_VAR]: root },
      home: root,
      platform: HOST_PLATFORM,
    })
    await vi.waitFor(() => {
      expect(importCase.getCachedModels()).toEqual(['custom:v3-final-latest'])
    })
    expect(importCase.getCachedFp()).toBe(formatDroidCustomFingerprint(latestState.fingerprint))
    expect(
      importCase.seenHistory.every(
        (s) => !s.models.includes('custom:v1') && !s.models.includes('custom:v2-newer'),
      ),
    ).toBe(true)

    // 2b. `syncDroidLocalConfig` overtaken on both reads
    await writeFile(settingsFile, v1Json, 'utf8')
    const syncCase = await makeRaceCase()
    const syncResult = await syncDroidLocalConfig(syncCase.host, syncCase.slot)
    expect(syncResult.changed).toBe(false)
    expect(syncCase.seenHistory).toEqual([])
    expect(syncCase.getCachedFp()).toBeNull()

    await vi.waitFor(() => {
      expect(syncCase.getCachedModels()).toEqual(['custom:v3-final-latest'])
    })
    const syncLatestState = await droidSettingsState({
      env: { [HOST_HOME_VAR]: root },
      home: root,
      platform: HOST_PLATFORM,
    })
    expect(syncCase.getCachedFp()).toBe(formatDroidCustomFingerprint(syncLatestState.fingerprint))
    expect(
      syncCase.seenHistory.every(
        (s) => !s.models.includes('custom:v1') && !s.models.includes('custom:v2-newer'),
      ),
    ).toBe(true)
  })
})

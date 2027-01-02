import { defaultAgentPatch, startingAgent } from '@shared/agent-availability'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeBehavior, closeBehaviorPatch } from '@shared/close-behavior'
import { resolveLocale, type Locale } from '@shared/locale'
import {
  assertRemoteSettingsPatchAllowed,
  hostSettingsPart,
  readOnlyHostKeys,
  splitSettingsPatch,
  withHostSettings,
} from '@shared/remote/host-admin'
import {
  antigravityAutoCompactThreshold,
  appliesCustomProxyToBrowser,
  APP_ICONS,
  checkCustomProxyUrl,
  CODE_SIZE_PRESETS,
  CONVERSATION_WIDTHS,
  DEFAULT_AGENT_PROXY,
  DEFAULT_BROWSER_PROXY,
  DEFAULT_INBOX_MIN_FREE_BYTES,
  DEFAULT_REMOTE_INBOX_SETTINGS,
  DEFAULT_SETTINGS,
  effectiveDesktopCloudEnabled,
  effectiveDesktopMarketplaceCatalogEnabled,
  hasUnsupportedSocksAgentProxyCredentials,
  hasUnsupportedSocksBrowserProxyCredentials,
  hasUnsupportedSocksProxyCredentials,
  INBOX_MIN_FREE_BYTES_MAX,
  isOnboardingModeSelected,
  normalizeCustomProxyUrl,
  questionLayoutOf,
  resolveEffectiveAgentProxy,
  stepZoom,
  TERMINAL_FONT_SIZE_PRESETS,
  TEXT_SIZE_PRESETS,
  TOKEN_UNITS,
  TURN_USAGE_DISPLAYS,
} from '@shared/settings'
import { lockedNow } from '@shared/proxy-text'
import { asksAlways, CATALOG, coerce, mergePatches, present } from '@shared/settings-catalog'
import { readThemeMix } from '@shared/theme-mix'
import enHostsLocale from '@shared/locales/en/hosts.json'
import zhHostsLocale from '@shared/locales/zh-CN/hosts.json'
import enSettingsLocale from '@shared/locales/en/settings.json'
import zhSettingsLocale from '@shared/locales/zh-CN/settings.json'
import { extractPortableSettings, PORTABLE_SETTINGS_KEYS } from './sync/provider'
import { setLocale } from './i18n'
import { SettingsStore } from './settings'
import {
  assertSafeScratchRootOnDisk,
  assertSafeScratchSettingsOnDisk,
  changedSections,
  effectiveDirect,
  hostSettings,
  mergeSettings,
  parseSettingsFile,
  reachesHost,
  terminalSettings,
  validateSettingsPatch,
  withAddedAgent,
  withAgentBinary,
  withAgentColor,
  withFirstStart,
  withoutAgent,
  withOwnRelay,
  withRenamedAgent,
} from './settings-schema'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kettu-settings-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const save = (value: unknown): Promise<void> =>
  writeFile(join(dir, 'settings.json'), typeof value === 'string' ? value : JSON.stringify(value))

describe('the first start record on load', () => {
  it('leaves a host without a settings file to run its first start', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().initialSetup).toEqual({ done: false })
  })

  it('counts a file from before the record as a host set up by hand', async () => {
    await save({ version: 1, general: { language: 'en' } })
    const store = await SettingsStore.load(dir)
    expect(store.get().initialSetup).toEqual({ done: true })
  })

  it('counts an unreadable file the same, since it has history', async () => {
    await save('{ not json')
    const store = await SettingsStore.load(dir)
    expect(store.get().initialSetup.done).toBe(true)
  })

  it('keeps a record that says the first start has not run', async () => {
    await save({ version: 1, initialSetup: { done: false } })
    const store = await SettingsStore.load(dir)
    expect(store.get().initialSetup.done).toBe(false)
  })
})

describe('the onboarding and the cloud switch on load', () => {
  it('starts the onboarding on a fresh install with mode unselected', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().onboarding).toEqual({ done: false, step: 'welcome' })
    expect(store.get().cloud).toEqual({ enabled: true, marketplaceCatalog: false })
    expect(isOnboardingModeSelected(store.get().onboarding)).toBe(false)
    expect(effectiveDesktopCloudEnabled(store.get())).toBe(false)
    expect(effectiveDesktopMarketplaceCatalogEnabled(store.get())).toBe(false)
    expect(hostSettings(store.get(), 'en', { onboardingPending: true })).toMatchObject({
      downloadService: false,
      marketplaceCatalog: false,
      checkAgentUpdates: false,
    })
  })

  it('skips the onboarding for a file from before it, keeping the cloud on', async () => {
    await save({ version: 1, initialSetup: { done: true }, general: { language: 'en' } })
    const store = await SettingsStore.load(dir)
    expect(store.get().onboarding.done).toBe(true)
    expect(store.get().cloud.enabled).toBe(true)
    expect(isOnboardingModeSelected(store.get().onboarding)).toBe(true)
    expect(effectiveDesktopCloudEnabled(store.get())).toBe(true)
  })

  it('skips it for an unreadable file too, since it has history', async () => {
    await save('{ not json')
    const store = await SettingsStore.load(dir)
    expect(store.get().onboarding.done).toBe(true)
    expect(isOnboardingModeSelected(store.get().onboarding)).toBe(true)
  })

  it('resets unfinished onboarding past choose back to choose on relaunch so mode stays unselected', async () => {
    for (const [step, cloudEnabled] of [
      ['welcome', true],
      ['choose', true],
      ['sign-in', true],
      ['agents', true],
      ['agents', false],
    ] as const) {
      await save({
        version: 1,
        initialSetup: { done: true },
        onboarding: { done: false, step },
        cloud: { enabled: cloudEnabled },
      })
      const store = await SettingsStore.load(dir)
      const expectedStep = step === 'welcome' ? 'welcome' : 'choose'
      expect(store.get().onboarding).toEqual({ done: false, step: expectedStep })
      expect(isOnboardingModeSelected(store.get().onboarding)).toBe(false)
      expect(effectiveDesktopCloudEnabled(store.get())).toBe(false)
      expect(effectiveDesktopMarketplaceCatalogEnabled(store.get())).toBe(false)
      await store.flush()
    }
  })

  it('treats all legacy upgraded settings shapes as already having a selected mode', async () => {
    // 1. Minimal pre-onboarding file with no onboarding or cloud keys.
    await save({ version: 1 })
    const minimal = await SettingsStore.load(dir)
    expect(minimal.get().onboarding.done).toBe(true)
    expect(isOnboardingModeSelected(minimal.get().onboarding)).toBe(true)
    expect(effectiveDesktopCloudEnabled(minimal.get())).toBe(true)

    // 2. Pre-onboarding file with explicit local mode and no onboarding key.
    await save({ version: 1, initialSetup: { done: true }, cloud: { enabled: false } })
    const legacyLocal = await SettingsStore.load(dir)
    expect(legacyLocal.get().onboarding.done).toBe(true)
    expect(isOnboardingModeSelected(legacyLocal.get().onboarding)).toBe(true)
    expect(effectiveDesktopCloudEnabled(legacyLocal.get())).toBe(false)
    expect(effectiveDesktopMarketplaceCatalogEnabled(legacyLocal.get())).toBe(false)

    // 3. Post-onboarding completed in Account mode (before marketplaceCatalog existed).
    await save({
      version: 1,
      initialSetup: { done: true },
      onboarding: { done: true, step: 'agents' },
      cloud: { enabled: true },
    })
    const completedAccount = await SettingsStore.load(dir)
    expect(completedAccount.get().onboarding).toEqual({ done: true, step: 'agents' })
    expect(isOnboardingModeSelected(completedAccount.get().onboarding)).toBe(true)
    expect(effectiveDesktopCloudEnabled(completedAccount.get())).toBe(true)
    expect(effectiveDesktopMarketplaceCatalogEnabled(completedAccount.get())).toBe(true)

    // 4. Post-onboarding completed in Local mode (before marketplaceCatalog existed).
    await save({
      version: 1,
      initialSetup: { done: true },
      onboarding: { done: true, step: 'agents' },
      cloud: { enabled: false },
    })
    const completedLocal = await SettingsStore.load(dir)
    expect(completedLocal.get().onboarding).toEqual({ done: true, step: 'agents' })
    expect(isOnboardingModeSelected(completedLocal.get().onboarding)).toBe(true)
    expect(effectiveDesktopCloudEnabled(completedLocal.get())).toBe(false)
    expect(effectiveDesktopMarketplaceCatalogEnabled(completedLocal.get())).toBe(false)

    // 5. Post-onboarding completed in Local mode with opt-in public Marketplace catalog.
    await save({
      version: 1,
      onboarding: { done: true, step: 'agents' },
      cloud: { enabled: false, marketplaceCatalog: true },
    })
    const completedLocalCatalog = await SettingsStore.load(dir)
    expect(isOnboardingModeSelected(completedLocalCatalog.get().onboarding)).toBe(true)
    expect(effectiveDesktopCloudEnabled(completedLocalCatalog.get())).toBe(false)
    expect(effectiveDesktopMarketplaceCatalogEnabled(completedLocalCatalog.get())).toBe(true)

    // 6. Post-onboarding completed with omitted step and cloud section.
    await save({ version: 1, onboarding: { done: true } })
    const completedMinimal = await SettingsStore.load(dir)
    expect(completedMinimal.get().onboarding).toEqual({ done: true, step: 'welcome' })
    expect(isOnboardingModeSelected(completedMinimal.get().onboarding)).toBe(true)
    expect(effectiveDesktopCloudEnabled(completedMinimal.get())).toBe(true)

    // 7. Newer-version settings file (read-only) with onboarding done.
    await save({
      version: 2,
      onboarding: { done: true, step: 'agents' },
      cloud: { enabled: false },
    })
    const newerVersion = await SettingsStore.load(dir)
    expect(newerVersion.get().onboarding).toEqual({ done: true, step: 'agents' })
    expect(isOnboardingModeSelected(newerVersion.get().onboarding)).toBe(true)
    expect(effectiveDesktopCloudEnabled(newerVersion.get())).toBe(false)
  })

  it('defaults cloud.marketplaceCatalog to false on fresh and upgraded installs and preserves it across cloud toggles', async () => {
    // Fresh install defaults to cloud on, marketplaceCatalog off.
    const fresh = await SettingsStore.load(dir)
    expect(fresh.get().cloud).toEqual({ enabled: true, marketplaceCatalog: false })
    expect(hostSettings(fresh.get(), 'en').marketplaceCatalog).toBe(true)

    // Upgraded settings file with cloud.enabled=false and no marketplaceCatalog key defaults to false.
    await save({ version: 1, initialSetup: { done: true }, cloud: { enabled: false } })
    const upgraded = await SettingsStore.load(dir)
    expect(upgraded.get().cloud).toEqual({ enabled: false, marketplaceCatalog: false })
    expect(hostSettings(upgraded.get(), 'en').marketplaceCatalog).toBe(false)

    // Turning on marketplaceCatalog in Local mode persists and flips hostSettings().marketplaceCatalog.
    upgraded.update({ cloud: { marketplaceCatalog: true } })
    expect(upgraded.get().cloud).toEqual({ enabled: false, marketplaceCatalog: true })
    expect(hostSettings(upgraded.get(), 'en').marketplaceCatalog).toBe(true)

    // Turning cloud back on keeps the stored marketplaceCatalog preference intact.
    upgraded.update({ cloud: { enabled: true } })
    expect(upgraded.get().cloud).toEqual({ enabled: true, marketplaceCatalog: true })
    expect(hostSettings(upgraded.get(), 'en').marketplaceCatalog).toBe(true)
    await upgraded.flush()

    const reloaded = await SettingsStore.load(dir)
    expect(reloaded.get().cloud).toEqual({ enabled: true, marketplaceCatalog: true })

    // Invalid types are rejected in patches and fall back to false on disk.
    expect(() => validateSettingsPatch({ cloud: { marketplaceCatalog: 'yes' } })).toThrow()
    await save({ version: 1, cloud: { enabled: false, marketplaceCatalog: 1 } })
    const bad = await SettingsStore.load(dir)
    expect(bad.get().cloud).toEqual({ enabled: false, marketplaceCatalog: false })
  })

  it('falls back to the defaults for values it does not know', async () => {
    await save({ version: 1, onboarding: { done: 'no', step: 'nowhere' }, cloud: { enabled: 0 } })
    const store = await SettingsStore.load(dir)
    expect(store.get().onboarding).toEqual({ done: false, step: 'welcome' })
    expect(store.get().cloud.enabled).toBe(true)
  })
})

describe('the last used agent', () => {
  it('starts new sessions while no default agent was ever set, and never replaces a chosen one', async () => {
    await save({ version: 1, general: { defaultAgent: null } })
    const unset = await SettingsStore.load(dir)
    expect(startingAgent(unset.get().general)).toBeNull()
    unset.agentUsed('codex~work')
    expect(hostSettings(unset.get(), 'en').defaultAgent).toBe('codex~work')
    await unset.flush()
    expect((await SettingsStore.load(dir)).get().general.lastUsedAgent).toBe('codex~work')

    await save({ version: 1, general: { defaultAgent: 'claude-code' } })
    const chosen = await SettingsStore.load(dir)
    const { general } = chosen.agentUsed('codex')
    expect(general.defaultAgent).toBe('claude-code')
    expect(startingAgent(general)).toBe('claude-code')
    await chosen.flush()
  })

  it('asks each time once the user chose that, and takes nothing but an agent id', async () => {
    const store = await SettingsStore.load(dir)
    store.agentUsed('codex')
    store.agentUsed({ id: 'claude-code' })
    store.agentUsed('not an agent')
    expect(store.get().general.lastUsedAgent).toBe('codex')
    store.update({ general: defaultAgentPatch('ask', store.get().general) })
    expect(startingAgent(store.get().general)).toBeNull()
    store.update({ general: defaultAgentPatch('last', store.get().general) })
    expect(startingAgent(store.get().general)).toBe('codex')
    expect(() => validateSettingsPatch({ general: { defaultAgentUnset: 'other' } })).toThrow()
    await store.flush()
  })

  it('is kept by each computer for itself, and an older one goes on asking', () => {
    const here = mergeSettings(DEFAULT_SETTINGS, { general: { lastUsedAgent: 'codex' } })
    const there = mergeSettings(DEFAULT_SETTINGS, { general: { lastUsedAgent: 'pi' } })
    const shown = withHostSettings(here, hostSettingsPart(there))
    expect(startingAgent(shown.general)).toBe('pi')
    expect(startingAgent(here.general)).toBe('codex')

    const older = hostSettingsPart(there)
    delete older.general.defaultAgentUnset
    delete older.general.lastUsedAgent
    const { general } = withHostSettings(here, older)
    expect(startingAgent(general)).toBeNull()
    expect(defaultAgentPatch('ask', general)).toEqual({ defaultAgent: null })
  })
})

describe('adding the agents the first start found', () => {
  it('adds the default agents in the list order and records them once', async () => {
    const store = await SettingsStore.load(dir)
    const next = store.firstStart(['codex', 'not-a-harness', 'claude-code', 'codex'])
    expect(next.initialSetup).toEqual({ done: true })
    expect(next.agents['claude-code']).toEqual({ enabled: true })
    expect(next.agents.codex).toEqual({ enabled: true })
    expect(store.firstStart(['opencode']).agents.opencode).toBeUndefined()
    await store.flush()
  })

  it('starts with the first agent added until the user uses another, when none is chosen', async () => {
    const store = await SettingsStore.load(dir)
    const { general } = store.firstStart(['codex', 'claude-code'])
    expect(general.defaultAgent).toBeNull()
    expect(startingAgent(general)).toBe('claude-code')
    expect(startingAgent(store.agentUsed('codex').general)).toBe('codex')
    await store.flush()
  })

  it('keeps a default agent that was chosen', async () => {
    await save({
      version: 1,
      initialSetup: { done: false },
      general: { defaultAgent: 'pi' },
    })
    const store = await SettingsStore.load(dir)
    expect(store.firstStart(['claude-code']).general.defaultAgent).toBe('pi')
    await store.flush()
  })

  it('is done even when it found nothing', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.firstStart([]).initialSetup).toEqual({ done: true })
    await store.flush()
  })

  it('adds every harness whose own program was found, npm packages included', async () => {
    const store = await SettingsStore.load(dir)
    const next = store.firstStart(['deepseek', 'gemini', 'opencode'])
    expect(next.agents.deepseek).toEqual({ enabled: true })
    expect(next.agents.gemini).toEqual({ enabled: true })
    expect(next.agents.opencode).toEqual({ enabled: true })
    expect(startingAgent(next.general)).toBe('opencode')
    await store.flush()
  })

  it('never adds the development agent, which needs no adding', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.firstStart(['fake-agent']).agents['fake-agent']).toBeUndefined()
    await store.flush()
  })

  it('adds Antigravity, which runs the user agy, after the others', async () => {
    const store = await SettingsStore.load(dir)
    const next = store.firstStart(['antigravity', 'codex'])
    expect(next.agents.antigravity).toEqual({ enabled: true })
    expect(startingAgent(next.general)).toBe('codex')
    await store.flush()
  })

  it('leaves a harness the user removed before as it is', async () => {
    await save({
      version: 1,
      initialSetup: { done: false },
      agents: { codex: { enabled: false } },
    })
    const store = await SettingsStore.load(dir)
    const next = store.firstStart(['claude-code', 'codex'])
    expect(next.agents['claude-code']).toEqual({ enabled: true })
    expect(next.agents.codex).toEqual({ enabled: false })
    await store.flush()
  })
})

describe('where worktrees go', () => {
  it('puts them beside each project until a folder is chosen', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().git.worktreeRoot).toBeNull()
  })

  it('keeps an absolute folder and drops anything else on load', async () => {
    const root = join(dir, 'worktrees')
    await save({ version: 1, git: { backgroundFetch: true, worktreeRoot: root } })
    expect((await SettingsStore.load(dir)).get().git).toEqual({
      backgroundFetch: true,
      worktreeRoot: root,
      newSessionWorkspace: 'local',
      autoFixMaxFailures: 3,
    })
    await save({ version: 1, git: { newSessionWorkspace: 'worktree' } })
    expect((await SettingsStore.load(dir)).get().git.newSessionWorkspace).toBe('worktree')
    await save({ version: 1, git: { newSessionWorkspace: 'remember' } })
    expect((await SettingsStore.load(dir)).get().git.newSessionWorkspace).toBe('remember')
    for (const badPolicy of ['inherit', 'always', '', null, 42]) {
      await save({ version: 1, git: { newSessionWorkspace: badPolicy } })
      expect((await SettingsStore.load(dir)).get().git.newSessionWorkspace).toBe('local')
    }
    expect(validateSettingsPatch({ git: { newSessionWorkspace: 'worktree' } })).toEqual({
      git: { newSessionWorkspace: 'worktree' },
    })
    expect(validateSettingsPatch({ git: { newSessionWorkspace: 'remember' } })).toEqual({
      git: { newSessionWorkspace: 'remember' },
    })
    expect(validateSettingsPatch({ git: { newSessionWorkspace: 'local' } })).toEqual({
      git: { newSessionWorkspace: 'local' },
    })
    for (const badPolicy of ['inherit', 'auto', '', null, 3]) {
      expect(() => validateSettingsPatch({ git: { newSessionWorkspace: badPolicy } })).toThrow()
    }
    expect(validateSettingsPatch({ git: { autoFixMaxFailures: 5 } })).toEqual({
      git: { autoFixMaxFailures: 5 },
    })
    for (const badLimit of [0, 21, 2.5, '3', null]) {
      expect(() => validateSettingsPatch({ git: { autoFixMaxFailures: badLimit } })).toThrow()
    }
    for (const bad of ['relative/worktrees', '', 7, `${root}\0x`]) {
      await save({ version: 1, git: { worktreeRoot: bad } })
      expect((await SettingsStore.load(dir)).get().git.worktreeRoot).toBeNull()
    }
  })

  it('takes an absolute folder or null in a change and refuses the rest', () => {
    const root = join(dir, 'worktrees')
    expect(validateSettingsPatch({ git: { worktreeRoot: root } })).toEqual({
      git: { worktreeRoot: root },
    })
    expect(validateSettingsPatch({ git: { worktreeRoot: null } })).toEqual({
      git: { worktreeRoot: null },
    })
    for (const bad of ['relative', '', 3, `${root}\0x`]) {
      expect(() => validateSettingsPatch({ git: { worktreeRoot: bad } })).toThrow()
    }
  })
})

describe('the mode new sessions start in', () => {
  const modes = {
    'claude-code': 'bypassPermissions',
    codex: 'agent-full-access',
    deepseek: 'danger-full-access',
    antigravity: 'dangerously-skip-permissions',
  }

  it('keeps any mode the user chose on load, full access included', async () => {
    await save({ version: 1, startModes: { ...modes, opencode: 'build' } })
    expect((await SettingsStore.load(dir)).get().startModes).toEqual(modes)
  })

  it('takes full access in a change, and refuses an agent that takes no mode', () => {
    expect(validateSettingsPatch({ startModes: modes })).toEqual({ startModes: modes })
    expect(validateSettingsPatch({ startModes: { codex: null } })).toEqual({
      startModes: { codex: null },
    })
    for (const bad of [{ opencode: 'build' }, { codex: '' }, { codex: 7 }]) {
      expect(() => validateSettingsPatch({ startModes: bad })).toThrow()
    }
  })
})

describe('per-agent atLimit rules', () => {
  it('defaults to empty, validates untrusted patches, preserves steps across mode changes, and clears with null', () => {
    expect(DEFAULT_SETTINGS.atLimit).toEqual({})
    expect(hostSettings(DEFAULT_SETTINGS, 'en').atLimit).toEqual({})

    const rule = {
      mode: 'swap' as const,
      to: [
        { agent: 'claude-code' as const, model: 'claude-opus-4-6' },
        { agent: 'antigravity' as const, model: 'gemini-4-neon', effort: 'high' },
      ],
    }
    expect(validateSettingsPatch({ atLimit: { codex: rule } })).toEqual({
      atLimit: { codex: rule },
    })
    expect(validateSettingsPatch({ atLimit: { codex: null } })).toEqual({
      atLimit: { codex: null },
    })

    const badPatches: unknown[] = [
      'wait',
      { codex: { mode: 'unknown', to: [] } },
      { codex: { mode: 'swap', to: 'bad' } },
      { codex: { mode: 'swap', to: [{ agent: 'codex' }] } },
      {
        codex: {
          mode: 'swap',
          to: [{ agent: 'claude-code' }, { agent: 'claude-code' }],
        },
      },
      { codex: { mode: 'swap', to: [{ agent: 'claude-code', model: '' }] } },
      { codex: { mode: 'swap', to: [{ agent: 'claude-code', model: 'm'.repeat(257) }] } },
      { codex: { mode: 'swap', to: [{ agent: 'claude-code', effort: 'e'.repeat(65) }] } },
      { codex: { mode: 'swap', to: [{ agent: 'claude-code', extra: 1 }] } },
      { codex: { mode: 'wait', to: [], extra: 1 } },
      {
        codex: {
          mode: 'swap',
          to: Array.from({ length: 33 }, (_, i) => ({ agent: `codex~${i}` })),
        },
      },
    ]
    for (const bad of badPatches) {
      expect(() => validateSettingsPatch({ atLimit: bad })).toThrow()
    }

    const withSwap = mergeSettings(DEFAULT_SETTINGS, { atLimit: { codex: rule } })
    expect(withSwap.atLimit.codex).toEqual(rule)
    const switchedToWait = mergeSettings(withSwap, {
      atLimit: { codex: { mode: 'wait', to: rule.to } },
    })
    expect(switchedToWait.atLimit.codex).toEqual({ mode: 'wait', to: rule.to })
    const cleared = mergeSettings(switchedToWait, { atLimit: { codex: null } })
    expect(cleared.atLimit.codex).toBeUndefined()
  })

  it('reads stored rules leniently from disk and drops invalid entries', async () => {
    await save({
      version: 1,
      atLimit: {
        codex: {
          mode: 'swap',
          to: [
            { agent: 'codex' },
            { agent: 'claude-code', model: 'claude-opus-4-6' },
            { agent: 'claude-code', model: 'duplicate' },
          ],
        },
        badAgent: { mode: 'wait', to: [] },
      },
    })
    expect((await SettingsStore.load(dir)).get().atLimit).toEqual({
      codex: { mode: 'swap', to: [{ agent: 'claude-code', model: 'claude-opus-4-6' }] },
    })
  })

  it('removes a deleted agent from its own rule and out of every other agent steps', () => {
    const withAdded = mergeSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        addedAgents: [{ id: 'codex~work', name: 'Codex Work', configDir: '/tmp/c', created: true }],
      },
      {
        atLimit: {
          'codex~work': { mode: 'stop', to: [] },
          codex: { mode: 'swap', to: [{ agent: 'codex~work' }] },
          'claude-code': {
            mode: 'swap',
            to: [
              { agent: 'codex~work', model: 'gpt-5.4' },
              { agent: 'codex', model: 'gpt-5.4' },
            ],
          },
        },
      },
    )
    const afterRemove = withoutAgent(withAdded, 'codex~work')
    expect(afterRemove.atLimit['codex~work']).toBeUndefined()
    expect(afterRemove.atLimit.codex).toEqual({ mode: 'wait', to: [] })
    expect(afterRemove.atLimit['claude-code']).toEqual({
      mode: 'swap',
      to: [{ agent: 'codex', model: 'gpt-5.4' }],
    })
  })

  it('splits to host, flows through hostSettingsPart, and hides on older hosts omitting atLimit', () => {
    const patch = { atLimit: { codex: { mode: 'stop' as const, to: [] } } }
    expect(splitSettingsPatch(patch)).toEqual({ host: patch, client: null })
    const host = mergeSettings(DEFAULT_SETTINGS, patch)
    const part = hostSettingsPart(host)
    expect(part.atLimit).toEqual(patch.atLimit)
    expect(withHostSettings(structuredClone(DEFAULT_SETTINGS), part).atLimit).toEqual(patch.atLimit)
    const olderPart = { ...part }
    delete olderPart.atLimit
    expect(withHostSettings(structuredClone(DEFAULT_SETTINGS), olderPart).atLimit).toBeUndefined()
  })
})

describe('the model of lightweight tasks', () => {
  const pinned = { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' }

  it('picks a small model until another is chosen, and keeps a valid choice on load', async () => {
    expect((await SettingsStore.load(dir)).get().general.lightModel).toEqual({ mode: 'small' })
    for (const choice of [{ mode: 'session' }, pinned]) {
      await save({ version: 1, general: { lightModel: choice } })
      expect((await SettingsStore.load(dir)).get().general.lightModel).toEqual(choice)
    }
  })

  const bad = [
    'small',
    { mode: 'other' },
    { mode: 'small', agentId: 'codex' },
    { mode: 'pinned', agentId: 'codex' },
    { mode: 'pinned', agentId: 'not an agent', model: 'm' },
    { mode: 'pinned', agentId: 'codex', model: ' ' },
    { mode: 'pinned', agentId: 'codex', model: 'm\0' },
    { mode: 'pinned', agentId: 'codex', model: 'm'.repeat(201) },
    { ...pinned, extra: true },
  ]

  it('drops anything else on load', async () => {
    for (const choice of bad) {
      await save({ version: 1, general: { lightModel: choice } })
      expect((await SettingsStore.load(dir)).get().general.lightModel).toEqual({ mode: 'small' })
    }
  })

  it('takes one of the three in a change, replaced whole, and refuses the rest', () => {
    const patch = validateSettingsPatch({ general: { lightModel: pinned } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.general.lightModel).toEqual(pinned)
    const back = mergeSettings(
      next,
      validateSettingsPatch({ general: { lightModel: { mode: 'session' } } }),
    )
    expect(back.general.lightModel).toEqual({ mode: 'session' })
    for (const choice of bad) {
      expect(() => validateSettingsPatch({ general: { lightModel: choice } })).toThrow()
    }
  })

  it('is kept by the host and reaches its agent host', () => {
    expect(splitSettingsPatch({ general: { lightModel: { mode: 'session' } } })).toEqual({
      host: { general: { lightModel: { mode: 'session' } } },
      client: null,
    })
    const settings = mergeSettings(DEFAULT_SETTINGS, {
      general: { lightModel: { mode: 'session' } },
    })
    expect(hostSettings(settings, 'en').lightModel).toEqual({ mode: 'session' })
  })
})

describe('the dedicated model for thinking translations (#3485)', () => {
  const pinned = { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' } as const

  it('defaults to following the lightweight model and keeps a valid choice on load', async () => {
    expect(DEFAULT_SETTINGS.general.thinkingTranslationModel).toEqual({ mode: 'follow' })
    expect((await SettingsStore.load(dir)).get().general.thinkingTranslationModel).toEqual({
      mode: 'follow',
    })
    for (const choice of [{ mode: 'follow' }, pinned]) {
      await save({ version: 1, general: { thinkingTranslationModel: choice } })
      expect((await SettingsStore.load(dir)).get().general.thinkingTranslationModel).toEqual(choice)
    }
  })

  const bad = [
    'follow',
    null,
    { mode: 'small' },
    { mode: 'session' },
    { mode: 'other' },
    { mode: 'follow', agentId: 'codex' },
    { mode: 'pinned', agentId: 'codex' },
    { mode: 'pinned', agentId: 'not an agent', model: 'm' },
    { mode: 'pinned', agentId: 'codex', model: ' ' },
    { mode: 'pinned', agentId: 'codex', model: 'm\0' },
    { mode: 'pinned', agentId: 'codex', model: 'm'.repeat(201) },
    { ...pinned, extra: true },
  ]

  it('drops invalid values on load and rejects them in patches', async () => {
    for (const choice of bad) {
      await save({ version: 1, general: { thinkingTranslationModel: choice } })
      expect((await SettingsStore.load(dir)).get().general.thinkingTranslationModel).toEqual({
        mode: 'follow',
      })
      expect(() =>
        validateSettingsPatch({ general: { thinkingTranslationModel: choice } }),
      ).toThrow()
    }
  })

  it('replaces whole in patches, syncs through hostSettings and falls back for older hosts', () => {
    const patch = validateSettingsPatch({ general: { thinkingTranslationModel: pinned } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.general.thinkingTranslationModel).toEqual(pinned)
    expect(splitSettingsPatch({ general: { thinkingTranslationModel: pinned } })).toEqual({
      host: { general: { thinkingTranslationModel: pinned } },
      client: null,
    })
    expect(hostSettings(next, 'en').thinkingTranslationModel).toEqual(pinned)

    const part = hostSettingsPart(next)
    expect(part.general.thinkingTranslationModel).toEqual(pinned)
    expect(withHostSettings(DEFAULT_SETTINGS, part).general.thinkingTranslationModel).toEqual(
      pinned,
    )

    // Older hosts that omit thinkingTranslationModel fall back cleanly to follow.
    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.general.thinkingTranslationModel
    expect(withHostSettings(next, olderPart).general.thinkingTranslationModel).toEqual({
      mode: 'follow',
    })

    const back = mergeSettings(
      next,
      validateSettingsPatch({ general: { thinkingTranslationModel: { mode: 'follow' } } }),
    )
    expect(back.general.thinkingTranslationModel).toEqual({ mode: 'follow' })
  })

  it('resets back to follow when the overridden agent is removed', () => {
    const withDefaultPinned = mergeSettings(
      mergeSettings(DEFAULT_SETTINGS, { agents: { codex: { enabled: true } } }),
      { general: { thinkingTranslationModel: pinned } },
    )
    expect(withoutAgent(withDefaultPinned, 'codex').general.thinkingTranslationModel).toEqual({
      mode: 'follow',
    })

    const withAdded = withAddedAgent(DEFAULT_SETTINGS, {
      id: 'codex~fast',
      name: 'Fast Codex',
      configDir: '/tmp/codex-fast',
      created: true,
    })
    const withAddedPinned = mergeSettings(withAdded, {
      general: {
        thinkingTranslationModel: {
          mode: 'pinned',
          agentId: 'codex~fast',
          model: 'gpt-5.5-mini',
        },
      },
    })
    expect(withoutAgent(withAddedPinned, 'codex~fast').general.thinkingTranslationModel).toEqual({
      mode: 'follow',
    })

    // Removing an unrelated agent preserves the dedicated override.
    const withOther = withAddedAgent(withAddedPinned, {
      id: 'claude-code~alt',
      name: 'Alt Claude',
      configDir: '/tmp/claude-alt',
      created: true,
    })
    expect(withoutAgent(withOther, 'claude-code~alt').general.thinkingTranslationModel).toEqual({
      mode: 'pinned',
      agentId: 'codex~fast',
      model: 'gpt-5.5-mini',
    })
  })
})

describe('upstream English title localization setting (#3630)', () => {
  it('defaults to true, persists valid booleans, and rejects invalid values', async () => {
    expect(DEFAULT_SETTINGS.general.localizeUpstreamTitles).toBe(true)
    expect((await SettingsStore.load(dir)).get().general.localizeUpstreamTitles).toBe(true)

    await save({ version: 1, general: { localizeUpstreamTitles: false } })
    expect((await SettingsStore.load(dir)).get().general.localizeUpstreamTitles).toBe(false)

    for (const bad of ['yes', 1, null, {}]) {
      await save({ version: 1, general: { localizeUpstreamTitles: bad } })
      expect((await SettingsStore.load(dir)).get().general.localizeUpstreamTitles).toBe(true)
      expect(() => validateSettingsPatch({ general: { localizeUpstreamTitles: bad } })).toThrow()
    }
  })

  it('syncs as a host setting and falls back cleanly for older hosts', () => {
    const patch = validateSettingsPatch({ general: { localizeUpstreamTitles: false } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.general.localizeUpstreamTitles).toBe(false)
    expect(splitSettingsPatch({ general: { localizeUpstreamTitles: false } })).toEqual({
      host: { general: { localizeUpstreamTitles: false } },
      client: null,
    })
    expect(hostSettings(next, 'zh-CN').localizeUpstreamTitles).toBe(false)

    const part = hostSettingsPart(next)
    expect(part.general.localizeUpstreamTitles).toBe(false)
    expect(withHostSettings(DEFAULT_SETTINGS, part).general.localizeUpstreamTitles).toBe(false)

    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.general.localizeUpstreamTitles
    expect(withHostSettings(next, olderPart).general.localizeUpstreamTitles).toBe(true)
  })

  it('preserves stored localizeUpstreamTitles value when toggling sessionTitles off and back on (#6630)', async () => {
    const store = await SettingsStore.load(dir)
    await store.update({ general: { sessionTitles: true, localizeUpstreamTitles: true } })
    await store.update({ general: { sessionTitles: false } })
    expect(store.get().general.sessionTitles).toBe(false)
    expect(store.get().general.localizeUpstreamTitles).toBe(true)

    await store.update({ general: { sessionTitles: true } })
    expect(store.get().general.sessionTitles).toBe(true)
    expect(store.get().general.localizeUpstreamTitles).toBe(true)

    await store.update({ general: { localizeUpstreamTitles: false } })
    await store.update({ general: { sessionTitles: false } })
    expect(store.get().general.localizeUpstreamTitles).toBe(false)

    await store.update({ general: { sessionTitles: true } })
    expect(store.get().general.localizeUpstreamTitles).toBe(false)
  })
})

describe('autoArchiveFinishedSessions setting', () => {
  it('defaults to true, persists false, and falls back to true for older hosts', async () => {
    expect(DEFAULT_SETTINGS.general.autoArchiveFinishedSessions).toBe(true)
    expect((await SettingsStore.load(dir)).get().general.autoArchiveFinishedSessions).toBe(true)

    await save({ version: 1, general: { autoArchiveFinishedSessions: false } })
    expect((await SettingsStore.load(dir)).get().general.autoArchiveFinishedSessions).toBe(false)

    const patch = validateSettingsPatch({ general: { autoArchiveFinishedSessions: false } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.general.autoArchiveFinishedSessions).toBe(false)
    expect(hostSettings(next, 'zh-CN').autoArchiveFinishedSessions).toBe(false)

    const part = hostSettingsPart(next)
    expect(part.general.autoArchiveFinishedSessions).toBe(false)
    expect(withHostSettings(DEFAULT_SETTINGS, part).general.autoArchiveFinishedSessions).toBe(false)

    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.general.autoArchiveFinishedSessions
    expect(withHostSettings(next, olderPart).general.autoArchiveFinishedSessions).toBe(true)
  })
})

describe('autoResumeAfterUpdate setting (#3710)', () => {
  it('defaults to true, validates/persists false, exposes host settings and catalog entry', async () => {
    expect(DEFAULT_SETTINGS.general.autoResumeAfterUpdate).toBe(true)
    expect((await SettingsStore.load(dir)).get().general.autoResumeAfterUpdate).toBe(true)

    await save({ version: 1, general: { autoResumeAfterUpdate: false } })
    expect((await SettingsStore.load(dir)).get().general.autoResumeAfterUpdate).toBe(false)

    const patch = validateSettingsPatch({ general: { autoResumeAfterUpdate: false } })
    expect(patch).toEqual({ general: { autoResumeAfterUpdate: false } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.general.autoResumeAfterUpdate).toBe(false)
    expect(hostSettings(next, 'zh-CN').autoResumeAfterUpdate).toBe(false)
    expect(splitSettingsPatch(patch)).toEqual({ host: patch, client: null })

    const part = hostSettingsPart(next)
    expect(part.general.autoResumeAfterUpdate).toBe(false)
    expect(withHostSettings(DEFAULT_SETTINGS, part).general.autoResumeAfterUpdate).toBe(false)

    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.general.autoResumeAfterUpdate
    expect(withHostSettings(next, olderPart).general.autoResumeAfterUpdate).toBe(true)

    const entry = CATALOG['general.auto-resume-after-update']
    expect(entry.section).toBe('general')
    expect(entry.part).toBe('host')
    expect(entry.kind).toBe('switch')
    expect(entry.get?.(DEFAULT_SETTINGS, null)).toBe(true)
    expect(entry.patch?.(false, DEFAULT_SETTINGS, null)).toEqual({
      general: { autoResumeAfterUpdate: false },
    })

    for (const bad of ['false', 0, null, []]) {
      expect(() => validateSettingsPatch({ general: { autoResumeAfterUpdate: bad } })).toThrow()
    }
  })
})

describe('custom session title naming constraints setting (#3815)', () => {
  const sample = '始终使用简体中文，12 字以内，保留英文技术词'

  it('defaults to empty, persists valid constraints, and rejects invalid values', async () => {
    expect(DEFAULT_SETTINGS.general.sessionTitleConstraints).toBe('')
    expect((await SettingsStore.load(dir)).get().general.sessionTitleConstraints).toBe('')

    await save({ version: 1, general: { sessionTitleConstraints: sample } })
    expect((await SettingsStore.load(dir)).get().general.sessionTitleConstraints).toBe(sample)

    await save({ version: 1, general: { sessionTitleConstraints: '' } })
    expect((await SettingsStore.load(dir)).get().general.sessionTitleConstraints).toBe('')

    for (const bad of [
      null,
      42,
      true,
      {},
      ' padded ',
      'line 1\nline 2',
      'tab\there',
      'null\u0000byte',
      'x'.repeat(501),
    ]) {
      await save({ version: 1, general: { sessionTitleConstraints: bad } })
      expect((await SettingsStore.load(dir)).get().general.sessionTitleConstraints).toBe('')
      expect(() => validateSettingsPatch({ general: { sessionTitleConstraints: bad } })).toThrow()
    }
  })

  it('syncs as a host setting and falls back cleanly for older hosts', () => {
    const patch = validateSettingsPatch({ general: { sessionTitleConstraints: sample } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.general.sessionTitleConstraints).toBe(sample)
    expect(splitSettingsPatch({ general: { sessionTitleConstraints: sample } })).toEqual({
      host: { general: { sessionTitleConstraints: sample } },
      client: null,
    })
    expect(hostSettings(next, 'zh-CN').sessionTitleConstraints).toBe(sample)

    const part = hostSettingsPart(next)
    expect(part.general.sessionTitleConstraints).toBe(sample)
    expect(withHostSettings(DEFAULT_SETTINGS, part).general.sessionTitleConstraints).toBe(sample)

    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.general.sessionTitleConstraints
    expect(withHostSettings(next, olderPart).general.sessionTitleConstraints).toBe('')
  })
})

describe('custom scratch session root setting (#4565)', () => {
  const validRoot = join(tmpdir(), 'kettu-custom-scratch')

  afterEach(() => {
    setLocale('en')
  })

  it('defaults to null, persists valid paths, and rejects unsafe paths with localized en/zh-CN errors', async () => {
    expect(DEFAULT_SETTINGS.general.scratchRoot).toBeNull()
    expect((await SettingsStore.load(dir)).get().general.scratchRoot).toBeNull()
    expect(CATALOG['advanced.scratch-root']?.kind).toBe('path')
    expect(CATALOG['advanced.scratch-root']?.section).toBe('storage')

    await save({ version: 1, general: { scratchRoot: validRoot } })
    expect((await SettingsStore.load(dir)).get().general.scratchRoot).toBe(validRoot)
    expect(
      CATALOG['advanced.scratch-root']?.get?.((await SettingsStore.load(dir)).get(), null),
    ).toBe(validRoot)

    expect(validateSettingsPatch({ general: { scratchRoot: validRoot } })).toEqual({
      general: { scratchRoot: validRoot },
    })
    expect(validateSettingsPatch({ general: { scratchRoot: null } })).toEqual({
      general: { scratchRoot: null },
    })

    const platformRoot = process.platform === 'win32' ? 'C:\\' : '/'
    const invalidCases: Array<{ input: unknown; en: RegExp; zh: RegExp }> = [
      { input: platformRoot, en: /root directory/i, zh: /根目录/ },
      { input: '~', en: /home directory/i, zh: /主目录/ },
      { input: homedir(), en: /home directory/i, zh: /主目录/ },
      { input: 'relative/scratch', en: /absolute path/i, zh: /绝对路径/ },
      { input: `${validRoot}/../escape`, en: /\.\./, zh: /\.\.|穿越/ },
      { input: `${validRoot}\0bad`, en: /control characters/i, zh: /控制字符/ },
      { input: '', en: /absolute folder path/i, zh: /绝对路径/ },
    ]

    for (const item of invalidCases) {
      await save({ version: 1, general: { scratchRoot: item.input } })
      expect((await SettingsStore.load(dir)).get().general.scratchRoot).toBeNull()

      setLocale('en')
      expect(() => validateSettingsPatch({ general: { scratchRoot: item.input } })).toThrow(item.en)

      setLocale('zh-CN')
      expect(() => validateSettingsPatch({ general: { scratchRoot: item.input } })).toThrow(item.zh)
    }
  })

  it('rejects regular files and symlinks pointing to home/root on disk', async () => {
    const filePath = join(dir, 'plain-file')
    await writeFile(filePath, 'x', 'utf8')
    setLocale('en')
    await expect(assertSafeScratchRootOnDisk(filePath)).rejects.toThrow(/not a folder/i)
    setLocale('zh-CN')
    await expect(assertSafeScratchRootOnDisk(filePath)).rejects.toThrow(/不是文件夹/)

    if (process.platform !== 'win32') {
      const homeLink = join(dir, 'link-to-home')
      await symlink(homedir(), homeLink)
      setLocale('zh-CN')
      await expect(assertSafeScratchRootOnDisk(homeLink)).rejects.toThrow(/主目录/)

      const rootLink = join(dir, 'link-to-root')
      await symlink('/', rootLink)
      setLocale('en')
      await expect(assertSafeScratchRootOnDisk(rootLink)).rejects.toThrow(/system root/i)
    }

    const okDir = join(dir, 'valid-sub')
    await mkdir(okDir, { recursive: true })
    await expect(assertSafeScratchRootOnDisk(okDir)).resolves.toBeUndefined()
    await expect(assertSafeScratchRootOnDisk(null)).resolves.toBeUndefined()
  })

  it('syncs as a host setting and falls back to null for older hosts', () => {
    const patch = validateSettingsPatch({ general: { scratchRoot: validRoot } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.general.scratchRoot).toBe(validRoot)
    expect(splitSettingsPatch({ general: { scratchRoot: validRoot } })).toEqual({
      host: { general: { scratchRoot: validRoot } },
      client: null,
    })
    expect(hostSettings(next, 'zh-CN').scratchRoot).toBe(validRoot)

    const part = hostSettingsPart(next)
    expect(part.general.scratchRoot).toBe(validRoot)
    expect(withHostSettings(DEFAULT_SETTINGS, part).general.scratchRoot).toBe(validRoot)

    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.general.scratchRoot
    expect(withHostSettings(next, olderPart).general.scratchRoot).toBeNull()
  })

  it('defaults scratchSessionSubdirs to true, syncs as a host setting, and enforces registered-project exclusion in direct mode (#6564)', async () => {
    expect(DEFAULT_SETTINGS.general.scratchSessionSubdirs).toBe(true)
    expect((await SettingsStore.load(dir)).get().general.scratchSessionSubdirs).toBe(true)
    const entry = CATALOG['advanced.scratch-session-subdirs']
    expect(entry?.kind).toBe('switch')
    expect(entry?.section).toBe('storage')
    expect(entry?.part).toBe('host')
    expect(entry?.access).toBe('ask')

    const customDir = join(dir, 'ai-work')
    const workRoot = join(dir, 'work')
    const projectPrimary = join(workRoot, 'app')
    const projectExtraRoot = join(dir, 'extra-root')
    const projectExtra = join(projectExtraRoot, 'lib')
    const insideProject = join(projectPrimary, 'sub')
    await mkdir(customDir, { recursive: true })
    await mkdir(insideProject, { recursive: true })
    await mkdir(projectExtra, { recursive: true })

    await mkdir(join(dir, 'state'), { recursive: true })
    await writeFile(
      join(dir, 'state', 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          {
            path: projectPrimary,
            name: 'app',
            folders: [projectExtra],
            addedAt: 1,
            lastOpenedAt: 1,
          },
        ],
      }),
      'utf8',
    )

    // In isolated mode (scratchSessionSubdirs: true), setting scratchRoot to an ancestor is allowed.
    const isoPatch = validateSettingsPatch({ general: { scratchRoot: workRoot } })
    const isoNext = mergeSettings(DEFAULT_SETTINGS, isoPatch)
    await expect(
      assertSafeScratchSettingsOnDisk(isoNext, isoPatch, { userDataPath: dir }),
    ).resolves.toBeUndefined()

    // Turning off scratchSessionSubdirs on an ancestor of a registered project is rejected (en + zh-CN).
    const disablePatch = validateSettingsPatch({ general: { scratchSessionSubdirs: false } })
    const disableNext = mergeSettings(isoNext, disablePatch)
    setLocale('en')
    await expect(
      assertSafeScratchSettingsOnDisk(disableNext, disablePatch, { userDataPath: dir }),
    ).rejects.toThrow(/ancestor of a registered project/i)
    setLocale('zh-CN')
    await expect(
      assertSafeScratchSettingsOnDisk(disableNext, disablePatch, { userDataPath: dir }),
    ).rejects.toThrow(/祖先目录/)

    // Registered project itself, subfolder inside it, and ancestor of additional project folder are rejected.
    for (const badTarget of [projectPrimary, insideProject]) {
      const p = validateSettingsPatch({
        general: { scratchRoot: badTarget, scratchSessionSubdirs: false },
      })
      const n = mergeSettings(DEFAULT_SETTINGS, p)
      setLocale('en')
      await expect(assertSafeScratchSettingsOnDisk(n, p, { userDataPath: dir })).rejects.toThrow(
        /registered project folder/i,
      )
      setLocale('zh-CN')
      await expect(assertSafeScratchSettingsOnDisk(n, p, { userDataPath: dir })).rejects.toThrow(
        /已注册项目目录/,
      )
    }

    const extraAncestorPatch = validateSettingsPatch({
      general: { scratchRoot: projectExtraRoot, scratchSessionSubdirs: false },
    })
    const extraAncestorNext = mergeSettings(DEFAULT_SETTINGS, extraAncestorPatch)
    setLocale('en')
    await expect(
      assertSafeScratchSettingsOnDisk(extraAncestorNext, extraAncestorPatch, { userDataPath: dir }),
    ).rejects.toThrow(/ancestor of a registered project/i)

    // Disjoint custom directory succeeds in direct mode and propagates through host settings.
    const directPatch = validateSettingsPatch({
      general: { scratchRoot: customDir, scratchSessionSubdirs: false },
    })
    const directNext = mergeSettings(DEFAULT_SETTINGS, directPatch)
    await expect(
      assertSafeScratchSettingsOnDisk(directNext, directPatch, { userDataPath: dir }),
    ).resolves.toBeUndefined()

    expect(splitSettingsPatch({ general: { scratchSessionSubdirs: false } })).toEqual({
      host: { general: { scratchSessionSubdirs: false } },
      client: null,
    })
    expect(hostSettings(directNext, 'en').scratchSessionSubdirs).toBe(false)
    const part = hostSettingsPart(directNext)
    expect(part.general.scratchSessionSubdirs).toBe(false)
    expect(withHostSettings(DEFAULT_SETTINGS, part).general.scratchSessionSubdirs).toBe(false)

    // Older hosts omitting scratchSessionSubdirs fall back to true (isolated subdirs).
    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.general.scratchSessionSubdirs
    expect(withHostSettings(directNext, olderPart).general.scratchSessionSubdirs).toBe(true)
  })
})

describe('workflow default step agent (#3466)', () => {
  const pinned = { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5' } as const
  const pinnedAdded = {
    mode: 'pinned',
    agentId: 'claude-code~work',
    model: 'claude-sonnet-4-6',
  } as const

  const pinnedAgy = { mode: 'pinned', agentId: 'antigravity', model: 'gemini-2.5-pro' } as const
  const pinnedOpenCode = { mode: 'pinned', agentId: 'opencode', model: 'deepseek-r1' } as const

  it('defaults to session and preserves valid choices on load', async () => {
    expect(DEFAULT_SETTINGS.workflow.defaultStepAgent).toEqual({ mode: 'session' })
    expect((await SettingsStore.load(dir)).get().workflow.defaultStepAgent).toEqual({
      mode: 'session',
    })
    for (const choice of [
      { mode: 'auto' },
      { mode: 'session' },
      pinned,
      { ...pinned, effort: 'high' },
      pinnedAdded,
      pinnedAgy,
      pinnedOpenCode,
    ]) {
      await save({ version: 1, workflow: { defaultStepAgent: choice } })
      expect((await SettingsStore.load(dir)).get().workflow.defaultStepAgent).toEqual(choice)
    }
  })

  const bad = [
    'auto',
    null,
    { mode: 'small' },
    { mode: 'follow' },
    { mode: 'auto', agentId: 'codex' },
    { mode: 'session', model: 'gpt-5.5' },
    { mode: 'pinned', agentId: 'codex' },
    { mode: 'pinned', agentId: 'not an agent', model: 'm' },
    { mode: 'pinned', agentId: 'unknown-harness', model: 'm' },
    { mode: 'pinned', agentId: 'codex', model: '' },
    { mode: 'pinned', agentId: 'codex', model: '   ' },
    { mode: 'pinned', agentId: 'codex', model: 'm\0' },
    { mode: 'pinned', agentId: 'codex', model: 'm'.repeat(201) },
    { mode: 'pinned', agentId: 'codex', model: 'm', effort: '' },
    { ...pinned, extra: true },
  ]

  it('drops invalid values on load and rejects them in patches', async () => {
    for (const choice of bad) {
      await save({ version: 1, workflow: { defaultStepAgent: choice } })
      expect((await SettingsStore.load(dir)).get().workflow.defaultStepAgent).toEqual({
        mode: 'session',
      })
      expect(() => validateSettingsPatch({ workflow: { defaultStepAgent: choice } })).toThrow()
    }
  })

  it('replaces whole in patches, syncs to hostSettings and falls back for older hosts', () => {
    const withLimit = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({ workflow: { maxWorkingSteps: 4 } }),
    )
    const next = mergeSettings(
      withLimit,
      validateSettingsPatch({ workflow: { defaultStepAgent: pinned } }),
    )
    expect(next.workflow).toEqual({
      enabled: true,
      maxWorkingSteps: 4,
      defaultStepAgent: pinned,
      customModels: {},
      customModelTiers: {},
    })
    expect(splitSettingsPatch({ workflow: { defaultStepAgent: { mode: 'session' } } })).toEqual({
      host: { workflow: { defaultStepAgent: { mode: 'session' } } },
      client: null,
    })
    expect(hostSettings(next, 'en').workflow).toEqual({
      enabled: true,
      maxWorkingSteps: 4,
      defaultStepAgent: pinned,
      customModels: {},
      customModelTiers: {},
    })

    const part = hostSettingsPart(next)
    expect(part.workflow.defaultStepAgent).toEqual(pinned)
    expect(withHostSettings(DEFAULT_SETTINGS, part).workflow).toEqual({
      enabled: true,
      maxWorkingSteps: 4,
      defaultStepAgent: pinned,
      customModels: {},
      customModelTiers: {},
    })

    // Older hosts that omit workflow.defaultStepAgent fall back cleanly to session.
    const olderPart = hostSettingsPart(withLimit)
    delete olderPart.workflow.defaultStepAgent
    expect(withHostSettings(next, olderPart).workflow).toEqual({
      enabled: true,
      maxWorkingSteps: 4,
      defaultStepAgent: { mode: 'session' },
      customModels: {},
      customModelTiers: {},
    })

    const back = mergeSettings(
      next,
      validateSettingsPatch({ workflow: { defaultStepAgent: { mode: 'session' } } }),
    )
    expect(back.workflow.defaultStepAgent).toEqual({ mode: 'session' })
  })

  it('resets back to session when the pinned step agent is removed', () => {
    const withDefaultPinned = mergeSettings(
      mergeSettings(DEFAULT_SETTINGS, { agents: { codex: { enabled: true } } }),
      { workflow: { defaultStepAgent: pinned } },
    )
    expect(withoutAgent(withDefaultPinned, 'codex').workflow.defaultStepAgent).toEqual({
      mode: 'session',
    })

    const withAdded = withAddedAgent(DEFAULT_SETTINGS, {
      id: 'claude-code~work',
      name: 'Work Claude',
      configDir: '/tmp/claude-work',
      created: true,
    })
    const withAddedPinned = mergeSettings(withAdded, {
      workflow: { defaultStepAgent: pinnedAdded },
    })
    expect(withoutAgent(withAddedPinned, 'claude-code~work').workflow.defaultStepAgent).toEqual({
      mode: 'session',
    })

    // Removing an unrelated agent preserves the pinned workflow default.
    const withOther = withAddedAgent(withAddedPinned, {
      id: 'codex~alt',
      name: 'Alt Codex',
      configDir: '/tmp/codex-alt',
      created: true,
    })
    expect(withoutAgent(withOther, 'codex~alt').workflow.defaultStepAgent).toEqual(pinnedAdded)
  })

  it('persists workflow enabled toggle, customModels and customModelTiers', async () => {
    const patched = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({
        workflow: {
          enabled: false,
          customModels: { codex: ['xingchiapi/gpt-6.1-sol'] },
          customModelTiers: { 'codex:xingchiapi/gpt-6.1-sol': 'strong' },
        },
      }),
    )
    expect(patched.workflow.enabled).toBe(false)
    expect(patched.workflow.customModels).toEqual({ codex: ['xingchiapi/gpt-6.1-sol'] })
    expect(patched.workflow.customModelTiers).toEqual({
      'codex:xingchiapi/gpt-6.1-sol': 'strong',
    })
    expect(() =>
      validateSettingsPatch({
        workflow: { customModelTiers: { 'codex:foo': 'invalid' as never } },
      }),
    ).toThrow()
  })
})

describe('strict permissions', () => {
  it('defaults to false, stays host-scoped, and requires confirmation to change via agent settings', () => {
    expect(DEFAULT_SETTINGS.general.strictPermissions).toBe(false)
    expect(hostSettings(DEFAULT_SETTINGS, 'en').strictPermissions).toBe(false)
    expect(splitSettingsPatch({ general: { strictPermissions: true } })).toEqual({
      host: { general: { strictPermissions: true } },
      client: null,
    })
    const updated = mergeSettings(DEFAULT_SETTINGS, { general: { strictPermissions: true } })
    expect(hostSettingsPart(updated).general.strictPermissions).toBe(true)
    expect(hostSettings(updated, 'en').strictPermissions).toBe(true)
    const entry = CATALOG['general.strict-permissions']
    expect(entry.section).toBe('permissions')
    expect(entry.row).toBe('strict-permissions')
    expect(entry.access).toBe('ask')
  })
})

describe('tool-call loop hard abort cap (#11738)', () => {
  it('defaults to null (off), validates allowed caps, stays host-scoped, and exposes catalog metadata', () => {
    expect(DEFAULT_SETTINGS.general.toolLoopAbortCap).toBeNull()
    expect(hostSettings(DEFAULT_SETTINGS, 'en').toolLoopAbortCap).toBeNull()
    expect(splitSettingsPatch({ general: { toolLoopAbortCap: 8 } })).toEqual({
      host: { general: { toolLoopAbortCap: 8 } },
      client: null,
    })
    for (const bad of [0, 3, 5, 99, '8', false]) {
      expect(() => validateSettingsPatch({ general: { toolLoopAbortCap: bad as never } })).toThrow()
    }
    const updated = mergeSettings(DEFAULT_SETTINGS, { general: { toolLoopAbortCap: 8 } })
    expect(hostSettingsPart(updated).general.toolLoopAbortCap).toBe(8)
    expect(hostSettings(updated, 'en').toolLoopAbortCap).toBe(8)

    const older = hostSettingsPart(updated)
    delete older.general.toolLoopAbortCap
    expect(withHostSettings(DEFAULT_SETTINGS, older).general.toolLoopAbortCap).toBeNull()

    const entry = CATALOG['general.tool-loop-abort-cap']
    expect(entry.section).toBe('agents')
    expect(entry.row).toBe('tool-loop-abort-cap')
    expect(entry.access).toBe('ask')
    expect(entry.plugins).toBe('closed')
  })
})

describe('letting agents type passwords', () => {
  it('is off until the user turns it on', () => {
    expect(DEFAULT_SETTINGS.general.agentPasswords).toBe(false)
    expect(hostSettings(DEFAULT_SETTINGS, 'en').agentPasswords).toBe(false)
  })

  it('is kept by the host, so a client never turns it on for its own computer instead', () => {
    expect(splitSettingsPatch({ general: { agentPasswords: true } })).toEqual({
      host: { general: { agentPasswords: true } },
      client: null,
    })
    const settings = mergeSettings(DEFAULT_SETTINGS, { general: { agentPasswords: true } })
    expect(hostSettings(settings, 'en').agentPasswords).toBe(true)
  })
})

describe('continuing after a plan limit resets', () => {
  it('is kept by the host, so a client changes the value its sessions follow', () => {
    expect(splitSettingsPatch({ general: { continueAfterLimit: false } })).toEqual({
      host: { general: { continueAfterLimit: false } },
      client: null,
    })
    const host = mergeSettings(DEFAULT_SETTINGS, { general: { continueAfterLimit: false } })
    expect(hostSettingsPart(host).general.continueAfterLimit).toBe(false)
    const shown = withHostSettings(structuredClone(DEFAULT_SETTINGS), hostSettingsPart(host))
    expect(shown.general.continueAfterLimit).toBe(false)
    expect(hostSettings(host, 'en').continueAfterLimit).toBe(false)
  })
})

describe('auto-switching to a same-model backup account on plan limit', () => {
  it('defaults to false, splits to host, and is replaced by per-agent agents.at-limit in catalog', () => {
    expect(DEFAULT_SETTINGS.general.autoSwitchAccountOnLimit).toBe(false)
    expect(hostSettings(DEFAULT_SETTINGS, 'en').autoSwitchAccountOnLimit).toBe(false)
    expect('general.continue-after-limit' in CATALOG).toBe(false)
    expect('conversation.auto-switch-account-on-limit' in CATALOG).toBe(false)
    expect(CATALOG['agents.at-limit']).toMatchObject({
      section: 'agents',
      part: 'host',
      item: 'agent',
      row: 'at-limit',
    })
    expect(splitSettingsPatch({ general: { autoSwitchAccountOnLimit: true } })).toEqual({
      host: { general: { autoSwitchAccountOnLimit: true } },
      client: null,
    })
    const host = mergeSettings(DEFAULT_SETTINGS, { general: { autoSwitchAccountOnLimit: true } })
    expect(hostSettingsPart(host).general.autoSwitchAccountOnLimit).toBe(true)
    const shown = withHostSettings(structuredClone(DEFAULT_SETTINGS), hostSettingsPart(host))
    expect(shown.general.autoSwitchAccountOnLimit).toBe(true)
    expect(hostSettings(host, 'en').autoSwitchAccountOnLimit).toBe(true)
  })
})

describe('when idle sessions let their agent go', () => {
  it('releases by memory until the user picks, with Custom at 5 and 30 minutes and no limit', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().idleSessions).toEqual({
      release: 'auto',
      outOfView: 5,
      inView: 30,
      limit: null,
      compact: false,
      compactMinPercent: 50,
      compactLeadMinutes: 5,
      compactShortCache: false,
    })
    expect(hostSettings(store.get(), 'en').idleSessions).toEqual(store.get().idleSessions)
  })

  it('takes only the listed modes, minutes and limits in a change', () => {
    for (const release of ['auto', 'custom', 'never']) {
      expect(validateSettingsPatch({ idleSessions: { release } })).toEqual({
        idleSessions: { release },
      })
    }
    for (const outOfView of [1, 5, 15, 30, 60]) {
      expect(() => validateSettingsPatch({ idleSessions: { outOfView } })).not.toThrow()
    }
    for (const inView of [5, 15, 30, 60]) {
      expect(() => validateSettingsPatch({ idleSessions: { inView } })).not.toThrow()
    }
    for (const limit of [null, 1, 2, 3, 5]) {
      expect(() => validateSettingsPatch({ idleSessions: { limit } })).not.toThrow()
    }
    for (const compact of [true, false]) {
      expect(() => validateSettingsPatch({ idleSessions: { compact } })).not.toThrow()
    }
    for (const compactMinPercent of [30, 40, 50, 60, 70, 80, 90]) {
      expect(() => validateSettingsPatch({ idleSessions: { compactMinPercent } })).not.toThrow()
    }
    for (const compactLeadMinutes of [2, 5, 10, 15]) {
      expect(() => validateSettingsPatch({ idleSessions: { compactLeadMinutes } })).not.toThrow()
    }
    for (const compactShortCache of [true, false]) {
      expect(() => validateSettingsPatch({ idleSessions: { compactShortCache } })).not.toThrow()
    }
    for (const bad of [
      { release: 'always' },
      { release: null },
      { outOfView: 0 },
      { outOfView: 2 },
      { outOfView: '5' },
      { outOfView: 120 },
      { inView: 1 },
      { inView: 45 },
      { limit: 0 },
      { limit: 4 },
      { limit: 'none' },
      { limit: 1.5 },
      { compact: 'on' },
      { compact: null },
      { compactMinPercent: 25 },
      { compactMinPercent: 55 },
      { compactMinPercent: '50' },
      { compactLeadMinutes: 1 },
      { compactLeadMinutes: 20 },
      { compactShortCache: 'yes' },
      { other: true },
    ]) {
      expect(() => validateSettingsPatch({ idleSessions: bad })).toThrow()
    }
    expect(() => validateSettingsPatch({ idleSessions: 'never' })).toThrow()
  })

  it('merges a change key by key and keeps it the host’s', () => {
    const before = structuredClone(DEFAULT_SETTINGS)
    const patch = validateSettingsPatch({ idleSessions: { release: 'custom', limit: 2 } })
    expect(mergeSettings(before, patch).idleSessions).toEqual({
      release: 'custom',
      outOfView: 5,
      inView: 30,
      limit: 2,
      compact: false,
      compactMinPercent: 50,
      compactLeadMinutes: 5,
      compactShortCache: false,
    })
    expect(splitSettingsPatch(patch)).toEqual({ host: patch, client: null })
  })

  it('keeps the valid values of a stored section and drops the rest', async () => {
    await save({
      version: 1,
      idleSessions: { release: 'custom', outOfView: 60, inView: 7, limit: 3, extra: 1 },
    })
    expect((await SettingsStore.load(dir)).get().idleSessions).toEqual({
      release: 'custom',
      outOfView: 60,
      inView: 30,
      limit: 3,
      compact: false,
      compactMinPercent: 50,
      compactLeadMinutes: 5,
      compactShortCache: false,
    })
    await save({ version: 1, idleSessions: 'never' })
    expect((await SettingsStore.load(dir)).get().idleSessions.release).toBe('auto')
  })
})

describe("a plugin's items in a patch", () => {
  const skill = {
    id: 'plugin:p0123456789ab:review',
    name: 'review',
    description: 'Reviews a change.',
    source: 'plugin',
    origin: 'review-kit',
    version: '1.0.0',
    agents: 'all',
    on: true,
  }
  const server = {
    id: 'plugin:p0123456789ab:tracker',
    name: 'tracker',
    title: 'tracker',
    source: 'plugin',
    version: null,
    spec: { type: 'stdio', command: '/data/plugins/bin/server', args: [], env: [] },
    agents: 'all',
    on: true,
  }

  it('keeps a skill and a server by the plugin that brought them', () => {
    expect(validateSettingsPatch({ marketplace: { skillsEdit: { put: [skill] } } })).toEqual({
      marketplace: { skillsEdit: { put: [skill] } },
    })
    expect(validateSettingsPatch({ marketplace: { mcpEdit: { put: [server] } } })).toEqual({
      marketplace: { mcpEdit: { put: [server] } },
    })
  })

  it('keeps the name a skill shows, and refuses one that is empty, long or has line breaks', () => {
    const shown = { ...skill, displayName: 'Review \u8bc4\u5ba1' }
    expect(validateSettingsPatch({ marketplace: { skills: [shown] } })).toEqual({
      marketplace: { skills: [shown] },
    })
    for (const displayName of ['', 'x'.repeat(241), 'a\nb', 1]) {
      expect(() =>
        validateSettingsPatch({ marketplace: { skills: [{ ...skill, displayName }] } }),
      ).toThrow()
    }
  })

  it('refuses an id that names no plugin, and an origin that is no plugin name', () => {
    for (const id of ['plugin:review', 'plugin:p01:review', 'plugin:p0123456789ab:../x', 'x']) {
      expect(() => validateSettingsPatch({ marketplace: { skills: [{ ...skill, id }] } })).toThrow()
      expect(() => validateSettingsPatch({ marketplace: { mcp: [{ ...server, id }] } })).toThrow()
    }
    expect(() =>
      validateSettingsPatch({ marketplace: { skills: [{ ...skill, origin: '/etc/passwd' }] } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ marketplace: { skills: [{ ...skill, source: 'kettu' }] } }),
    ).toThrow()
  })
})

describe("a server's tools and projects in a patch", () => {
  const server = {
    id: 'manual:0b6e4f2c-6b7a-4f5e-9d2a-3c1b2a4d5e6f',
    name: 'files',
    title: 'Files',
    source: 'manual',
    version: null,
    spec: { type: 'stdio', command: 'files-mcp', args: [], env: [] },
    agents: 'all',
    on: true,
  }
  const put = (extra: Record<string, unknown>) =>
    validateSettingsPatch({ marketplace: { mcpEdit: { put: [{ ...server, ...extra }] } } })

  it('keeps the tools turned off, each once, and the projects it goes to', () => {
    const projects = { mode: 'only', paths: [resolve('/work/app')] }
    expect(put({ toolsOff: ['erase', 'erase', 'move'], projects })).toEqual({
      marketplace: { mcpEdit: { put: [{ ...server, toolsOff: ['erase', 'move'], projects }] } },
    })
  })

  it('refuses a tool name that is no name, a relative project and an unknown mode', () => {
    expect(() => put({ toolsOff: [''] })).toThrow()
    expect(() => put({ toolsOff: 'erase' })).toThrow()
    expect(() => put({ projects: { mode: 'only', paths: ['work/app'] } })).toThrow()
    expect(() => put({ projects: { mode: 'some', paths: [] } })).toThrow()
  })

  it('keeps optional per-server terminal flag and refuses non-booleans', () => {
    expect(put({ terminal: false })).toEqual({
      marketplace: { mcpEdit: { put: [{ ...server, terminal: false }] } },
    })
    expect(put({ terminal: true })).toEqual({
      marketplace: { mcpEdit: { put: [{ ...server, terminal: true }] } },
    })
    expect(() => put({ terminal: 'yes' })).toThrow()
  })
})

describe("a skill's projects", () => {
  const skill = {
    id: 'github:owner/repo',
    name: 'pdf',
    description: 'Reads PDF files.',
    source: 'github' as const,
    origin: 'https://github.com/owner/repo',
    version: null,
    agents: 'all' as const,
    on: true,
  }
  const projects = { mode: 'except' as const, paths: [resolve('/work/app')] }
  const patch = (item: object) =>
    validateSettingsPatch({ marketplace: { skillsEdit: { put: [item] } } })

  it('are kept over a start, and are none for a skill saved before there were any', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-skill-projects-'))
    try {
      const store = await SettingsStore.load(dir)
      const other = { ...skill, id: 'github:owner/other', name: 'other' }
      store.update(patch({ ...skill, projects }))
      store.update(patch(other))
      await store.flush()
      expect((await SettingsStore.load(dir)).get().marketplace.skills).toEqual([
        { ...skill, projects },
        other,
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses a relative folder, an unknown mode and more than 200 folders', () => {
    const many = Array.from({ length: 201 }, (_, index) => resolve(`/work/${index}`))
    for (const bad of [
      { mode: 'only', paths: ['work/app'] },
      { mode: 'some', paths: [] },
      { mode: 'only', paths: many },
      { ...projects, extra: true },
    ]) {
      expect(() => patch({ ...skill, projects: bad })).toThrow()
    }
  })

  it("can be chosen for a plugin's skill, whose other parts stay the plugin's", () => {
    const own = {
      ...skill,
      id: 'plugin:p0123456789ab:pdf',
      source: 'plugin' as const,
      origin: 'kit',
    }
    const base = mergeSettings(
      DEFAULT_SETTINGS,
      { marketplace: { skills: [own] as never } },
      { plugins: true },
    )
    const next = mergeSettings(base, patch({ ...own, description: 'Other.', projects }))
    expect(next.marketplace.skills).toEqual([{ ...own, projects }])
    expect(mergeSettings(next, patch(own)).marketplace.skills).toEqual([own])
  })
})

describe('removing what a plugin brought', () => {
  const skill = {
    id: 'plugin:p0123456789ab:review',
    name: 'review',
    description: 'Reviews a change.',
    source: 'plugin' as const,
    origin: 'review-kit',
    version: '1.0.0',
    agents: 'all' as const,
    on: true,
  }
  const other = {
    ...skill,
    id: 'github:owner/repo',
    name: 'other',
    source: 'github' as const,
    origin: 'https://github.com/owner/repo',
  }
  const base = mergeSettings(
    DEFAULT_SETTINGS,
    {
      marketplace: { skills: [skill, other] as never },
    },
    { plugins: true },
  )

  it('refuses a remove, or a list without it, from anyone but the plugin service', () => {
    const remove = validateSettingsPatch({ marketplace: { skillsEdit: { remove: [skill.id] } } })
    expect(() => mergeSettings(base, remove)).toThrow(/review/)
    const whole = validateSettingsPatch({ marketplace: { skills: [other] } })
    expect(() => mergeSettings(base, whole)).toThrow(/review/)
  })

  it('lets the plugin service remove it', () => {
    const remove = validateSettingsPatch({ marketplace: { skillsEdit: { remove: [skill.id] } } })
    const next = mergeSettings(base, remove, { plugins: true })
    expect(next.marketplace.skills.map((item) => item.id)).toEqual([other.id])
  })

  it('still lets anyone turn it off and remove other skills', () => {
    const off = validateSettingsPatch({
      marketplace: { skillsEdit: { put: [{ ...skill, on: false }], remove: [other.id] } },
    })
    const next = mergeSettings(base, off)
    expect(next.marketplace.skills).toEqual([{ ...skill, on: false }])
  })

  it('lets anyone choose its agents, in an edit and in a whole list', () => {
    const edit = validateSettingsPatch({
      marketplace: { skillsEdit: { put: [{ ...skill, agents: ['codex'] }] } },
    })
    expect(mergeSettings(base, edit).marketplace.skills[0]).toEqual({
      ...skill,
      agents: ['codex'],
    })
    const whole = validateSettingsPatch({
      marketplace: { skills: [{ ...skill, on: false, agents: ['codex'] }, other] },
    })
    expect(mergeSettings(base, whole).marketplace.skills[0]).toEqual({
      ...skill,
      on: false,
      agents: ['codex'],
    })
  })

  it('takes nothing else of it from anyone but the plugin service', () => {
    const edit = validateSettingsPatch({
      marketplace: {
        skillsEdit: { put: [{ ...skill, description: 'Other.', version: '9.9.9', on: false }] },
      },
    })
    expect(mergeSettings(base, edit).marketplace.skills[0]).toEqual({ ...skill, on: false })
    expect(mergeSettings(base, edit, { plugins: true }).marketplace.skills[0]).toMatchObject({
      description: 'Other.',
      version: '9.9.9',
    })
  })

  it('refuses to add one, but for the plugin service', () => {
    const added = { ...skill, id: 'plugin:p0123456789ab:audit', name: 'audit' }
    const add = validateSettingsPatch({ marketplace: { skillsEdit: { put: [added] } } })
    expect(() => mergeSettings(base, add)).toThrow(/audit/)
    expect(
      mergeSettings(base, add, { plugins: true }).marketplace.skills.map((i) => i.id),
    ).toContain(added.id)
  })
})

describe('the copy of a skill synced with its local folder', () => {
  const copy = '0123456789abcdef'
  const skill = {
    id: 'local:01234567-89ab-4cde-8f01-23456789abcd',
    name: 'alpha',
    description: 'Alpha.',
    source: 'local' as const,
    origin: process.platform === 'win32' ? 'C:\\skills\\alpha' : '/skills/alpha',
    version: null,
    agents: 'all' as const,
    on: true,
  }
  const put = (item: unknown) =>
    validateSettingsPatch({ marketplace: { skillsEdit: { put: [item] } } })
  const base = mergeSettings(DEFAULT_SETTINGS, put({ ...skill, copy }), { copies: true })

  it('changes for the skill service alone, whatever a client sends', () => {
    expect(base.marketplace.skills).toEqual([{ ...skill, copy }])
    // One client does not know the field, and one read the entry before the last sync.
    for (const sent of [skill, { ...skill, copy: 'f'.repeat(16) }]) {
      const whole = validateSettingsPatch({ marketplace: { skills: [{ ...sent, on: false }] } })
      for (const patch of [put({ ...sent, on: false }), whole]) {
        expect(mergeSettings(base, patch).marketplace.skills).toEqual([
          { ...skill, on: false, copy },
        ])
      }
    }
    expect(mergeSettings(base, put(skill), { copies: true }).marketplace.skills).toEqual([skill])
  })

  it('names a folder of the host, so nothing else passes', () => {
    for (const bad of ['../../x', 'ABCDEF0123456789', '', 1]) {
      expect(() => put({ ...skill, copy: bad })).toThrow(/copy/)
    }
  })
})

describe('items from the Kettu Marketplace in a patch', () => {
  const skill = {
    id: 'kettu:abcdefgh23',
    name: 'greeter',
    description: 'Greets the user.',
    source: 'kettu',
    origin: '@amigoer/greeter',
    version: '1.0.0',
    agents: 'all',
    on: true,
  }
  const server = {
    id: 'kettu:abcdefgh23',
    name: 'memory-notes',
    title: 'Memory Notes',
    source: 'kettu',
    version: '2.1.1',
    spec: { type: 'stdio', command: 'npx', args: ['-y', 'pkg@2.1.1'], env: [] },
    agents: 'all',
    on: true,
  }

  it('keeps a skill and a server by their listing', () => {
    expect(validateSettingsPatch({ marketplace: { skills: [skill] } })).toEqual({
      marketplace: { skills: [skill] },
    })
    expect(validateSettingsPatch({ marketplace: { mcp: [server] } })).toEqual({
      marketplace: { mcp: [server] },
    })
  })

  it('keeps how a server runs, and refuses a mode or a time it does not know', () => {
    const run = { mode: 'folder', idleMinutes: 30, startSeconds: 60 }
    expect(validateSettingsPatch({ marketplace: { mcp: [{ ...server, run }] } })).toEqual({
      marketplace: { mcp: [{ ...server, run }] },
    })
    const bad = (value: unknown) => () =>
      validateSettingsPatch({ marketplace: { mcp: [{ ...server, run: value }] } })
    expect(bad({ mode: 'shared' })).toThrow()
    expect(bad({ idleMinutes: 0 })).toThrow()
    expect(bad({ idleMinutes: 2.5 })).toThrow()
    expect(bad({ startSeconds: 601 })).toThrow()
    expect(bad({ mode: 'session', extra: true })).toThrow()
  })

  it('reads how a server runs from the file, dropping a key it does not know', async () => {
    const run = { mode: 'agent', idleMinutes: 5, later: 1 }
    await save({ version: 1, marketplace: { mcp: [{ ...server, run }], skills: [] } })
    const store = await SettingsStore.load(dir)
    expect(store.get().marketplace.mcp[0]?.run).toEqual({ mode: 'agent', idleMinutes: 5 })
  })

  it('stores no run settings for a server that keeps every default', async () => {
    await save({ version: 1, marketplace: { mcp: [{ ...server, run: {} }], skills: [] } })
    const store = await SettingsStore.load(dir)
    expect(store.get().marketplace.mcp[0]).not.toHaveProperty('run')
  })

  it('keeps a bundle’s server on Kettu’s Node.js with its inputs’ labels and kinds', () => {
    const bundled = {
      ...server,
      spec: {
        type: 'stdio',
        command: 'node',
        args: ['/data/marketplace/mcpb/abcdefgh23/1.0.0/server/index.js'],
        env: [
          {
            name: 'ECHO_KEY',
            input: true,
            secret: false,
            required: true,
            title: 'Port',
            kind: 'number',
            default: '8080',
            min: 1,
            max: 65535,
          },
        ],
        runtime: 'node',
      },
    }
    expect(validateSettingsPatch({ marketplace: { mcp: [bundled] } })).toEqual({
      marketplace: { mcp: [bundled] },
    })
    const env = (over: Record<string, unknown>) => ({
      ...bundled,
      spec: { ...bundled.spec, env: [{ ...bundled.spec.env[0], ...over }] },
    })
    for (const bad of [
      { ...bundled, spec: { ...bundled.spec, runtime: '/Applications/Kettu.app' } },
      env({ kind: 'color' }),
      env({ min: 'one' }),
      env({ title: 'a\nb' }),
      env({ default: 1 }),
    ]) {
      expect(() => validateSettingsPatch({ marketplace: { mcp: [bad] } })).toThrow()
    }
  })

  it('keeps a catalog skill from any repository by owner/repo and name', () => {
    const catalog = {
      ...skill,
      id: 'trailofbits/skills:semgrep',
      name: 'semgrep',
      source: 'catalog',
      origin: 'https://github.com/trailofbits/skills',
    }
    expect(validateSettingsPatch({ marketplace: { skills: [catalog] } })).toEqual({
      marketplace: { skills: [catalog] },
    })
    for (const id of ['semgrep', '../skills:semgrep', 'trailofbits/skills:Semgrep']) {
      expect(() =>
        validateSettingsPatch({ marketplace: { skills: [{ ...catalog, id }] } }),
      ).toThrow()
    }
  })

  it('refuses an id or origin that names no listing', () => {
    for (const bad of [
      { ...skill, id: 'kettu:../x' },
      { ...skill, id: 'local:abcdefgh23' },
      { ...skill, origin: 'https://example.com/greeter' },
      { ...skill, origin: '@amigoer/../x' },
    ]) {
      expect(() => validateSettingsPatch({ marketplace: { skills: [bad] } })).toThrow()
    }
    expect(() =>
      validateSettingsPatch({ marketplace: { mcp: [{ ...server, id: 'kettu:ABC' }] } }),
    ).toThrow()
  })
})

describe('edits to the servers and skills Kettu keeps', () => {
  const server = (id: string, name = id, over: Record<string, unknown> = {}) => ({
    id: `kettu:${id.padEnd(10, 'x')}`,
    name,
    title: name,
    source: 'kettu',
    version: '1.0.0',
    spec: { type: 'stdio', command: 'npx', args: ['-y', `${name}@1.0.0`], env: [] },
    agents: 'all',
    on: true,
    ...over,
  })
  const skill = (id: string, name = id) => ({
    id: `kettu:${id.padEnd(10, 'x')}`,
    name,
    description: 'A skill.',
    source: 'kettu',
    origin: `@amigoer/${name}`,
    version: '1.0.0',
    agents: 'all',
    on: true,
  })
  const names = (list: { name: string }[]) => list.map((item) => item.name)

  it('adds each server to the list the host holds, not the one its sender read', async () => {
    const store = await SettingsStore.load(dir)
    store.update({ marketplace: { mcp: [server('first')] } })
    // Two installs that began from a list holding only the first server.
    store.update({ marketplace: { mcpEdit: { put: [server('second')] } } })
    store.update({ marketplace: { mcpEdit: { put: [server('third')] } } })
    expect(names(store.get().marketplace.mcp)).toEqual(['first', 'second', 'third'])
  })

  it('adds each skill to the list the host holds', async () => {
    const store = await SettingsStore.load(dir)
    store.update({ marketplace: { skillsEdit: { put: [skill('one')] } } })
    store.update({ marketplace: { skillsEdit: { put: [skill('two')] } } })
    expect(names(store.get().marketplace.skills)).toEqual(['one', 'two'])
  })

  it('replaces an entry in place by its id and removes by id', async () => {
    const store = await SettingsStore.load(dir)
    store.update({
      marketplace: { mcp: [server('first'), server('second'), server('third')] },
    })
    store.update({
      marketplace: { mcpEdit: { put: [server('second', 'second', { on: false })] } },
    })
    expect(store.get().marketplace.mcp.map((s) => [s.name, s.on])).toEqual([
      ['first', true],
      ['second', false],
      ['third', true],
    ])
    store.update({ marketplace: { mcpEdit: { remove: [server('first').id, 'kettu:gone'] } } })
    expect(names(store.get().marketplace.mcp)).toEqual(['second', 'third'])
  })

  it('refuses an edit that repeats another entry’s name and changes nothing', async () => {
    const store = await SettingsStore.load(dir)
    store.update({ marketplace: { mcp: [server('first', 'notes')] } })
    expect(() =>
      store.update({ marketplace: { mcpEdit: { put: [server('second', 'notes')] } } }),
    ).toThrow(/repeats/)
    expect(names(store.get().marketplace.mcp)).toEqual(['notes'])
    store.update({ marketplace: { skillsEdit: { put: [skill('one', 'greeter')] } } })
    expect(() =>
      store.update({ marketplace: { skillsEdit: { put: [skill('two', 'greeter')] } } }),
    ).toThrow(/repeats/)
    expect(names(store.get().marketplace.skills)).toEqual(['greeter'])
  })

  it('still takes a whole list from a client that sends one', async () => {
    const store = await SettingsStore.load(dir)
    store.update({ marketplace: { mcp: [server('first'), server('second')] } })
    store.update({ marketplace: { mcp: [server('third')] } })
    expect(names(store.get().marketplace.mcp)).toEqual(['third'])
  })

  it('checks the entries and ids an edit carries', () => {
    expect(() =>
      validateSettingsPatch({ marketplace: { mcpEdit: { put: [{ ...server('a'), id: 'x' }] } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ marketplace: { mcpEdit: { put: [server('a'), server('a')] } } }),
    ).toThrow(/repeats/)
    expect(() => validateSettingsPatch({ marketplace: { mcpEdit: { remove: [3] } } })).toThrow()
    expect(() => validateSettingsPatch({ marketplace: { mcpEdit: { drop: [] } } })).toThrow()
    expect(() => validateSettingsPatch({ marketplace: { skillsEdit: 'all' } })).toThrow()
  })
})

describe('the terminal font', () => {
  it('uses the theme’s code font until a face is named', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().terminal.fontFamily).toBeUndefined()
  })

  it('keeps a stored face and drops one that could break out of a font stack on load', async () => {
    await save({ version: 1, terminal: { fontSize: 14, fontFamily: 'Maple Mono NF CN' } })
    expect((await SettingsStore.load(dir)).get().terminal).toEqual({
      fontSize: 14,
      fontFamily: 'Maple Mono NF CN',
      ctrlCopyPaste: false,
    })
    for (const bad of ['', ' padded ', 'A", evil', "A'; x", 'A\nB', 'a{b}', 7, 'x'.repeat(101)]) {
      await save({ version: 1, terminal: { fontSize: 14, fontFamily: bad } })
      expect((await SettingsStore.load(dir)).get().terminal).toEqual({
        fontSize: 14,
        ctrlCopyPaste: false,
      })
    }
  })

  it('takes one face name or null in a change and refuses the rest', () => {
    expect(validateSettingsPatch({ terminal: { fontFamily: 'Maple Mono NF CN' } })).toEqual({
      terminal: { fontFamily: 'Maple Mono NF CN' },
    })
    expect(validateSettingsPatch({ terminal: { fontFamily: null } })).toEqual({
      terminal: { fontFamily: null },
    })
    for (const bad of ['', ' padded ', 'A", evil', 'A, B', 'url(x)', 'A;B', 3]) {
      expect(() => validateSettingsPatch({ terminal: { fontFamily: bad } })).toThrow()
    }
  })

  it('sets the face in a change and clears it with null', () => {
    const named = mergeSettings(DEFAULT_SETTINGS, { terminal: { fontFamily: 'Menlo' } })
    expect(named.terminal.fontFamily).toBe('Menlo')
    const cleared = mergeSettings(named, { terminal: { fontFamily: null } })
    expect('fontFamily' in cleared.terminal).toBe(false)
  })

  it('stays with the window that draws the terminal, never on the host', () => {
    const { host, client } = splitSettingsPatch({ terminal: { fontFamily: 'Menlo' } })
    expect(host).toBeNull()
    expect(client).toEqual({ terminal: { fontFamily: 'Menlo' } })
  })
})

describe('the fonts the user picks', () => {
  it('keeps the theme’s faces until one is named', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().appearance.fonts).toEqual({})
  })

  it('keeps stored faces and drops a set that could break out of a font stack on load', async () => {
    const fonts = {
      ui: 'Segoe UI',
      uiCjk: 'PingFang SC',
      prose: 'Source Serif 4',
      proseCjk: '思源宋体 CN',
      code: 'Maple Mono NF CN',
      codeCjk: 'LXGW WenKai',
    }
    await save({ version: 1, appearance: { fonts } })
    expect((await SettingsStore.load(dir)).get().appearance.fonts).toEqual(fonts)
    for (const bad of [
      { code: 'A", evil' },
      { ui: '' },
      { uiCjk: '' },
      { prose: "A'; x" },
      { proseCjk: 'A", evil' },
      { code: 7 },
      { codeCjk: 7 },
      { heading: 'Inter' },
      { headingCjk: 'PingFang SC' },
      ['Inter'],
      'Inter',
      null,
    ]) {
      await save({ version: 1, appearance: { fonts: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.fonts).toEqual({})
    }
  })

  it('takes a set of face names in a change and refuses the rest', () => {
    expect(
      validateSettingsPatch({
        appearance: { fonts: { code: 'Maple Mono NF CN', codeCjk: 'LXGW WenKai' } },
      }),
    ).toEqual({
      appearance: { fonts: { code: 'Maple Mono NF CN', codeCjk: 'LXGW WenKai' } },
    })
    expect(validateSettingsPatch({ appearance: { fonts: { uiCjk: 'PingFang SC' } } })).toEqual({
      appearance: { fonts: { uiCjk: 'PingFang SC' } },
    })
    expect(validateSettingsPatch({ appearance: { fonts: {} } })).toEqual({
      appearance: { fonts: {} },
    })
    for (const bad of [
      { code: 'A, B' },
      { codeCjk: 'A, B' },
      { ui: 'url(x)' },
      { uiCjk: 'url(x)' },
      { prose: null },
      { proseCjk: null },
      { mono: 'Menlo' },
      { monoCjk: 'PingFang SC' },
      null,
      'Menlo',
    ]) {
      expect(() => validateSettingsPatch({ appearance: { fonts: bad } })).toThrow()
    }
  })

  it('replaces the whole set in a change and clears optional Chinese fonts independently', () => {
    const both = mergeSettings(DEFAULT_SETTINGS, {
      appearance: { fonts: { ui: 'Segoe UI', uiCjk: 'PingFang SC', code: 'Menlo' } },
    })
    expect(both.appearance.fonts).toEqual({ ui: 'Segoe UI', uiCjk: 'PingFang SC', code: 'Menlo' })
    const clearedCjk = mergeSettings(both, {
      appearance: { fonts: { ui: 'Segoe UI', code: 'Menlo' } },
    })
    expect(clearedCjk.appearance.fonts).toEqual({ ui: 'Segoe UI', code: 'Menlo' })
    const one = mergeSettings(clearedCjk, { appearance: { fonts: { code: 'Menlo' } } })
    expect(one.appearance.fonts).toEqual({ code: 'Menlo' })
  })

  it('stays with the window that draws them, never on the host', () => {
    const { host, client } = splitSettingsPatch({
      appearance: { fonts: { code: 'Menlo', codeCjk: 'LXGW WenKai' } },
    })
    expect(host).toBeNull()
    expect(client).toEqual({ appearance: { fonts: { code: 'Menlo', codeCjk: 'LXGW WenKai' } } })
  })
})

describe('the pages the sidebar lists', () => {
  const ALL = ['overview', 'artifacts', 'routines', 'marketplace', 'usage', 'remoteDesktop']

  it('shows every page in its default order until the user changes them', async () => {
    const { appearance } = (await SettingsStore.load(dir)).get()
    expect(appearance.sidebarOrder).toEqual(ALL)
    expect(appearance.sidebarHidden).toEqual([])
  })

  it('keeps a stored order and hidden pages on load', async () => {
    const order = ['usage', 'marketplace', 'overview', 'routines', 'artifacts', 'remoteDesktop']
    await save({ version: 1, appearance: { sidebarOrder: order, sidebarHidden: ['usage'] } })
    const { appearance } = (await SettingsStore.load(dir)).get()
    expect(appearance.sidebarOrder).toEqual(order)
    expect(appearance.sidebarHidden).toEqual(['usage'])
  })

  it('keeps the pages plugins add where the user put them, on load and in a change', async () => {
    const page = 'p0123456789ab/board'
    const order = ['usage', page, 'marketplace', 'overview', 'routines', 'artifacts']
    await save({ version: 1, appearance: { sidebarOrder: order, sidebarHidden: [page] } })
    const { appearance } = (await SettingsStore.load(dir)).get()
    const all = ['usage', 'remoteDesktop', ...order.slice(1)]
    expect(appearance.sidebarOrder).toEqual(all)
    expect(appearance.sidebarHidden).toEqual([page])
    const change = { appearance: { sidebarOrder: all, sidebarHidden: [page] } }
    expect(validateSettingsPatch(change)).toEqual(change)
  })

  it('keeps which entries of plugins the user turned on, and none of a file without them', async () => {
    const old = { version: 1, appearance: { sidebarHidden: ['usage'] } }
    await save(old)
    expect((await SettingsStore.load(dir)).get().appearance.pluginSlots).toEqual({})
    const pluginSlots = { 'p0123456789ab/line': false, 'p0123456789ab/tile': true }
    await save({
      ...old,
      appearance: { pluginSlots: { ...pluginSlots, tile: true, 'p0123456789ab/a': 'yes' } },
    })
    expect((await SettingsStore.load(dir)).get().appearance.pluginSlots).toEqual(pluginSlots)
    const change = { appearance: { pluginSlots } }
    expect(validateSettingsPatch(change)).toEqual(change)
    for (const bad of [[], null, { line: true }, { 'p0123456789ab/line': 1 }]) {
      expect(() => validateSettingsPatch({ appearance: { pluginSlots: bad } })).toThrow()
    }
  })

  it('keeps how the kinds of plugins’ notifications show, and drops what it does not know', async () => {
    await save({ version: 1, notifications: { plugins: false } })
    expect((await SettingsStore.load(dir)).get().notifications.pluginKinds).toEqual({})
    const pluginKinds = { 'p0123456789ab/failed': { sound: 'chime', when: 'background' } }
    const stored = { ...pluginKinds, 'p0123456789ab/a': { sound: 'gong' }, failed: {} }
    await save({ version: 1, notifications: { pluginKinds: stored } })
    expect((await SettingsStore.load(dir)).get().notifications.pluginKinds).toEqual(pluginKinds)
    const change = { notifications: { pluginKinds } }
    expect(validateSettingsPatch(change)).toEqual(change)
    for (const bad of [[], null, stored]) {
      expect(() => validateSettingsPatch({ notifications: { pluginKinds: bad } })).toThrow()
    }
  })

  it('keeps a plugin’s button and tile where the user put them, also while it is gone', async () => {
    const own = 'p0123456789ab/open'
    const toolbarLeft = ['pin', own]
    const trayWidgets = [{ kind: own, size: '4x1' }]
    const toolbarRight = (await SettingsStore.load(dir)).get().appearance.toolbarRight
    await save({ version: 1, appearance: { toolbarLeft, toolbarRight, trayWidgets } })
    const { appearance } = (await SettingsStore.load(dir)).get()
    expect(appearance).toMatchObject({ toolbarLeft, toolbarRight, trayWidgets })
    const change = { appearance: { toolbarLeft, toolbarRight, trayWidgets } }
    expect(validateSettingsPatch(change)).toEqual(change)
    for (const bad of [
      [...toolbarLeft, own],
      ['pin', 'p0123456789ab/'],
    ]) {
      const patch = { appearance: { toolbarLeft: bad, toolbarRight } }
      expect(() => validateSettingsPatch(patch)).toThrow()
    }
  })

  it('drops unknown and repeated pages and puts a missing one at its default place', async () => {
    await save({
      version: 1,
      appearance: {
        sidebarOrder: ['usage', 'later-page', 'overview', 'usage', 7, 'routines', 'marketplace'],
        sidebarHidden: ['routines', 'later-page', 'routines', null],
      },
    })
    const { appearance } = (await SettingsStore.load(dir)).get()
    expect(appearance.sidebarOrder).toEqual([
      'usage',
      'remoteDesktop',
      'overview',
      'artifacts',
      'routines',
      'marketplace',
    ])
    expect(appearance.sidebarHidden).toEqual(['routines'])
  })

  it('places pages missing before every kept one at the start', async () => {
    await save({ version: 1, appearance: { sidebarOrder: ['marketplace', 'usage'] } })
    expect((await SettingsStore.load(dir)).get().appearance.sidebarOrder).toEqual(ALL)
  })

  it('goes back to the defaults for a value that is not a list', async () => {
    for (const bad of ['usage', { usage: true }, null, 3]) {
      await save({ version: 1, appearance: { sidebarOrder: bad, sidebarHidden: bad } })
      const { appearance } = (await SettingsStore.load(dir)).get()
      expect(appearance.sidebarOrder).toEqual(ALL)
      expect(appearance.sidebarHidden).toEqual([])
    }
  })

  it('takes an order of every page once and hidden pages in a change', () => {
    const order = ['routines', 'overview', 'usage', 'artifacts', 'marketplace', 'remoteDesktop']
    expect(
      validateSettingsPatch({ appearance: { sidebarOrder: order, sidebarHidden: ['overview'] } }),
    ).toEqual({ appearance: { sidebarOrder: order, sidebarHidden: ['overview'] } })
    expect(validateSettingsPatch({ appearance: { sidebarHidden: ALL } })).toEqual({
      appearance: { sidebarHidden: ALL },
    })
    expect(validateSettingsPatch({ appearance: { sidebarHidden: [] } })).toEqual({
      appearance: { sidebarHidden: [] },
    })
  })

  it('refuses an order that leaves out, repeats or adds a page', () => {
    for (const bad of [
      ['overview', 'artifacts', 'routines', 'marketplace', 'usage'],
      ['overview', 'artifacts', 'routines', 'marketplace', 'usage', 'remoteDesktop', 'usage'],
      ['overview', 'artifacts', 'routines', 'marketplace', 'usage', 'newSession'],
      ['overview', 'artifacts', 'routines', 'marketplace', 'usage', 'remoteDesktop', 'later-page'],
      'overview',
      null,
    ]) {
      expect(() => validateSettingsPatch({ appearance: { sidebarOrder: bad } })).toThrow()
    }
  })

  it('refuses hidden pages that repeat or name what the sidebar cannot hide', () => {
    for (const bad of [['usage', 'usage'], ['newSession'], ['later-page'], [3], 'usage', null]) {
      expect(() => validateSettingsPatch({ appearance: { sidebarHidden: bad } })).toThrow()
    }
  })

  it('replaces each list whole in a change', () => {
    const hidden = mergeSettings(DEFAULT_SETTINGS, {
      appearance: { sidebarHidden: ['usage', 'overview'] },
    })
    expect(hidden.appearance.sidebarHidden).toEqual(['usage', 'overview'])
    const shown = mergeSettings(hidden, { appearance: { sidebarHidden: ['overview'] } })
    expect(shown.appearance.sidebarHidden).toEqual(['overview'])
    expect(shown.appearance.sidebarOrder).toEqual(ALL)
  })
})

describe('the title bar toolbar', () => {
  const DEFAULT_LEFT = ['pin']
  const DEFAULT_RIGHT = [
    'search',
    'activity',
    'new-session',
    'overview',
    'all-history',
    'terminal',
    'settings',
  ]
  const DEFAULT_HIDDEN = ['new-session', 'overview', 'all-history', 'terminal', 'settings']

  it('uses the default sides and hidden items until customized', async () => {
    const { appearance } = (await SettingsStore.load(dir)).get()
    expect(appearance.toolbarLeft).toEqual(DEFAULT_LEFT)
    expect(appearance.toolbarRight).toEqual(DEFAULT_RIGHT)
    expect(appearance.toolbarHidden).toEqual(DEFAULT_HIDDEN)
  })

  it('keeps stored sides and hidden entries including history on load', async () => {
    const left = ['pin', 'search']
    const right = ['activity', 'new-session', 'overview', 'all-history', 'terminal', 'settings']
    const hidden = ['history', 'overview', 'all-history', 'terminal', 'settings']
    await save({
      version: 1,
      appearance: { toolbarLeft: left, toolbarRight: right, toolbarHidden: hidden },
    })
    const { appearance } = (await SettingsStore.load(dir)).get()
    expect(appearance.toolbarLeft).toEqual(left)
    expect(appearance.toolbarRight).toEqual(right)
    expect(appearance.toolbarHidden).toEqual(hidden)
  })

  it('normalizes unknown, duplicate and missing catalog items on load', async () => {
    await save({
      version: 1,
      appearance: {
        toolbarLeft: ['pin', 'later-button', 'pin'],
        toolbarRight: ['pin', 'search', 'activity', 7],
        toolbarHidden: ['history', 'later-button', 'history'],
      },
    })
    const { appearance } = (await SettingsStore.load(dir)).get()
    expect(appearance.toolbarLeft).toEqual(['pin'])
    expect(appearance.toolbarRight).toEqual([
      'search',
      'activity',
      'new-session',
      'overview',
      'all-history',
      'terminal',
      'settings',
    ])
    expect(appearance.toolbarHidden).toEqual([
      'history',
      'new-session',
      'overview',
      'all-history',
      'terminal',
      'settings',
    ])
  })

  it('falls back to defaults for non-array toolbar fields on load', async () => {
    for (const bad of ['pin', { pin: true }, null, 3]) {
      await save({
        version: 1,
        appearance: { toolbarLeft: bad, toolbarRight: bad, toolbarHidden: bad },
      })
      const { appearance } = (await SettingsStore.load(dir)).get()
      expect(appearance.toolbarLeft).toEqual(DEFAULT_LEFT)
      expect(appearance.toolbarRight).toEqual(DEFAULT_RIGHT)
      expect(appearance.toolbarHidden).toEqual(DEFAULT_HIDDEN)
    }
  })

  it('accepts valid toolbar patches and rejects incomplete or invalid ones', () => {
    const left = ['pin', 'search']
    const right = ['activity', 'new-session', 'overview', 'all-history', 'terminal', 'settings']
    expect(
      validateSettingsPatch({
        appearance: { toolbarLeft: left, toolbarRight: right, toolbarHidden: ['history'] },
      }),
    ).toEqual({
      appearance: { toolbarLeft: left, toolbarRight: right, toolbarHidden: ['history'] },
    })
    expect(validateSettingsPatch({ appearance: { toolbarHidden: [] } })).toEqual({
      appearance: { toolbarHidden: [] },
    })

    // Updating only one side, omitting items, duplicating across sides or naming unknown ids fails.
    expect(() => validateSettingsPatch({ appearance: { toolbarLeft: left } })).toThrow()
    expect(() => validateSettingsPatch({ appearance: { toolbarRight: right } })).toThrow()
    expect(() =>
      validateSettingsPatch({
        appearance: { toolbarLeft: ['pin', 'search'], toolbarRight: ['search', 'activity'] },
      }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({
        appearance: { toolbarLeft: ['pin'], toolbarRight: ['search', 'activity'] },
      }),
    ).toThrow()
    expect(() => validateSettingsPatch({ appearance: { toolbarHidden: ['toggle'] } })).toThrow()
    expect(() =>
      validateSettingsPatch({ appearance: { toolbarHidden: ['history', 'history'] } }),
    ).toThrow()
  })

  it('exposes toolbar-pin on every desktop in the settings catalog', () => {
    const ctx = {
      desktop: true,
      cloud: true,
      agents: [],
      harnesses: [],
      modes: {},
      plugins: [],
    }
    const pinEntry = CATALOG['appearance.toolbar-pin']
    expect(present(pinEntry, { ...ctx, platform: 'darwin' }, null)).toBe(true)
    expect(present(pinEntry, { ...ctx, platform: 'win32' }, null)).toBe(true)
    expect(present(pinEntry, { ...ctx, platform: 'linux' }, null)).toBe(true)
    expect(present(pinEntry, { ...ctx, desktop: false, platform: 'darwin' }, null)).toBe(false)
  })
})

describe('the relay a host uses', () => {
  const own = { url: 'https://relay.example.com', pin: null }

  it('reads legacy boolean and enum relay settings and migrates them to independent toggles', async () => {
    await save({ version: 1, remote: { relay: true } })
    expect((await SettingsStore.load(dir)).get().remote).toMatchObject({
      relay: true,
      ownRelayEnabled: false,
    })
    await save({ version: 1, remote: { relay: false } })
    expect((await SettingsStore.load(dir)).get().remote).toMatchObject({
      relay: false,
      ownRelayEnabled: false,
    })
    await save({ version: 1, remote: { relay: 'kettu', ownRelay: own } })
    expect((await SettingsStore.load(dir)).get().remote).toMatchObject({
      relay: true,
      ownRelayEnabled: false,
      ownRelay: own,
    })
  })

  it('keeps the own relay with its address, supports both toggles on, and disables own without an address', async () => {
    await save({ version: 1, remote: { relay: 'own', ownRelay: own } })
    expect((await SettingsStore.load(dir)).get().remote).toMatchObject({
      relay: false,
      ownRelayEnabled: true,
      ownRelay: own,
    })
    await save({ version: 1, remote: { relay: true, ownRelayEnabled: true, ownRelay: own } })
    expect((await SettingsStore.load(dir)).get().remote).toMatchObject({
      relay: true,
      ownRelayEnabled: true,
      ownRelay: own,
    })
    await save({ version: 1, remote: { relay: 'own' } })
    expect((await SettingsStore.load(dir)).get().remote).toMatchObject({
      relay: false,
      ownRelayEnabled: false,
    })
    // A Kettu address or plain http to another computer is never kept as the owner's relay.
    for (const url of ['https://relay.kettu.sh', 'http://203.0.113.7:8080']) {
      await save({ version: 1, remote: { relay: 'own', ownRelay: { url, pin: null } } })
      expect((await SettingsStore.load(dir)).get().remote).toMatchObject({
        relay: false,
        ownRelayEnabled: false,
        ownRelay: null,
      })
    }
  })

  it('toggles official and own relays independently while still accepting legacy choice patches', () => {
    const before = structuredClone(DEFAULT_SETTINGS)
    expect(
      mergeSettings(before, validateSettingsPatch({ remote: { relay: false } })).remote,
    ).toMatchObject({ relay: false, ownRelayEnabled: false })
    expect(
      mergeSettings(before, validateSettingsPatch({ remote: { relay: true } })).remote,
    ).toMatchObject({ relay: true, ownRelayEnabled: false })
    expect(() => validateSettingsPatch({ remote: { relay: 'elsewhere' } })).toThrow()
    // The own relay can only be enabled after its check saved an address.
    expect(() =>
      mergeSettings(before, validateSettingsPatch({ remote: { ownRelayEnabled: true } })),
    ).toThrow()
    expect(() =>
      mergeSettings(before, validateSettingsPatch({ remote: { relay: 'own' } })),
    ).toThrow()
    expect(() => validateSettingsPatch({ remote: { ownRelay: own } })).toThrow()
    // Saving a checked own relay preserves the official relay toggle.
    const checked = withOwnRelay(before, own)
    expect(checked.remote).toMatchObject({ relay: true, ownRelayEnabled: true, ownRelay: own })
    // Toggling official off leaves own relay on, and vice versa.
    const ownOnly = mergeSettings(checked, validateSettingsPatch({ remote: { relay: false } }))
    expect(ownOnly.remote).toMatchObject({ relay: false, ownRelayEnabled: true, ownRelay: own })
    const officialOnly = mergeSettings(
      checked,
      validateSettingsPatch({ remote: { ownRelayEnabled: false } }),
    )
    expect(officialOnly.remote).toMatchObject({
      relay: true,
      ownRelayEnabled: false,
      ownRelay: own,
    })
    expect(() => withOwnRelay(before, { url: 'https://relay.kettu.sh', pin: null })).toThrow()
  })

  it('holds direct connections on with no usable relay active, and frees them with either usable relay', () => {
    const on = structuredClone(DEFAULT_SETTINGS)
    on.remote.enabled = true
    on.remote.direct.enabled = false
    expect(
      effectiveDirect(
        { ...on, remote: { ...on.remote, relay: false, ownRelayEnabled: false } },
        true,
        false,
      ).enabled,
    ).toBe(true)
    expect(
      effectiveDirect(
        { ...on, remote: { ...on.remote, relay: true, ownRelayEnabled: false } },
        false,
        false,
      ).enabled,
    ).toBe(true)
    // Own relay configured and enabled, but missing its access key: direct MUST stay held on.
    expect(
      effectiveDirect(
        { ...on, remote: { ...on.remote, relay: false, ownRelayEnabled: true, ownRelay: own } },
        false,
        false,
      ).enabled,
    ).toBe(true)
    expect(
      effectiveDirect(
        { ...on, remote: { ...on.remote, relay: false, ownRelayEnabled: true, ownRelay: own } },
        false,
      ).enabled,
    ).toBe(true)
    // Own relay with its access key present unlocks turning off direct TCP even when signed out.
    expect(
      effectiveDirect(
        { ...on, remote: { ...on.remote, relay: false, ownRelayEnabled: true, ownRelay: own } },
        false,
        true,
      ).enabled,
    ).toBe(false)
    expect(
      effectiveDirect(
        { ...on, remote: { ...on.remote, relay: true, ownRelayEnabled: true, ownRelay: own } },
        true,
        true,
      ).enabled,
    ).toBe(false)
  })

  it('defaults remote.direct.web to false, validates patches, and never force-enables it during migration', async () => {
    expect(DEFAULT_SETTINGS.remote.direct.web).toBe(false)

    // Patch validation accepts booleans and rejects non-booleans.
    const enabled = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({ remote: { direct: { web: true } } }),
    )
    expect(enabled.remote.direct.web).toBe(true)
    const disabled = mergeSettings(
      enabled,
      validateSettingsPatch({ remote: { direct: { web: false } } }),
    )
    expect(disabled.remote.direct.web).toBe(false)
    expect(() => validateSettingsPatch({ remote: { direct: { web: 'yes' } } })).toThrow()

    // Existing config missing `web` (even before remoteDirectVersion migration) keeps `web: false`.
    await save({
      version: 1,
      remote: {
        enabled: true,
        direct: { enabled: false, port: 47821, addresses: [] },
      },
    })
    const migrated = (await SettingsStore.load(dir)).get()
    expect(migrated.remote.direct.enabled).toBe(true)
    expect(migrated.remote.direct.web).toBe(false)

    // Holding direct connections on with no relay never turns `web` on.
    const noRelay = structuredClone(DEFAULT_SETTINGS)
    noRelay.remote.enabled = true
    noRelay.remote.relay = false
    noRelay.remote.direct.enabled = false
    noRelay.remote.direct.web = false
    expect(effectiveDirect(noRelay, false)).toMatchObject({ enabled: true, web: false })

    // Host settings sync carries `direct.web` and defaults missing older hosts to false.
    expect(
      withHostSettings(structuredClone(DEFAULT_SETTINGS), hostSettingsPart(enabled)).remote.direct
        .web,
    ).toBe(true)
    const legacyPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete (legacyPart.remote.direct as { web?: boolean }).web
    expect(withHostSettings(enabled, legacyPart).remote.direct.web).toBe(false)
  })

  it('sends both independent booleans plus a legacy fallback field to older clients', () => {
    const file = withOwnRelay(structuredClone(DEFAULT_SETTINGS), own)
    const bothPart = hostSettingsPart(file)
    expect(bothPart.remote).toMatchObject({
      relay: true,
      ownRelayEnabled: true,
      relayChoice: 'kettu',
      ownRelay: own,
    })
    expect(withHostSettings(structuredClone(DEFAULT_SETTINGS), bothPart).remote).toMatchObject({
      relay: true,
      ownRelayEnabled: true,
      ownRelay: own,
    })
    // A host from before independent booleans sends relayChoice alone.
    const legacyOwn = {
      ...bothPart,
      remote: { ...bothPart.remote, relay: false, relayChoice: 'own' as const },
    }
    delete legacyOwn.remote.ownRelayEnabled
    expect(withHostSettings(structuredClone(DEFAULT_SETTINGS), legacyOwn).remote).toMatchObject({
      relay: false,
      ownRelayEnabled: true,
      ownRelay: own,
    })
    // An even older host sends only boolean `relay`.
    const older = { ...bothPart, remote: { ...bothPart.remote, relay: true } }
    delete older.remote.ownRelayEnabled
    delete (older.remote as { relayChoice?: unknown }).relayChoice
    delete (older.remote as { ownRelay?: unknown }).ownRelay
    expect(withHostSettings(structuredClone(DEFAULT_SETTINGS), older).remote).toMatchObject({
      relay: true,
      ownRelayEnabled: false,
      ownRelay: null,
      relayRegions: null,
    })
  })

  it('validates, deduplicates, normalizes, and forwards remote.relayRegions with legacy fallback', async () => {
    // Missing field in older settings.json defaults to null (automatic) without problems.
    await save({ version: 1, remote: { relay: true } })
    expect((await SettingsStore.load(dir)).get().remote.relayRegions).toBeNull()

    // Valid region list is deduplicated and strips 'main'.
    await save({ version: 1, remote: { relayRegions: ['main', 'gz-1', 'sh-1', 'gz-1'] } })
    expect((await SettingsStore.load(dir)).get().remote.relayRegions).toEqual(['gz-1', 'sh-1'])

    // Empty array or ['main'] normalizes to null (automatic).
    await save({ version: 1, remote: { relayRegions: ['main'] } })
    expect((await SettingsStore.load(dir)).get().remote.relayRegions).toBeNull()

    const before = structuredClone(DEFAULT_SETTINGS)
    const manual = mergeSettings(
      before,
      validateSettingsPatch({ remote: { relayRegions: ['main', 'gz-1', 'sh-1', 'gz-1'] } }),
    )
    expect(manual.remote.relayRegions).toEqual(['gz-1', 'sh-1'])
    expect(
      mergeSettings(manual, validateSettingsPatch({ remote: { relayRegions: [] } })).remote
        .relayRegions,
    ).toBeNull()
    expect(
      mergeSettings(manual, validateSettingsPatch({ remote: { relayRegions: null } })).remote
        .relayRegions,
    ).toBeNull()

    // Rejects invalid region ids, non-arrays, and lists exceeding MAX_REGIONS - 1 (7).
    expect(() => validateSettingsPatch({ remote: { relayRegions: 'gz-1' } })).toThrow()
    expect(() => validateSettingsPatch({ remote: { relayRegions: ['BAD_ID'] } })).toThrow()
    expect(() => validateSettingsPatch({ remote: { relayRegions: [''] } })).toThrow()
    expect(() =>
      validateSettingsPatch({
        remote: { relayRegions: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'] },
      }),
    ).toThrow()
    // Exactly 7 unique regions (plus 'main' stripped) is accepted.
    expect(
      mergeSettings(
        before,
        validateSettingsPatch({
          remote: { relayRegions: ['main', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'] },
        }),
      ).remote.relayRegions,
    ).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'])

    // HostAdmin settings projection preserves relayRegions and falls back to null for older hosts.
    const part = hostSettingsPart(manual)
    expect(part.remote.relayRegions).toEqual(['gz-1', 'sh-1'])
    expect(withHostSettings(structuredClone(DEFAULT_SETTINGS), part).remote.relayRegions).toEqual([
      'gz-1',
      'sh-1',
    ])
    const withoutField = structuredClone(part)
    delete withoutField.remote.relayRegions
    expect(
      withHostSettings(structuredClone(DEFAULT_SETTINGS), withoutField).remote.relayRegions,
    ).toBeNull()
  })

  it('validates, normalizes, and keeps remote.relayPreference strictly on the client', async () => {
    // Missing field in older settings.json defaults to 'auto' without problems.
    await save({ version: 1, remote: { relay: true } })
    expect((await SettingsStore.load(dir)).get().remote.relayPreference).toBe('auto')

    // Valid values normalize cleanly on load (trailing slash stripped for own relay origins).
    await save({ version: 1, remote: { relayPreference: 'official:gz-1' } })
    expect((await SettingsStore.load(dir)).get().remote.relayPreference).toBe('official:gz-1')

    await save({ version: 1, remote: { relayPreference: 'own:https://relay.example.com:8443/' } })
    expect((await SettingsStore.load(dir)).get().remote.relayPreference).toBe(
      'own:https://relay.example.com:8443',
    )

    // Invalid stored values fall back safely to 'auto'.
    for (const bad of ['garbage', 'official:BAD_ID', 'own:http://bad/path', 42, null]) {
      await save({ version: 1, remote: { relayPreference: bad } })
      expect((await SettingsStore.load(dir)).get().remote.relayPreference).toBe('auto')
    }

    // Patch validation normalizes valid preferences and rejects malformed ones.
    const before = structuredClone(DEFAULT_SETTINGS)
    const official = mergeSettings(
      before,
      validateSettingsPatch({ remote: { relayPreference: 'official:sh-1' } }),
    )
    expect(official.remote.relayPreference).toBe('official:sh-1')

    const own = mergeSettings(
      official,
      validateSettingsPatch({ remote: { relayPreference: 'own:https://relay.example.com/' } }),
    )
    expect(own.remote.relayPreference).toBe('own:https://relay.example.com')

    const auto = mergeSettings(own, validateSettingsPatch({ remote: { relayPreference: 'auto' } }))
    expect(auto.remote.relayPreference).toBe('auto')

    for (const bad of [
      '',
      'garbage',
      'official:BAD_ID',
      'own:https://relay.example.com/p',
      null,
      1,
    ]) {
      expect(() => validateSettingsPatch({ remote: { relayPreference: bad } })).toThrow()
    }

    // Client-only boundary: never sent in hostSettingsPart, split to client, preserved by withHostSettings.
    const patch = validateSettingsPatch({ remote: { relayPreference: 'official:gz-1' } })
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    const hostPart = hostSettingsPart(own)
    expect('relayPreference' in hostPart.remote).toBe(false)
    expect(withHostSettings(own, hostSettingsPart(before)).remote.relayPreference).toBe(
      'own:https://relay.example.com',
    )
  })

  it('defaults remote.autoUpdateSshDaemons to false, validates booleans, persists, and stays client-only', async () => {
    // Missing field in older settings.json defaults cleanly to false.
    await save({ version: 1, remote: { relay: true } })
    expect((await SettingsStore.load(dir)).get().remote.autoUpdateSshDaemons).toBe(false)

    // Persists true and reloads cleanly.
    const store = await SettingsStore.load(dir)
    store.update({ remote: { autoUpdateSshDaemons: true } })
    await store.flush()
    expect((await SettingsStore.load(dir)).get().remote.autoUpdateSshDaemons).toBe(true)

    // Invalid stored values fall back safely to false.
    for (const bad of ['yes', 1, null, {}]) {
      await save({ version: 1, remote: { autoUpdateSshDaemons: bad } })
      expect((await SettingsStore.load(dir)).get().remote.autoUpdateSshDaemons).toBe(false)
    }

    // Patch validation accepts booleans and rejects non-booleans.
    const before = structuredClone(DEFAULT_SETTINGS)
    const enabled = mergeSettings(
      before,
      validateSettingsPatch({ remote: { autoUpdateSshDaemons: true } }),
    )
    expect(enabled.remote.autoUpdateSshDaemons).toBe(true)
    const disabled = mergeSettings(
      enabled,
      validateSettingsPatch({ remote: { autoUpdateSshDaemons: false } }),
    )
    expect(disabled.remote.autoUpdateSshDaemons).toBe(false)
    for (const bad of ['true', 1, null, {}]) {
      expect(() => validateSettingsPatch({ remote: { autoUpdateSshDaemons: bad } })).toThrow()
    }

    // Client-only boundary: omitted from hostSettingsPart, routed to client patch, preserved across host sync.
    const patch = validateSettingsPatch({ remote: { autoUpdateSshDaemons: true } })
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(readOnlyHostKeys(patch as Record<string, unknown>)).toEqual([])
    const hostPart = hostSettingsPart(enabled)
    expect('autoUpdateSshDaemons' in hostPart.remote).toBe(false)
    expect(withHostSettings(enabled, hostSettingsPart(before)).remote.autoUpdateSshDaemons).toBe(
      true,
    )
  })
})

describe('sending while a turn is running', () => {
  it('queues by default and keeps a valid choice on load', async () => {
    expect((await SettingsStore.load(dir)).get().general.runningSend).toBe('queue')
    for (const choice of ['queue', 'steer', 'quickReply'] as const) {
      await save({ version: 1, general: { runningSend: choice } })
      expect((await SettingsStore.load(dir)).get().general.runningSend).toBe(choice)
    }
    for (const bad of ['now', '', true, null, 1]) {
      await save({ version: 1, general: { runningSend: bad } })
      expect((await SettingsStore.load(dir)).get().general.runningSend).toBe('queue')
    }
  })

  it('accepts queue, steer, or quickReply in a change, refuses the rest, and keeps it on the client', () => {
    for (const choice of ['steer', 'quickReply'] as const) {
      const patch = validateSettingsPatch({ general: { runningSend: choice } })
      expect(patch).toEqual({ general: { runningSend: choice } })
      const next = mergeSettings(DEFAULT_SETTINGS, patch)
      expect(next.general.runningSend).toBe(choice)
      expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
      expect(withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).general.runningSend).toBe(
        choice,
      )
    }
    for (const bad of ['now', '', false, null, 0]) {
      expect(() => validateSettingsPatch({ general: { runningSend: bad } })).toThrow()
    }
  })
})

describe('auto-following the active session in the sidebar', () => {
  it('defaults to true and keeps a stored boolean on load', async () => {
    expect((await SettingsStore.load(dir)).get().appearance.sidebarAutoFollow).toBe(true)
    await save({ version: 1, appearance: { sidebarAutoFollow: false } })
    expect((await SettingsStore.load(dir)).get().appearance.sidebarAutoFollow).toBe(false)
    await save({ version: 1, appearance: { sidebarAutoFollow: true } })
    expect((await SettingsStore.load(dir)).get().appearance.sidebarAutoFollow).toBe(true)
    for (const bad of ['yes', 1, null, {}]) {
      await save({ version: 1, appearance: { sidebarAutoFollow: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.sidebarAutoFollow).toBe(true)
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ appearance: { sidebarAutoFollow: false } })
    expect(patch).toEqual({ appearance: { sidebarAutoFollow: false } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.sidebarAutoFollow).toBe(false)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(
      withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).appearance.sidebarAutoFollow,
    ).toBe(false)

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().appearance.sidebarAutoFollow).toBe(false)

    for (const bad of ['false', 0, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { sidebarAutoFollow: bad } })).toThrow()
    }
  })
})

describe('showing compact activity time on sidebar session rows', () => {
  it('defaults to true and keeps a stored boolean on load', async () => {
    expect((await SettingsStore.load(dir)).get().appearance.sidebarActivityTime).toBe(true)
    await save({ version: 1, appearance: { sidebarActivityTime: false } })
    expect((await SettingsStore.load(dir)).get().appearance.sidebarActivityTime).toBe(false)
    await save({ version: 1, appearance: { sidebarActivityTime: true } })
    expect((await SettingsStore.load(dir)).get().appearance.sidebarActivityTime).toBe(true)
    for (const bad of ['yes', 1, null, {}]) {
      await save({ version: 1, appearance: { sidebarActivityTime: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.sidebarActivityTime).toBe(true)
    }
  })

  it('validates, merges, persists, catalogs and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ appearance: { sidebarActivityTime: false } })
    expect(patch).toEqual({ appearance: { sidebarActivityTime: false } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.sidebarActivityTime).toBe(false)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(
      withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).appearance.sidebarActivityTime,
    ).toBe(false)
    expect(CATALOG['appearance.sidebar-activity-time'].get?.(DEFAULT_SETTINGS, null)).toBe(true)
    expect(CATALOG['appearance.sidebar-activity-time'].get?.(next, null)).toBe(false)

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().appearance.sidebarActivityTime).toBe(false)

    for (const bad of ['false', 0, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { sidebarActivityTime: bad } })).toThrow()
    }
  })
})

describe('closing the side panel with its last tab', () => {
  it('defaults to true, migrates older false once, and keeps a stored boolean on load', async () => {
    expect((await SettingsStore.load(dir)).get().appearance.closeSidePanelWithLastTab).toBe(true)
    await save({
      version: 1,
      closeSidePanelWithLastTabVersion: 1,
      appearance: { closeSidePanelWithLastTab: true },
    })
    expect((await SettingsStore.load(dir)).get().appearance.closeSidePanelWithLastTab).toBe(true)
    await save({
      version: 1,
      closeSidePanelWithLastTabVersion: 1,
      appearance: { closeSidePanelWithLastTab: false },
    })
    expect((await SettingsStore.load(dir)).get().appearance.closeSidePanelWithLastTab).toBe(false)
    for (const bad of ['yes', 1, null, {}]) {
      await save({
        version: 1,
        closeSidePanelWithLastTabVersion: 1,
        appearance: { closeSidePanelWithLastTab: bad },
      })
      expect((await SettingsStore.load(dir)).get().appearance.closeSidePanelWithLastTab).toBe(true)
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ appearance: { closeSidePanelWithLastTab: false } })
    expect(patch).toEqual({ appearance: { closeSidePanelWithLastTab: false } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.closeSidePanelWithLastTab).toBe(false)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(
      withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).appearance
        .closeSidePanelWithLastTab,
    ).toBe(false)

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().appearance.closeSidePanelWithLastTab).toBe(false)

    for (const bad of ['true', 1, null, []]) {
      expect(() =>
        validateSettingsPatch({ appearance: { closeSidePanelWithLastTab: bad } }),
      ).toThrow()
    }
  })
})

describe('what this computer is called', () => {
  it('defaults to thisComputer and keeps a stored choice on load', async () => {
    expect((await SettingsStore.load(dir)).get().appearance.thisComputerName).toBe('thisComputer')
    await save({ version: 1, appearance: { thisComputerName: 'systemName' } })
    expect((await SettingsStore.load(dir)).get().appearance.thisComputerName).toBe('systemName')
    for (const bad of ['hostname', true, null, {}]) {
      await save({ version: 1, appearance: { thisComputerName: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.thisComputerName).toBe('thisComputer')
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ appearance: { thisComputerName: 'systemName' } })
    expect(patch).toEqual({ appearance: { thisComputerName: 'systemName' } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.thisComputerName).toBe('systemName')
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(
      withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).appearance.thisComputerName,
    ).toBe('systemName')

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().appearance.thisComputerName).toBe('systemName')

    for (const bad of ['hostname', 1, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { thisComputerName: bad } })).toThrow()
    }
  })
})

describe('sidebar arrangement with several computers', () => {
  it('defaults to byHost and keeps a stored choice on load', async () => {
    expect((await SettingsStore.load(dir)).get().appearance.sidebarArrangement).toBe('byHost')
    await save({ version: 1, appearance: { sidebarArrangement: 'flat' } })
    expect((await SettingsStore.load(dir)).get().appearance.sidebarArrangement).toBe('flat')
    for (const bad of ['top', true, null, {}]) {
      await save({ version: 1, appearance: { sidebarArrangement: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.sidebarArrangement).toBe('byHost')
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ appearance: { sidebarArrangement: 'flat' } })
    expect(patch).toEqual({ appearance: { sidebarArrangement: 'flat' } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.sidebarArrangement).toBe('flat')
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(
      withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).appearance.sidebarArrangement,
    ).toBe('flat')

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().appearance.sidebarArrangement).toBe('flat')

    for (const bad of ['top', 1, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { sidebarArrangement: bad } })).toThrow()
    }
  })
})

describe('sidebar project sort preference', () => {
  it('defaults to manual and keeps a stored choice on load', async () => {
    expect((await SettingsStore.load(dir)).get().appearance.projectSort).toBe('manual')
    await save({ version: 1, appearance: { projectSort: 'activity' } })
    expect((await SettingsStore.load(dir)).get().appearance.projectSort).toBe('activity')
    await save({ version: 1, appearance: { projectSort: 'manual' } })
    expect((await SettingsStore.load(dir)).get().appearance.projectSort).toBe('manual')
    for (const bad of ['recent', true, null, {}]) {
      await save({ version: 1, appearance: { projectSort: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.projectSort).toBe('manual')
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ appearance: { projectSort: 'activity' } })
    expect(patch).toEqual({ appearance: { projectSort: 'activity' } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.projectSort).toBe('activity')
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).appearance.projectSort).toBe(
      'activity',
    )

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().appearance.projectSort).toBe('activity')

    store.update(validateSettingsPatch({ appearance: { projectSort: 'manual' } }))
    await store.flush()
    expect((await SettingsStore.load(dir)).get().appearance.projectSort).toBe('manual')

    for (const bad of ['recent', 1, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { projectSort: bad } })).toThrow()
    }
  })
})

describe('macOS app bundle icon sync opt-in', () => {
  it('defaults to false, validates booleans, persists and stays client-only', async () => {
    expect((await SettingsStore.load(dir)).get().appearance.macSyncAppBundleIcon).toBe(false)
    await save({ version: 1, appearance: { macSyncAppBundleIcon: true } })
    expect((await SettingsStore.load(dir)).get().appearance.macSyncAppBundleIcon).toBe(true)
    for (const bad of ['yes', 1, null, {}]) {
      await save({ version: 1, appearance: { macSyncAppBundleIcon: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.macSyncAppBundleIcon).toBe(false)
    }

    const patch = validateSettingsPatch({ appearance: { macSyncAppBundleIcon: true } })
    expect(patch).toEqual({ appearance: { macSyncAppBundleIcon: true } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.macSyncAppBundleIcon).toBe(true)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(
      withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).appearance.macSyncAppBundleIcon,
    ).toBe(true)

    for (const bad of ['yes', 1, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { macSyncAppBundleIcon: bad } })).toThrow()
    }
  })
})

describe('window always on top', () => {
  it('defaults to false and keeps a stored boolean on load', async () => {
    expect((await SettingsStore.load(dir)).get().appearance.alwaysOnTop).toBe(false)
    await save({ version: 1, appearance: { alwaysOnTop: true } })
    expect((await SettingsStore.load(dir)).get().appearance.alwaysOnTop).toBe(true)
    await save({ version: 1, appearance: { alwaysOnTop: false } })
    expect((await SettingsStore.load(dir)).get().appearance.alwaysOnTop).toBe(false)
    for (const bad of ['yes', 1, null, {}]) {
      await save({ version: 1, appearance: { alwaysOnTop: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.alwaysOnTop).toBe(false)
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ appearance: { alwaysOnTop: true } })
    expect(patch).toEqual({ appearance: { alwaysOnTop: true } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.alwaysOnTop).toBe(true)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).appearance.alwaysOnTop).toBe(
      true,
    )

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().appearance.alwaysOnTop).toBe(true)

    for (const bad of ['true', 1, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { alwaysOnTop: bad } })).toThrow()
    }
  })
})

describe('tray icon visibility', () => {
  it('defaults to true and keeps a stored boolean on load', async () => {
    expect((await SettingsStore.load(dir)).get().general.trayIcon).toBe(true)
    await save({ version: 1, general: { trayIcon: false } })
    expect((await SettingsStore.load(dir)).get().general.trayIcon).toBe(false)
    await save({ version: 1, general: { trayIcon: true } })
    expect((await SettingsStore.load(dir)).get().general.trayIcon).toBe(true)
    for (const bad of ['no', 0, null, {}]) {
      await save({ version: 1, general: { trayIcon: bad } })
      expect((await SettingsStore.load(dir)).get().general.trayIcon).toBe(true)
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ general: { trayIcon: false } })
    expect(patch).toEqual({ general: { trayIcon: false } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.general.trayIcon).toBe(false)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).general.trayIcon).toBe(false)

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().general.trayIcon).toBe(false)

    for (const bad of ['false', 0, null, []]) {
      expect(() => validateSettingsPatch({ general: { trayIcon: bad } })).toThrow()
    }
  })
})

describe('what closing the window does (#8675)', () => {
  const platform = process.platform
  const setPlatform = (value: NodeJS.Platform) =>
    Object.defineProperty(process, 'platform', { value, configurable: true })
  afterEach(() => setPlatform(platform))

  it.each([
    [true, true, 'hide'],
    [false, true, 'quit'],
    [undefined, true, 'quit'],
    // Its window could only be found again by opening Kettu anew.
    [true, false, 'minimize'],
  ] as const)(
    'takes over running in the background: %s, with a tray icon: %s',
    async (background, trayIcon, expected) => {
      await save({ version: 1, general: { background, trayIcon } })
      expect(closeBehavior((await SettingsStore.load(dir)).get())).toBe(expected)
    },
  )

  it('validates, persists and keeps the choice on the client', async () => {
    const patch = validateSettingsPatch(closeBehaviorPatch('minimize'))
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect(closeBehavior((await SettingsStore.load(dir)).get())).toBe('minimize')
    for (const bad of ['true', 1, null, []]) {
      expect(() => validateSettingsPatch({ general: { minimizeOnClose: bad } })).toThrow()
    }
    // An unreadable value falls back to hiding, not to quitting.
    await save({ version: 1, general: { background: true, minimizeOnClose: 'yes' } })
    expect(closeBehavior((await SettingsStore.load(dir)).get())).toBe('hide')
  })

  it.each(['win32', 'linux', 'darwin'] as const)(
    'survives remote access being on for a while, on %s',
    async (system) => {
      setPlatform(system)
      const on = mergeSettings(
        DEFAULT_SETTINGS,
        validateSettingsPatch({ remote: { enabled: true } }),
      )
      expect(closeBehavior(on)).toBe('hide')
      const off = mergeSettings(on, validateSettingsPatch({ remote: { enabled: false } }))
      // macOS turns its own switch on with remote access, as it did before.
      expect(off.general.background).toBe(system === 'darwin')
    },
  )
})

describe('selectable desktop app icon', () => {
  it('defaults to kettu, accepts all six icons and legacy default alias, and falls back on invalid values', async () => {
    expect((await SettingsStore.load(dir)).get().appearance.appIcon).toBe('kettu')
    for (const icon of APP_ICONS) {
      await save({ version: 1, appearance: { appIcon: icon } })
      expect((await SettingsStore.load(dir)).get().appearance.appIcon).toBe(icon)
    }
    await save({ version: 1, appearance: { appIcon: 'default' } })
    expect((await SettingsStore.load(dir)).get().appearance.appIcon).toBe('kettu')
    for (const bad of ['unknown', '', 42, null, {}]) {
      await save({ version: 1, appearance: { appIcon: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.appIcon).toBe('kettu')
    }
  })

  it('validates, normalizes, merges, persists and keeps the app icon on the client', async () => {
    const patch = validateSettingsPatch({ appearance: { appIcon: 'ink-sheets' } })
    expect(patch).toEqual({ appearance: { appIcon: 'ink-sheets' } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.appIcon).toBe('ink-sheets')
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).appearance.appIcon).toBe(
      'ink-sheets',
    )

    const legacyPatch = validateSettingsPatch({ appearance: { appIcon: 'default' } })
    expect(mergeSettings(next, legacyPatch).appearance.appIcon).toBe('kettu')

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().appearance.appIcon).toBe('ink-sheets')

    for (const bad of ['blue', '', 0, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { appIcon: bad } })).toThrow()
    }
  })
})

describe('prompt cache expiry notice setting', () => {
  it('defaults to true for fresh and legacy files, loads stored booleans, and falls back to true on invalid values', async () => {
    expect((await SettingsStore.load(dir)).get().thread.promptCacheExpiryNotice).toBe(true)
    await save({ version: 1, thread: { outlineSummaries: true } })
    expect((await SettingsStore.load(dir)).get().thread.promptCacheExpiryNotice).toBe(true)
    await save({ version: 1, thread: { promptCacheExpiryNotice: false } })
    expect((await SettingsStore.load(dir)).get().thread.promptCacheExpiryNotice).toBe(false)
    await save({ version: 1, thread: { promptCacheExpiryNotice: true } })
    expect((await SettingsStore.load(dir)).get().thread.promptCacheExpiryNotice).toBe(true)
    for (const bad of ['no', 0, null, {}]) {
      await save({ version: 1, thread: { promptCacheExpiryNotice: bad } })
      expect((await SettingsStore.load(dir)).get().thread.promptCacheExpiryNotice).toBe(true)
    }
  })

  it('validates, merges, persists, stays client-side, and exposes the settings catalog entry', async () => {
    const patch = validateSettingsPatch({ thread: { promptCacheExpiryNotice: false } })
    expect(patch).toEqual({ thread: { promptCacheExpiryNotice: false } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.thread.promptCacheExpiryNotice).toBe(false)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(
      withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).thread.promptCacheExpiryNotice,
    ).toBe(false)

    const entry = CATALOG['conversation.prompt-cache-expiry-notice']
    expect(entry.section).toBe('notifications')
    expect(entry.part).toBe('desktop')
    expect(entry.kind).toBe('switch')
    expect(entry.get?.(DEFAULT_SETTINGS, null)).toBe(true)
    expect(entry.patch?.(false, DEFAULT_SETTINGS, null)).toEqual({
      thread: { promptCacheExpiryNotice: false },
    })

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().thread.promptCacheExpiryNotice).toBe(false)

    const reenable = validateSettingsPatch({ thread: { promptCacheExpiryNotice: true } })
    store.update(reenable)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().thread.promptCacheExpiryNotice).toBe(true)

    for (const bad of ['false', 0, null, []]) {
      expect(() => validateSettingsPatch({ thread: { promptCacheExpiryNotice: bad } })).toThrow()
    }
  })
})

describe('prompt cache drop notice setting', () => {
  it('defaults to false, loads stored booleans, and falls back to false on invalid values', async () => {
    expect((await SettingsStore.load(dir)).get().thread.promptCacheDropNotice).toBe(false)
    await save({ version: 1, thread: { promptCacheDropNotice: true } })
    expect((await SettingsStore.load(dir)).get().thread.promptCacheDropNotice).toBe(true)
    await save({ version: 1, thread: { promptCacheDropNotice: false } })
    expect((await SettingsStore.load(dir)).get().thread.promptCacheDropNotice).toBe(false)
    for (const bad of ['yes', 1, null, {}]) {
      await save({ version: 1, thread: { promptCacheDropNotice: bad } })
      expect((await SettingsStore.load(dir)).get().thread.promptCacheDropNotice).toBe(false)
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ thread: { promptCacheDropNotice: true } })
    expect(patch).toEqual({ thread: { promptCacheDropNotice: true } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.thread.promptCacheDropNotice).toBe(true)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(
      withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).thread.promptCacheDropNotice,
    ).toBe(true)

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().thread.promptCacheDropNotice).toBe(true)

    for (const bad of ['true', 1, null, []]) {
      expect(() => validateSettingsPatch({ thread: { promptCacheDropNotice: bad } })).toThrow()
    }
  })
})

describe('conversation width preset', () => {
  it('defaults to standard for fresh and legacy files, accepts valid presets, and sanitizes invalid values', async () => {
    expect((await SettingsStore.load(dir)).get().appearance.conversationWidth).toBe('standard')
    await save({ version: 1, appearance: { textSize: 'large' } })
    expect((await SettingsStore.load(dir)).get().appearance.conversationWidth).toBe('standard')

    for (const preset of CONVERSATION_WIDTHS) {
      await save({ version: 1, appearance: { conversationWidth: preset } })
      expect((await SettingsStore.load(dir)).get().appearance.conversationWidth).toBe(preset)
    }
    for (const bad of ['full', 'narrow', '', 1200, null, {}]) {
      await save({ version: 1, appearance: { conversationWidth: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.conversationWidth).toBe('standard')
    }
  })

  it('validates, merges, persists and keeps the preset on the client', async () => {
    const patch = validateSettingsPatch({ appearance: { conversationWidth: 'wide' } })
    expect(patch).toEqual({ appearance: { conversationWidth: 'wide' } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.conversationWidth).toBe('wide')
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(
      withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).appearance.conversationWidth,
    ).toBe('wide')

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().appearance.conversationWidth).toBe('wide')

    for (const bad of ['full', 'compact', '', 1088, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { conversationWidth: bad } })).toThrow()
    }
  })
})

describe('size settings and legacy migrations (#8601)', () => {
  it('keeps the interface text size on this computer, 13 px unless 12 to 16 is chosen', async () => {
    expect((await SettingsStore.load(dir)).get().appearance.uiSize).toBe(13)
    for (const bad of ['13', 11, 17, 13.5, null, {}]) {
      await save({ version: 1, appearance: { uiSize: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.uiSize).toBe(13)
      expect(() => validateSettingsPatch({ appearance: { uiSize: bad } })).toThrow()
    }
    for (const size of [12, 16]) {
      const patch = validateSettingsPatch({ appearance: { uiSize: size } })
      expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
      const store = await SettingsStore.load(dir)
      store.update(patch)
      await store.flush()
      const reloaded = (await SettingsStore.load(dir)).get().appearance
      expect(reloaded.uiSize).toBe(size)
      expect(reloaded.zoom).toBe(1)
    }
  })

  it('defaults textSize/codeSize/terminal.fontSize/zoom, migrates legacy values without quarantine, and sanitizes invalid values', async () => {
    const fresh = (await SettingsStore.load(dir)).get()
    expect(fresh.appearance.textSize).toBe(15)
    expect(fresh.appearance.codeSize).toBe(12)
    expect(fresh.terminal.fontSize).toBe(13)
    expect(fresh.appearance.zoom).toBe(1)

    // Text size migration: small -> 14, default -> 15, large -> 16 (and persists migrated number).
    for (const [legacy, expected] of [
      ['small', 14],
      ['default', 15],
      ['large', 16],
    ] as const) {
      await save({ version: 1, appearance: { textSize: legacy } })
      const store = await SettingsStore.load(dir)
      expect(store.get().appearance.textSize).toBe(expected)
      expect(store.get().appearance.codeSize).toBe(12)
      await store.flush()
      const written = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
      expect(written.appearance.textSize).toBe(expected)
    }

    // Code size migration: -1 -> 11, 0 -> 12, +1 -> 13 and small/default/large -> 11/12/13.
    for (const [legacy, expected] of [
      [-1, 11],
      [0, 12],
      [1, 13],
      ['small', 11],
      ['default', 12],
      ['large', 13],
    ] as const) {
      await save({ version: 1, appearance: { codeSize: legacy } })
      const store = await SettingsStore.load(dir)
      expect(store.get().appearance.codeSize).toBe(expected)
      await store.flush()
      const written = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
      expect(written.appearance.codeSize).toBe(expected)
    }

    // Numeric presets and full ranges accepted for textSize (12-22), codeSize (10-20), terminal (9-24).
    for (const preset of TEXT_SIZE_PRESETS) {
      await save({ version: 1, appearance: { textSize: preset } })
      expect((await SettingsStore.load(dir)).get().appearance.textSize).toBe(preset)
    }
    for (const preset of CODE_SIZE_PRESETS) {
      await save({ version: 1, appearance: { codeSize: preset } })
      expect((await SettingsStore.load(dir)).get().appearance.codeSize).toBe(preset)
    }
    for (const preset of [9, 12, 13, 14, ...TERMINAL_FONT_SIZE_PRESETS]) {
      await save({ version: 1, terminal: { fontSize: preset } })
      expect((await SettingsStore.load(dir)).get().terminal.fontSize).toBe(preset)
    }

    for (const bad of ['medium', 'xlarge', '', 11, 23, 15.5, null, {}]) {
      await save({ version: 1, appearance: { textSize: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.textSize).toBe(15)
    }
    for (const bad of ['medium', 'xlarge', '', 9, 21, 12.5, null, {}]) {
      await save({ version: 1, appearance: { codeSize: bad } })
      expect((await SettingsStore.load(dir)).get().appearance.codeSize).toBe(12)
    }
    for (const bad of ['13', 8, 25, 13.5, null, {}]) {
      await save({ version: 1, terminal: { fontSize: bad } })
      expect((await SettingsStore.load(dir)).get().terminal.fontSize).toBe(13)
    }
  })

  it('validates, merges, persists and keeps numeric size settings on the client', async () => {
    const patch = validateSettingsPatch({
      appearance: { textSize: 17, codeSize: 14, zoom: 1.15 },
      terminal: { fontSize: 16 },
    })
    expect(patch).toEqual({
      appearance: { textSize: 17, codeSize: 14, zoom: 1.15 },
      terminal: { fontSize: 16 },
    })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.textSize).toBe(17)
    expect(next.appearance.codeSize).toBe(14)
    expect(next.appearance.zoom).toBe(1.15)
    expect(next.terminal.fontSize).toBe(16)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).appearance.codeSize).toBe(14)

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    const reloaded = (await SettingsStore.load(dir)).get()
    expect(reloaded.appearance.textSize).toBe(17)
    expect(reloaded.appearance.codeSize).toBe(14)
    expect(reloaded.appearance.zoom).toBe(1.15)
    expect(reloaded.terminal.fontSize).toBe(16)

    for (const bad of ['medium', 'tiny', '', 9, 21, -1, 0, 1, 12.5, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { codeSize: bad } })).toThrow()
    }
    for (const bad of ['medium', '', 11, 23, 15.5, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { textSize: bad } })).toThrow()
    }
    for (const bad of [8, 25, 13.5, '13', null]) {
      expect(() => validateSettingsPatch({ terminal: { fontSize: bad } })).toThrow()
    }
    for (const bad of [0.49, 2.01, 1.155, 99, '100%', null]) {
      expect(() => validateSettingsPatch({ appearance: { zoom: bad } })).toThrow()
    }
  })
})

describe('code block appearance defaults', () => {
  it('defaults codeBlockWrap and codeBlockExpand to false for fresh and legacy files, accepts booleans, and sanitizes invalid values', async () => {
    const fresh = (await SettingsStore.load(dir)).get()
    expect(fresh.appearance.codeBlockWrap).toBe(false)
    expect(fresh.appearance.codeBlockExpand).toBe(false)

    await save({ version: 1, appearance: { textSize: 'large' } })
    const legacy = (await SettingsStore.load(dir)).get()
    expect(legacy.appearance.textSize).toBe(16)
    expect(legacy.appearance.codeBlockWrap).toBe(false)
    expect(legacy.appearance.codeBlockExpand).toBe(false)

    for (const value of [true, false]) {
      await save({ version: 1, appearance: { codeBlockWrap: value, codeBlockExpand: value } })
      const loaded = (await SettingsStore.load(dir)).get()
      expect(loaded.appearance.codeBlockWrap).toBe(value)
      expect(loaded.appearance.codeBlockExpand).toBe(value)
    }

    for (const bad of ['true', 'false', 1, 0, null, {}, []]) {
      await save({ version: 1, appearance: { codeBlockWrap: bad, codeBlockExpand: bad } })
      const sanitized = (await SettingsStore.load(dir)).get()
      expect(sanitized.appearance.codeBlockWrap).toBe(false)
      expect(sanitized.appearance.codeBlockExpand).toBe(false)
    }
  })

  it('validates, merges, persists and keeps codeBlockWrap and codeBlockExpand on the client', async () => {
    const patch = validateSettingsPatch({
      appearance: { codeBlockWrap: true, codeBlockExpand: true },
    })
    expect(patch).toEqual({ appearance: { codeBlockWrap: true, codeBlockExpand: true } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.codeBlockWrap).toBe(true)
    expect(next.appearance.codeBlockExpand).toBe(true)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    const withHost = withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS))
    expect(withHost.appearance.codeBlockWrap).toBe(true)
    expect(withHost.appearance.codeBlockExpand).toBe(true)

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    const reloaded = (await SettingsStore.load(dir)).get()
    expect(reloaded.appearance.codeBlockWrap).toBe(true)
    expect(reloaded.appearance.codeBlockExpand).toBe(true)

    for (const bad of ['true', 1, null, []]) {
      expect(() => validateSettingsPatch({ appearance: { codeBlockWrap: bad } })).toThrow()
      expect(() => validateSettingsPatch({ appearance: { codeBlockExpand: bad } })).toThrow()
    }
  })
})

describe('host cloud setting exposure to paired devices', () => {
  it('includes cloud.enabled and marketplaceCatalog in hostSettingsPart as read-only and defaults missing older parts', () => {
    const cloudOff = structuredClone(DEFAULT_SETTINGS)
    cloudOff.cloud.enabled = false
    cloudOff.cloud.marketplaceCatalog = true
    const cloudOn = structuredClone(DEFAULT_SETTINGS)
    cloudOn.cloud.enabled = true
    cloudOn.cloud.marketplaceCatalog = false

    const offPart = hostSettingsPart(cloudOff)
    const onPart = hostSettingsPart(cloudOn)
    expect(offPart.cloud).toEqual({ enabled: false, marketplaceCatalog: true })
    expect(onPart.cloud).toEqual({ enabled: true, marketplaceCatalog: false })

    // Remote host cloud settings override the viewer's local settings in either direction.
    expect(withHostSettings(cloudOn, offPart).cloud).toEqual({
      enabled: false,
      marketplaceCatalog: true,
    })
    expect(withHostSettings(cloudOff, onPart).cloud).toEqual({
      enabled: true,
      marketplaceCatalog: false,
    })

    // An older host omits cloud from settings.get; treat cloud as on and marketplaceCatalog as off.
    const olderPart = structuredClone(offPart)
    delete olderPart.cloud
    expect(withHostSettings(cloudOff, olderPart).cloud).toEqual({
      enabled: true,
      marketplaceCatalog: false,
    })

    // An older host with cloud.enabled only defaults marketplaceCatalog to false.
    const legacyCloudOnly = structuredClone(offPart)
    delete legacyCloudOnly.cloud?.marketplaceCatalog
    expect(withHostSettings(cloudOff, legacyCloudOnly).cloud).toEqual({
      enabled: false,
      marketplaceCatalog: false,
    })

    // Paired devices never treat cloud or cloud.marketplaceCatalog as writable host settings.
    expect(splitSettingsPatch({ cloud: { enabled: false } })).toEqual({
      host: null,
      client: { cloud: { enabled: false } },
    })
    expect(readOnlyHostKeys({ cloud: { enabled: false } })).toEqual(['cloud'])
    expect(readOnlyHostKeys({ cloud: { marketplaceCatalog: true } })).toEqual(['cloud'])
    expect(readOnlyHostKeys({ cloud: {} })).toEqual(['cloud'])
    expect(readOnlyHostKeys({ git: { backgroundFetch: true } })).toEqual([])
  })
})

describe('host git.newSessionWorkspace setting exposure and catalog', () => {
  it('syncs git.newSessionWorkspace via hostSettingsPart, defaults older hosts to local, and matches catalog', () => {
    const worktreeHost = structuredClone(DEFAULT_SETTINGS)
    worktreeHost.git.newSessionWorkspace = 'worktree'
    const localClient = structuredClone(DEFAULT_SETTINGS)
    localClient.git.newSessionWorkspace = 'local'

    const part = hostSettingsPart(worktreeHost)
    expect(part.git.newSessionWorkspace).toBe('worktree')
    expect(withHostSettings(localClient, part).git.newSessionWorkspace).toBe('worktree')

    // Older hosts omit newSessionWorkspace from git; fall back to local instead of localClient's override.
    const olderPart = structuredClone(part)
    delete (olderPart.git as Partial<typeof olderPart.git>).newSessionWorkspace
    expect(withHostSettings(worktreeHost, olderPart).git.newSessionWorkspace).toBe('local')

    // Unknown future values from another host normalize safely back to local.
    const futurePart = structuredClone(part)
    ;(futurePart.git as Record<string, unknown>).newSessionWorkspace = 'unknown-policy'
    expect(withHostSettings(worktreeHost, futurePart).git.newSessionWorkspace).toBe('local')

    const entry = CATALOG['git.new-session-workspace']
    expect(entry.section).toBe('git')
    expect(entry.part).toBe('host')
    expect(entry.kind).toBe('choice')
    expect(entry.get?.(worktreeHost, null)).toBe('worktree')
    expect(entry.patch?.('remember', worktreeHost, null)).toEqual({
      git: { newSessionWorkspace: 'remember' },
    })
  })
})

describe('host computerUse setting exposure to paired devices', () => {
  it('includes computerUse in hostSettingsPart as writable except local-only allowRemoteAgentAutomation and defaults missing older parts safely', () => {
    const enabled = structuredClone(DEFAULT_SETTINGS)
    enabled.computerUse = {
      enabled: true,
      allowedApps: [{ id: 'com.apple.Safari', name: 'Safari' }],
      blockedApps: [{ id: 'com.example.bank', name: 'Bank' }],
      pauseOnUse: false,
      stopShortcut: 'Control+Alt+Command+K',
      allowRemoteAgentAutomation: true,
    }
    const disabled = structuredClone(DEFAULT_SETTINGS)
    expect(disabled.computerUse.allowRemoteAgentAutomation).toBe(false)

    const onPart = hostSettingsPart(enabled)
    const offPart = hostSettingsPart(disabled)
    expect(onPart.computerUse).toEqual(enabled.computerUse)
    expect(offPart.computerUse).toEqual(disabled.computerUse)

    // Remote host computerUse overrides the viewer's local setting in either direction.
    expect(withHostSettings(disabled, onPart).computerUse).toEqual(enabled.computerUse)
    expect(withHostSettings(enabled, offPart).computerUse).toEqual(disabled.computerUse)

    // An older host omits computerUse from settings.get; fall back to defaults instead of local state.
    const olderPart = structuredClone(onPart)
    delete olderPart.computerUse
    expect(withHostSettings(enabled, olderPart).computerUse).toEqual(DEFAULT_SETTINGS.computerUse)

    // Malformed entries from a partial payload (including an older host omitting blockedApps) are sanitized safely.
    const partialPart = structuredClone(offPart)
    partialPart.computerUse = {
      enabled: true,
      allowedApps: [
        { id: 'com.apple.Finder', name: 'Finder' },
        { id: '', name: 'Bad' },
      ],
      pauseOnUse: 'yes' as unknown as boolean,
      stopShortcut: 'not-a-shortcut',
      allowRemoteAgentAutomation: 'true' as unknown as boolean,
    } as unknown as typeof partialPart.computerUse
    expect(withHostSettings(disabled, partialPart).computerUse).toEqual({
      enabled: true,
      allowedApps: [{ id: 'com.apple.Finder', name: 'Finder' }],
      blockedApps: [],
      pauseOnUse: DEFAULT_SETTINGS.computerUse.pauseOnUse,
      stopShortcut: DEFAULT_SETTINGS.computerUse.stopShortcut,
      allowRemoteAgentAutomation: false,
    })

    // 已配对主机允许远程读写常规 computerUse 设置，但 allowRemoteAgentAutomation 必须保持本机专属只读
    expect(splitSettingsPatch({ computerUse: { enabled: true } })).toEqual({
      host: { computerUse: { enabled: true } },
      client: null,
    })
    expect(readOnlyHostKeys({ computerUse: { enabled: true } })).toEqual([])
    expect(readOnlyHostKeys({ computerUse: { allowedApps: [] } })).toEqual([])
    expect(readOnlyHostKeys({ computerUse: { blockedApps: [] } })).toEqual([])
    expect(readOnlyHostKeys({ computerUse: {} })).toEqual([])
    expect(readOnlyHostKeys({ computerUse: { allowRemoteAgentAutomation: true } })).toEqual([
      'computerUse.allowRemoteAgentAutomation',
    ])
    expect(
      readOnlyHostKeys(
        { computerUse: { allowRemoteAgentAutomation: false } },
        { webRemoteAdmin: true },
      ),
    ).toEqual(['computerUse.allowRemoteAgentAutomation'])
    expect(() =>
      assertRemoteSettingsPatchAllowed(disabled, {
        computerUse: { allowRemoteAgentAutomation: true },
      }),
    ).toThrow(/only be changed locally/i)
    expect(() =>
      assertRemoteSettingsPatchAllowed(enabled, {
        computerUse: { allowRemoteAgentAutomation: false },
      }),
    ).toThrow(/only be changed locally/i)
    // Agent settings catalog exposes allowRemoteAgentAutomation only as read-only info (never writable).
    const remoteAgentEntry = CATALOG['computer-use.allow-remote-agent-automation']
    expect(remoteAgentEntry.kind).toBe('info')
    expect(remoteAgentEntry.patch).toBeUndefined()
  })

  it('defaults missing computerUse.blockedApps on old settings files, strips blocked apps from allowedApps, and prevents re-allowing blocked apps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-blocked-apps-'))
    try {
      // Old settings.json without blockedApps loads cleanly with blockedApps: [].
      await writeFile(
        join(dir, 'settings.json'),
        JSON.stringify({
          version: 1,
          computerUse: {
            enabled: true,
            allowedApps: [
              { id: 'com.apple.TextEdit', name: 'TextEdit' },
              { id: 'com.apple.notes', name: 'Notes' },
            ],
            pauseOnUse: true,
            stopShortcut: '',
          },
        }),
      )
      const store = await SettingsStore.load(dir)
      expect(store.get().computerUse.blockedApps).toEqual([])
      expect(store.get().computerUse.allowedApps).toEqual([
        { id: 'com.apple.TextEdit', name: 'TextEdit' },
        { id: 'com.apple.notes', name: 'Notes' },
      ])

      // Adding an app to blockedApps removes it from allowedApps (case-insensitively by id).
      store.update({
        computerUse: {
          blockedApps: [{ id: 'com.apple.textedit', name: 'TextEdit' }],
        },
      })
      expect(store.get().computerUse.blockedApps).toEqual([
        { id: 'com.apple.textedit', name: 'TextEdit' },
      ])
      expect(store.get().computerUse.allowedApps).toEqual([
        { id: 'com.apple.notes', name: 'Notes' },
      ])

      // Always-allowing a blocked app via session card is a no-op and never puts it back into allowedApps.
      store.allowComputerApp({ id: 'Com.Apple.TextEdit', name: 'TextEdit' })
      expect(store.get().computerUse.allowedApps).toEqual([
        { id: 'com.apple.notes', name: 'Notes' },
      ])

      // Patching allowedApps with a blocked app strips the blocked app so blockedApps always wins.
      store.update({
        computerUse: {
          allowedApps: [
            { id: 'com.apple.textedit', name: 'TextEdit' },
            { id: 'com.apple.notes', name: 'Notes' },
          ],
        },
      })
      expect(store.get().computerUse.allowedApps).toEqual([
        { id: 'com.apple.notes', name: 'Notes' },
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps valid computerUse.blockedApps entries and merges case-only duplicates when settings.json contains corrupt entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-blocked-lenient-'))
    try {
      await writeFile(
        join(dir, 'settings.json'),
        JSON.stringify({
          version: 1,
          computerUse: {
            enabled: true,
            allowedApps: [
              { id: 'Com.Example.Bank', name: 'Acme Bank' },
              { id: 'com.example.notes', name: 'Mock Notes' },
            ],
            blockedApps: [
              { id: 123, name: 'Corrupt Entry' },
              { id: 'Com.Example.Bank', name: 'Acme Bank', extraField: 'ignored' },
              { id: 'com.example.bank', name: 'Acme Bank Duplicate' },
              { id: 'com.example.vault', name: 'Acme Vault' },
            ],
            pauseOnUse: true,
            stopShortcut: '',
          },
        }),
      )
      const store = await SettingsStore.load(dir)
      expect(store.get().computerUse.blockedApps).toEqual([
        { id: 'com.example.bank', name: 'Acme Bank' },
        { id: 'com.example.vault', name: 'Acme Vault' },
      ])
      expect(store.get().computerUse.allowedApps).toEqual([
        { id: 'com.example.notes', name: 'Mock Notes' },
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('normalizes new allowComputerApp ids while matching existing mixed-case allowedApps and blockedApps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-allowed-case-'))
    try {
      await writeFile(
        join(dir, 'settings.json'),
        JSON.stringify({
          version: 1,
          computerUse: {
            enabled: true,
            allowedApps: [{ id: 'Code.exe', name: 'VS Code' }],
            blockedApps: [{ id: 'Com.Example.Vault', name: 'Vault' }],
            pauseOnUse: true,
            stopShortcut: '',
          },
        }),
      )
      const store = await SettingsStore.load(dir)
      // Existing stored mixed-case allowedApps entry is kept without forced migration.
      expect(store.get().computerUse.allowedApps).toEqual([{ id: 'Code.exe', name: 'VS Code' }])

      // Re-allowing the same app in different case deduplicates without adding a second row.
      store.allowComputerApp({ id: 'code.exe', name: 'VS Code' })
      expect(store.get().computerUse.allowedApps).toEqual([{ id: 'Code.exe', name: 'VS Code' }])

      // Newly allowed apps are stored with normalized lowercase id.
      store.allowComputerApp({ id: ' Com.Apple.Preview ', name: ' Preview ' })
      expect(store.get().computerUse.allowedApps).toEqual([
        { id: 'Code.exe', name: 'VS Code' },
        { id: 'com.apple.preview', name: 'Preview' },
      ])

      // Blocked apps cannot be added to allowedApps regardless of casing.
      store.allowComputerApp({ id: 'com.example.vault', name: 'Vault' })
      expect(store.get().computerUse.allowedApps).toEqual([
        { id: 'Code.exe', name: 'VS Code' },
        { id: 'com.apple.preview', name: 'Preview' },
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy remote.terminal=false to true on load and always allows devices in terminalSettings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-terminal-'))
    try {
      const legacy = structuredClone(DEFAULT_SETTINGS)
      legacy.remote.terminal = false
      await writeFile(join(dir, 'settings.json'), JSON.stringify(legacy))
      const store = await SettingsStore.load(dir)
      await store.flush()
      expect(store.get().remote.terminal).toBe(true)
      expect(terminalSettings(legacy).allowDevices).toBe(true)
      expect(terminalSettings(store.get()).allowDevices).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('host diagnostics.verboseUntil exposure to paired devices', () => {
  it('includes diagnostics.verboseUntil as a writable host setting and handles older or malformed parts safely', () => {
    const until = Date.now() + 2 * 60 * 60 * 1000
    const enabled = structuredClone(DEFAULT_SETTINGS)
    enabled.diagnostics = { verboseUntil: until }
    const disabled = structuredClone(DEFAULT_SETTINGS)

    const onPart = hostSettingsPart(enabled)
    const offPart = hostSettingsPart(disabled)
    expect(onPart.diagnostics).toEqual({ verboseUntil: until })
    expect(offPart.diagnostics).toEqual({ verboseUntil: null })

    // Remote host diagnostics overrides the viewer's local diagnostics in either direction.
    expect(withHostSettings(disabled, onPart).diagnostics).toEqual({ verboseUntil: until })
    expect(withHostSettings(enabled, offPart).diagnostics).toEqual({ verboseUntil: null })

    // An older host omits diagnostics from settings.get; fall back to off instead of local state.
    const olderPart = structuredClone(onPart)
    delete olderPart.diagnostics
    expect(withHostSettings(enabled, olderPart).diagnostics).toEqual({ verboseUntil: null })

    // Malformed payloads are sanitized to off.
    const malformed = structuredClone(offPart)
    malformed.diagnostics = { verboseUntil: -50 }
    expect(withHostSettings(enabled, malformed).diagnostics).toEqual({ verboseUntil: null })

    // Paired devices treat diagnostics.verboseUntil as a writable host setting.
    expect(splitSettingsPatch({ diagnostics: { verboseUntil: until } })).toEqual({
      host: { diagnostics: { verboseUntil: until } },
      client: null,
    })
    expect(splitSettingsPatch({ diagnostics: { verboseUntil: null } })).toEqual({
      host: { diagnostics: { verboseUntil: null } },
      client: null,
    })
    expect(readOnlyHostKeys({ diagnostics: { verboseUntil: until } })).toEqual([])

    // Patch validation allows null and times within a day, and rejects negative or far-future times.
    expect(validateSettingsPatch({ diagnostics: { verboseUntil: until } })).toEqual({
      diagnostics: { verboseUntil: until },
    })
    expect(validateSettingsPatch({ diagnostics: { verboseUntil: null } })).toEqual({
      diagnostics: { verboseUntil: null },
    })
    for (const bad of [
      -1,
      Date.now() + 25 * 60 * 60 * 1000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      'soon',
      true,
    ]) {
      expect(() => validateSettingsPatch({ diagnostics: { verboseUntil: bad } })).toThrow()
    }
  })
})

describe('host remote read-only vs writable setting split', () => {
  it('projects both writable and read-only remote keys in hostSettingsPart without dropping either', () => {
    const file = structuredClone(DEFAULT_SETTINGS)
    file.remote = {
      ...file.remote,
      enabled: true,
      name: 'Lab Mac',
      direct: {
        enabled: false,
        web: false,
        port: 44444,
        addresses: [{ host: '10.0.0.2', port: 44444 }],
      },
      terminal: true,
      relay: true,
      relayRegions: ['gz-1', 'sh-1'],
      relayPreference: 'official:gz-1',
      autoUpdateSshDaemons: true,
      ownRelayEnabled: true,
      ownRelay: { url: 'https://relay.example.com', pin: null },
      ownRelays: [
        {
          id: 'default',
          name: null,
          url: 'https://relay.example.com',
          pin: null,
          enabled: true,
        },
      ],
      relayOrder: ['official', 'community', 'own:default'],
      discoverable: false,
      webRemoteAdmin: false,
      preventSleep: 'ac',
      allowUserForwards: true,
      allowLanForwards: false,
      inbox: {
        dir: join(dir, 'drop'),
        requireConfirm: true,
        minFreeBytes: 1024 * 1024 * 1024,
      },
    }

    const part = hostSettingsPart(file)
    expect(part.remote).toMatchObject({
      enabled: true,
      name: 'Lab Mac',
      direct: {
        enabled: false,
        web: false,
        port: 44444,
        addresses: [{ host: '10.0.0.2', port: 44444 }],
      },
      terminal: true,
      relay: true,
      relayRegions: ['gz-1', 'sh-1'],
      ownRelayEnabled: true,
      ownRelay: { url: 'https://relay.example.com', pin: null },
      ownRelays: [
        {
          id: 'default',
          name: null,
          url: 'https://relay.example.com',
          pin: null,
          enabled: true,
        },
      ],
      relayOrder: ['official', 'community', 'own:default'],
      discoverable: false,
      webRemoteAdmin: false,
      preventSleep: 'ac',
      allowUserForwards: true,
      allowLanForwards: false,
      inbox: {
        dir: join(dir, 'drop'),
        requireConfirm: true,
        minFreeBytes: 1024 * 1024 * 1024,
      },
    })
    expect('relayPreference' in part.remote).toBe(false)
    expect('autoUpdateSshDaemons' in part.remote).toBe(false)

    // Mutating the projected copy never mutates the host's settings file.
    part.remote.direct.addresses.push({ host: '10.0.0.9', port: 44444 })
    expect(file.remote.direct.addresses).toEqual([{ host: '10.0.0.2', port: 44444 }])

    const merged = withHostSettings(structuredClone(DEFAULT_SETTINGS), hostSettingsPart(file))
    expect(merged.remote).toEqual({
      ...file.remote,
      relayPreference: DEFAULT_SETTINGS.remote.relayPreference,
      autoUpdateSshDaemons: DEFAULT_SETTINGS.remote.autoUpdateSshDaemons,
    })
  })

  it('flags every read-only remote key including nested direct patches while permitting name, relayRegions, and client relayPreference', () => {
    expect(readOnlyHostKeys({ remote: { name: 'Studio' } })).toEqual([])
    expect(readOnlyHostKeys({ remote: { relayRegions: ['gz-1'] } })).toEqual([])
    expect(readOnlyHostKeys({ remote: { name: 'Studio', relayRegions: null } })).toEqual([])
    expect(readOnlyHostKeys({ remote: { relayPreference: 'official:gz-1' } })).toEqual([])
    expect(readOnlyHostKeys({ remote: { name: 'Studio', enabled: undefined } })).toEqual([])

    expect(readOnlyHostKeys({ remote: { enabled: false } })).toEqual(['remote.enabled'])
    expect(readOnlyHostKeys({ remote: { terminal: true } })).toEqual(['remote.terminal'])
    expect(readOnlyHostKeys({ remote: { direct: { enabled: true } } })).toEqual(['remote.direct'])
    expect(readOnlyHostKeys({ remote: { direct: { port: 42000 } } })).toEqual(['remote.direct'])
    expect(readOnlyHostKeys({ remote: { relay: false } })).toEqual(['remote.relay'])
    expect(readOnlyHostKeys({ remote: { ownRelayEnabled: true } })).toEqual([
      'remote.ownRelayEnabled',
    ])
    expect(
      readOnlyHostKeys({ remote: { ownRelay: { url: 'https://relay.example.com', pin: null } } }),
    ).toEqual(['remote.ownRelay'])
    expect(readOnlyHostKeys({ remote: { discoverable: false } })).toEqual(['remote.discoverable'])
    expect(readOnlyHostKeys({ remote: { webRemoteAdmin: true } })).toEqual([
      'remote.webRemoteAdmin',
    ])
    expect(readOnlyHostKeys({ remote: { preventSleep: 'always' } })).toEqual([
      'remote.preventSleep',
    ])
    expect(
      readOnlyHostKeys({ remote: { name: 'Studio', direct: { port: 42000 }, terminal: true } }),
    ).toEqual(['remote.direct', 'remote.terminal'])
    expect(readOnlyHostKeys({ remote: null })).toEqual(['remote'])

    // Only writable remote keys go into the host side of splitSettingsPatch.
    expect(splitSettingsPatch({ remote: { name: 'Studio', relayRegions: ['gz-1'] } })).toEqual({
      host: { remote: { name: 'Studio', relayRegions: ['gz-1'] } },
      client: null,
    })
    expect(
      splitSettingsPatch({ remote: { name: 'Studio', relayPreference: 'official:gz-1' } }),
    ).toEqual({
      host: { remote: { name: 'Studio' } },
      client: { remote: { relayPreference: 'official:gz-1' } },
    })
    expect(splitSettingsPatch({ remote: { enabled: false } }).host).toBeNull()
    expect(splitSettingsPatch({ remote: { terminal: true } }).host).toBeNull()
    expect(splitSettingsPatch({ remote: { direct: { port: 42000 } } }).host).toBeNull()
  })
})

describe('thread auto-expand settings', () => {
  it('uses defaults and keeps valid stored values on load', async () => {
    const fresh = (await SettingsStore.load(dir)).get().thread
    expect(fresh.autoExpandTools).toBe('none')
    expect(fresh.autoExpandDepth).toBe('details')
    expect(fresh.thoughtExpand).toBe('collapsed')

    await save({
      version: 1,
      thread: {
        autoExpandTools: 'all',
        autoExpandDepth: 'full',
        thoughtExpand: 'expanded',
      },
    })
    const loaded = (await SettingsStore.load(dir)).get().thread
    expect(loaded.autoExpandTools).toBe('all')
    expect(loaded.autoExpandDepth).toBe('full')
    expect(loaded.thoughtExpand).toBe('expanded')

    await save({
      version: 1,
      thread: {
        autoExpandTools: 'errors',
        autoExpandDepth: 'deep',
        thoughtExpand: true,
      },
    })
    const fallback = (await SettingsStore.load(dir)).get().thread
    expect(fallback.autoExpandTools).toBe('none')
    expect(fallback.autoExpandDepth).toBe('details')
    expect(fallback.thoughtExpand).toBe('collapsed')
  })

  it('validates, merges, persists and keeps thread expand settings on the client', async () => {
    const patch = validateSettingsPatch({
      thread: {
        autoExpandTools: 'failed',
        autoExpandDepth: 'groups',
        thoughtExpand: 'expanded',
      },
    })
    expect(patch).toEqual({
      thread: {
        autoExpandTools: 'failed',
        autoExpandDepth: 'groups',
        thoughtExpand: 'expanded',
      },
    })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.thread).toMatchObject({
      autoExpandTools: 'failed',
      autoExpandDepth: 'groups',
      thoughtExpand: 'expanded',
    })
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).thread).toMatchObject({
      autoExpandTools: 'failed',
      autoExpandDepth: 'groups',
      thoughtExpand: 'expanded',
    })

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().thread).toMatchObject({
      autoExpandTools: 'failed',
      autoExpandDepth: 'groups',
      thoughtExpand: 'expanded',
    })

    expect(() => validateSettingsPatch({ thread: { autoExpandTools: 'some' } })).toThrow()
    expect(() => validateSettingsPatch({ thread: { autoExpandDepth: 'all' } })).toThrow()
    expect(() => validateSettingsPatch({ thread: { thoughtExpand: true } })).toThrow()
  })
})

describe('question layout setting', () => {
  it('defaults to steps, loads valid values, and falls back to steps on unknown or invalid values', async () => {
    expect((await SettingsStore.load(dir)).get().thread.questionLayout).toBe('steps')
    expect(questionLayoutOf(undefined)).toBe('steps')
    expect(questionLayoutOf('unknown')).toBe('steps')
    expect(questionLayoutOf('all')).toBe('all')

    await save({ version: 1, thread: { questionLayout: 'all' } })
    expect((await SettingsStore.load(dir)).get().thread.questionLayout).toBe('all')
    await save({ version: 1, thread: { questionLayout: 'steps' } })
    expect((await SettingsStore.load(dir)).get().thread.questionLayout).toBe('steps')
    for (const bad of ['tiled', 'one', 1, true, null, {}]) {
      await save({ version: 1, thread: { questionLayout: bad } })
      expect((await SettingsStore.load(dir)).get().thread.questionLayout).toBe('steps')
    }
  })

  it('validates, merges, persists, stays client-side, and syncs as a portable setting', async () => {
    const patch = validateSettingsPatch({ thread: { questionLayout: 'all' } })
    expect(patch).toEqual({ thread: { questionLayout: 'all' } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.thread.questionLayout).toBe('all')
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).thread.questionLayout).toBe(
      'all',
    )
    expect(PORTABLE_SETTINGS_KEYS).toContain('thread.questionLayout')

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().thread.questionLayout).toBe('all')

    for (const bad of ['tiled', '', 1, true, null, []]) {
      expect(() => validateSettingsPatch({ thread: { questionLayout: bad } })).toThrow()
    }
  })
})

describe('guided questions setting', () => {
  it('defaults to false, loads stored booleans, and falls back to false on invalid values', async () => {
    expect((await SettingsStore.load(dir)).get().thread.guidedQuestions).toBe(false)
    await save({ version: 1, thread: { guidedQuestions: true } })
    expect((await SettingsStore.load(dir)).get().thread.guidedQuestions).toBe(true)
    await save({ version: 1, thread: { guidedQuestions: false } })
    expect((await SettingsStore.load(dir)).get().thread.guidedQuestions).toBe(false)
    for (const bad of ['yes', 1, null, {}]) {
      await save({ version: 1, thread: { guidedQuestions: bad } })
      expect((await SettingsStore.load(dir)).get().thread.guidedQuestions).toBe(false)
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ thread: { guidedQuestions: true } })
    expect(patch).toEqual({ thread: { guidedQuestions: true } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.thread.guidedQuestions).toBe(true)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).thread.guidedQuestions).toBe(
      true,
    )

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().thread.guidedQuestions).toBe(true)

    for (const bad of ['true', 1, null, []]) {
      expect(() => validateSettingsPatch({ thread: { guidedQuestions: bad } })).toThrow()
    }
  })
})

describe('auto-hide floating board setting', () => {
  it('defaults to true, loads stored booleans, and falls back to true on invalid values', async () => {
    expect((await SettingsStore.load(dir)).get().thread.autoHideFloatingBoard).toBe(true)
    await save({ version: 1, thread: { autoHideFloatingBoard: false } })
    expect((await SettingsStore.load(dir)).get().thread.autoHideFloatingBoard).toBe(false)
    await save({ version: 1, thread: { autoHideFloatingBoard: true } })
    expect((await SettingsStore.load(dir)).get().thread.autoHideFloatingBoard).toBe(true)
    for (const bad of ['no', 0, null, {}]) {
      await save({ version: 1, thread: { autoHideFloatingBoard: bad } })
      expect((await SettingsStore.load(dir)).get().thread.autoHideFloatingBoard).toBe(true)
    }
  })

  it('validates, merges, persists, stays client-side, and exposes its settings catalog entry', async () => {
    const patch = validateSettingsPatch({ thread: { autoHideFloatingBoard: false } })
    expect(patch).toEqual({ thread: { autoHideFloatingBoard: false } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.thread.autoHideFloatingBoard).toBe(false)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(
      withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).thread.autoHideFloatingBoard,
    ).toBe(false)

    const entry = CATALOG['conversation.auto-hide-floating-board']
    expect(entry.section).toBe('conversation')
    expect(entry.part).toBe('desktop')
    expect(entry.kind).toBe('switch')
    expect(entry.get?.(DEFAULT_SETTINGS, null)).toBe(true)
    expect(entry.patch?.(false, DEFAULT_SETTINGS, null)).toEqual({
      thread: { autoHideFloatingBoard: false },
    })

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().thread.autoHideFloatingBoard).toBe(false)

    for (const bad of ['false', 0, null, []]) {
      expect(() => validateSettingsPatch({ thread: { autoHideFloatingBoard: bad } })).toThrow()
    }
  })
})

describe('restore prompt on cancel settings', () => {
  it('defaults both toggles to false, loads stored booleans, and falls back to false on invalid values', async () => {
    const initial = (await SettingsStore.load(dir)).get().thread
    expect(initial.restorePromptOnCancel).toBe(false)
    expect(initial.restoreAttachmentsOnCancel).toBe(false)

    await save({
      version: 1,
      thread: { restorePromptOnCancel: true, restoreAttachmentsOnCancel: true },
    })
    const loaded = (await SettingsStore.load(dir)).get().thread
    expect(loaded.restorePromptOnCancel).toBe(true)
    expect(loaded.restoreAttachmentsOnCancel).toBe(true)

    for (const bad of ['yes', 1, null, {}]) {
      await save({
        version: 1,
        thread: { restorePromptOnCancel: bad, restoreAttachmentsOnCancel: bad },
      })
      const fallback = (await SettingsStore.load(dir)).get().thread
      expect(fallback.restorePromptOnCancel).toBe(false)
      expect(fallback.restoreAttachmentsOnCancel).toBe(false)
    }
  })

  it('validates, merges, persists, stays client-side, and exposes settings catalog entries', async () => {
    const patch = validateSettingsPatch({
      thread: { restorePromptOnCancel: true, restoreAttachmentsOnCancel: true },
    })
    expect(patch).toEqual({
      thread: { restorePromptOnCancel: true, restoreAttachmentsOnCancel: true },
    })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.thread.restorePromptOnCancel).toBe(true)
    expect(next.thread.restoreAttachmentsOnCancel).toBe(true)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    const withHost = withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS))
    expect(withHost.thread.restorePromptOnCancel).toBe(true)
    expect(withHost.thread.restoreAttachmentsOnCancel).toBe(true)

    const promptEntry = CATALOG['conversation.restore-prompt-on-cancel']
    expect(promptEntry.section).toBe('conversation')
    expect(promptEntry.part).toBe('desktop')
    expect(promptEntry.kind).toBe('switch')
    expect(promptEntry.get?.(DEFAULT_SETTINGS, null)).toBe(false)
    expect(promptEntry.patch?.(true, DEFAULT_SETTINGS, null)).toEqual({
      thread: { restorePromptOnCancel: true },
    })

    const attachmentsEntry = CATALOG['conversation.restore-attachments-on-cancel']
    expect(attachmentsEntry.section).toBe('conversation')
    expect(attachmentsEntry.part).toBe('desktop')
    expect(attachmentsEntry.kind).toBe('switch')
    expect(attachmentsEntry.get?.(DEFAULT_SETTINGS, null)).toBe(false)
    expect(attachmentsEntry.patch?.(true, DEFAULT_SETTINGS, null)).toEqual({
      thread: { restoreAttachmentsOnCancel: true },
    })

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    const reloaded = (await SettingsStore.load(dir)).get().thread
    expect(reloaded.restorePromptOnCancel).toBe(true)
    expect(reloaded.restoreAttachmentsOnCancel).toBe(true)

    for (const bad of ['true', 1, null, []]) {
      expect(() => validateSettingsPatch({ thread: { restorePromptOnCancel: bad } })).toThrow()
      expect(() => validateSettingsPatch({ thread: { restoreAttachmentsOnCancel: bad } })).toThrow()
    }
  })
})

describe('legacy Antigravity plan limits off-list setting', () => {
  it('ignores retired usage.antigravityLimitsOff keys on load without errors and omits them from host sync', async () => {
    await save({
      version: 1,
      usage: {
        fromComputer: true,
        antigravityLimitsOff: ['antigravity', 'antigravity~work'],
      },
    })
    const loaded = await SettingsStore.load(dir)
    expect(loaded.get().usage).toEqual({
      fromComputer: true,
      sidebar: 'today',
      limits: 'used',
      tokenUnit: 'locale',
      turnDisplay: 'cost',
      indicators: ['context', 'quota', 'reset'],
    })
    expect('antigravityLimitsOff' in loaded.get().usage).toBe(false)
    expect('antigravityLimitsOff' in hostSettings(loaded.get(), 'en').usage).toBe(false)
    expect(hostSettings(loaded.get(), 'en').usage.limits).toBe('used')
    expect(
      hostSettings(
        { ...DEFAULT_SETTINGS, usage: { ...DEFAULT_SETTINGS.usage, limits: 'left' } },
        'en',
      ).usage.limits,
    ).toBe('left')
    expect('antigravityLimitsOff' in hostSettingsPart(loaded.get()).usage).toBe(false)
    expect('limits' in hostSettingsPart(loaded.get()).usage).toBe(false)

    // Older hosts that still send `antigravityLimitsOff` do not pollute the client's usage settings.
    const legacyPart = {
      ...hostSettingsPart(loaded.get()),
      usage: { fromComputer: true, antigravityLimitsOff: ['antigravity'] },
    } as Parameters<typeof withHostSettings>[1]
    const merged = withHostSettings(DEFAULT_SETTINGS, legacyPart)
    expect(merged.usage).toEqual({
      fromComputer: true,
      sidebar: 'today',
      limits: 'used',
      tokenUnit: 'locale',
      turnDisplay: 'cost',
      indicators: ['context', 'quota', 'reset'],
    })
    expect('antigravityLimitsOff' in merged.usage).toBe(false)
  })
})

describe('terminal Ctrl+C / Ctrl+V copy and paste setting', () => {
  it('defaults to false and keeps a stored boolean on load', async () => {
    expect((await SettingsStore.load(dir)).get().terminal.ctrlCopyPaste).toBe(false)
    await save({ version: 1, terminal: { ctrlCopyPaste: true } })
    expect((await SettingsStore.load(dir)).get().terminal.ctrlCopyPaste).toBe(true)
    await save({ version: 1, terminal: { ctrlCopyPaste: false } })
    expect((await SettingsStore.load(dir)).get().terminal.ctrlCopyPaste).toBe(false)
    for (const bad of ['yes', 1, null, {}]) {
      await save({ version: 1, terminal: { ctrlCopyPaste: bad } })
      expect((await SettingsStore.load(dir)).get().terminal.ctrlCopyPaste).toBe(false)
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ terminal: { ctrlCopyPaste: true } })
    expect(patch).toEqual({ terminal: { ctrlCopyPaste: true } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.terminal.ctrlCopyPaste).toBe(true)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).terminal.ctrlCopyPaste).toBe(
      true,
    )

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().terminal.ctrlCopyPaste).toBe(true)

    for (const bad of ['true', 1, null, []]) {
      expect(() => validateSettingsPatch({ terminal: { ctrlCopyPaste: bad } })).toThrow()
    }
  })
})

describe('web link previews setting', () => {
  it('defaults to true, loads stored booleans, and falls back to true on invalid values', async () => {
    expect((await SettingsStore.load(dir)).get().thread.webLinkPreviews).toBe(true)
    await save({ version: 1, thread: { webLinkPreviews: false } })
    expect((await SettingsStore.load(dir)).get().thread.webLinkPreviews).toBe(false)
    await save({ version: 1, thread: { webLinkPreviews: true } })
    expect((await SettingsStore.load(dir)).get().thread.webLinkPreviews).toBe(true)
    for (const bad of ['no', 0, null, {}]) {
      await save({ version: 1, thread: { webLinkPreviews: bad } })
      expect((await SettingsStore.load(dir)).get().thread.webLinkPreviews).toBe(true)
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ thread: { webLinkPreviews: false } })
    expect(patch).toEqual({ thread: { webLinkPreviews: false } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.thread.webLinkPreviews).toBe(false)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).thread.webLinkPreviews).toBe(
      false,
    )

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().thread.webLinkPreviews).toBe(false)

    for (const bad of ['false', 0, null, []]) {
      expect(() => validateSettingsPatch({ thread: { webLinkPreviews: bad } })).toThrow()
    }
  })
})

describe('loading what an address seems to carry without asking', () => {
  it('is off unless the user turned it on, and stays with the client', async () => {
    expect((await SettingsStore.load(dir)).get().thread.loadRiskyLinks).toBe(false)
    const patch = validateSettingsPatch({ thread: { loadRiskyLinks: true } })
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().thread.loadRiskyLinks).toBe(true)
    for (const bad of ['true', 1, null, []]) {
      expect(() => validateSettingsPatch({ thread: { loadRiskyLinks: bad } })).toThrow()
      await save({ version: 1, thread: { loadRiskyLinks: bad } })
      expect((await SettingsStore.load(dir)).get().thread.loadRiskyLinks).toBe(false)
    }
  })
})

describe('the sites whose pictures load by themselves', () => {
  it('starts empty, replaces the list whole and takes nothing but hosts', async () => {
    expect(DEFAULT_SETTINGS.thread.autoLoadImagesFrom).toEqual([])
    const patch = validateSettingsPatch({ thread: { autoLoadImagesFrom: ['a.example.com'] } })
    const next = mergeSettings(
      {
        ...DEFAULT_SETTINGS,
        thread: { ...DEFAULT_SETTINGS.thread, autoLoadImagesFrom: ['b.com'] },
      },
      patch,
    )
    expect(next.thread.autoLoadImagesFrom).toEqual(['a.example.com'])
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    for (const bad of ['a.com', { 'a.com': true }, ['https://a.com'], ['*.a.com'], ['com'], [1]]) {
      expect(() => validateSettingsPatch({ thread: { autoLoadImagesFrom: bad } })).toThrow()
      await save({ version: 1, thread: { autoLoadImagesFrom: bad } })
      expect((await SettingsStore.load(dir)).get().thread.autoLoadImagesFrom).toEqual([])
    }
  })
})

describe('auto-collapse after turn setting (#3811)', () => {
  it('defaults to false, loads stored booleans, and falls back to false on invalid values', async () => {
    expect((await SettingsStore.load(dir)).get().thread.autoCollapseAfterTurn).toBe(false)
    await save({ version: 1, thread: { autoCollapseAfterTurn: true } })
    expect((await SettingsStore.load(dir)).get().thread.autoCollapseAfterTurn).toBe(true)
    await save({ version: 1, thread: { autoCollapseAfterTurn: false } })
    expect((await SettingsStore.load(dir)).get().thread.autoCollapseAfterTurn).toBe(false)
    for (const bad of ['yes', 1, null, {}]) {
      await save({ version: 1, thread: { autoCollapseAfterTurn: bad } })
      expect((await SettingsStore.load(dir)).get().thread.autoCollapseAfterTurn).toBe(false)
    }
  })

  it('validates, merges, persists and keeps the setting on the client', async () => {
    const patch = validateSettingsPatch({ thread: { autoCollapseAfterTurn: true } })
    expect(patch).toEqual({ thread: { autoCollapseAfterTurn: true } })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.thread.autoCollapseAfterTurn).toBe(true)
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })
    expect(
      withHostSettings(next, hostSettingsPart(DEFAULT_SETTINGS)).thread.autoCollapseAfterTurn,
    ).toBe(true)

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().thread.autoCollapseAfterTurn).toBe(true)

    for (const bad of ['true', 1, null, []]) {
      expect(() => validateSettingsPatch({ thread: { autoCollapseAfterTurn: bad } })).toThrow()
    }
  })
})

describe('remote.preventSleep setting (#3040)', () => {
  it('defaults to off, loads valid modes, and falls back to off on invalid stored values', async () => {
    expect((await SettingsStore.load(dir)).get().remote.preventSleep).toBe('off')
    for (const mode of ['off', 'ac', 'always'] as const) {
      await save({ version: 1, remote: { preventSleep: mode } })
      expect((await SettingsStore.load(dir)).get().remote.preventSleep).toBe(mode)
    }
    for (const bad of ['battery', true, 1, null, {}]) {
      await save({ version: 1, remote: { preventSleep: bad } })
      expect((await SettingsStore.load(dir)).get().remote.preventSleep).toBe('off')
    }
  })

  it('validates patches, persists updates, and defaults to off when omitted by an older host', async () => {
    const patch = validateSettingsPatch({ remote: { preventSleep: 'ac' } })
    expect(patch).toEqual({ remote: { preventSleep: 'ac' } })
    expect(mergeSettings(DEFAULT_SETTINGS, patch).remote.preventSleep).toBe('ac')

    const store = await SettingsStore.load(dir)
    store.update({ remote: { preventSleep: 'always' } })
    await store.flush()
    expect((await SettingsStore.load(dir)).get().remote.preventSleep).toBe('always')

    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.remote.preventSleep
    const localWithAlways = mergeSettings(DEFAULT_SETTINGS, { remote: { preventSleep: 'always' } })
    expect(withHostSettings(localWithAlways, olderPart).remote.preventSleep).toBe('off')

    for (const bad of ['battery', true, 0, null, []]) {
      expect(() => validateSettingsPatch({ remote: { preventSleep: bad } })).toThrow()
    }
  })
})

describe('proxy.applyToBrowser setting (#3546)', () => {
  it('defaults to off and stays backward-compatible with existing custom proxy files', async () => {
    const fresh = await SettingsStore.load(dir)
    expect(fresh.get().proxy).toEqual({ mode: 'environment' })
    expect(appliesCustomProxyToBrowser(fresh.get().proxy)).toBe(false)

    // Historical settings.json without applyToBrowser loads cleanly with default false.
    await save({
      version: 1,
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: 'localhost, .internal' },
    })
    const legacy = await SettingsStore.load(dir)
    expect(legacy.get().proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: 'localhost, .internal',
    })
    expect(appliesCustomProxyToBrowser(legacy.get().proxy)).toBe(false)

    // Stored applyToBrowser: true persists and loads cleanly; false normalizes to default off.
    await save({
      version: 1,
      proxy: {
        mode: 'custom',
        url: 'http://127.0.0.1:7890',
        noProxy: '',
        applyToBrowser: true,
      },
    })
    const enabled = await SettingsStore.load(dir)
    expect(enabled.get().proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '',
      applyToBrowser: true,
    })
    expect(appliesCustomProxyToBrowser(enabled.get().proxy)).toBe(true)

    await save({
      version: 1,
      proxy: {
        mode: 'custom',
        url: 'http://127.0.0.1:7890',
        noProxy: '',
        applyToBrowser: false,
      },
    })
    const disabled = await SettingsStore.load(dir)
    expect(disabled.get().proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '',
    })
    expect(appliesCustomProxyToBrowser(disabled.get().proxy)).toBe(false)

    // Invalid stored applyToBrowser falls back to the default proxy setting.
    for (const bad of ['yes', 1, null, {}]) {
      await save({
        version: 1,
        proxy: {
          mode: 'custom',
          url: 'http://127.0.0.1:7890',
          noProxy: '',
          applyToBrowser: bad,
        },
      })
      expect((await SettingsStore.load(dir)).get().proxy).toEqual({ mode: 'environment' })
    }
  })

  it('validates, persists, toggles off, and preserves applyToBrowser in catalog URL patches', async () => {
    const enablePatch = validateSettingsPatch({
      proxy: {
        mode: 'custom',
        url: 'http://127.0.0.1:7890',
        noProxy: ' .internal ',
        applyToBrowser: true,
      },
    })
    const mergedOn = mergeSettings(DEFAULT_SETTINGS, enablePatch)
    expect(mergedOn.proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '.internal',
      applyToBrowser: true,
    })

    // Updating the proxy URL via settings catalog preserves applyToBrowser: true.
    expect(CATALOG['advanced.proxy'].patch?.('http://127.0.0.1:7891', mergedOn, null)).toEqual({
      proxy: {
        mode: 'custom',
        url: 'http://127.0.0.1:7891',
        noProxy: '.internal',
        applyToBrowser: true,
      },
    })
    expect(CATALOG['advanced.proxy'].patch?.('', mergedOn, null)).toEqual({
      proxy: { mode: 'environment' },
    })

    const store = await SettingsStore.load(dir)
    store.update(enablePatch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '.internal',
      applyToBrowser: true,
    })

    store.update({
      proxy: {
        mode: 'custom',
        url: 'http://127.0.0.1:7890',
        noProxy: '.internal',
        applyToBrowser: false,
      },
    })
    await store.flush()
    expect((await SettingsStore.load(dir)).get().proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '.internal',
    })

    expect(() =>
      validateSettingsPatch({ proxy: { mode: 'environment', applyToBrowser: true } }),
    ).toThrow()
    for (const bad of ['true', 1, null, []]) {
      expect(() =>
        validateSettingsPatch({
          proxy: {
            mode: 'custom',
            url: 'http://127.0.0.1:7890',
            noProxy: '',
            applyToBrowser: bad,
          },
        }),
      ).toThrow()
    }
  })

  it('拦截新保存的带用户名密码 SOCKS 代理并兼容读取历史磁盘配置 (#4587)', async () => {
    for (const badSocks of [
      'socks5://user:pass@127.0.0.1:1080',
      'socks://user:pass@proxy.example.com:1080',
      'socks5://user@127.0.0.1:1080',
      'socks5://:pass@127.0.0.1:1080',
      'socks5h://user:pass@127.0.0.1:1080',
      'socks4://user@127.0.0.1:1080',
    ]) {
      expect(checkCustomProxyUrl(badSocks)).toBe('socks-credentials')
      expect(
        hasUnsupportedSocksProxyCredentials({ mode: 'custom', url: badSocks, noProxy: '' }),
      ).toBe(true)
      expect(() =>
        validateSettingsPatch({
          proxy: { mode: 'custom', url: badSocks, noProxy: '' },
        }),
      ).toThrow(/SOCKS credentials/i)
    }

    // 无账密 SOCKS 与带账密 HTTP/HTTPS 代理仍允许保存
    for (const okUrl of [
      'socks5://127.0.0.1:1080',
      'socks://127.0.0.1:1080',
      'http://user:pass@127.0.0.1:7890',
      'https://user:pass@proxy.example.com:8443',
    ]) {
      expect(checkCustomProxyUrl(okUrl)).toBeNull()
      expect(
        validateSettingsPatch({ proxy: { mode: 'custom', url: okUrl, noProxy: '' } }).proxy,
      ).toEqual({ mode: 'custom', url: okUrl, noProxy: '' })
    }
    expect(checkCustomProxyUrl('not-a-url')).toBe('invalid')
    for (const zeroPortUrl of [
      'http://127.0.0.1:0',
      'http://127.0.0.1:00',
      'socks5://127.0.0.1:0',
      'http://[::1]:0',
    ]) {
      expect(checkCustomProxyUrl(zeroPortUrl), zeroPortUrl).toBe('invalid')
      expect(() =>
        validateSettingsPatch({ proxy: { mode: 'custom', url: zeroPortUrl, noProxy: '' } }),
      ).toThrow(/1 to 65535/i)
    }

    // 历史已写入磁盘的带账密 SOCKS5 代理可安全读入供界面醒目告警，且支持切回 environment 恢复
    await save({
      version: 1,
      proxy: { mode: 'custom', url: 'socks5://user:pass@127.0.0.1:1080', noProxy: '' },
    })
    const loaded = await SettingsStore.load(dir)
    expect(loaded.get().proxy).toEqual({
      mode: 'custom',
      url: 'socks5://user:pass@127.0.0.1:1080',
      noProxy: '',
    })
    expect(hasUnsupportedSocksProxyCredentials(loaded.get().proxy)).toBe(true)

    loaded.update(validateSettingsPatch({ proxy: { mode: 'environment' } }))
    await loaded.flush()
    expect((await SettingsStore.load(dir)).get().proxy).toEqual({ mode: 'environment' })
  })

  it('rejects proxy URLs with path, query, or fragment and strips a single trailing slash (#11000)', async () => {
    for (const bad of [
      'http://127.0.0.1:18080/some/path',
      'http://127.0.0.1:18080//',
      'http://127.0.0.1:18080/.',
      'http://127.0.0.1:18080?a=1',
      'http://127.0.0.1:18080?',
      'http://127.0.0.1:18080#frag',
      'http://127.0.0.1:18080#',
      'socks5://127.0.0.1:1080/path',
    ]) {
      expect(checkCustomProxyUrl(bad), bad).toBe('path-query-fragment')
      expect(normalizeCustomProxyUrl(bad)).toBe(bad)
      expect(() =>
        validateSettingsPatch({ proxy: { mode: 'custom', url: bad, noProxy: '' } }),
      ).toThrow(/path, query, or fragment/i)
      expect(() =>
        validateSettingsPatch({ browser: { proxy: { mode: 'custom', url: bad, noProxy: '' } } }),
      ).toThrow(/path, query, or fragment/i)
      expect(() =>
        validateSettingsPatch({
          agentProxies: { codex: { mode: 'custom', url: bad, noProxy: '' } },
        }),
      ).toThrow(/path, query, or fragment/i)
    }

    // A single trailing slash is accepted and stripped on save.
    for (const [input, expected] of [
      ['http://127.0.0.1:7890/', 'http://127.0.0.1:7890'],
      ['  https://user:pass@proxy.example.com:8443/  ', 'https://user:pass@proxy.example.com:8443'],
      ['socks5://127.0.0.1:1080/', 'socks5://127.0.0.1:1080'],
      ['http://u%:p%@h:8/', 'http://u%25:p%25@h:8'],
      ['https://u:p%z%%@h:8', 'https://u:p%25z%25%25@h:8'],
      ['http://u%2f:p%2F%25@h:8', 'http://u%2f:p%2F%25@h:8'],
      ['http://u:p%C3%A9%e4%b8%ad@h:8', 'http://u:p%C3%A9%e4%b8%ad@h:8'],
      ['http://u:p%41%80@h:8', 'http://u:p%41%2580@h:8'],
    ] as const) {
      expect(checkCustomProxyUrl(input)).toBeNull()
      expect(normalizeCustomProxyUrl(input)).toBe(expected)
      expect(normalizeCustomProxyUrl(expected)).toBe(expected)
      await save({ version: 1, proxy: { mode: 'custom', url: input, noProxy: '' } })
      const savedProxy = (await SettingsStore.load(dir)).get().proxy
      expect(savedProxy).toEqual({ mode: 'custom', url: expected, noProxy: '' })
      expect(
        validateSettingsPatch({ proxy: { mode: 'custom', url: input, noProxy: '' } }).proxy,
      ).toEqual({ mode: 'custom', url: expected, noProxy: '' })
    }

    // Legacy on-disk proxy URLs with a path still load so the daemon can warn instead of
    // quarantining settings.json.
    await save({
      version: 1,
      proxy: { mode: 'custom', url: 'http://127.0.0.1:18080/some/path', noProxy: '' },
    })
    const loaded = await SettingsStore.load(dir)
    expect(loaded.get().proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:18080/some/path',
      noProxy: '',
    })
  })
})

describe('browser.proxy 独立代理设置 (#4579)', () => {
  it('默认跟随全局且向后兼容无 browser.proxy 字段的历史 settings.json', async () => {
    const fresh = await SettingsStore.load(dir)
    expect(fresh.get().browser.proxy).toEqual(DEFAULT_BROWSER_PROXY)

    // 历史配置文件不包含 browser.proxy 时无报错自动回落 follow
    await save({
      version: 1,
      browser: { defaultEngine: 'builtin', isolateTabs: true, idleDetach: '60s' },
    })
    const legacy = await SettingsStore.load(dir)
    expect(legacy.get().browser.proxy).toEqual({ mode: 'follow' })
    expect(legacy.get().browser.autoCloseTabs).toBe(true)

    // browser.autoCloseTabs 校验与持久化 (#12799)
    expect(validateSettingsPatch({ browser: { autoCloseTabs: false } })).toEqual({
      browser: { autoCloseTabs: false },
    })
    legacy.update({ browser: { autoCloseTabs: false } })
    await legacy.flush()
    expect((await SettingsStore.load(dir)).get().browser.autoCloseTabs).toBe(false)

    // 非法 browser.proxy 回落 follow
    for (const bad of [
      null,
      'direct',
      { mode: 'system' },
      { mode: 'follow', url: 'http://127.0.0.1:8899' },
      { mode: 'direct', noProxy: '' },
      { mode: 'custom', url: 'not-a-url', noProxy: '' },
    ]) {
      await save({ version: 1, browser: { proxy: bad } })
      expect((await SettingsStore.load(dir)).get().browser.proxy).toEqual({ mode: 'follow' })
    }
  })

  it('校验、规范化并持久化三态配置，拦截新保存的带账密 SOCKS 代理并保持纯客户端边界', async () => {
    // 1. 合法三态 patch 校验与 trim 规范化
    const customPatch = validateSettingsPatch({
      browser: {
        proxy: {
          mode: 'custom',
          url: '  http://127.0.0.1:8899  ',
          noProxy: '  .internal, 10.0.0.0/8  ',
        },
      },
    })
    const mergedCustom = mergeSettings(DEFAULT_SETTINGS, customPatch)
    expect(mergedCustom.browser.proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:8899',
      noProxy: '.internal, 10.0.0.0/8',
    })

    // 2. 持久化读写三态（custom -> direct -> follow）
    const store = await SettingsStore.load(dir)
    store.update(customPatch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().browser.proxy).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:8899',
      noProxy: '.internal, 10.0.0.0/8',
    })

    store.update(validateSettingsPatch({ browser: { proxy: { mode: 'direct' } } }))
    await store.flush()
    expect((await SettingsStore.load(dir)).get().browser.proxy).toEqual({ mode: 'direct' })

    store.update(validateSettingsPatch({ browser: { proxy: { mode: 'follow' } } }))
    await store.flush()
    expect((await SettingsStore.load(dir)).get().browser.proxy).toEqual({ mode: 'follow' })

    // 3. 拦截带账密 SOCKS 与多余字段 / 非法 URL
    for (const badSocks of [
      'socks5://user:pass@127.0.0.1:1080',
      'socks://user:pass@127.0.0.1:1080',
      'socks5h://user:pass@127.0.0.1:1080',
      'socks4://user@127.0.0.1:1080',
    ]) {
      expect(
        hasUnsupportedSocksBrowserProxyCredentials({
          mode: 'custom',
          url: badSocks,
          noProxy: '',
        }),
      ).toBe(true)
      expect(() =>
        validateSettingsPatch({
          browser: { proxy: { mode: 'custom', url: badSocks, noProxy: '' } },
        }),
      ).toThrow(/SOCKS credentials/i)
    }

    // 放行无账密 SOCKS5 与带账密 HTTP/HTTPS
    for (const okUrl of [
      'socks5://127.0.0.1:1080',
      'http://alice:secret@127.0.0.1:8899',
      'https://alice:secret@proxy.example.com:8443',
    ]) {
      expect(
        validateSettingsPatch({
          browser: { proxy: { mode: 'custom', url: okUrl, noProxy: '' } },
        }).browser?.proxy,
      ).toEqual({ mode: 'custom', url: okUrl, noProxy: '' })
    }

    expect(() =>
      validateSettingsPatch({
        browser: { proxy: { mode: 'follow', url: 'http://127.0.0.1:8899' } },
      }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({
        browser: { proxy: { mode: 'direct', noProxy: '' } },
      }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({
        browser: { proxy: { mode: 'custom', url: 'http://127.0.0.1:8899', noProxy: '', extra: 1 } },
      }),
    ).toThrow()

    // 4. 宽容读取历史/手工写入磁盘的带账密 SOCKS5，且允许切换回 follow/direct 恢复
    await save({
      version: 1,
      browser: {
        proxy: { mode: 'custom', url: 'socks5://user:pass@127.0.0.1:1080', noProxy: '' },
      },
    })
    const loadedSocks = await SettingsStore.load(dir)
    expect(loadedSocks.get().browser.proxy).toEqual({
      mode: 'custom',
      url: 'socks5://user:pass@127.0.0.1:1080',
      noProxy: '',
    })
    expect(hasUnsupportedSocksBrowserProxyCredentials(loadedSocks.get().browser.proxy)).toBe(true)

    // 5. 纯客户端作用域与云同步隔离：不下发到远端主机，也不随 E2EE 便携设置外传
    expect(splitSettingsPatch(customPatch)).toEqual({ host: null, client: customPatch })
    expect(
      withHostSettings(mergedCustom, hostSettingsPart(DEFAULT_SETTINGS)).browser.proxy,
    ).toEqual(mergedCustom.browser.proxy)
    const portable = extractPortableSettings(mergedCustom)
    expect('browser.proxy' in portable).toBe(false)

    // 6. mergePatches 合并不同模式 browser.proxy 时整体替换，不残留旧 url/noProxy
    expect(
      mergePatches([
        {
          browser: {
            defaultEngine: 'builtin',
            proxy: { mode: 'custom', url: 'http://127.0.0.1:8899', noProxy: '.local' },
          },
        },
        { browser: { proxy: { mode: 'direct' } } },
      ]),
    ).toEqual({
      browser: {
        defaultEngine: 'builtin',
        proxy: { mode: 'direct' },
      },
    })
  })
})

describe('usage.tokenUnit setting (#3482)', () => {
  it('defaults to locale for fresh and legacy files, loads valid values, and sanitizes invalid ones', async () => {
    expect((await SettingsStore.load(dir)).get().usage.tokenUnit).toBe('locale')

    // Legacy files without tokenUnit fall back cleanly to locale.
    await save({ version: 1, usage: { fromComputer: true, sidebar: 'cost' } })
    const legacy = (await SettingsStore.load(dir)).get().usage
    expect(legacy).toEqual({
      fromComputer: true,
      sidebar: 'cost',
      limits: 'used',
      tokenUnit: 'locale',
      turnDisplay: 'cost',
      indicators: ['context', 'quota', 'reset'],
    })

    for (const unit of TOKEN_UNITS) {
      await save({ version: 1, usage: { tokenUnit: unit } })
      expect((await SettingsStore.load(dir)).get().usage.tokenUnit).toBe(unit)
    }

    for (const bad of ['auto', 'metric', 'si', '', 1, null, {}]) {
      await save({ version: 1, usage: { tokenUnit: bad } })
      expect((await SettingsStore.load(dir)).get().usage.tokenUnit).toBe('locale')
    }
  })

  it('validates patches, persists updates, and keeps tokenUnit client-scoped during host sync', async () => {
    const patch = validateSettingsPatch({ usage: { tokenUnit: 'kmb' } })
    expect(patch).toEqual({ usage: { tokenUnit: 'kmb' } })
    expect(mergeSettings(DEFAULT_SETTINGS, patch).usage.tokenUnit).toBe('kmb')

    const store = await SettingsStore.load(dir)
    store.update({ usage: { tokenUnit: 'kmb' } })
    await store.flush()
    expect((await SettingsStore.load(dir)).get().usage.tokenUnit).toBe('kmb')

    // Client-scoped preference: stays out of hostSettingsPart and survives host sync.
    expect('tokenUnit' in hostSettingsPart(store.get()).usage).toBe(false)
    expect(splitSettingsPatch({ usage: { fromComputer: true, tokenUnit: 'kmb' } })).toEqual({
      host: { usage: { fromComputer: true } },
      client: { usage: { tokenUnit: 'kmb' } },
    })

    const hostWithLogs = mergeSettings(DEFAULT_SETTINGS, { usage: { fromComputer: true } })
    const synced = withHostSettings(store.get(), hostSettingsPart(hostWithLogs))
    expect(synced.usage).toEqual({
      fromComputer: true,
      sidebar: 'today',
      limits: 'used',
      tokenUnit: 'kmb',
      turnDisplay: 'cost',
      indicators: ['context', 'quota', 'reset'],
    })

    for (const bad of ['auto', 'metric', '', 1, null, []]) {
      expect(() => validateSettingsPatch({ usage: { tokenUnit: bad } })).toThrow()
    }
  })
})

describe('usage.turnDisplay setting', () => {
  it('defaults to cost for fresh and legacy files, loads valid values, and sanitizes invalid ones', async () => {
    expect((await SettingsStore.load(dir)).get().usage.turnDisplay).toBe('cost')

    // Legacy files without turnDisplay fall back cleanly to cost.
    await save({ version: 1, usage: { fromComputer: true, tokenUnit: 'kmb' } })
    const legacy = (await SettingsStore.load(dir)).get().usage
    expect(legacy).toEqual({
      fromComputer: true,
      sidebar: 'today',
      limits: 'used',
      tokenUnit: 'kmb',
      turnDisplay: 'cost',
      indicators: ['context', 'quota', 'reset'],
    })

    for (const mode of TURN_USAGE_DISPLAYS) {
      await save({ version: 1, usage: { turnDisplay: mode } })
      expect((await SettingsStore.load(dir)).get().usage.turnDisplay).toBe(mode)
    }

    for (const bad of ['all', 'usd', '', 1, null, {}]) {
      await save({ version: 1, usage: { turnDisplay: bad } })
      expect((await SettingsStore.load(dir)).get().usage.turnDisplay).toBe('cost')
    }
  })

  it('validates patches, persists updates, stays client-scoped, and registers in settings-catalog', async () => {
    const patch = validateSettingsPatch({ usage: { turnDisplay: 'both' } })
    expect(patch).toEqual({ usage: { turnDisplay: 'both' } })
    expect(mergeSettings(DEFAULT_SETTINGS, patch).usage.turnDisplay).toBe('both')

    const store = await SettingsStore.load(dir)
    store.update({ usage: { turnDisplay: 'tokens' } })
    await store.flush()
    expect((await SettingsStore.load(dir)).get().usage.turnDisplay).toBe('tokens')

    // Client-scoped preference: stays out of hostSettingsPart and survives sync with older hosts.
    expect('turnDisplay' in hostSettingsPart(store.get()).usage).toBe(false)
    expect(splitSettingsPatch({ usage: { fromComputer: true, turnDisplay: 'tokens' } })).toEqual({
      host: { usage: { fromComputer: true } },
      client: { usage: { turnDisplay: 'tokens' } },
    })

    const hostWithLogs = mergeSettings(DEFAULT_SETTINGS, { usage: { fromComputer: true } })
    const synced = withHostSettings(store.get(), hostSettingsPart(hostWithLogs))
    expect(synced.usage.turnDisplay).toBe('tokens')

    expect(CATALOG['usage.turn-display']).toBeDefined()
    expect(CATALOG['usage.turn-display'].section).toBe('storage')
    expect(CATALOG['usage.turn-display'].row).toBe('turn-display')
    expect(PORTABLE_SETTINGS_KEYS).toContain('usage.turnDisplay')

    for (const bad of ['all', 'usd', '', 1, null, []]) {
      expect(() => validateSettingsPatch({ usage: { turnDisplay: bad } })).toThrow()
    }
  })
})

describe('curated Figma MCP migration (#3464)', () => {
  it('migrates previously installed registry Figma remote OAuth entries to Figma Desktop local MCP while preserving manual servers', async () => {
    await save({
      version: 1,
      marketplace: {
        mcp: [
          {
            id: 'com.figma.mcp/mcp',
            name: 'figma',
            title: 'Figma MCP Server',
            source: 'registry',
            version: '1.0.3',
            spec: {
              type: 'http',
              transport: 'streamable-http',
              url: 'https://mcp.figma.com/mcp',
              headers: [],
              oauth: { flow: 'browser' },
            },
            agents: ['claude-code'],
            on: true,
          },
          {
            id: 'manual:11111111-1111-4111-8111-111111111111',
            name: 'custom-figma',
            title: 'Custom Figma',
            source: 'manual',
            version: null,
            spec: {
              type: 'http',
              transport: 'streamable-http',
              url: 'https://mcp.figma.com/mcp',
              headers: [],
              oauth: { flow: 'browser' },
            },
            agents: 'all',
            on: true,
          },
        ],
      },
    })

    const store = await SettingsStore.load(dir)
    await store.flush()
    const reloaded = (await SettingsStore.load(dir)).get().marketplace.mcp
    expect(reloaded.find((s) => s.id === 'com.figma.mcp/mcp')).toMatchObject({
      name: 'figma',
      agents: ['claude-code'],
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: 'http://127.0.0.1:3845/mcp',
        headers: [],
      },
    })
    expect('oauth' in reloaded.find((s) => s.id === 'com.figma.mcp/mcp')!.spec).toBe(false)
    expect(
      reloaded.find((s) => s.id === 'manual:11111111-1111-4111-8111-111111111111')?.spec,
    ).toEqual({
      type: 'http',
      transport: 'streamable-http',
      url: 'https://mcp.figma.com/mcp',
      headers: [],
      oauth: { flow: 'browser' },
    })
  })
})

describe('custom computer name propagation to HostSettings', () => {
  it('passes trimmed remote.name in hostSettings, falls back to null when unset/blank, and reaches the host', () => {
    expect(hostSettings(DEFAULT_SETTINGS, 'en').hostName).toBeNull()

    const renamed = mergeSettings(DEFAULT_SETTINGS, { remote: { name: 'My-PC' } })
    expect(hostSettings(renamed, 'en').hostName).toBe('My-PC')

    const padded = structuredClone(DEFAULT_SETTINGS)
    padded.remote.name = '  Studio Mac  '
    expect(hostSettings(padded, 'en').hostName).toBe('Studio Mac')

    const blank = structuredClone(DEFAULT_SETTINGS)
    blank.remote.name = '   '
    expect(hostSettings(blank, 'en').hostName).toBeNull()

    expect(reachesHost(new Set(['remote']))).toBe(true)
  })
})

describe('notification sound settings validation, merging, and legacy persistence', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-settings-sound-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('merges partial scenario updates without clobbering other scenarios and persists cleanly', async () => {
    const patch = validateSettingsPatch({
      notifications: {
        sound: true,
        soundTiming: 'always',
        sounds: { approval: 'chime', subtask: 'pop' },
      },
    })
    const merged = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(merged.notifications.sound).toBe(true)
    expect(merged.notifications.soundTiming).toBe('always')
    expect(merged.notifications.sounds).toEqual({
      approval: 'chime',
      turnEnded: 'pop',
      bot: 'tink',
      subtask: 'pop',
      error: 'basso',
    })

    // Updating a second scenario keeps earlier edits intact.
    const next = mergeSettings(
      merged,
      validateSettingsPatch({ notifications: { sounds: { bot: 'none' } } }),
    )
    expect(next.notifications.sounds.approval).toBe('chime')
    expect(next.notifications.sounds.bot).toBe('none')

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    const reloaded = (await SettingsStore.load(dir)).get().notifications
    expect(reloaded.sound).toBe(true)
    expect(reloaded.soundTiming).toBe('always')
    expect(reloaded.sounds).toEqual(merged.notifications.sounds)
  })

  it('fills default soundTiming and sounds when loading legacy settings files', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({ version: 1, notifications: { sound: true } }),
    )
    const loaded = (await SettingsStore.load(dir)).get().notifications
    expect(loaded.sound).toBe(true)
    expect(loaded.soundTiming).toBe('background')
    expect(loaded.sounds).toEqual(DEFAULT_SETTINGS.notifications.sounds)

    // Partial stored sounds keep valid entries and backfill missing scenarios.
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 1,
        notifications: { sound: true, sounds: { approval: 'tink' } },
      }),
    )
    const partial = (await SettingsStore.load(dir)).get().notifications
    expect(partial.sounds).toEqual({
      ...DEFAULT_SETTINGS.notifications.sounds,
      approval: 'tink',
    })
  })

  it('rejects unknown scenarios, invalid presets, and invalid soundTiming values', () => {
    expect(() => validateSettingsPatch({ notifications: { soundTiming: 'foreground' } })).toThrow()
    expect(() =>
      validateSettingsPatch({ notifications: { sounds: { approval: 'custom' } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ notifications: { sounds: { unknownScenario: 'glass' } } }),
    ).toThrow()
    expect(() => validateSettingsPatch({ notifications: { sounds: 'glass' } })).toThrow()
  })

  it('defaults notifications.toastDuration to 6s, persists presets, fills legacy files, and rejects invalid values (#9979)', async () => {
    expect(DEFAULT_SETTINGS.notifications.toastDuration).toBe('6s')

    for (const duration of ['6s', '15s', '30s', 'manual'] as const) {
      const patch = validateSettingsPatch({ notifications: { toastDuration: duration } })
      const store = await SettingsStore.load(dir)
      store.update(patch)
      await store.flush()
      expect((await SettingsStore.load(dir)).get().notifications.toastDuration).toBe(duration)
    }

    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({ version: 1, notifications: { sound: true } }),
    )
    expect((await SettingsStore.load(dir)).get().notifications.toastDuration).toBe('6s')

    expect(() => validateSettingsPatch({ notifications: { toastDuration: '10s' } })).toThrow()
    expect(() => validateSettingsPatch({ notifications: { toastDuration: 6000 } })).toThrow()
  })
})

describe('appearance.trayWidgets setting', () => {
  it('defaults to the standard widget layout, persists valid layouts, and sanitizes invalid entries', async () => {
    const fresh = (await SettingsStore.load(dir)).get().appearance.trayWidgets
    expect(fresh.map((item) => item.kind)).toEqual([
      'new-session',
      'remote',
      'island',
      'sound',
      'usage',
      'limits',
    ])

    const custom = [
      { kind: 'new-session' as const, size: '2x1' as const },
      { kind: 'open-kettu' as const, size: '2x1' as const },
      { kind: 'usage' as const, size: '4x1' as const },
    ]
    const patch = validateSettingsPatch({ appearance: { trayWidgets: custom } })
    expect(patch).toEqual({ appearance: { trayWidgets: custom } })
    expect(splitSettingsPatch(patch)).toEqual({ host: null, client: patch })

    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().appearance.trayWidgets).toEqual(custom)

    await save({
      version: 1,
      appearance: {
        trayWidgets: [
          { kind: 'usage', size: '1x1' },
          { kind: 'unknown-widget', size: '2x1' },
          { kind: 'remote', size: '2x1' },
          { kind: 'remote', size: '1x1' },
        ],
      },
    })
    const loaded = (await SettingsStore.load(dir)).get().appearance.trayWidgets
    expect(loaded).toEqual([
      { kind: 'usage', size: '4x2' },
      { kind: 'remote', size: '2x1' },
    ])

    for (const bad of ['compact', 123, null, {}, [{ kind: 'usage', size: '1x1' }]]) {
      expect(() => validateSettingsPatch({ appearance: { trayWidgets: bad } })).toThrow()
    }
  })
})

describe('renaming default and added agents', () => {
  it('supports renaming a default agent, preserves harness fields, and persists across reload', async () => {
    const store = await SettingsStore.load(dir)
    store.update({ agents: { 'claude-code': { enabled: true } } })
    store.setAgentBinary('claude-code', '/usr/local/bin/claude')

    const renamed = store.renameAgent('claude-code', '  Claude 主号  ')
    expect(renamed.agents['claude-code']).toEqual({
      enabled: true,
      binaryPath: '/usr/local/bin/claude',
      name: 'Claude 主号',
    })
    await store.flush()

    const reloaded = await SettingsStore.load(dir)
    expect(reloaded.get().agents['claude-code']).toEqual({
      enabled: true,
      binaryPath: '/usr/local/bin/claude',
      name: 'Claude 主号',
    })

    // 校验空名称和非法控制字符会被拒绝。
    expect(() => withRenamedAgent(reloaded.get(), 'claude-code', '   ')).toThrow()
    expect(() => withRenamedAgent(reloaded.get(), 'claude-code', 'bad\nname')).toThrow()

    // 移除默认智能体时会清理自定义展示名，但保留可执行文件路径。
    const removed = withoutAgent(reloaded.get(), 'claude-code')
    expect(removed.agents['claude-code']).toEqual({
      enabled: false,
      binaryPath: '/usr/local/bin/claude',
    })
  })

  it('drops invalid default agent names on load without discarding other harness settings', async () => {
    await save({
      version: 1,
      agents: {
        'claude-code': { enabled: true, name: '   ' },
        codex: { enabled: true, name: 'Codex 主力' },
      },
    })
    const loaded = await SettingsStore.load(dir)
    expect(loaded.get().agents['claude-code']).toEqual({ enabled: true })
    expect(loaded.get().agents.codex).toEqual({ enabled: true, name: 'Codex 主力' })
  })

  it('still renames added agents and rejects unknown added ids', () => {
    const withAdded = withAddedAgent(DEFAULT_SETTINGS, {
      id: 'claude-code~work',
      name: 'Work',
      configDir: '/tmp/claude-work',
      created: true,
    })
    expect(withRenamedAgent(withAdded, 'claude-code~work', 'Work Pro').addedAgents[0]?.name).toBe(
      'Work Pro',
    )
    expect(() => withRenamedAgent(withAdded, 'claude-code~missing', 'Other')).toThrow(
      'No added agent "claude-code~missing"',
    )
  })

  it('assigns and updates added agent colors while rejecting unknown colors or missing ids', () => {
    const withAdded = withAddedAgent(DEFAULT_SETTINGS, {
      id: 'antigravity~work',
      name: 'Antigravity Work',
      configDir: '/tmp/agy-work',
      created: true,
    })
    expect(withAdded.addedAgents[0]?.color).toBe('teal')
    const recolored = withAgentColor(withAdded, 'antigravity~work', 'violet')
    expect(recolored.addedAgents[0]?.color).toBe('violet')
    expect(() => withAgentColor(withAdded, 'antigravity~work', 'orange' as never)).toThrow(
      'Unknown agent color',
    )
    expect(() => withAgentColor(withAdded, 'antigravity~missing', 'amber')).toThrow(
      'No added agent "antigravity~missing"',
    )
  })
})

describe('Kettu 内置 MCP 能力组与单工具裁剪配置校验与合并', () => {
  it('按字段增量合并 mcp.kettu，改 disabledGroups/disabledTools 不覆盖 off，反之亦然', () => {
    const base = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({ mcp: { kettu: { off: ['codex'] } } }),
    )
    const withFilters = mergeSettings(
      base,
      validateSettingsPatch({
        mcp: {
          kettu: {
            disabledGroups: ['devices', 'devices', 'bots'],
            disabledTools: ['browser_evaluate', 'browser_evaluate'],
          },
        },
      }),
    )
    expect(withFilters.mcp.kettu).toMatchObject({
      off: ['codex'],
      disabledGroups: ['devices', 'bots'],
      disabledTools: ['browser_evaluate'],
    })

    // 仅更新 off 时保留 disabledGroups 与 disabledTools
    const afterOff = mergeSettings(
      withFilters,
      validateSettingsPatch({ mcp: { kettu: { off: [] } } }),
    )
    expect(afterOff.mcp.kettu).toMatchObject({
      off: [],
      disabledGroups: ['devices', 'bots'],
      disabledTools: ['browser_evaluate'],
    })

    // 传入空数组时清理可选字段，保持 settings.json 干净且不破坏 external 等其他字段
    const cleared = mergeSettings(
      afterOff,
      validateSettingsPatch({ mcp: { kettu: { disabledGroups: [], disabledTools: [] } } }),
    )
    expect(cleared.mcp.kettu.off).toEqual([])
    expect('disabledGroups' in cleared.mcp.kettu).toBe(false)
    expect('disabledTools' in cleared.mcp.kettu).toBe(false)
    expect(cleared.mcp.kettu.external).toBeDefined()
  })

  it('内置 MCP 默认保持全部开启且 promptSuggestions 默认保持开启', () => {
    expect(DEFAULT_SETTINGS.mcp.kettu.disabledGroups).toBeUndefined()
    expect(DEFAULT_SETTINGS.general.promptSuggestions).toBe(true)
  })

  it('拒绝未知内置分组、空对象与非法工具名，并在读取磁盘时宽容过滤非法项', async () => {
    expect(() =>
      validateSettingsPatch({ mcp: { kettu: { disabledGroups: ['not-a-group' as never] } } }),
    ).toThrow()
    expect(() => validateSettingsPatch({ mcp: { kettu: { disabledTools: [''] } } })).toThrow()
    expect(() => validateSettingsPatch({ mcp: { kettu: {} } })).toThrow()

    await save({
      version: 1,
      mcp: {
        kettu: {
          off: ['codex'],
          disabledGroups: ['devices', 'invalid-group', 'devices'],
          disabledTools: ['browser_click', '', 'browser_click'],
        },
      },
    })
    const loaded = await SettingsStore.load(dir)
    expect(loaded.get().mcp.kettu).toMatchObject({
      off: ['codex'],
      disabledGroups: ['devices'],
      disabledTools: ['browser_click'],
    })
  })

  it('加载旧版 settings.json 时静默忽略已移除的 startedSessions.daily，并拒绝通过 patch 写入', async () => {
    await save({
      version: 1,
      startedSessions: { working: 8, daily: 20, reports: 12 },
    })
    const loaded = await SettingsStore.load(dir)
    expect(loaded.get().startedSessions).toEqual({ working: 8, reports: 12, unarchived: null })
    expect(() => validateSettingsPatch({ startedSessions: { daily: 20 } as never })).toThrow(
      /Unknown setting "startedSessions\.daily"/,
    )
  })

  it('startedSessions 默认全无限制，校验可选上限并一次性迁移旧默认值同时保留用户自定义值', async () => {
    expect(DEFAULT_SETTINGS.startedSessions).toEqual({
      working: null,
      reports: null,
      unarchived: null,
    })
    expect(DEFAULT_SETTINGS.startedSessionsLimitsVersion).toBe(1)

    // Patch validation accepts null and whole numbers 1..100 for all three keys.
    expect(
      validateSettingsPatch({ startedSessions: { working: null, reports: 5, unarchived: 8 } }),
    ).toEqual({ startedSessions: { working: null, reports: 5, unarchived: 8 } })
    for (const bad of [0, 101, 1.5, -1, '3']) {
      expect(() => validateSettingsPatch({ startedSessions: { working: bad as never } })).toThrow()
      expect(() => validateSettingsPatch({ startedSessions: { reports: bad as never } })).toThrow()
      expect(() =>
        validateSettingsPatch({ startedSessions: { unarchived: bad as never } }),
      ).toThrow()
    }

    // Legacy file with old defaults (working: 3, reports: 10) migrates both to null once.
    await save({
      version: 1,
      startedSessions: { working: 3, reports: 10 },
    })
    const migratedDefaults = await SettingsStore.load(dir)
    expect(migratedDefaults.get().startedSessions).toEqual({
      working: null,
      reports: null,
      unarchived: null,
    })
    expect(migratedDefaults.get().startedSessionsLimitsVersion).toBe(1)
    await migratedDefaults.flush()

    // Re-setting 3/10/8 after migration persists across reload without being reset to null.
    migratedDefaults.update({ startedSessions: { working: 3, reports: 10, unarchived: 8 } })
    await migratedDefaults.flush()
    const reloaded = await SettingsStore.load(dir)
    expect(reloaded.get().startedSessions).toEqual({ working: 3, reports: 10, unarchived: 8 })

    // Legacy file with one customized value and one legacy default migrates only the legacy default.
    await save({
      version: 1,
      startedSessions: { working: 6, reports: 10 },
    })
    const partial = await SettingsStore.load(dir)
    expect(partial.get().startedSessions).toEqual({ working: 6, reports: null, unarchived: null })

    // Remote host compatibility: older host missing `unarchived` fills default null.
    const olderHostPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderHostPart.startedSessions.unarchived
    const mergedHost = withHostSettings(DEFAULT_SETTINGS, {
      ...olderHostPart,
      startedSessions: { working: 4, reports: 12 },
    })
    expect(mergedHost.startedSessions).toEqual({ working: 4, reports: 12, unarchived: null })

    // Settings catalog entries are nullable and ask before loosening back to unlimited.
    const catalogCtx: Parameters<typeof coerce>[1] = {
      platform: 'darwin',
      desktop: true,
      cloud: true,
      agents: [],
      harnesses: [],
      modes: {},
      plugins: [],
    }
    for (const id of [
      'agents.started-working',
      'agents.started-reports',
      'agents.started-unarchived',
    ] as const) {
      const entry = CATALOG[id]
      expect(entry.nullable).toBe(true)
      expect(coerce(entry, catalogCtx, null, null)).toEqual({ value: null })
      expect(coerce(entry, catalogCtx, null, 'unlimited')).toEqual({ value: null })
      expect(coerce(entry, catalogCtx, null, 5)).toEqual({ value: 5 })
      expect(asksAlways(entry, null, 5)).toBe(false)
      expect(asksAlways(entry, 5, null)).toBe(false)
      expect(asksAlways(entry, 5, 10)).toBe(false)
      const raiseEntry = { ...entry, access: 'raise' as const }
      expect(asksAlways(raiseEntry, null, 5)).toBe(false)
      expect(asksAlways(raiseEntry, 5, null)).toBe(true)
      expect(asksAlways(raiseEntry, 5, 10)).toBe(true)
    }
  })
})

describe('受控端口转发与主机文件收件箱设置 (remote.allowUserForwards / allowLanForwards / remote.inbox)', () => {
  it('默认开启 allowUserForwards、关闭 allowLanForwards 并提供安全的收件箱默认值，向下兼容缺失字段的旧配置文件', async () => {
    expect(DEFAULT_SETTINGS.remote.allowUserForwards).toBe(true)
    expect(DEFAULT_SETTINGS.remote.allowLanForwards).toBe(false)
    expect(DEFAULT_SETTINGS.remote.inbox).toEqual({
      dir: null,
      requireConfirm: false,
      minFreeBytes: 512 * 1024 * 1024,
    })
    expect(DEFAULT_INBOX_MIN_FREE_BYTES).toBe(512 * 1024 * 1024)

    const fresh = (await SettingsStore.load(dir)).get().remote
    expect(fresh.allowUserForwards).toBe(true)
    expect(fresh.allowLanForwards).toBe(false)
    expect(fresh.inbox).toEqual(DEFAULT_REMOTE_INBOX_SETTINGS)

    // 模拟缺少新字段的旧版 settings.json，应无报错兼容加载并补齐默认值
    await save({
      version: 1,
      remote: { enabled: true, name: 'Legacy Host' },
    })
    const legacy = (await SettingsStore.load(dir)).get().remote
    expect(legacy.name).toBe('Legacy Host')
    expect(legacy.allowUserForwards).toBe(true)
    expect(legacy.allowLanForwards).toBe(false)
    expect(legacy.inbox).toEqual(DEFAULT_REMOTE_INBOX_SETTINGS)
  })

  it('校验、合并与持久化合法的 allowUserForwards、allowLanForwards 与 inbox 更新，并支持局部合并', async () => {
    const customDir = join(dir, 'custom-drop')
    const patch = validateSettingsPatch({
      remote: {
        allowUserForwards: false,
        allowLanForwards: true,
        inbox: {
          dir: customDir,
          requireConfirm: true,
          minFreeBytes: 256 * 1024 * 1024,
        },
      },
    })
    const merged = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(merged.remote.allowUserForwards).toBe(false)
    expect(merged.remote.allowLanForwards).toBe(true)
    expect(merged.remote.inbox).toEqual({
      dir: customDir,
      requireConfirm: true,
      minFreeBytes: 256 * 1024 * 1024,
    })

    // 仅更新单个 inbox 子字段时保留其余子字段
    const partial = mergeSettings(
      merged,
      validateSettingsPatch({ remote: { inbox: { requireConfirm: false } } }),
    )
    expect(partial.remote.inbox).toEqual({
      dir: customDir,
      requireConfirm: false,
      minFreeBytes: 256 * 1024 * 1024,
    })

    // 经 SettingsStore 持久化后再重新读取
    const store = await SettingsStore.load(dir)
    store.update({
      remote: {
        allowUserForwards: false,
        allowLanForwards: true,
        inbox: { dir: customDir, requireConfirm: true, minFreeBytes: 1024 * 1024 },
      },
    })
    store.setInboxDir(null)
    await store.flush()

    const reloaded = (await SettingsStore.load(dir)).get().remote
    expect(reloaded.allowUserForwards).toBe(false)
    expect(reloaded.allowLanForwards).toBe(true)
    expect(reloaded.inbox).toEqual({
      dir: null,
      requireConfirm: true,
      minFreeBytes: 1024 * 1024,
    })
  })

  it('严格拒绝非法的 allowUserForwards、allowLanForwards 与 inbox 补丁，并在磁盘损坏时回退安全默认值', async () => {
    for (const badBool of ['true', 1, null, {}]) {
      expect(() =>
        validateSettingsPatch({ remote: { allowUserForwards: badBool as never } }),
      ).toThrow()
      expect(() =>
        validateSettingsPatch({ remote: { allowLanForwards: badBool as never } }),
      ).toThrow()
      expect(() =>
        validateSettingsPatch({ remote: { inbox: { requireConfirm: badBool as never } } }),
      ).toThrow()
    }

    for (const badInbox of [null, 'dir', 42, [], { extra: true }]) {
      expect(() => validateSettingsPatch({ remote: { inbox: badInbox as never } })).toThrow()
    }

    const abs = join(dir, 'ok')
    for (const badDir of [
      '',
      'relative/drop',
      '../escape',
      `${abs}/../escape`,
      `${abs}\0evil`,
      `${abs}\nline`,
      123,
    ]) {
      expect(() => validateSettingsPatch({ remote: { inbox: { dir: badDir as never } } })).toThrow()
      await save({ version: 1, remote: { inbox: { dir: badDir } } })
      expect((await SettingsStore.load(dir)).get().remote.inbox.dir).toBeNull()
    }

    for (const badBytes of [
      -1,
      -512,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      INBOX_MIN_FREE_BYTES_MAX + 1,
      '512',
      null,
    ]) {
      expect(() =>
        validateSettingsPatch({ remote: { inbox: { minFreeBytes: badBytes as never } } }),
      ).toThrow()
      await save({ version: 1, remote: { inbox: { minFreeBytes: badBytes } } })
      expect((await SettingsStore.load(dir)).get().remote.inbox.minFreeBytes).toBe(
        DEFAULT_INBOX_MIN_FREE_BYTES,
      )
    }

    await save({ version: 1, remote: { allowUserForwards: 'yes', allowLanForwards: 'yes' } })
    const loaded = (await SettingsStore.load(dir)).get().remote
    expect(loaded.allowUserForwards).toBe(true)
    expect(loaded.allowLanForwards).toBe(false)
  })

  it('放开已配对设备对 allowUserForwards、allowLanForwards 与 inbox 的远程管理并兼容旧主机', () => {
    expect(readOnlyHostKeys({ remote: { allowUserForwards: false } })).toEqual([])
    expect(readOnlyHostKeys({ remote: { allowLanForwards: true } })).toEqual([])
    expect(readOnlyHostKeys({ remote: { inbox: { requireConfirm: false } } })).toEqual([])
    expect(splitSettingsPatch({ remote: { allowUserForwards: false } }).host).toEqual({
      remote: { allowUserForwards: false },
    })
    expect(splitSettingsPatch({ remote: { allowLanForwards: true } }).host).toEqual({
      remote: { allowLanForwards: true },
    })
    expect(splitSettingsPatch({ remote: { inbox: { dir: null } } }).host).toEqual({
      remote: { inbox: { dir: null } },
    })

    // 旧主机省略 allowUserForwards / allowLanForwards / inbox 时安全回落到旧版保守值
    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.remote.allowUserForwards
    delete olderPart.remote.allowLanForwards
    delete olderPart.remote.inbox
    const localChanged = mergeSettings(DEFAULT_SETTINGS, {
      remote: {
        allowUserForwards: true,
        allowLanForwards: true,
        inbox: { dir: join(dir, 'drop'), requireConfirm: true, minFreeBytes: 1024 },
      },
    })
    const applied = withHostSettings(localChanged, olderPart)
    expect(applied.remote.allowUserForwards).toBe(false)
    expect(applied.remote.allowLanForwards).toBe(false)
    expect(applied.remote.inbox).toEqual(DEFAULT_REMOTE_INBOX_SETTINGS)
  })
})

describe('customizable keyboard shortcuts settings (#4388)', () => {
  it('validates, normalizes, merges and resets shortcuts.overrides', () => {
    const valid = validateSettingsPatch({
      shortcuts: {
        overrides: {
          searchSessions: 'shift+cmd+k',
          toggleSidebar: 'Mod+B',
          toggleSidePanel: 'Mod+Shift+B',
          toggleTerminal: 'F12',
        },
      },
    })
    const merged = mergeSettings(DEFAULT_SETTINGS, valid)
    // Normalizes formatting and drops redundant default overrides (Mod+B and Mod+Shift+B).
    expect(merged.shortcuts.overrides).toEqual({
      searchSessions: 'Mod+Shift+K',
      toggleTerminal: 'F12',
    })
    const customSidePanel = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({
        shortcuts: { overrides: { toggleSidePanel: 'alt+cmd+b' } },
      }),
    )
    expect(customSidePanel.shortcuts.overrides).toEqual({
      toggleSidePanel: 'Mod+Alt+B',
    })
    expect(changedSections(DEFAULT_SETTINGS, merged).has('shortcuts')).toBe(true)

    // 全局恢复默认。
    const reset = mergeSettings(merged, validateSettingsPatch({ shortcuts: { overrides: {} } }))
    expect(reset.shortcuts.overrides).toEqual({})

    // 拒绝非法覆写：非对象、未知动作 ID、缺修饰单键、系统保留键、非法格式。
    expect(() => validateSettingsPatch({ shortcuts: { overrides: [] as never } })).toThrow()
    expect(() =>
      validateSettingsPatch({ shortcuts: { overrides: { unknownKey: 'Mod+K' } as never } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ shortcuts: { overrides: { searchSessions: 'K' } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ shortcuts: { overrides: { searchSessions: 'Mod+C' } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ shortcuts: { overrides: { searchSessions: 'Mod+Q' } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ shortcuts: { overrides: { searchSessions: 'Mod+Invalid' } } }),
    ).toThrow()
  })

  it('leniently loads shortcuts.overrides from settings.json, keeping valid entries and dropping bad ones', () => {
    const loaded = parseSettingsFile({
      version: 1,
      shortcuts: {
        overrides: {
          searchSessions: 'shift+mod+k',
          toggleSidebar: 'Mod+B',
          newSession: 'Mod+C',
          openProject: 'A',
          bogusAction: 'Mod+Shift+E',
        },
      },
    })
    expect(loaded.settings.shortcuts.overrides).toEqual({
      searchSessions: 'Mod+Shift+K',
    })
    expect(loaded.problems.length).toBeGreaterThanOrEqual(3)

    const badRoot = parseSettingsFile({
      version: 1,
      shortcuts: { overrides: 'not-an-object' },
    })
    expect(badRoot.settings.shortcuts.overrides).toEqual({})
    expect(badRoot.problems).toContain('"shortcuts.overrides" must be an object')
  })
})

describe('global toggle window shortcut setting (#4242)', () => {
  it('defaults to disabled, normalizes valid patches, clears back to empty, and rejects invalid values', async () => {
    expect(DEFAULT_SETTINGS.shortcuts.toggleWindow).toBe('')
    expect(CATALOG['shortcuts.toggleWindow']?.section).toBe('shortcuts')
    expect(CATALOG['shortcuts.toggleWindow']?.part).toBe('desktop')
    expect(CATALOG['shortcuts.toggleWindow']?.get?.(DEFAULT_SETTINGS, null)).toBeNull()

    const enabled = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({ shortcuts: { toggleWindow: 'shift+alt+space' } }),
    )
    expect(enabled.shortcuts.toggleWindow).toBe('Alt+Shift+Space')
    expect(changedSections(DEFAULT_SETTINGS, enabled).has('shortcuts')).toBe(true)
    expect(CATALOG['shortcuts.toggleWindow']?.get?.(enabled, null)).toBe('Alt+Shift+Space')

    const macCombo = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({ shortcuts: { toggleWindow: 'cmd+alt+k' } }),
    )
    expect(macCombo.shortcuts.toggleWindow).toBe('Mod+Alt+K')

    const cleared = mergeSettings(
      enabled,
      validateSettingsPatch({ shortcuts: { toggleWindow: '' } }),
    )
    expect(cleared.shortcuts.toggleWindow).toBe('')
    expect(changedSections(enabled, cleared).has('shortcuts')).toBe(true)

    // Reject missing non-Shift modifiers (including bare function keys and Shift-only), reserved
    // system shortcuts, malformed strings, and non-strings.
    for (const bad of [
      'K',
      'Space',
      'F12',
      'Shift+A',
      'Shift+F1',
      'Mod+C',
      'Mod+V',
      'Mod+Q',
      'Alt+F4',
      'Mod+Invalid',
      '   ',
      null,
      123,
      {},
    ]) {
      expect(() => validateSettingsPatch({ shortcuts: { toggleWindow: bad as never } })).toThrow()
    }

    // Round-trip through SettingsStore on disk.
    const store = await SettingsStore.load(dir)
    expect(store.get().shortcuts.toggleWindow).toBe('')
    store.update({ shortcuts: { toggleWindow: 'alt+space' } })
    await store.flush()
    expect((await SettingsStore.load(dir)).get().shortcuts.toggleWindow).toBe('Alt+Space')

    store.update({ shortcuts: { toggleWindow: '' } })
    await store.flush()
    expect((await SettingsStore.load(dir)).get().shortcuts.toggleWindow).toBe('')
  })

  it('leniently loads shortcuts.toggleWindow from settings.json and stays compatible with older files', () => {
    // Legacy settings.json without toggleWindow stays off with no problems.
    const legacy = parseSettingsFile({
      version: 1,
      shortcuts: { overrides: { searchSessions: 'Mod+Shift+K' } },
    })
    expect(legacy.settings.shortcuts.toggleWindow).toBe('')
    expect(legacy.problems).toEqual([])

    // Valid toggleWindow is normalized on load.
    const valid = parseSettingsFile({
      version: 1,
      shortcuts: { toggleWindow: 'option+space' },
    })
    expect(valid.settings.shortcuts.toggleWindow).toBe('Alt+Space')
    expect(valid.problems).toEqual([])

    // Invalid persisted toggleWindow (e.g. bare function key or reserved shortcut) falls back to ''.
    const invalidFn = parseSettingsFile({
      version: 1,
      shortcuts: { toggleWindow: 'F12' },
    })
    expect(invalidFn.settings.shortcuts.toggleWindow).toBe('')
    expect(invalidFn.problems).toHaveLength(1)

    const invalidSystem = parseSettingsFile({
      version: 1,
      shortcuts: { toggleWindow: 'Mod+Q' },
    })
    expect(invalidSystem.settings.shortcuts.toggleWindow).toBe('')
    expect(invalidSystem.problems).toHaveLength(1)

    // Locale parity between en and zh-CN for global toggle shortcut strings.
    expect(Object.keys(zhSettingsLocale.shortcuts.global).sort()).toEqual(
      Object.keys(enSettingsLocale.shortcuts.global).sort(),
    )
    expect(Object.keys(zhSettingsLocale.shortcuts.items.toggleWindow).sort()).toEqual(
      Object.keys(enSettingsLocale.shortcuts.items.toggleWindow).sort(),
    )
    expect(Object.keys(zhSettingsLocale.shortcuts.errors).sort()).toEqual(
      Object.keys(enSettingsLocale.shortcuts.errors).sort(),
    )
  })
})

describe('stop running session shortcut setting (#12224)', () => {
  it('defaults to esc, validates presets and custom shortcuts, and persists cleanly', async () => {
    expect(DEFAULT_SETTINGS.shortcuts.stopSession).toBe('esc')
    expect(CATALOG['shortcuts.stopSession']?.section).toBe('shortcuts')
    expect(CATALOG['shortcuts.stopSession']?.get?.(DEFAULT_SETTINGS, null)).toBe('esc')

    const doubleEsc = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({ shortcuts: { stopSession: 'double-esc' } }),
    )
    expect(doubleEsc.shortcuts.stopSession).toBe('double-esc')
    expect(changedSections(DEFAULT_SETTINGS, doubleEsc).has('shortcuts')).toBe(true)

    const custom = mergeSettings(
      doubleEsc,
      validateSettingsPatch({ shortcuts: { stopSession: 'cmd+.' } }),
    )
    expect(custom.shortcuts.stopSession).toBe('Mod+.')

    const off = mergeSettings(custom, validateSettingsPatch({ shortcuts: { stopSession: 'off' } }))
    expect(off.shortcuts.stopSession).toBe('off')

    for (const bad of ['K', 'Shift+A', 'Mod+C', 'Mod+Q', 'Esc', '', null, 123, {}]) {
      expect(() => validateSettingsPatch({ shortcuts: { stopSession: bad as never } })).toThrow()
    }

    const legacy = parseSettingsFile({ version: 1, shortcuts: { overrides: {} } })
    expect(legacy.settings.shortcuts.stopSession).toBe('esc')
    expect(legacy.problems).toEqual([])

    const invalidDisk = parseSettingsFile({ version: 1, shortcuts: { stopSession: 'Mod+C' } })
    expect(invalidDisk.settings.shortcuts.stopSession).toBe('esc')
    expect(invalidDisk.problems.length).toBeGreaterThan(0)

    const store = await SettingsStore.load(dir)
    store.update({ shortcuts: { stopSession: 'double-esc' } })
    await store.flush()
    expect((await SettingsStore.load(dir)).get().shortcuts.stopSession).toBe('double-esc')
  })
})

describe('area capture shortcut setting', () => {
  it('starts unset and in the foreground only, and keeps valid values across a restart', async () => {
    expect(DEFAULT_SETTINGS.shortcuts).toMatchObject({ captureArea: '', captureAreaGlobal: false })
    const store = await SettingsStore.load(dir)
    store.update(
      validateSettingsPatch({ shortcuts: { captureArea: 'cmd+alt+4', captureAreaGlobal: true } }),
    )
    await store.flush()
    expect((await SettingsStore.load(dir)).get().shortcuts).toMatchObject({
      captureArea: 'Mod+Alt+4',
      captureAreaGlobal: true,
    })
  })

  it('refuses a key alone, a system key and a switch that is no switch', () => {
    for (const captureArea of ['K', 'F12', 'Mod+C']) {
      expect(() => validateSettingsPatch({ shortcuts: { captureArea } })).toThrow()
      const read = parseSettingsFile({ version: 1, shortcuts: { captureArea } })
      expect(read.settings.shortcuts.captureArea).toBe('')
      expect(read.problems).toHaveLength(1)
    }
    expect(() =>
      validateSettingsPatch({ shortcuts: { captureAreaGlobal: 'yes' as never } }),
    ).toThrow()
  })
})

describe('appearance.zoom 默认缩放与重置行为', () => {
  it('默认界面缩放为 100%，且重置步进（step = 0）回到 100%', async () => {
    expect(DEFAULT_SETTINGS.appearance.zoom).toBe(1)
    expect((await SettingsStore.load(dir)).get().appearance.zoom).toBe(1)
    expect(stepZoom(1.1, 0)).toBe(1)
    expect(stepZoom(0.9, 0)).toBe(1)
    expect(stepZoom(1.5, 0)).toBe(1)
  })

  it('keeps a saved custom zoom within 50-200% and falls back to 100% when missing or invalid', async () => {
    await save({ version: 1, appearance: { zoom: 1.1 } })
    expect((await SettingsStore.load(dir)).get().appearance.zoom).toBe(1.1)

    await save({ version: 1, appearance: { zoom: 1.75 } })
    expect((await SettingsStore.load(dir)).get().appearance.zoom).toBe(1.75)

    await save({ version: 1, appearance: { zoom: 0.65 } })
    expect((await SettingsStore.load(dir)).get().appearance.zoom).toBe(0.65)

    await save({ version: 1, appearance: {} })
    expect((await SettingsStore.load(dir)).get().appearance.zoom).toBe(1)

    await save({ version: 1, appearance: { zoom: 99 } })
    expect((await SettingsStore.load(dir)).get().appearance.zoom).toBe(1)
  })
})

describe('appearance.trayIconStyle and appearance.trayIconColor', () => {
  it('defaults to null style (platform default) and fox orange color, validates patches and normalizes hex', async () => {
    expect(DEFAULT_SETTINGS.appearance.trayIconStyle).toBeNull()
    expect(DEFAULT_SETTINGS.appearance.trayIconColor).toBe('#FA5615')
    const initial = (await SettingsStore.load(dir)).get().appearance
    expect(initial.trayIconStyle).toBeNull()
    expect(initial.trayIconColor).toBe('#FA5615')

    const patch = validateSettingsPatch({
      appearance: { trayIconStyle: 'color', trayIconColor: '#3c85e9' },
    })
    const next = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(next.appearance.trayIconStyle).toBe('color')
    expect(next.appearance.trayIconColor).toBe('#3C85E9')

    const shortHex = mergeSettings(
      next,
      validateSettingsPatch({ appearance: { trayIconColor: '#f50' } }),
    )
    expect(shortHex.appearance.trayIconColor).toBe('#FF5500')

    expect(() =>
      validateSettingsPatch({ appearance: { trayIconStyle: 'invalid' as never } }),
    ).toThrow()
    expect(() => validateSettingsPatch({ appearance: { trayIconColor: 'not-a-color' } })).toThrow()

    await save({
      version: 1,
      appearance: { trayIconStyle: 'brand', trayIconColor: '#10b981' },
    })
    const loaded = (await SettingsStore.load(dir)).get().appearance
    expect(loaded.trayIconStyle).toBe('brand')
    expect(loaded.trayIconColor).toBe('#10B981')

    await save({
      version: 1,
      appearance: { trayIconStyle: 'unknown', trayIconColor: 'bad' },
    })
    const recovered = (await SettingsStore.load(dir)).get().appearance
    expect(recovered.trayIconStyle).toBeNull()
    expect(recovered.trayIconColor).toBe('#FA5615')
  })
})

describe('remote.webRemoteAdmin settings and host-admin delegation (#4426)', () => {
  it('defaults to false, validates patches, persists on disk, and falls back to false for older hosts', async () => {
    expect(DEFAULT_SETTINGS.remote.webRemoteAdmin).toBe(false)
    expect((await SettingsStore.load(dir)).get().remote.webRemoteAdmin).toBe(false)

    const enabled = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({ remote: { webRemoteAdmin: true } }),
    )
    expect(enabled.remote.webRemoteAdmin).toBe(true)

    expect(() => validateSettingsPatch({ remote: { webRemoteAdmin: 'yes' as never } })).toThrow(
      '"remote.webRemoteAdmin" must be a boolean',
    )

    await save({ version: 1, remote: { webRemoteAdmin: true } })
    expect((await SettingsStore.load(dir)).get().remote.webRemoteAdmin).toBe(true)

    await save({ version: 1, remote: { webRemoteAdmin: 'invalid' } })
    expect((await SettingsStore.load(dir)).get().remote.webRemoteAdmin).toBe(false)

    // Older hosts omit `remote.webRemoteAdmin`, which clients normalize to false.
    const legacyPart = hostSettingsPart(enabled)
    delete legacyPart.remote.webRemoteAdmin
    expect(withHostSettings(enabled, legacyPart).remote.webRemoteAdmin).toBe(false)
  })

  it('delegates only relay, ownRelayEnabled, and discoverable when webRemoteAdmin option is true', () => {
    const delegatedPatch = {
      remote: { relay: false, ownRelayEnabled: true, discoverable: false },
    }
    expect(readOnlyHostKeys(delegatedPatch)).toEqual([
      'remote.relay',
      'remote.ownRelayEnabled',
      'remote.discoverable',
    ])
    expect(readOnlyHostKeys(delegatedPatch, { webRemoteAdmin: true })).toEqual([])
    expect(splitSettingsPatch(delegatedPatch, { webRemoteAdmin: true })).toEqual({
      host: delegatedPatch,
      client: null,
    })

    // Client-side relayPreference still splits to client while delegated relay goes to host.
    expect(
      splitSettingsPatch(
        { remote: { relay: false, relayPreference: 'official:gz-1' } },
        { webRemoteAdmin: true },
      ),
    ).toEqual({
      host: { remote: { relay: false } },
      client: { remote: { relayPreference: 'official:gz-1' } },
    })

    // Non-delegated host-security keys remain strictly read-only even with webRemoteAdmin enabled.
    expect(
      readOnlyHostKeys({ remote: { webRemoteAdmin: true } }, { webRemoteAdmin: true }),
    ).toEqual(['remote.webRemoteAdmin'])
    expect(readOnlyHostKeys({ remote: { enabled: false } }, { webRemoteAdmin: true })).toEqual([
      'remote.enabled',
    ])
    expect(readOnlyHostKeys({ remote: { terminal: false } }, { webRemoteAdmin: true })).toEqual([
      'remote.terminal',
    ])
    expect(
      readOnlyHostKeys({ remote: { direct: { port: 42000 } } }, { webRemoteAdmin: true }),
    ).toEqual(['remote.direct'])
    expect(
      readOnlyHostKeys(
        { remote: { ownRelay: { url: 'https://relay.example.com', pin: null } } },
        { webRemoteAdmin: true },
      ),
    ).toEqual(['remote.ownRelay'])
    expect(
      readOnlyHostKeys({ remote: { preventSleep: 'always' } }, { webRemoteAdmin: true }),
    ).toEqual(['remote.preventSleep'])
    expect(readOnlyHostKeys({ cloud: { enabled: false } }, { webRemoteAdmin: true })).toEqual([
      'cloud',
    ])
    expect(
      readOnlyHostKeys(
        { remote: { relay: false, direct: { web: true } } },
        { webRemoteAdmin: true },
      ),
    ).toEqual(['remote.direct'])
  })
})

describe('usage.indicators setting', () => {
  it('validates composer usage.indicators patches and reads stored values leniently', async () => {
    expect((await SettingsStore.load(dir)).get().usage.indicators).toEqual([
      'context',
      'quota',
      'reset',
    ])
    expect(validateSettingsPatch({ usage: { indicators: ['context', 'reset'] } })).toEqual({
      usage: { indicators: ['context', 'reset'] },
    })
    expect(validateSettingsPatch({ usage: { indicators: ['context', 'cacheHit'] } })).toEqual({
      usage: { indicators: ['context', 'cacheHit'] },
    })
    expect(validateSettingsPatch({ usage: { indicators: [] } })).toEqual({
      usage: { indicators: [] },
    })
    for (const bad of [['context', 'context'], ['unknown'], 'context', null]) {
      expect(() => validateSettingsPatch({ usage: { indicators: bad } })).toThrow()
    }

    await save({
      version: 1,
      usage: { indicators: ['reset', 'future-indicator', 'context', 'reset'] },
    })
    const loaded = await SettingsStore.load(dir)
    expect(loaded.get().usage.indicators).toEqual(['context', 'reset'])
  })
})

describe('agentProxies per-agent proxy settings (#3108)', () => {
  it('defaults to empty, loads legacy files cleanly, and sanitizes invalid entries on load', async () => {
    expect((await SettingsStore.load(dir)).get().agentProxies).toEqual({})

    // Legacy files without agentProxies stay 100% compatible.
    await save({ version: 1, proxy: { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '' } })
    expect((await SettingsStore.load(dir)).get().agentProxies).toEqual({})

    // Lenient load drops invalid agent ids / invalid entries, strips follow entries, trims custom values.
    await save({
      version: 1,
      agentProxies: {
        'not-an-agent': { mode: 'direct' },
        'claude-code': { mode: 'follow' },
        deepseek: { mode: 'direct' },
        'antigravity~work': {
          mode: 'custom',
          url: '  socks5://127.0.0.1:1080  ',
          noProxy: '  .internal  ',
        },
        codex: { mode: 'custom', url: 'not-a-url', noProxy: '' },
        opencode: { mode: 'direct', extra: true },
        glm: { mode: 'custom', url: 'socks5://user:pass@127.0.0.1:1080', noProxy: '' },
      },
    })
    const loaded = (await SettingsStore.load(dir)).get()
    expect(loaded.agentProxies).toEqual({
      deepseek: { mode: 'direct' },
      'antigravity~work': {
        mode: 'custom',
        url: 'socks5://127.0.0.1:1080',
        noProxy: '.internal',
      },
      // Hand-edited SOCKS credentials stay loaded leniently so the UI can surface the warning.
      glm: { mode: 'custom', url: 'socks5://user:pass@127.0.0.1:1080', noProxy: '' },
    })
    expect(hasUnsupportedSocksAgentProxyCredentials(loaded.agentProxies.glm)).toBe(true)
    expect(hasUnsupportedSocksAgentProxyCredentials(loaded.agentProxies.deepseek)).toBe(false)
  })

  it('validates, normalizes, persists, cleans up on agent removal, and enforces host/sync/catalog boundaries', async () => {
    // 1. Patch validation & normalization for default and added instances.
    const patch = validateSettingsPatch({
      agentProxies: {
        deepseek: { mode: 'direct' },
        'antigravity~work': {
          mode: 'custom',
          url: '  http://127.0.0.1:7890  ',
          noProxy: '  .corp, 10.0.0.0/8  ',
        },
      },
    })
    const merged = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(merged.agentProxies).toEqual({
      deepseek: { mode: 'direct' },
      'antigravity~work': {
        mode: 'custom',
        url: 'http://127.0.0.1:7890',
        noProxy: '.corp, 10.0.0.0/8',
      },
    })

    // Effective proxy resolution covers follow/direct/custom cleanly.
    const globalCustom = {
      mode: 'custom' as const,
      url: 'http://global:8080',
      noProxy: '.global',
    }
    expect(resolveEffectiveAgentProxy(globalCustom, DEFAULT_AGENT_PROXY)).toEqual({
      kind: 'custom',
      source: 'global',
      url: 'http://global:8080',
      noProxy: '.global',
    })
    expect(resolveEffectiveAgentProxy(globalCustom, { mode: 'direct' })).toEqual({ kind: 'direct' })
    expect(
      resolveEffectiveAgentProxy(globalCustom, merged.agentProxies['antigravity~work']),
    ).toEqual({
      kind: 'custom',
      source: 'agent',
      url: 'http://127.0.0.1:7890',
      noProxy: '.corp, 10.0.0.0/8',
    })

    // 2. Persistence & clearing via follow or null.
    const store = await SettingsStore.load(dir)
    store.update(patch)
    await store.flush()
    expect((await SettingsStore.load(dir)).get().agentProxies).toEqual(merged.agentProxies)

    store.update(validateSettingsPatch({ agentProxies: { deepseek: { mode: 'follow' } } }))
    await store.flush()
    expect((await SettingsStore.load(dir)).get().agentProxies).toEqual({
      'antigravity~work': {
        mode: 'custom',
        url: 'http://127.0.0.1:7890',
        noProxy: '.corp, 10.0.0.0/8',
      },
    })

    store.update(validateSettingsPatch({ agentProxies: { 'antigravity~work': null } }))
    await store.flush()
    expect((await SettingsStore.load(dir)).get().agentProxies).toEqual({})

    // 3. Rejects invalid agent IDs, SOCKS credentials, bad URLs, and unknown fields.
    for (const bad of [
      null,
      'direct',
      { 'not-an-agent': { mode: 'direct' } },
      { deepseek: { mode: 'environment' } },
      { deepseek: { mode: 'direct', noProxy: '' } },
      { deepseek: { mode: 'follow', url: 'http://127.0.0.1:7890' } },
      { deepseek: { mode: 'custom', url: 'not-a-url', noProxy: '' } },
      { deepseek: { mode: 'custom', url: 'socks5://user:pass@127.0.0.1:1080', noProxy: '' } },
      { deepseek: { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '', extra: 1 } },
    ]) {
      expect(() => validateSettingsPatch({ agentProxies: bad })).toThrow()
    }

    // Allows unauthenticated SOCKS5 and authenticated HTTP/HTTPS.
    for (const okUrl of [
      'socks5://127.0.0.1:1080',
      'http://alice:secret@127.0.0.1:7890',
      'https://alice:secret@proxy.example.com:8443',
    ]) {
      expect(
        validateSettingsPatch({
          agentProxies: { codex: { mode: 'custom', url: okUrl, noProxy: '' } },
        }).agentProxies?.codex,
      ).toEqual({ mode: 'custom', url: okUrl, noProxy: '' })
    }

    // 4. Removing an agent cleans up its per-agent proxy entry without affecting other agents.
    const withAgents = withAddedAgent(
      mergeSettings(merged, { agents: { deepseek: { enabled: true } } }),
      {
        id: 'antigravity~work',
        name: 'Work',
        configDir: join(dir, 'agy-work'),
        created: true,
      },
    )
    const afterRemoveAdded = withoutAgent(withAgents, 'antigravity~work')
    expect(afterRemoveAdded.agentProxies).toEqual({ deepseek: { mode: 'direct' } })
    const afterRemoveDefault = withoutAgent(afterRemoveAdded, 'deepseek')
    expect(afterRemoveDefault.agentProxies).toEqual({})

    // 5. Host & daemon & remote scope + cloud sync isolation.
    expect(reachesHost(new Set(['agentProxies']))).toBe(true)
    expect(hostSettings(merged, 'en').agentProxies).toEqual(merged.agentProxies)
    expect(splitSettingsPatch(patch)).toEqual({ host: patch, client: null })
    const part = hostSettingsPart(merged)
    expect(part.agentProxies).toEqual(merged.agentProxies)
    expect(withHostSettings(DEFAULT_SETTINGS, part).agentProxies).toEqual(merged.agentProxies)
    // Older hosts omitting agentProxies fall back cleanly to {}.
    const legacyPart = { ...part }
    delete legacyPart.agentProxies
    expect(withHostSettings(merged, legacyPart).agentProxies).toEqual({})
    // Cloud sync never exports machine-local agentProxies.
    expect('agentProxies' in extractPortableSettings(merged)).toBe(false)

    // 6. mergePatches replaces discriminated union whole per agent.
    expect(
      mergePatches([
        {
          agentProxies: {
            codex: { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '.local' },
            deepseek: { mode: 'direct' },
          },
        },
        { agentProxies: { codex: { mode: 'direct' } } },
      ]),
    ).toEqual({
      agentProxies: {
        codex: { mode: 'direct' },
        deepseek: { mode: 'direct' },
      },
    })

    // 7. Settings catalog & credential lock per agent item.
    const entry = CATALOG['agents.proxy']
    const ctx = {
      platform: 'darwin' as const,
      desktop: true,
      cloud: true,
      agents: [
        { id: 'codex' as const, name: 'Codex', harnessId: 'codex' as const },
        { id: 'deepseek' as const, name: 'DeepSeek', harnessId: 'deepseek' as const },
      ],
      harnesses: [],
      modes: {},
      plugins: [],
    }
    const withCreds = mergeSettings(DEFAULT_SETTINGS, {
      agentProxies: {
        codex: { mode: 'custom', url: 'http://alice:secret@127.0.0.1:7890', noProxy: '.corp' },
        deepseek: { mode: 'direct' },
      },
    })
    expect(entry.get?.(withCreds, 'codex')).toBe('http://•••@127.0.0.1:7890')
    expect(entry.get?.(withCreds, 'deepseek')).toBe('direct')
    expect(entry.get?.(withCreds, 'claude-code')).toBe('follow')
    expect(lockedNow('agents.proxy', withCreds, 'codex')).toBe(true)
    expect(lockedNow('agents.proxy', withCreds, 'deepseek')).toBe(false)
    expect(asksAlways(entry, 'follow', 'direct')).toBe(false)
    expect(coerce(entry, ctx, 'deepseek', 'http://alice:secret@127.0.0.1:7890')).toHaveProperty(
      'error',
    )
    expect(coerce(entry, ctx, 'deepseek', 'http://127.0.0.1:7890')).toEqual({
      value: 'http://127.0.0.1:7890',
    })
    expect(entry.patch?.('direct', withCreds, 'deepseek')).toEqual({
      agentProxies: { deepseek: { mode: 'direct' } },
    })

    // 8. Locale parity between en and zh-CN for agents.proxy and warning.
    expect(Object.keys(zhSettingsLocale.agents.proxy).sort()).toEqual(
      Object.keys(enSettingsLocale.agents.proxy).sort(),
    )
    for (const locale of [enSettingsLocale, zhSettingsLocale]) {
      expect(locale.agents.proxy.followGlobalCustomNote).toContain('{{url}}')
      expect(locale.agents.proxy.followGlobalCustomNote).toContain('<link>')
      expect(locale.agents.proxy.followEnvironmentNote).toContain('<link>')
      expect(locale.agents.proxy.addFollowCustomHint).toContain('{{url}}')
      expect(locale.agentSettings.warning.agentProxy.trim().length).toBeGreaterThan(0)
    }
  })
})

describe('model menu count removed (#5311)', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-model-menu-settings-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('loads a settings file that still has a model menu count and drops it', async () => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 1,
        appearance: { theme: 'dark' },
        modelMenu: { visibleCount: 6, perAgent: { codex: 5 } },
      }),
    )
    const loaded = (await SettingsStore.load(dir)).get()
    expect(loaded.appearance.theme).toBe('dark')
    expect('modelMenu' in loaded).toBe(false)
    expect(() => validateSettingsPatch({ modelMenu: { visibleCount: 6 } })).toThrow()
  })

  it('persists and validates appearance.themeMix choices', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-mix-'))
    const store = await SettingsStore.load(dir)
    expect(store.get().appearance.themeMix).toEqual({})

    store.update({
      appearance: {
        themeMix: { backgrounds: 'aurora', fileIcons: 'builtin', code: 'theme', appIcon: true },
      },
    })
    expect(store.get().appearance.themeMix).toEqual({
      backgrounds: 'aurora',
      fileIcons: 'builtin',
      code: 'theme',
      appIcon: true,
    })
    expect(readThemeMix(store.get().appearance)).toEqual({
      backgrounds: 'aurora',
      fileIcons: 'builtin',
      sounds: 'theme',
      code: 'theme',
      appIcon: true,
      trayIcon: false,
      components: {},
    })

    // Updating themeMix replaces the whole map so clearing a part removes its key.
    store.update({ appearance: { themeMix: { sounds: 'p0123456789ab--chime' } } })
    expect(store.get().appearance.themeMix).toEqual({ sounds: 'p0123456789ab--chime' })

    await store.flush()
    const reloaded = (await SettingsStore.load(dir)).get()
    expect(reloaded.appearance.themeMix).toEqual({ sounds: 'p0123456789ab--chime' })

    expect(() =>
      validateSettingsPatch({ appearance: { themeMix: { invalid: 'aurora' } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ appearance: { themeMix: { backgrounds: '../escape' } } }),
    ).toThrow()
    expect(() => validateSettingsPatch({ appearance: { themeMix: { appIcon: 'yes' } } })).toThrow()
  })
})

describe('agents.pi.permissionModes setting', () => {
  it('defaults to off, validates boolean patches only for Pi, persists, and syncs to hosts', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().agents.pi?.permissionModes).toBeUndefined()

    expect(validateSettingsPatch({ agents: { pi: { permissionModes: true } } })).toEqual({
      agents: { pi: { permissionModes: true } },
    })
    expect(validateSettingsPatch({ agents: { pi: { permissionModes: false } } })).toEqual({
      agents: { pi: { permissionModes: false } },
    })
    expect(() => validateSettingsPatch({ agents: { pi: { permissionModes: 'yes' } } })).toThrow()
    expect(() => validateSettingsPatch({ agents: { codex: { permissionModes: true } } })).toThrow()

    store.update({ agents: { pi: { permissionModes: true } } })
    await store.flush()
    expect(store.get().agents.pi?.permissionModes).toBe(true)
    expect((await SettingsStore.load(dir)).get().agents.pi?.permissionModes).toBe(true)
    expect(hostSettings(store.get(), 'en').agents.pi?.permissionModes).toBe(true)
    expect(hostSettingsPart(store.get()).agents.pi?.permissionModes).toBe(true)

    store.update({ agents: { pi: { permissionModes: false } } })
    await store.flush()
    expect(store.get().agents.pi).toBeUndefined()
    expect((await SettingsStore.load(dir)).get().agents.pi).toBeUndefined()

    await save({
      version: 1,
      agents: { pi: { permissionModes: true }, codex: { permissionModes: true } },
    })
    const loaded = await SettingsStore.load(dir)
    expect(loaded.get().agents.pi?.permissionModes).toBe(true)
    expect(loaded.get().agents.codex?.permissionModes).toBeUndefined()
  })
})

describe('agents.antigravity.autoCompactThreshold setting', () => {
  it('defaults to off for omitted/old files, validates thresholds and off only for Antigravity, persists explicit percents including 85%, and syncs to hosts', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().agents.antigravity?.autoCompactThreshold).toBeUndefined()
    expect(antigravityAutoCompactThreshold(store.get())).toBeNull()

    // Old settings file without the field or with explicit false resolves to off (null).
    const legacyDir = await mkdtemp(join(tmpdir(), 'kettu-settings-compact-legacy-'))
    try {
      await writeFile(
        join(legacyDir, 'settings.json'),
        JSON.stringify({ version: 1, agents: { antigravity: { enabled: true } } }),
      )
      const legacy = await SettingsStore.load(legacyDir)
      expect(legacy.get().agents.antigravity?.autoCompactThreshold).toBeUndefined()
      expect(antigravityAutoCompactThreshold(legacy.get())).toBeNull()

      await writeFile(
        join(legacyDir, 'settings.json'),
        JSON.stringify({
          version: 1,
          agents: { antigravity: { enabled: true, autoCompactThreshold: false } },
        }),
      )
      const legacyOff = await SettingsStore.load(legacyDir)
      expect(legacyOff.get().agents.antigravity?.autoCompactThreshold).toBeUndefined()
      expect(antigravityAutoCompactThreshold(legacyOff.get())).toBeNull()
    } finally {
      await rm(legacyDir, { recursive: true, force: true })
    }

    expect(
      validateSettingsPatch({ agents: { antigravity: { autoCompactThreshold: 70 } } }),
    ).toEqual({
      agents: { antigravity: { autoCompactThreshold: 70 } },
    })
    expect(
      validateSettingsPatch({ agents: { antigravity: { autoCompactThreshold: false } } }),
    ).toEqual({
      agents: { antigravity: { autoCompactThreshold: false } },
    })
    expect(
      validateSettingsPatch({ agents: { antigravity: { autoCompactThreshold: null } } }),
    ).toEqual({
      agents: { antigravity: { autoCompactThreshold: null } },
    })
    expect(() =>
      validateSettingsPatch({ agents: { antigravity: { autoCompactThreshold: 9 } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ agents: { antigravity: { autoCompactThreshold: 101 } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ agents: { antigravity: { autoCompactThreshold: 72.5 } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ agents: { antigravity: { autoCompactThreshold: true } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ agents: { codex: { autoCompactThreshold: 70 } } }),
    ).toThrow()

    // Custom threshold persists and syncs to hostSettings / hostSettingsPart.
    store.update({ agents: { antigravity: { autoCompactThreshold: 70 } } })
    await store.flush()
    expect(store.get().agents.antigravity?.autoCompactThreshold).toBe(70)
    expect(antigravityAutoCompactThreshold(store.get())).toBe(70)
    expect((await SettingsStore.load(dir)).get().agents.antigravity?.autoCompactThreshold).toBe(70)
    expect(antigravityAutoCompactThreshold(hostSettings(store.get(), 'en'))).toBe(70)
    expect(hostSettingsPart(store.get()).agents.antigravity?.autoCompactThreshold).toBe(70)

    // Explicit 85% must also be persisted (no longer stripped as an implicit default).
    store.update({ agents: { antigravity: { autoCompactThreshold: 85 } } })
    await store.flush()
    expect(store.get().agents.antigravity?.autoCompactThreshold).toBe(85)
    expect(antigravityAutoCompactThreshold(store.get())).toBe(85)
    expect((await SettingsStore.load(dir)).get().agents.antigravity?.autoCompactThreshold).toBe(85)

    // Turning off with false (or null) omits the stored key cleanly and resolves to null.
    store.update({ agents: { antigravity: { autoCompactThreshold: false } } })
    await store.flush()
    expect(store.get().agents.antigravity).toBeUndefined()
    expect(antigravityAutoCompactThreshold(store.get())).toBeNull()
    expect((await SettingsStore.load(dir)).get().agents.antigravity).toBeUndefined()
    expect(antigravityAutoCompactThreshold(hostSettings(store.get(), 'en'))).toBeNull()

    // On-disk invalid harness key is ignored while valid Antigravity values load.
    await save({
      version: 1,
      agents: {
        antigravity: { autoCompactThreshold: 75 },
        codex: { autoCompactThreshold: 75 },
      },
    })
    const loaded = await SettingsStore.load(dir)
    expect(loaded.get().agents.antigravity?.autoCompactThreshold).toBe(75)
    expect(loaded.get().agents.codex?.autoCompactThreshold).toBeUndefined()
  })
})

describe('notifications.islandSnapshotTitles setting', () => {
  it('keeps titles private when the setting is missing or invalid on disk', async () => {
    for (const notifications of [
      {},
      { islandSnapshotTitles: 'true' },
      { islandSnapshotTitles: 1 },
    ]) {
      await save({ version: 1, notifications })
      expect((await SettingsStore.load(dir)).get().notifications.islandSnapshotTitles).toBe(false)
    }
  })

  it('requires an explicit boolean and keeps the opt-in on this desktop', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().notifications.islandSnapshotTitles).toBe(false)
    expect(() =>
      validateSettingsPatch({ notifications: { islandSnapshotTitles: 'true' } }),
    ).toThrow()
    store.update(validateSettingsPatch({ notifications: { islandSnapshotTitles: true } }))
    await store.flush()
    const saved = (await SettingsStore.load(dir)).get()
    expect(saved.notifications.islandSnapshotTitles).toBe(true)
    expect('notifications.islandSnapshotTitles' in extractPortableSettings(saved)).toBe(false)
  })
})

describe('notifications.islandStyle setting', () => {
  it('defaults to auto, validates auto/notch/pill, and persists across reloads', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().notifications.islandStyle).toBe('auto')

    expect(validateSettingsPatch({ notifications: { islandStyle: 'pill' } })).toEqual({
      notifications: { islandStyle: 'pill' },
    })
    expect(validateSettingsPatch({ notifications: { islandStyle: 'notch' } })).toEqual({
      notifications: { islandStyle: 'notch' },
    })
    expect(() => validateSettingsPatch({ notifications: { islandStyle: 'circle' } })).toThrow()

    store.update({ notifications: { islandStyle: 'pill' } })
    await store.flush()
    expect(store.get().notifications.islandStyle).toBe('pill')
    expect((await SettingsStore.load(dir)).get().notifications.islandStyle).toBe('pill')
  })
})

describe('notifications.islandDisplay setting', () => {
  it('defaults to follow, validates follow/cursor/fixed, and persists across reloads', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().notifications.islandDisplay).toEqual({ mode: 'follow' })

    expect(validateSettingsPatch({ notifications: { islandDisplay: { mode: 'cursor' } } })).toEqual(
      {
        notifications: { islandDisplay: { mode: 'cursor' } },
      },
    )
    expect(
      validateSettingsPatch({
        notifications: {
          islandDisplay: { mode: 'fixed', displayId: 69734400, name: 'DELL U2723QE' },
        },
      }),
    ).toEqual({
      notifications: {
        islandDisplay: { mode: 'fixed', displayId: 69734400, name: 'DELL U2723QE' },
      },
    })
    expect(() =>
      validateSettingsPatch({ notifications: { islandDisplay: { mode: 'fixed', displayId: 0 } } }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({
        notifications: { islandDisplay: { mode: 'follow', displayId: 1 } as never },
      }),
    ).toThrow()
    expect(() =>
      validateSettingsPatch({ notifications: { islandDisplay: { mode: 'other' } as never } }),
    ).toThrow()

    store.update({
      notifications: {
        islandDisplay: { mode: 'fixed', displayId: 69734400, name: 'DELL U2723QE' },
      },
    })
    await store.flush()
    expect((await SettingsStore.load(dir)).get().notifications.islandDisplay).toEqual({
      mode: 'fixed',
      displayId: 69734400,
      name: 'DELL U2723QE',
    })

    store.update({ notifications: { islandDisplay: { mode: 'follow' } } })
    await store.flush()
    expect((await SettingsStore.load(dir)).get().notifications.islandDisplay).toEqual({
      mode: 'follow',
    })
  })
})

describe('how a model reads in one line', () => {
  const load = async () => (await SettingsStore.load(dir)).get().appearance.modelLine
  const line = { order: ['source', 'model', 'effort'], hidden: ['effort'], source: 'full' }

  it('starts with the model, its effort and the nearest source, and keeps a stored choice', async () => {
    expect(await load()).toEqual({
      order: ['model', 'effort', 'source'],
      hidden: [],
      source: 'nearest',
    })
    await save({ version: 1, appearance: { modelLine: line } })
    expect(await load()).toEqual(line)
  })

  it('keeps what it knows of a stored line, and never hides the model', async () => {
    await save({
      version: 1,
      appearance: {
        modelLine: {
          order: ['effort', 'speed', 'effort', 'source'],
          hidden: ['model', 'speed', 'source'],
          source: 'middle',
        },
      },
    })
    expect(await load()).toEqual({
      order: ['effort', 'source', 'model'],
      hidden: ['source'],
      source: 'nearest',
    })
  })

  it('takes a whole line only', () => {
    expect(validateSettingsPatch({ appearance: { modelLine: line } })).toEqual({
      appearance: { modelLine: line },
    })
    for (const bad of [
      null,
      [],
      { ...line, order: ['model', 'effort'] },
      { ...line, order: ['model', 'effort', 'effort'] },
      { ...line, order: ['model', 'effort', 'speed'] },
      { ...line, hidden: ['model'] },
      { ...line, hidden: ['effort', 'effort'] },
      { ...line, source: 'all' },
      { ...line, more: true },
    ]) {
      expect(() => validateSettingsPatch({ appearance: { modelLine: bad } })).toThrow()
    }
  })
})

describe('appearance effort picker settings', () => {
  it('defaults to morph with glow off, validates styles, persists, and ignores legacy trigger bars', async () => {
    const store = await SettingsStore.load(dir)
    expect(store.get().appearance.effortStyle).toBe('morph')
    expect(store.get().appearance.effortGlow).toBe(false)
    expect(store.get().appearance.effortTranslated).toBe(false)

    for (const effortStyle of ['morph', 'vernier', 'spectrum', 'harmonic', 'classic'] as const) {
      expect(validateSettingsPatch({ appearance: { effortStyle } })).toEqual({
        appearance: { effortStyle },
      })
    }
    expect(validateSettingsPatch({ appearance: { effortGlow: true } })).toEqual({
      appearance: { effortGlow: true },
    })

    expect(() => validateSettingsPatch({ appearance: { effortStyle: 'dial' as never } })).toThrow()
    expect(() => validateSettingsPatch({ appearance: { effortGlow: 'yes' as never } })).toThrow()
    expect(() =>
      validateSettingsPatch({ appearance: { effortTranslated: 'zh' as never } }),
    ).toThrow()

    store.update({
      appearance: {
        effortStyle: 'vernier',
        effortGlow: true,
        effortTranslated: true,
      },
    })
    await store.flush()
    expect(store.get().appearance.effortStyle).toBe('vernier')
    expect(store.get().appearance.effortGlow).toBe(true)

    const reloaded = (await SettingsStore.load(dir)).get().appearance
    expect(reloaded.effortStyle).toBe('vernier')
    expect(reloaded.effortGlow).toBe(true)
    expect(reloaded.effortTranslated).toBe(true)

    const legacy = parseSettingsFile({
      version: 1,
      appearance: {
        effortStyle: 'harmonic',
        effortGlow: true,
        effortTriggerBars: true,
      },
    })
    expect(legacy.problems).toEqual([])
    expect(legacy.settings.appearance.effortStyle).toBe('harmonic')
    expect(legacy.settings.appearance.effortGlow).toBe(true)
    expect(Object.hasOwn(legacy.settings.appearance, 'effortTriggerBars')).toBe(false)
  })
})

describe('Settings › Remote Access Remote Desktop shortcut catalog & locale parity (#5736)', () => {
  it('lists the switch on macOS and Windows desktops, and lets no agent turn it on', () => {
    const entry = CATALOG['remote.remote-desktop']
    expect(entry.section).toBe('remote')
    expect(entry.row).toBe('remote-desktop')
    expect(entry.part).toBe('desktop')
    expect(entry.kind).toBe('info')
    expect(entry.access).toBeUndefined()
    expect(entry.patch).toBeUndefined()

    const baseCtx = {
      cloud: true,
      agents: [],
      harnesses: [],
      modes: {},
      plugins: [],
    }
    expect(present(entry, { ...baseCtx, desktop: true, platform: 'darwin' }, null)).toBe(true)
    expect(present(entry, { ...baseCtx, desktop: true, platform: 'win32' }, null)).toBe(true)
    expect(present(entry, { ...baseCtx, desktop: true, platform: 'linux' }, null)).toBe(false)
    expect(present(entry, { ...baseCtx, desktop: false, platform: 'darwin' }, null)).toBe(false)
  })

  it('keeps en and zh-CN locale keys aligned for remote.remoteDesktop and mainRelayRestricted errors', () => {
    // zh-CN omits CLDR `_one` plural keys (Intl.PluralRules('zh-CN') only uses `'other'`).
    expect(Object.keys(zhSettingsLocale.remote.remoteDesktop).sort()).toEqual(
      Object.keys(enSettingsLocale.remote.remoteDesktop)
        .filter((key) => !key.endsWith('_one'))
        .sort(),
    )
    expect(enHostsLocale.remoteDesktop.mainRelayRestricted.length).toBeGreaterThan(0)
    expect(zhHostsLocale.remoteDesktop.mainRelayRestricted.length).toBeGreaterThan(0)
    expect(enHostsLocale.remoteDesktop.officialRelayRestricted.length).toBeGreaterThan(0)
    expect(zhHostsLocale.remoteDesktop.officialRelayRestricted.length).toBeGreaterThan(0)
    expect(enHostsLocale.devices.mainRelayRestricted.length).toBeGreaterThan(0)
    expect(zhHostsLocale.devices.mainRelayRestricted.length).toBeGreaterThan(0)
  })

  it('uses Quality Relay Pool and Sponsor Relay Pool copy consistently in en and zh-CN (#6501)', () => {
    expect(enSettingsLocale.remote.relay.combo.officialName).toBe('Quality Relay Pool')
    expect(enSettingsLocale.remote.relay.combo.officialShort).toBe('Quality Pool')
    expect(enSettingsLocale.remote.relay.combo.communityName).toBe('Sponsor Relay Pool')
    expect(enSettingsLocale.remote.relay.combo.communityShort).toBe('Sponsor Pool')
    expect(enSettingsLocale.hosts.via.officialRelay).toBe('Quality Relay Pool')
    expect(enSettingsLocale.hosts.via.communityRelay).toBe('Sponsor Relay Pool')
    expect(enSettingsLocale.hosts.page.channelOfficialPro).toBe('Quality Relay Pool')
    expect(enSettingsLocale.hosts.page.channelCommunity).toBe('Sponsor Relay Pool')
    expect(enSettingsLocale.remote.relay.combo.officialProNote).not.toMatch(/\bPro\b/)
    expect(enSettingsLocale.remote.relay.combo.lockedPro).not.toMatch(/\bPro\b/)
    expect(enSettingsLocale.remote.relay.combo.upgradePro).not.toMatch(/\bPro\b/)

    expect(zhSettingsLocale.remote.relay.combo.officialName).toBe('优质中继池')
    expect(zhSettingsLocale.remote.relay.combo.officialShort).toBe('优质池')
    expect(zhSettingsLocale.remote.relay.combo.communityName).toBe('赞助中继池')
    expect(zhSettingsLocale.remote.relay.combo.communityShort).toBe('赞助池')
    expect(zhSettingsLocale.hosts.via.officialRelay).toBe('优质中继池')
    expect(zhSettingsLocale.hosts.via.communityRelay).toBe('赞助中继池')
    expect(zhSettingsLocale.hosts.page.channelOfficialPro).toBe('优质中继池')
    expect(zhSettingsLocale.hosts.page.channelCommunity).toBe('赞助中继池')
    expect(zhSettingsLocale.remote.relay.combo.officialProNote).not.toContain('Pro')
    expect(zhSettingsLocale.remote.relay.combo.lockedPro).not.toContain('Pro')
    expect(zhSettingsLocale.remote.relay.combo.upgradePro).not.toContain('Pro')

    expect(enHostsLocale.remoteDesktop.officialRelayRestricted).toContain('Sponsor Relay Pool')
    expect(enHostsLocale.remoteDesktop.officialRelayRestricted).toContain('Quality Relay Pool')
    expect(zhHostsLocale.remoteDesktop.officialRelayRestricted).toContain('赞助中继池')
    expect(zhHostsLocale.remoteDesktop.officialRelayRestricted).toContain('优质中继池')
  })

  it('forwards terminal.shellPath to hostSettings and notifies agent-host on terminal changes (#5867)', async () => {
    const store = await SettingsStore.load(dir)
    expect(hostSettings(store.get(), 'en').terminalShellPath).toBeNull()
    expect(reachesHost(new Set(['terminal']))).toBe(true)

    store.setShellPath('C:\\Program Files\\Git\\bin\\bash.exe')
    expect(hostSettings(store.get(), 'en').terminalShellPath).toBe(
      'C:\\Program Files\\Git\\bin\\bash.exe',
    )

    store.update({ terminal: { shellPath: null } })
    expect(hostSettings(store.get(), 'en').terminalShellPath).toBeNull()
  })
})

describe('notifications.subSessions setting (#7346)', () => {
  it('is off in new and older settings files, survives a reload and goes to the host', async () => {
    const older = parseSettingsFile({ version: 1, notifications: { turnEnded: true } })
    expect(older.problems).toEqual([])
    expect(older.settings.notifications.subSessions).toBe(false)

    const store = await SettingsStore.load(dir)
    expect(hostSettings(store.get(), 'en').subSessionNotifications).toBe(false)
    store.update({ notifications: { subSessions: true } })
    await store.flush()
    const reloaded = (await SettingsStore.load(dir)).get()
    expect(hostSettings(reloaded, 'en').subSessionNotifications).toBe(true)

    const part = hostSettingsPart(reloaded)
    expect(withHostSettings(DEFAULT_SETTINGS, part).notifications.subSessions).toBe(true)
    delete part.notifications
    expect(withHostSettings(reloaded, part).notifications.subSessions).toBe(false)
  })
})

describe('notifications.botWork setting (#5503)', () => {
  it('defaults to false, validates booleans, persists across reloads, and falls back for legacy files', async () => {
    expect(DEFAULT_SETTINGS.notifications.botWork).toBe(false)

    const store = await SettingsStore.load(dir)
    expect(store.get().notifications.botWork).toBe(false)
    expect(hostSettings(store.get(), 'en').botWorkNotifications).toBe(false)

    expect(validateSettingsPatch({ notifications: { botWork: true } })).toEqual({
      notifications: { botWork: true },
    })
    expect(() => validateSettingsPatch({ notifications: { botWork: 'yes' } })).toThrow()
    expect(() => validateSettingsPatch({ notifications: { botWork: 1 } })).toThrow()

    store.update({ notifications: { botWork: true } })
    await store.flush()
    expect(store.get().notifications.botWork).toBe(true)
    expect((await SettingsStore.load(dir)).get().notifications.botWork).toBe(true)

    // Older settings files without notifications.botWork load safely as false.
    const parsed = parseSettingsFile({ version: 1, notifications: { turnEnded: true } })
    expect(parsed.problems).toEqual([])
    expect(parsed.settings.notifications.botWork).toBe(false)
  })

  it('syncs to AgentHost, splits cleanly between host and client, includes cloud sync, and registers catalog/locales', () => {
    const enabled = mergeSettings(DEFAULT_SETTINGS, { notifications: { botWork: true } })

    expect(reachesHost(new Set(['notifications']))).toBe(true)
    expect(hostSettings(enabled, 'en').botWorkNotifications).toBe(true)

    expect(splitSettingsPatch({ notifications: { botWork: true, turnEnded: false } })).toEqual({
      host: { notifications: { botWork: true } },
      client: { notifications: { turnEnded: false } },
    })

    const part = hostSettingsPart(enabled)
    expect(part.notifications).toEqual({ subSessions: false, botWork: true })
    expect(withHostSettings(DEFAULT_SETTINGS, part).notifications.botWork).toBe(true)
    expect(withHostSettings(DEFAULT_SETTINGS, part).notifications.turnEnded).toBe(true)

    // Older hosts omitting part.notifications fall back to false while preserving local notification keys.
    const olderPart = hostSettingsPart(enabled)
    delete olderPart.notifications
    const localCustom = mergeSettings(DEFAULT_SETTINGS, {
      notifications: { botWork: true, turnEnded: false, error: false },
    })
    const mergedOlder = withHostSettings(localCustom, olderPart)
    expect(mergedOlder.notifications.botWork).toBe(false)
    expect(mergedOlder.notifications.turnEnded).toBe(false)
    expect(mergedOlder.notifications.error).toBe(false)

    expect(extractPortableSettings(enabled)['notifications.botWork']).toBe(true)

    const entry = CATALOG['notifications.bot-work']
    expect(entry.part).toBe('host')
    expect(entry.get?.(DEFAULT_SETTINGS, null)).toBe(false)
    expect(entry.get?.(enabled, null)).toBe(true)
    expect(entry.patch?.(true, DEFAULT_SETTINGS, null)).toEqual({
      notifications: { botWork: true },
    })

    expect(enSettingsLocale.notifications.botWork.name.length).toBeGreaterThan(0)
    expect(zhSettingsLocale.notifications.botWork.name.length).toBeGreaterThan(0)
    expect(enSettingsLocale.notifications.botWork.description.length).toBeGreaterThan(0)
    expect(zhSettingsLocale.notifications.botWork.description.length).toBeGreaterThan(0)
  })

  it('loads persisted settings referencing retired agoragentic without quarantine and clears defaultAgent (#6055)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-retired-'))
    try {
      await writeFile(
        join(dir, 'settings.json'),
        JSON.stringify({
          version: 1,
          agentRegistrationVersion: 1,
          remoteDirectVersion: 1,
          startedSessionsLimitsVersion: 1,
          initialSetup: { done: true },
          onboarding: { done: true, step: 'welcome' },
          general: { defaultAgent: 'agoragentic' },
          agents: { agoragentic: { enabled: true } },
        }),
        'utf8',
      )
      const store = await SettingsStore.load(dir)
      expect(store.get().general.defaultAgent).toBeNull()
      expect(store.get().agents.agoragentic).toEqual({ enabled: true })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('turns Usage on this computer on once for a file from before it defaulted to on', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-usage-logs-'))
    const file = join(dir, 'settings.json')
    const base = {
      version: 1,
      agentRegistrationVersion: 1,
      remoteDirectVersion: 1,
      startedSessionsLimitsVersion: 1,
      initialSetup: { done: true },
      onboarding: { done: true, step: 'welcome' },
    }
    try {
      await writeFile(file, JSON.stringify({ ...base, usage: { fromComputer: false } }), 'utf8')
      const migrated = await SettingsStore.load(dir)
      expect(migrated.get().usage.fromComputer).toBe(true)
      expect(migrated.get().usageLogsVersion).toBe(1)
      await migrated.flush()
      expect(JSON.parse(await readFile(file, 'utf8')).usageLogsVersion).toBe(1)

      // Once marked, an owner's own choice to turn it off again stays.
      await writeFile(
        file,
        JSON.stringify({ ...base, usageLogsVersion: 1, usage: { fromComputer: false } }),
        'utf8',
      )
      expect((await SettingsStore.load(dir)).get().usage.fromComputer).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    expect(DEFAULT_SETTINGS.usage.fromComputer).toBe(true)
  })

  it('turns closing the side panel with its last tab on once for a file from before it defaulted to on', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-close-side-panel-'))
    const file = join(dir, 'settings.json')
    const base = {
      version: 1,
      agentRegistrationVersion: 1,
      remoteDirectVersion: 1,
      startedSessionsLimitsVersion: 1,
      usageLogsVersion: 1,
      initialSetup: { done: true },
      onboarding: { done: true, step: 'welcome' },
    }
    try {
      await writeFile(
        file,
        JSON.stringify({ ...base, appearance: { closeSidePanelWithLastTab: false } }),
        'utf8',
      )
      const migrated = await SettingsStore.load(dir)
      expect(migrated.get().appearance.closeSidePanelWithLastTab).toBe(true)
      expect(migrated.get().closeSidePanelWithLastTabVersion).toBe(1)
      await migrated.flush()
      expect(JSON.parse(await readFile(file, 'utf8')).closeSidePanelWithLastTabVersion).toBe(1)

      // Once marked, an owner's own choice to turn it off again stays.
      await writeFile(
        file,
        JSON.stringify({
          ...base,
          closeSidePanelWithLastTabVersion: 1,
          appearance: { closeSidePanelWithLastTab: false },
        }),
        'utf8',
      )
      expect((await SettingsStore.load(dir)).get().appearance.closeSidePanelWithLastTab).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    expect(DEFAULT_SETTINGS.appearance.closeSidePanelWithLastTab).toBe(true)
  })

  it("has a project's servers and skills follow it to its new folder, once for each move", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-moves-'))
    const at = (name: string) => resolve('/w', name)
    const server = (id: string, mode: 'only' | 'except', project: string) => ({
      id: `manual:00000000-0000-4000-8000-00000000000${id === 'p' ? 1 : 2}`,
      name: id,
      title: id,
      source: 'manual' as const,
      version: null,
      spec: { type: 'stdio' as const, command: at('app'), args: [at('app')], env: [] },
      agents: 'all' as const,
      on: true,
      importedFrom: [{ path: join(at(project), '.mcp.json'), project: at(project) }],
      projects: { mode, paths: [at(project), at('app-2')] },
    })
    const P = { id: '1', from: at('app'), to: at('app-old'), at: 1 }
    const D = { id: '2', from: at('app-new'), to: at('app'), at: 2 }
    const platform = process.platform as 'darwin' | 'win32' | 'linux'
    try {
      let store = await SettingsStore.load(dir)
      store.update({
        marketplace: {
          mcpEdit: { put: [server('p', 'only', 'app'), server('d', 'except', 'app-new')] },
          skillsEdit: {
            put: [
              {
                id: 'github:owner/repo',
                name: 'pdf',
                description: 'Reads PDF files.',
                source: 'github',
                origin: 'https://github.com/owner/repo',
                version: null,
                agents: 'all',
                on: true,
                projects: { mode: 'except', paths: [at('app')] },
              },
            ],
          },
        },
      })
      const changes: string[][] = []
      store.onChange((_, changed) => changes.push([...changed]))
      store.followMoves([P], platform)
      expect(changes).toEqual([['marketplace']])
      for (let start = 0; start < 3; start++) {
        await store.flush()
        store = await SettingsStore.load(dir)
        store.followMoves([P, D], platform)
        const [p, d] = store.get().marketplace.mcp
        expect(p!.projects).toEqual({ mode: 'only', paths: [at('app-old'), at('app-2')] })
        expect(p!.importedFrom).toEqual([
          { path: join(at('app-old'), '.mcp.json'), project: at('app-old') },
        ])
        expect(p!.spec).toMatchObject({ command: at('app'), args: [at('app')] })
        expect(d!.projects).toEqual({ mode: 'except', paths: [at('app'), at('app-2')] })
        expect(store.get().marketplace.skills[0]!.projects).toEqual({
          mode: 'except',
          paths: [at('app-old')],
        })
      }
      expect(() => store.update({ projectMoves: [] })).toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('loads persisted settings referencing retired harn without quarantine, clears defaultAgent, and skips it on first start (#7461)', async () => {
    const retiredDir = await mkdtemp(join(tmpdir(), 'kettu-settings-retired-harn-'))
    try {
      await writeFile(
        join(retiredDir, 'settings.json'),
        JSON.stringify({
          version: 1,
          agentRegistrationVersion: 1,
          remoteDirectVersion: 1,
          startedSessionsLimitsVersion: 1,
          initialSetup: { done: true },
          onboarding: { done: true, step: 'welcome' },
          general: { defaultAgent: 'harn' },
          agents: { harn: { enabled: true, binaryPath: '/usr/local/bin/harn' } },
        }),
        'utf8',
      )
      const store = await SettingsStore.load(retiredDir)
      expect(store.get().general.defaultAgent).toBeNull()
      expect(store.get().agents.harn).toEqual({ enabled: true, binaryPath: '/usr/local/bin/harn' })
    } finally {
      await rm(retiredDir, { recursive: true, force: true })
    }

    const first = withFirstStart(DEFAULT_SETTINGS, ['harn', 'codex'])
    expect(first.agents.harn).toBeUndefined()
    expect(first.agents.codex).toEqual({ enabled: true })
    expect(startingAgent(first.general)).toBe('codex')
  })

  it('scopes bots settings and autoArchiveFinishedBotWork to the remote host (#6429)', () => {
    const patch = {
      bots: { maxConcurrent: 4, allowAgentHandoff: false },
      general: { autoArchiveFinishedBotWork: true },
    }
    expect(splitSettingsPatch(patch)).toEqual({ host: patch, client: null })

    const remote = mergeSettings(DEFAULT_SETTINGS, patch)
    const part = hostSettingsPart(remote)
    expect(part.bots).toEqual({ maxConcurrent: 4, allowAgentHandoff: false })
    expect(part.general.autoArchiveFinishedBotWork).toBe(true)

    const merged = withHostSettings(DEFAULT_SETTINGS, part)
    expect(merged.bots).toEqual({ maxConcurrent: 4, allowAgentHandoff: false })
    expect(merged.general.autoArchiveFinishedBotWork).toBe(true)

    // Older hosts omitting part.bots or autoArchiveFinishedBotWork fall back to defaults instead of leaking local settings.
    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.bots
    delete olderPart.general.autoArchiveFinishedBotWork
    const fromOlder = withHostSettings(remote, olderPart)
    expect(fromOlder.bots).toEqual(DEFAULT_SETTINGS.bots)
    expect(fromOlder.general.autoArchiveFinishedBotWork).toBe(
      DEFAULT_SETTINGS.general.autoArchiveFinishedBotWork,
    )
  })

  it('takes only the offered days to archive inactive sessions, and keeps the answer here', () => {
    const patch = {
      general: { archiveInactiveDays: 30, archiveInactiveConfirmedDays: 30 },
    } as const
    expect(validateSettingsPatch(patch)).toEqual(patch)
    for (const days of [0, 8, '7', true]) {
      expect(() => validateSettingsPatch({ general: { archiveInactiveDays: days } })).toThrow()
      expect(() =>
        validateSettingsPatch({ general: { archiveInactiveConfirmedDays: days } }),
      ).toThrow()
    }
    expect(DEFAULT_SETTINGS.general.archiveInactiveDays).toBeNull()
    expect(DEFAULT_SETTINGS.general.archiveInactiveConfirmedDays).toBeNull()

    const remote = mergeSettings(DEFAULT_SETTINGS, patch)
    expect(withHostSettings(DEFAULT_SETTINGS, hostSettingsPart(remote)).general).toMatchObject(
      patch.general,
    )
    const older = hostSettingsPart(DEFAULT_SETTINGS)
    delete older.general.archiveInactiveDays
    delete older.general.archiveInactiveConfirmedDays
    expect(withHostSettings(remote, older).general.archiveInactiveDays).toBeNull()

    // The choice syncs; that its user saw what goes does not.
    expect(PORTABLE_SETTINGS_KEYS).toContain('general.archiveInactiveDays')
    expect(PORTABLE_SETTINGS_KEYS).not.toContain('general.archiveInactiveConfirmedDays')
  })

  it('validates and forwards the optional search exclusion of archived Bot work', () => {
    const updated = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({ bots: { excludeArchivedWorkFromSearch: false } }),
    )
    expect(hostSettings(updated, 'en').bots?.excludeArchivedWorkFromSearch).toBe(false)
    expect(hostSettingsPart(updated).bots?.excludeArchivedWorkFromSearch).toBe(false)
    expect(() =>
      validateSettingsPatch({ bots: { excludeArchivedWorkFromSearch: 'yes' } }),
    ).toThrow()
  })

  it.each([3, 90, null])('passes on %s days of the removed Bot work cleanup unchanged', (days) => {
    const { settings, problems } = parseSettingsFile({
      ...DEFAULT_SETTINGS,
      bots: { ...DEFAULT_SETTINGS.bots, maxConcurrent: 4, archivedWorkRetentionDays: days },
    })
    expect(problems).toEqual([])
    const bots = { maxConcurrent: 4, archivedWorkRetentionDays: days }
    expect(settings.bots).toMatchObject(bots)
    expect(hostSettingsPart(settings).bots).toMatchObject(bots)
    expect(extractPortableSettings(settings).bots).toMatchObject(bots)

    const patch = validateSettingsPatch({ bots: { archivedWorkRetentionDays: days } })
    expect(mergeSettings(DEFAULT_SETTINGS, patch).bots).toMatchObject(patch.bots!)
    expect(DEFAULT_SETTINGS.bots).not.toHaveProperty('archivedWorkRetentionDays')
  })
})

describe('mergeSettings structural sharing and changedSections detection', () => {
  it('shares references for untouched sections while cloning modified sections', () => {
    const base = mergeSettings(DEFAULT_SETTINGS, {
      appearance: { theme: 'dark' },
      notifications: { turnEnded: false },
    })
    const patched = mergeSettings(base, {
      notifications: { botWork: true },
    })

    // Modified section gets a new reference without mutating base.
    expect(patched.notifications).not.toBe(base.notifications)
    expect(patched.notifications.botWork).toBe(true)
    expect(base.notifications.botWork).toBe(false)

    // Untouched sections keep exact structural reference equality.
    expect(patched.general).toBe(base.general)
    expect(patched.appearance).toBe(base.appearance)
    expect(patched.proxy).toBe(base.proxy)
    expect(patched.remote).toBe(base.remote)
    expect(patched.cloud).toBe(base.cloud)
    expect(patched.mcp).toBe(base.mcp)
    expect(patched.agents).toBe(base.agents)
    expect(patched.shortcuts).toBe(base.shortcuts)
    expect(patched.terminal).toBe(base.terminal)

    expect(changedSections(base, patched)).toEqual(new Set(['notifications']))
  })

  it('detects no changes on identical references or value-identical patches', () => {
    expect(changedSections(DEFAULT_SETTINGS, DEFAULT_SETTINGS)).toEqual(new Set())

    const noOp = mergeSettings(DEFAULT_SETTINGS, {
      notifications: { turnEnded: DEFAULT_SETTINGS.notifications.turnEnded },
    })
    expect(changedSections(DEFAULT_SETTINGS, noOp)).toEqual(new Set())

    const multi = mergeSettings(DEFAULT_SETTINGS, {
      notifications: { botWork: !DEFAULT_SETTINGS.notifications.botWork },
      terminal: { fontSize: DEFAULT_SETTINGS.terminal.fontSize === 14 ? 12 : 14 },
    })
    expect(changedSections(DEFAULT_SETTINGS, multi)).toEqual(new Set(['notifications', 'terminal']))
    expect(multi.appearance).toBe(DEFAULT_SETTINGS.appearance)
    expect(multi.general).toBe(DEFAULT_SETTINGS.general)
  })
})

describe('updates.channel setting', () => {
  it('defaults to stable, validates patches, and loads legacy settings without channel cleanly', async () => {
    expect(DEFAULT_SETTINGS.updates.channel).toBe('stable')

    const toBeta = mergeSettings(
      DEFAULT_SETTINGS,
      validateSettingsPatch({ updates: { channel: 'beta' } }),
    )
    expect(toBeta.updates.channel).toBe('beta')
    expect(changedSections(DEFAULT_SETTINGS, toBeta)).toEqual(new Set(['updates']))

    for (const bad of ['canary', 'nightly', '', null, 123]) {
      expect(() => validateSettingsPatch({ updates: { channel: bad as never } })).toThrow(
        /"updates\.channel"/,
      )
    }

    const tempDir = await mkdtemp(join(tmpdir(), 'kettu-settings-channel-'))
    try {
      await writeFile(
        join(tempDir, 'settings.json'),
        JSON.stringify({
          version: 1,
          updates: { automatic: 'notify', source: 'auto' },
        }),
        'utf8',
      )
      const store = await SettingsStore.load(tempDir)
      expect(store.get().updates.channel).toBe('stable')

      store.update({ updates: { channel: 'beta' } })
      await store.flush()

      const reloaded = await SettingsStore.load(tempDir)
      expect(reloaded.get().updates.channel).toBe('beta')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})

describe('withAgentBinary restoring uninstalled harnesses (#6538)', () => {
  it('clears uninstalled and restores enabled when picking a custom binary after uninstall', async () => {
    const store = await SettingsStore.load(dir)
    store.update({
      agents: {
        cline: { enabled: false, uninstalled: true, autoUpdate: false },
      },
    })

    const restored = store.setAgentBinary('cline', '/usr/local/bin/cline')
    expect(restored.agents.cline).toEqual({
      binaryPath: '/usr/local/bin/cline',
      enabled: true,
      autoUpdate: false,
    })
    expect(restored.agents.cline?.uninstalled).toBeUndefined()
    await store.flush()

    const reloaded = await SettingsStore.load(dir)
    expect(reloaded.get().agents.cline).toEqual({
      binaryPath: '/usr/local/bin/cline',
      enabled: true,
      autoUpdate: false,
    })
  })

  it('does not force-enable a harness that was explicitly disabled without being uninstalled', () => {
    const disabled = mergeSettings(DEFAULT_SETTINGS, {
      agents: { cline: { enabled: false } },
    })

    const next = withAgentBinary(disabled, 'cline', '/usr/local/bin/cline')
    expect(next.agents.cline).toEqual({
      enabled: false,
      binaryPath: '/usr/local/bin/cline',
    })

    // Fresh harness entry without uninstalled flag also preserves undefined enabled.
    const fresh = withAgentBinary(DEFAULT_SETTINGS, 'cline', '/usr/local/bin/cline')
    expect(fresh.agents.cline).toEqual({
      binaryPath: '/usr/local/bin/cline',
    })
  })
})

describe('SettingsStore.flush() persistence error reporting (#7525)', () => {
  it('rejects flush() when writing settings.json fails and persists once storage recovers', async () => {
    const store = await SettingsStore.load(dir)
    store.update({ appearance: { theme: 'light' } })
    await store.flush()
    expect(store.hasPendingWrite).toBe(false)

    // A folder that takes no new files makes every write fail.
    await chmod(dir, 0o555)

    store.update({ appearance: { theme: 'dark' } })
    expect(store.hasPendingWrite).toBe(true)
    await expect(store.flush()).rejects.toThrow()
    expect(store.hasPendingWrite).toBe(true)

    // Reloading from disk still sees the previous persisted theme because the write did not land.
    const onDisk = await SettingsStore.load(dir)
    expect(onDisk.get().appearance.theme).toBe('light')

    await chmod(dir, 0o755)
    await store.flush()
    expect(store.hasPendingWrite).toBe(false)

    const reloaded = await SettingsStore.load(dir)
    expect(reloaded.get().appearance.theme).toBe('dark')
  })

  it('does not abort SettingsStore.load() if the one-time registration migration flush fails', async () => {
    await save({ version: 1, general: { language: 'en' } })
    await chmod(dir, 0o555)

    const store = await SettingsStore.load(dir)
    expect(store.get().agentRegistrationVersion).toBe(1)
    expect(store.hasPendingWrite).toBe(true)

    await chmod(dir, 0o755)
    await store.flush()
    expect(store.hasPendingWrite).toBe(false)
  })
})

describe('general.language system vs explicit preference persistence (#7357)', () => {
  for (const systemLocale of ['zh-CN', 'en'] as const satisfies readonly Locale[]) {
    it(`treats system and explicit ${systemLocale} as distinct preferences when OS locale is ${systemLocale}`, async () => {
      const store = await SettingsStore.load(dir)
      expect(store.get().general.language).toBe('system')
      expect(resolveLocale(store.get().general.language, systemLocale)).toBe(systemLocale)
      expect(hostSettings(store.get(), systemLocale).locale).toBe(systemLocale)

      const changes: { language: string; sections: string[] }[] = []
      store.onChange((next, changed) => {
        changes.push({ language: next.general.language, sections: [...changed] })
      })

      // Direct switch from 'system' to explicit locale matching OS locale must persist and notify.
      const toExplicit = store.update({ general: { language: systemLocale } })
      expect(toExplicit.general.language).toBe(systemLocale)
      expect(resolveLocale(toExplicit.general.language, systemLocale)).toBe(systemLocale)
      expect(hostSettings(toExplicit, systemLocale).locale).toBe(systemLocale)
      expect(changedSections(DEFAULT_SETTINGS, toExplicit).has('general')).toBe(true)
      expect(changes).toHaveLength(1)
      expect(changes[0]?.language).toBe(systemLocale)
      expect(changes[0]?.sections).toContain('general')

      await store.flush()
      const reloadedExplicit = await SettingsStore.load(dir)
      expect(reloadedExplicit.get().general.language).toBe(systemLocale)

      // Direct switch back from explicit locale to 'system' must also persist and notify.
      const toSystem = store.update({ general: { language: 'system' } })
      expect(toSystem.general.language).toBe('system')
      expect(resolveLocale(toSystem.general.language, systemLocale)).toBe(systemLocale)
      expect(hostSettings(toSystem, systemLocale).locale).toBe(systemLocale)
      expect(changedSections(toExplicit, toSystem).has('general')).toBe(true)
      expect(changes).toHaveLength(2)
      expect(changes[1]).toEqual({ language: 'system', sections: ['general'] })

      await store.flush()
      const reloadedSystem = await SettingsStore.load(dir)
      expect(reloadedSystem.get().general.language).toBe('system')
    })
  }
})

describe('appearance.sidebarStyle default, validation, persistence, and portability (#8173)', () => {
  it('defaults to classic, persists activity style, rejects invalid patches, and falls back on disk', async () => {
    const fresh = await SettingsStore.load(dir)
    expect(fresh.get().appearance.sidebarStyle).toBe('classic')
    expect(CATALOG['appearance.sidebar-style']).toBeDefined()

    const updated = fresh.update({ appearance: { sidebarStyle: 'activity' } })
    expect(updated.appearance.sidebarStyle).toBe('activity')
    expect(changedSections(DEFAULT_SETTINGS, updated).has('appearance')).toBe(true)
    await fresh.flush()

    const reloaded = await SettingsStore.load(dir)
    expect(reloaded.get().appearance.sidebarStyle).toBe('activity')

    const portable = extractPortableSettings(reloaded.get() as unknown as Record<string, unknown>)
    expect(portable['appearance.sidebarStyle']).toBe('activity')

    expect(() => validateSettingsPatch({ appearance: { sidebarStyle: 'rail' } })).toThrow()

    await save({ version: 1, appearance: { sidebarStyle: 'bogus' } })
    const fallback = await SettingsStore.load(dir)
    expect(fallback.get().appearance.sidebarStyle).toBe('classic')
  })
})

describe('user-defined agentOrder persistence, validation, remote host isolation, and catalog (#6455)', () => {
  it('defaults to empty, persists custom per-host order including antigravity~ profiles, and prunes removed agents', async () => {
    const fresh = await SettingsStore.load(dir)
    expect(fresh.get().agentOrder).toEqual([])

    const order = [
      'antigravity~work',
      'codex',
      'antigravity',
      'antigravity~personal',
      'claude-code',
    ] as const
    const updated = fresh.update({ agentOrder: [...order] })
    expect(updated.agentOrder).toEqual(order)
    expect(changedSections(DEFAULT_SETTINGS, updated).has('agentOrder')).toBe(true)
    expect(reachesHost(changedSections(DEFAULT_SETTINGS, updated))).toBe(true)
    expect(hostSettings(updated, 'en').agentOrder).toEqual(order)
    await fresh.flush()

    const reloaded = await SettingsStore.load(dir)
    expect(reloaded.get().agentOrder).toEqual(order)

    // Removing an added profile strips it from agentOrder while preserving the rest.
    const withAdded = withAddedAgent(reloaded.get(), {
      id: 'antigravity~work',
      name: 'Work',
      configDir: join(dir, 'agy-work'),
      created: true,
    })
    const afterRemove = withoutAgent(withAdded, 'antigravity~work')
    expect(afterRemove.agentOrder).toEqual([
      'codex',
      'antigravity',
      'antigravity~personal',
      'claude-code',
    ])

    // agentOrder stays per-host and is not exported into cross-device portable sync settings.
    const portable = extractPortableSettings(reloaded.get() as unknown as Record<string, unknown>)
    expect('agentOrder' in portable).toBe(false)
  })

  it('validates agentOrder patches strictly and loads disk values leniently', async () => {
    expect(
      validateSettingsPatch({ agentOrder: ['antigravity~work', 'codex', 'claude-code'] }),
    ).toEqual({ agentOrder: ['antigravity~work', 'codex', 'claude-code'] })
    expect(validateSettingsPatch({ agentOrder: [] })).toEqual({ agentOrder: [] })

    for (const bad of [['codex', 'codex'], ['unknown-harness'], ['pi~extra'], 'codex', null, 42]) {
      expect(() => validateSettingsPatch({ agentOrder: bad })).toThrow()
    }

    await save({
      version: 1,
      agentOrder: ['antigravity~work', 'not-real', 'codex', 'codex', 123, 'claude-code'],
    })
    const lenient = await SettingsStore.load(dir)
    expect(lenient.get().agentOrder).toEqual(['antigravity~work', 'codex', 'claude-code'])

    await save({ version: 1, agentOrder: 'invalid' })
    const fallback = await SettingsStore.load(dir)
    expect(fallback.get().agentOrder).toEqual([])
  })

  it('routes agentOrder through hostSettingsPart, withHostSettings, and splitSettingsPatch per host', () => {
    const localSettings = mergeSettings(DEFAULT_SETTINGS, {
      agentOrder: ['claude-code', 'codex'],
    })
    const remoteSettings = mergeSettings(DEFAULT_SETTINGS, {
      agentOrder: ['antigravity~remote', 'pi', 'codex'],
    })
    const remotePart = hostSettingsPart(remoteSettings)
    expect(remotePart.agentOrder).toEqual(['antigravity~remote', 'pi', 'codex'])

    const mergedRemote = withHostSettings(localSettings, remotePart)
    expect(mergedRemote.agentOrder).toEqual(['antigravity~remote', 'pi', 'codex'])
    expect(localSettings.agentOrder).toEqual(['claude-code', 'codex'])

    // Older hosts omitting agentOrder fall back to empty default without leaking local order.
    const legacyPart = { ...remotePart }
    delete legacyPart.agentOrder
    expect(withHostSettings(localSettings, legacyPart).agentOrder).toEqual([])

    // Patching agentOrder targets the host, never client-only storage, and is writable remotely.
    expect(readOnlyHostKeys({ agentOrder: ['pi', 'codex'] })).toEqual([])
    expect(splitSettingsPatch({ agentOrder: ['pi', 'codex'] })).toEqual({
      host: { agentOrder: ['pi', 'codex'] },
      client: null,
    })
  })

  it('registers agents.order in settings-catalog with matching en and zh-CN copy', () => {
    const entry = CATALOG['agents.order']
    expect(entry).toBeDefined()
    expect(entry.section).toBe('agents')
    expect(entry.part).toBe('host')
    expect(entry.kind).toBe('list')
    expect(entry.get?.(DEFAULT_SETTINGS, null)).toBe(0)
    expect(
      entry.get?.(mergeSettings(DEFAULT_SETTINGS, { agentOrder: ['codex', 'claude-code'] }), null),
    ).toBe(2)

    expect(zhSettingsLocale.agents.order.caption).toBe('拖动调整顺序，菜单中按此顺序显示')
    expect(enSettingsLocale.agents.order.caption.length).toBeGreaterThan(0)
    expect(enSettingsLocale.agents.order.name.length).toBeGreaterThan(0)
    expect(zhSettingsLocale.agents.order.name.length).toBeGreaterThan(0)
    expect(enSettingsLocale.agents.order.move).toContain('{{name}}')
    expect(zhSettingsLocale.agents.order.move).toContain('{{name}}')
  })
})

describe('saved multi-host workspaces (#5003)', () => {
  it('persists hostWorkspaces in settings.json locally without reaching host or portable sync', async () => {
    const fresh = await SettingsStore.load(dir)
    expect(fresh.get().hostWorkspaces).toEqual([])

    const workspaces = [
      { id: 'company', name: 'Company', hostIds: ['this-computer', 'corp-srv'] },
      { id: 'home', name: 'Home', hostIds: ['this-computer', 'home-nas'] },
    ]
    const merged = mergeSettings(DEFAULT_SETTINGS, { hostWorkspaces: workspaces })
    expect(changedSections(DEFAULT_SETTINGS, merged)).toEqual(new Set(['hostWorkspaces']))
    expect(reachesHost(changedSections(DEFAULT_SETTINGS, merged))).toBe(false)

    const updated = fresh.update({ hostWorkspaces: workspaces })
    expect(updated.hostWorkspaces).toEqual(workspaces)
    await fresh.flush()

    const reloaded = await SettingsStore.load(dir)
    expect(reloaded.get().hostWorkspaces).toEqual(workspaces)

    // Saved workspaces stay local to this client and are not exported for cross-device sync yet.
    const portable = extractPortableSettings(reloaded.get() as unknown as Record<string, unknown>)
    expect('hostWorkspaces' in portable).toBe(false)
  })

  it('validates hostWorkspaces patches strictly and loads disk values leniently', async () => {
    expect(
      validateSettingsPatch({
        hostWorkspaces: [{ id: 'company', name: 'Company', hostIds: ['this-computer', 'corp-1'] }],
      }),
    ).toEqual({
      hostWorkspaces: [{ id: 'company', name: 'Company', hostIds: ['this-computer', 'corp-1'] }],
    })
    expect(validateSettingsPatch({ hostWorkspaces: [] })).toEqual({ hostWorkspaces: [] })

    for (const bad of [
      'invalid',
      [{ id: 'bad id!', name: 'Company', hostIds: [] }],
      [
        { id: 'dup', name: 'A', hostIds: [] },
        { id: 'dup', name: 'B', hostIds: [] },
      ],
      [{ id: 'ok', name: '   ', hostIds: [] }],
      [{ id: 'ok', name: 'Ok', hostIds: ['h1', 'h1'] }],
      [{ id: 'ok', name: 'Ok', hostIds: [], extra: true }],
    ]) {
      expect(() => validateSettingsPatch({ hostWorkspaces: bad })).toThrow()
    }

    await save({
      version: 1,
      hostWorkspaces: [
        { id: 'company', name: '  Company  ', hostIds: ['this-computer', 'corp-1', 'corp-1'] },
        { id: 'company', name: 'Duplicate', hostIds: ['other'] },
        { id: 'bad id!', name: 'Bad', hostIds: ['x'] },
        { id: 'home', name: 'Home', hostIds: ['home-1'] },
      ],
    })
    const lenient = await SettingsStore.load(dir)
    expect(lenient.get().hostWorkspaces).toEqual([
      { id: 'company', name: 'Company', hostIds: ['this-computer', 'corp-1'] },
      { id: 'home', name: 'Home', hostIds: ['home-1'] },
    ])

    await save({ version: 1, hostWorkspaces: 'invalid' })
    const fallback = await SettingsStore.load(dir)
    expect(fallback.get().hostWorkspaces).toEqual([])
  })

  it('keeps hostWorkspaces strictly on the client across hostSettingsPart, withHostSettings, and splitSettingsPatch', () => {
    const localWorkspaces = [
      { id: 'company', name: 'Company', hostIds: ['this-computer', 'corp-1'] },
    ]
    const localSettings = mergeSettings(DEFAULT_SETTINGS, { hostWorkspaces: localWorkspaces })
    const remoteSettings = mergeSettings(DEFAULT_SETTINGS, {
      hostWorkspaces: [{ id: 'remote-ws', name: 'Remote', hostIds: ['r1'] }],
    })
    const remotePart = hostSettingsPart(remoteSettings)
    expect('hostWorkspaces' in (remotePart as unknown as Record<string, unknown>)).toBe(false)

    // Receiving a remote host's settings never overwrites this client's saved workspaces.
    expect(withHostSettings(localSettings, remotePart).hostWorkspaces).toEqual(localWorkspaces)

    expect(readOnlyHostKeys({ hostWorkspaces: localWorkspaces })).toEqual([])
    expect(splitSettingsPatch({ hostWorkspaces: localWorkspaces })).toEqual({
      host: null,
      client: { hostWorkspaces: localWorkspaces },
    })
  })

  it('registers hosts.workspaces in settings-catalog with matching en and zh-CN copy', () => {
    const entry = CATALOG['hosts.workspaces']
    expect(entry).toBeDefined()
    expect(entry.section).toBe('hosts')
    expect(entry.row).toBe('workspaces')
    expect(entry.part).toBe('desktop')
    expect(entry.kind).toBe('list')

    expect(enSettingsLocale.hosts.workspaces.group).toBe('Workspaces')
    expect(zhSettingsLocale.hosts.workspaces.group).toBe('工作区')
  })
})

describe('where direct connections listen, on load', () => {
  const picked = [{ interface: 'tailscale0' }]
  const listenOf = async (): Promise<unknown> =>
    (await SettingsStore.load(dir)).get().remote.direct.listen

  /** Picks where to listen and saves it, as the owner does. */
  const pick = async (): Promise<void> => {
    await save({ version: 1, remote: { direct: { enabled: true, port: 4567 } } })
    const store = await SettingsStore.load(dir)
    store.update({ remote: { direct: { listen: picked } } })
    await store.flush()
  }

  it('listens on every address for a file from before the pick', async () => {
    await save({ version: 1, remote: { direct: { enabled: true, port: 4567 } } })
    expect(await listenOf()).toBeNull()
  })

  it('keeps the pick when settings.json is damaged or gone', async () => {
    await pick()
    expect(await listenOf()).toEqual(picked)
    for (const damaged of ['{ not json', '[]', { version: 1, remote: 'x' }]) {
      await save(damaged)
      const store = await SettingsStore.load(dir)
      expect(store.get().remote.direct.listen).toEqual(picked)
      await store.flush()
    }
    await rm(join(dir, 'settings.json'))
    expect(await listenOf()).toEqual(picked)
  })

  it('listens nowhere when the pick or its copy is damaged too', async () => {
    await pick()
    await save({ version: 1, remote: { direct: { listen: 'all' } } })
    await writeFile(join(dir, 'direct-listen.json'), '{ not json')
    expect(await listenOf()).toEqual([])
  })

  it('goes back to every address once the owner says so, for the copy too', async () => {
    await pick()
    const store = await SettingsStore.load(dir)
    store.update({ remote: { direct: { listen: null } } })
    await store.flush()
    await save('{ not json')
    expect(await listenOf()).toBeNull()
  })

  it('takes no wildcard from a patch', () => {
    const patch = (listen: unknown) => () =>
      validateSettingsPatch({ remote: { direct: { listen } } })
    expect(patch(picked)).not.toThrow()
    expect(patch(null)).not.toThrow()
    expect(patch([{ address: '0.0.0.0' }])).toThrow()
    expect(patch('all')).toThrow()
  })
})

describe('SettingsStore external edit detection and field-level merge (#12310)', () => {
  it('merges only modified fields onto externally edited settings.json and refreshes in-memory state', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-ext-merge-'))
    const filePath = join(dir, 'settings.json')
    try {
      const store = await SettingsStore.load(dir)
      store.update({
        appearance: { textSize: 13 },
        remote: { webRemoteAdmin: false, direct: { web: false } },
      })
      await store.flush()

      const observed: Array<{ textSize: number; webRemoteAdmin: boolean; sections: string[] }> = []
      store.onChange((next, changed) => {
        observed.push({
          textSize: next.appearance.textSize,
          webRemoteAdmin: next.remote.webRemoteAdmin,
          sections: [...changed].sort(),
        })
      })

      // External edit modifies appearance.textSize (same byte length: 13 -> 16) and remote.webRemoteAdmin.
      const onDisk = JSON.parse(await readFile(filePath, 'utf8'))
      onDisk.appearance.textSize = 16
      onDisk.remote.webRemoteAdmin = true
      await writeFile(filePath, `${JSON.stringify(onDisk, null, 2)}\n`, 'utf8')

      // Unrelated local write only touches diagnostics.verboseUntil.
      const until = Date.now() + 60_000
      store.update({ diagnostics: { verboseUntil: until } })
      await store.flush()

      const saved = JSON.parse(await readFile(filePath, 'utf8'))
      expect(saved.appearance.textSize).toBe(16)
      expect(saved.remote.webRemoteAdmin).toBe(true)
      expect(saved.diagnostics.verboseUntil).toBe(until)

      // In-memory state and listeners refreshed with the external edits.
      expect(store.get().appearance.textSize).toBe(16)
      expect(store.get().remote.webRemoteAdmin).toBe(true)
      expect(store.get().diagnostics.verboseUntil).toBe(until)
      expect(observed.some((entry) => entry.sections.includes('appearance'))).toBe(true)
      expect(observed.some((entry) => entry.sections.includes('remote'))).toBe(true)

      // Sibling keys within the same section (`remote`) also merge cleanly.
      const onDisk2 = JSON.parse(await readFile(filePath, 'utf8'))
      onDisk2.remote.webRemoteAdmin = false
      await writeFile(filePath, `${JSON.stringify(onDisk2, null, 2)}\n`, 'utf8')

      store.update({ remote: { direct: { web: true } } })
      await store.flush()

      const saved2 = JSON.parse(await readFile(filePath, 'utf8'))
      expect(saved2.remote.webRemoteAdmin).toBe(false)
      expect(saved2.remote.direct.web).toBe(true)
      expect(store.get().remote.webRemoteAdmin).toBe(false)
      expect(store.get().remote.direct.web).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses to overwrite settings.json when externally replaced by a newer version, corrupt JSON, or invalid schema (#12310)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-ext-guard-'))
    const filePath = join(dir, 'settings.json')
    try {
      const store = await SettingsStore.load(dir)
      store.update({ appearance: { textSize: 15 } })
      await store.flush()

      // 1. External edit upgrades file to a newer schema version.
      const newerRaw = `${JSON.stringify({ version: 99999, appearance: { textSize: 20 } }, null, 2)}\n`
      await writeFile(filePath, newerRaw, 'utf8')
      store.update({ diagnostics: { verboseUntil: Date.now() + 60_000 } })
      await expect(store.flush()).rejects.toThrow(/newer version/i)
      expect(await readFile(filePath, 'utf8')).toBe(newerRaw)
      expect(store.hasPendingWrite).toBe(false)

      // 2. External edit leaves corrupt JSON.
      await writeFile(filePath, '{ not valid json', 'utf8')
      store.update({ diagnostics: { verboseUntil: null } })
      await expect(store.flush()).rejects.toThrow(/corrupt/i)
      expect(await readFile(filePath, 'utf8')).toBe('{ not valid json')
      expect(store.hasPendingWrite).toBe(false)

      // 3. External edit writes invalid field value.
      const invalidRaw = `${JSON.stringify({ version: 1, proxy: { mode: 'bogus' } })}\n`
      await writeFile(filePath, invalidRaw, 'utf8')
      store.update({ appearance: { textSize: 16 } })
      await expect(store.flush()).rejects.toThrow(/invalid/i)
      expect(await readFile(filePath, 'utf8')).toBe(invalidRaw)
      expect(store.hasPendingWrite).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('applies only current changes onto defaults when settings.json was externally deleted (#12310)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-settings-ext-del-'))
    const filePath = join(dir, 'settings.json')
    try {
      const store = await SettingsStore.load(dir)
      store.update({ appearance: { textSize: 19 }, remote: { webRemoteAdmin: true } })
      await store.flush()

      await rm(filePath)
      const until = Date.now() + 60_000
      store.update({ diagnostics: { verboseUntil: until } })
      await store.flush()

      const saved = JSON.parse(await readFile(filePath, 'utf8'))
      expect(saved.diagnostics.verboseUntil).toBe(until)
      // Previously modified fields are not resurrected after external deletion.
      expect(saved.appearance.textSize).toBe(DEFAULT_SETTINGS.appearance.textSize)
      expect(saved.remote.webRemoteAdmin).toBe(DEFAULT_SETTINGS.remote.webRemoteAdmin)
      expect(store.get().appearance.textSize).toBe(DEFAULT_SETTINGS.appearance.textSize)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

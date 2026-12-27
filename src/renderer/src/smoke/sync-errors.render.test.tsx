import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  OFFICIAL_SYNC_BACKEND_ID,
  OWN_RELAY_SYNC_BACKEND_ID,
  type ConfigSyncBackendOption,
  type ConfigSyncState,
} from '@shared/config-sync'
import { SectionBody } from '@renderer/features/settings/rows'
import { useSyncSection } from '@renderer/features/settings/sync-section-def'
import { applyLanguage } from '@renderer/lib/i18n'
import { useConfigSyncStore, useSyncDialogStore } from '@renderer/stores/config-sync'
import { mountGuard, seedStores, settle } from './fixtures'

const OFFICIAL_BACKEND: ConfigSyncBackendOption = {
  id: OFFICIAL_SYNC_BACKEND_ID,
  name: 'Kettu Cloud',
  kind: 'official',
  requiresPro: false,
}

const OWN_RELAY_BACKEND: ConfigSyncBackendOption = {
  id: OWN_RELAY_SYNC_BACKEND_ID,
  name: 'Self-hosted Relay',
  kind: 'own-relay',
  description: 'https://relay.example.com',
  requiresPro: false,
}

const FAKE_PLUGIN_BACKEND: ConfigSyncBackendOption = {
  id: 'fake-plugin-backend',
  name: 'Fake Sync Backend',
  kind: 'plugin',
  pluginId: 'sh.kettu.fake-sync',
  description: 'Local fake backend for tests',
  requiresPro: false,
}

function makeSyncState(overrides: Partial<ConfigSyncState> = {}): ConfigSyncState {
  return {
    enabled: true,
    status: 'idle',
    plan: 'pro',
    cloudOff: false,
    keyInitialized: true,
    keyFingerprint: 'aa11bb22cc33dd44',
    lastKeyVerifiedAt: 1_700_000_000_000,
    lastSyncAt: 1_700_000_000_000,
    vaultGeneration: 1,
    objectCount: 12,
    syncedDomainCount: 12,
    usedBytes: 2048,
    quotaBytes: 1024 * 1024 * 1024,
    coreDomains: {
      settings: true,
      themes: true,
      skills: true,
      mcp: true,
      workflows: true,
      'commands-roles': true,
      plugins: true,
      memory: true,
      secrets: true,
      'hosts-network': true,
      'tasks-board': true,
      'client-prefs': true,
    },
    optionalDomains: {
      botPersonas: true,
      routines: false,
      sshBookmarks: false,
      modelProviders: false,
    },
    botPersonasBackupOnly: false,
    remoteBotBackups: [
      {
        id: 'bot-remote-1',
        name: 'Remote Helper',
        handle: 'remote-helper',
        description: 'Remote helper bot',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        syncMode: 'single_host',
        homeHostId: 'host-2',
        homeHostName: 'Other Computer',
        homeDeviceId: 'dev-2',
        updatedAt: 1_700_000_000_000,
      },
    ],
    backendId: FAKE_PLUGIN_BACKEND.id,
    availableBackends: [OFFICIAL_BACKEND, OWN_RELAY_BACKEND, FAKE_PLUGIN_BACKEND],
    relayPushEnabled: true,
    autoTrustPairedKeyHandoff: true,
    requireExecutableGate: false,
    pendingApprovals: [
      {
        id: 'gate-1',
        kind: 'workflow',
        domain: 'workflows',
        itemId: 'wf-1',
        sourceDevice: 'Other Computer',
        summary: 'Workflow wf-1',
        checksum: 'abc123',
        status: 'pending',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ],
    conflicts: [
      {
        id: 'conflict-1',
        domain: 'settings',
        itemId: 'settings',
        title: 'Settings',
        localDeviceName: 'This Computer',
        remoteDeviceName: 'Other Computer',
        localUpdatedAt: 1_700_000_000_000,
        remoteUpdatedAt: 1_700_000_001_000,
        detectedAt: 1_700_000_002_000,
        localPreview: 'a',
        remotePreview: 'b',
        canKeepBoth: false,
      },
    ],
    snapshots: [
      {
        id: 'snap-1',
        createdAt: 1_700_000_000_000,
        reason: 'manual',
        domains: ['settings'],
        itemCount: 1,
        sizeBytes: 512,
      },
    ],
    maxSnapshots: 10,
    handoff: null,
    onlinePeers: [],
    managePlanUrl: 'https://www.kettu.sh/pricing',
    error: null,
    ...overrides,
  }
}

function SyncPage() {
  const section = useSyncSection()
  return <SectionBody section={section} />
}

/** Returns a map of `data-setting-row` id -> rendered alert text for every alert inside the page. */
function alertsByRow(root: ParentNode): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const alert of root.querySelectorAll('[role="alert"]')) {
    const row = alert.closest('[data-setting-row]')
    const key = row?.getAttribute('data-setting-row') ?? '__unscoped__'
    out[key] = [...(out[key] ?? []), alert.textContent ?? '']
  }
  return out
}

const originalKettuDescriptor = Object.getOwnPropertyDescriptor(window, 'kettu')
let guard: ReturnType<typeof mountGuard>

function installFakeConfigSync(
  state: ConfigSyncState,
  rejectMessage = 'saveConfig failed: disk full',
) {
  const fail = () => Promise.reject(new Error(rejectMessage))
  const base = (originalKettuDescriptor?.value ?? {}) as Record<string, unknown>
  const fakeConfigSync = {
    getState: vi.fn(async () => state),
    onChange: vi.fn(() => () => {}),
    setEnabled: vi.fn(fail),
    syncNow: vi.fn(fail),
    setDomainEnabled: vi.fn(fail),
    setBotPersonasBackupOnly: vi.fn(fail),
    takeoverBot: vi.fn(fail),
    setRelayPushEnabled: vi.fn(fail),
    setAutoTrustKeyHandoff: vi.fn(fail),
    setRequireExecutableGate: vi.fn(fail),
    setBackend: vi.fn(fail),
    resetCloudVault: vi.fn(fail),
    enableFresh: vi.fn(fail),
    resolveGateItems: vi.fn(fail),
    restoreWithRecoveryCode: vi.fn(fail),
    requestKeyHandoff: vi.fn(fail),
    approveKeyHandoff: vi.fn(fail),
    rejectKeyHandoff: vi.fn(fail),
    getRecoveryCode: vi.fn(fail),
    resolveConflict: vi.fn(fail),
    restoreSnapshot: vi.fn(fail),
  }
  const wrapped = new Proxy(base, {
    get(target, key, receiver) {
      if (key === 'configSync') return fakeConfigSync
      return Reflect.get(target, key, receiver)
    },
  })
  Object.defineProperty(window, 'kettu', { value: wrapped, configurable: true })
  return fakeConfigSync
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  useSyncDialogStore.setState({ dialog: null })
  useConfigSyncStore.setState({
    state: null,
    loaded: false,
    busy: null,
    actionError: null,
    actionErrorFor: null,
    latestRecovery: null,
  })
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  useSyncDialogStore.setState({ dialog: null })
  if (originalKettuDescriptor) {
    Object.defineProperty(window, 'kettu', originalKettuDescriptor)
  }
  guard.restore()
})

describe('Settings › Sync action error placement', () => {
  it('shows each failed toggle, backend, and vault error only in its own row in active layout', async () => {
    const state = makeSyncState()
    installFakeConfigSync(state)
    useConfigSyncStore.setState({ state, loaded: true })

    const view = render(<SyncPage />, guard.rootOptions)
    await settle()

    const switchRows: ReadonlyArray<readonly [string, string]> = [
      ['domain-settings', 'domain:settings'],
      ['domain-themes', 'domain:themes'],
      ['domain-skills', 'domain:skills'],
      ['domain-mcp', 'domain:mcp'],
      ['domain-workflows', 'domain:workflows'],
      ['domain-commands-roles', 'domain:commands-roles'],
      ['domain-plugins', 'domain:plugins'],
      ['domain-memory', 'domain:memory'],
      ['domain-secrets', 'domain:secrets'],
      ['domain-hosts-network', 'domain:hosts-network'],
      ['domain-tasks-board', 'domain:tasks-board'],
      ['domain-client-prefs', 'domain:client-prefs'],
      ['opt-bot-personas', 'domain:botPersonas'],
      ['opt-routines', 'domain:routines'],
      ['opt-ssh-bookmarks', 'domain:sshBookmarks'],
      ['opt-model-providers', 'domain:modelProviders'],
      ['bot-personas-backup-only', 'bot-personas-backup-only'],
      ['auto-trust-handoff', 'auto-trust-handoff'],
      ['require-executable-gate', 'require-executable-gate'],
      ['relay-push', 'relay-push'],
    ]

    for (const [rowId, expectedAction] of switchRows) {
      const row = view.container.querySelector(`[data-setting-row="${rowId}"]`)
      const sw = row?.querySelector<HTMLElement>('[role="switch"]')
      expect(sw, `switch in ${rowId}`).not.toBeNull()
      await act(async () => {
        fireEvent.click(sw!)
        await Promise.resolve()
      })
      await settle()
      expect(useConfigSyncStore.getState().actionErrorFor).toBe(expectedAction)
      expect(useConfigSyncStore.getState().state?.status).toBe('idle')
      expect(alertsByRow(view.container)).toEqual({
        [rowId]: ['saveConfig failed: disk full'],
      })
    }

    // Master row shows only set-enabled and sync-now errors.
    const masterRow = view.container.querySelector('[data-setting-row="sync-master"]')
    const masterSwitch = masterRow?.querySelector<HTMLElement>('[role="switch"]')
    expect(masterSwitch).not.toBeNull()
    await act(async () => {
      fireEvent.click(masterSwitch!)
      await Promise.resolve()
    })
    await settle()
    expect(alertsByRow(view.container)).toEqual({
      'sync-master': ['saveConfig failed: disk full'],
    })

    await act(async () => {
      await useConfigSyncStore
        .getState()
        .syncNow()
        .catch(() => {})
    })
    await settle()
    expect(alertsByRow(view.container)).toEqual({
      'sync-master': ['saveConfig failed: disk full'],
    })

    // SyncBackendRow displays set-backend errors locally instead of leaking to sync-master.
    await act(async () => {
      await useConfigSyncStore
        .getState()
        .setBackend(OWN_RELAY_SYNC_BACKEND_ID)
        .catch(() => {})
    })
    await settle()
    expect(alertsByRow(view.container)).toEqual({
      backend: ['saveConfig failed: disk full'],
    })

    // SyncResetVaultRow displays reset-vault errors locally instead of disappearing or leaking.
    await act(async () => {
      await useConfigSyncStore
        .getState()
        .resetCloudVault()
        .catch(() => {})
    })
    await settle()
    expect(alertsByRow(view.container)).toEqual({
      'reset-vault': ['saveConfig failed: disk full'],
    })

    // SyncRemoteBotBackupsRow displays takeover errors locally instead of leaking to sync-master.
    await act(async () => {
      await useConfigSyncStore
        .getState()
        .takeoverBot('bot-remote-1')
        .catch(() => {})
    })
    await settle()
    expect(alertsByRow(view.container)).toEqual({
      'remote-bot-backups': ['saveConfig failed: disk full'],
    })
  })

  it('renders SyncRemoteBotBackupsRow with wrapping/stacking layout classes for multiple takeover buttons (#12898)', async () => {
    const baseBackup = makeSyncState().remoteBotBackups![0]!
    const state = makeSyncState({
      remoteBotBackups: [
        baseBackup,
        { ...baseBackup, id: 'bot-remote-2', name: 'Release Bot', homeHostName: 'Studio Mac' },
        {
          ...baseBackup,
          id: 'bot-remote-3',
          name: 'Issue Triage Bot',
          homeHostName: 'Workstation',
        },
      ],
    })
    installFakeConfigSync(state)
    useConfigSyncStore.setState({ state, loaded: true })

    const view = render(<SyncPage />, guard.rootOptions)
    await settle()

    const row = view.container.querySelector(
      '[data-setting-row="remote-bot-backups"] .ui-sg-row.ks-remote-bot-backups',
    )
    expect(row).not.toBeNull()
    const actions = row!.querySelector(
      '.ui-sg-control > .ks-inline-actions.ks-inline-actions--wrap',
    )
    expect(actions).not.toBeNull()
    expect(actions!.querySelectorAll('button')).toHaveLength(3)

    await act(async () => {
      await useConfigSyncStore
        .getState()
        .takeoverBot('bot-remote-2')
        .catch(() => {})
    })
    await settle()
    const alert = row!.querySelector('[role="alert"]')
    expect(alert?.textContent).toBe('saveConfig failed: disk full')
    expect(alert?.hasAttribute('data-wrap')).toBe(true)
  })

  it('keeps onboarding hero errors separate from SyncBackendRow errors', async () => {
    const state = makeSyncState({
      enabled: false,
      keyInitialized: false,
      backendId: FAKE_PLUGIN_BACKEND.id,
      availableBackends: [OFFICIAL_BACKEND, OWN_RELAY_BACKEND, FAKE_PLUGIN_BACKEND],
    })
    installFakeConfigSync(state)
    useConfigSyncStore.setState({ state, loaded: true })

    const view = render(<SyncPage />, guard.rootOptions)
    await settle()

    await act(async () => {
      await useConfigSyncStore
        .getState()
        .setBackend(OWN_RELAY_SYNC_BACKEND_ID)
        .catch(() => {})
    })
    await settle()
    expect(alertsByRow(view.container)).toEqual({
      backend: ['saveConfig failed: disk full'],
    })

    await act(async () => {
      await useConfigSyncStore
        .getState()
        .enableFresh()
        .catch(() => {})
    })
    await settle()
    const onboardingCardAlerts = Array.from(
      view.container.querySelectorAll('.ks-onboard [role="alert"]'),
    ).map((el) => el.textContent)
    expect(onboardingCardAlerts).toEqual(['saveConfig failed: disk full'])
    expect(view.container.querySelector('[data-setting-row="backend"] [role="alert"]')).toBeNull()
  })

  it('keeps free layout own-relay and plugin backend errors strictly on their own cards/rows', async () => {
    const state = makeSyncState({
      plan: 'signedOut',
      enabled: false,
      keyInitialized: false,
      backendId: OFFICIAL_SYNC_BACKEND_ID,
      availableBackends: [OFFICIAL_BACKEND, OWN_RELAY_BACKEND, FAKE_PLUGIN_BACKEND],
    })
    installFakeConfigSync(state)
    useConfigSyncStore.setState({ state, loaded: true })

    const view = render(<SyncPage />, guard.rootOptions)
    await settle()

    await act(async () => {
      await useConfigSyncStore
        .getState()
        .setBackend(OWN_RELAY_SYNC_BACKEND_ID, 'own-relay')
        .catch(() => {})
    })
    await settle()
    expect(view.container.querySelector('.ks-onboard [role="alert"]')?.textContent).toBe(
      'saveConfig failed: disk full',
    )
    expect(view.container.querySelector('[data-setting-row="backend"] [role="alert"]')).toBeNull()

    await act(async () => {
      await useConfigSyncStore
        .getState()
        .setBackend(FAKE_PLUGIN_BACKEND.id, 'plugin')
        .catch(() => {})
    })
    await settle()
    expect(view.container.querySelector('.ks-onboard [role="alert"]')).toBeNull()
    expect(
      view.container.querySelector('[data-setting-row="backend"] [role="alert"]')?.textContent,
    ).toBe('saveConfig failed: disk full')
  })

  it('never leaks a prior switch error into gate, key, or conflict/snapshot dialogs', async () => {
    const state = makeSyncState()
    installFakeConfigSync(state)
    useConfigSyncStore.setState({
      state,
      loaded: true,
      actionError: 'switch failed earlier',
      actionErrorFor: 'domain:settings',
    })

    const view = render(<SyncPage />, guard.rootOptions)
    await settle()

    // Gate dialog ignores prior switch error and shows only resolve-gate errors.
    act(() => useSyncDialogStore.getState().openGate())
    await settle()
    expect(document.querySelector('[role="dialog"] [role="alert"]')).toBeNull()
    await act(async () => {
      await useConfigSyncStore
        .getState()
        .resolveGateItems({ approveIds: ['gate-1'], rejectIds: [] })
        .catch(() => {})
    })
    await settle()
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe(
      'saveConfig failed: disk full',
    )
    expect(alertsByRow(view.container)).toEqual({})
    act(() => useSyncDialogStore.getState().close())
    await settle()

    // Conflict/snapshot dialog ignores prior switch error and shows conflict/snapshot errors only.
    act(() =>
      useConfigSyncStore.setState({
        actionError: 'switch failed earlier',
        actionErrorFor: 'domain:settings',
      }),
    )
    act(() => useSyncDialogStore.getState().openConflict())
    await settle()
    expect(document.querySelector('[role="dialog"] [role="alert"]')).toBeNull()
    await act(async () => {
      await useConfigSyncStore
        .getState()
        .resolveConflict('conflict-1', 'local')
        .catch(() => {})
    })
    await settle()
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe(
      'saveConfig failed: disk full',
    )
    expect(alertsByRow(view.container)).toEqual({})
    await act(async () => {
      await useConfigSyncStore
        .getState()
        .restoreSnapshot('snap-1')
        .catch(() => {})
    })
    await settle()
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe(
      'saveConfig failed: disk full',
    )
    expect(alertsByRow(view.container)).toEqual({})
    act(() => useSyncDialogStore.getState().close())
    await settle()

    // Key dialog ignores prior switch error and preserves it on the page row behind the dialog.
    act(() =>
      useConfigSyncStore.setState({
        actionError: 'switch failed earlier',
        actionErrorFor: 'domain:settings',
      }),
    )
    act(() => useSyncDialogStore.getState().openKey('restore'))
    await settle()
    expect(document.querySelector('[role="dialog"] [role="alert"]')).toBeNull()
    expect(alertsByRow(view.container)).toEqual({
      'domain-settings': ['switch failed earlier'],
    })
    await act(async () => {
      await useConfigSyncStore
        .getState()
        .restoreWithRecoveryCode('bad-code')
        .catch(() => {})
    })
    await settle()
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe(
      'saveConfig failed: disk full',
    )
    expect(alertsByRow(view.container)).toEqual({})
    act(() => useSyncDialogStore.getState().close())
    await settle()
    expect(useConfigSyncStore.getState().actionError).toBeNull()
  })
})

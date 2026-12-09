// 配置 E2EE 云同步页面状态机与多后端选择纯函数单元测试（覆盖 Free 全面解禁、自建 Relay 与第三方插件后端）。

import { describe, expect, it } from 'vitest'
import {
  buildSyncBackendOptions,
  isUsingOwnRelaySyncBackend,
  isUsingPluginSyncBackend,
  listInstalledPluginBackends,
  OFFICIAL_SYNC_BACKEND_ID,
  OWN_RELAY_SYNC_BACKEND_ID,
  resolveFreePluginBackendRowState,
  resolveSyncPageMode,
  shouldShowOnboardingBackendRow,
  type ConfigSyncBackendOption,
  type ConfigSyncState,
} from './config-sync'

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

const PLUGIN_S3: ConfigSyncBackendOption = {
  id: 'plugin-s3',
  name: 'S3 Sync',
  kind: 'plugin',
  pluginId: 'sh.kettu.sync-s3',
  description: 'Store encrypted blobs in your S3 bucket',
  requiresPro: false,
}

const PLUGIN_WEBDAV: ConfigSyncBackendOption = {
  id: 'plugin-webdav',
  name: 'WebDAV Sync',
  kind: 'plugin',
  pluginId: 'sh.kettu.sync-webdav',
  description: 'Store encrypted blobs via WebDAV',
  requiresPro: false,
}

function makeState(overrides: Partial<ConfigSyncState> = {}): ConfigSyncState {
  return {
    enabled: true,
    status: 'idle',
    plan: 'pro',
    cloudOff: false,
    keyInitialized: true,
    keyFingerprint: '8f2a1122334491c4',
    lastKeyVerifiedAt: 1_700_000_000_000,
    lastSyncAt: 1_700_000_000_000,
    vaultGeneration: 1,
    objectCount: 46,
    syncedDomainCount: 12,
    usedBytes: 1_500_000,
    quotaBytes: 20 * 1024 * 1024 * 1024,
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
      routines: true,
      sshBookmarks: true,
      modelProviders: true,
    },
    backendId: OFFICIAL_SYNC_BACKEND_ID,
    availableBackends: [OFFICIAL_BACKEND],
    relayPushEnabled: true,
    autoTrustPairedKeyHandoff: true,
    requireExecutableGate: false,
    pendingApprovals: [],
    conflicts: [],
    snapshots: [],
    maxSnapshots: 10,
    handoff: null,
    onlinePeers: [],
    managePlanUrl: 'https://www.kettu.sh/pricing',
    error: null,
    ...overrides,
  }
}

describe('配置云同步设置页三态推导与多后端选择（Free/Pro 全面开放 + 自建 Relay）', () => {
  it('Free 与 Pro 登录账号均直接进入 onboarding / active，仅未登录且未选第三方/自建后端时进入登录引导态', () => {
    expect(resolveSyncPageMode(null)).toBe('onboarding')
    for (const plan of ['pro', 'free'] as const) {
      expect(resolveSyncPageMode(makeState({ plan, enabled: true, keyInitialized: true }))).toBe(
        'active',
      )
      expect(resolveSyncPageMode(makeState({ plan, enabled: false, keyInitialized: false }))).toBe(
        'onboarding',
      )
    }
    expect(
      resolveSyncPageMode(makeState({ plan: 'signedOut', enabled: false, keyInitialized: false })),
    ).toBe('free')
  })

  it('未登录 / 本地模式选定自建 Relay 或第三方插件后端时可直接进入 onboarding 或 active', () => {
    const ownRelayOnboarding = makeState({
      plan: 'signedOut',
      cloudOff: true,
      enabled: false,
      keyInitialized: false,
      backendId: OWN_RELAY_SYNC_BACKEND_ID,
      availableBackends: [OFFICIAL_BACKEND, OWN_RELAY_BACKEND],
    })
    expect(isUsingOwnRelaySyncBackend(ownRelayOnboarding)).toBe(true)
    expect(isUsingPluginSyncBackend(ownRelayOnboarding)).toBe(false)
    expect(resolveSyncPageMode(ownRelayOnboarding)).toBe('onboarding')
    expect(shouldShowOnboardingBackendRow(ownRelayOnboarding)).toBe(true)

    const ownRelayActive = makeState({
      ...ownRelayOnboarding,
      enabled: true,
      keyInitialized: true,
    })
    expect(resolveSyncPageMode(ownRelayActive)).toBe('active')

    const pluginActive = makeState({
      plan: 'signedOut',
      enabled: true,
      keyInitialized: true,
      backendId: PLUGIN_S3.id,
      availableBackends: [OFFICIAL_BACKEND, PLUGIN_S3],
    })
    expect(isUsingPluginSyncBackend(pluginActive)).toBe(true)
    expect(resolveSyncPageMode(pluginActive)).toBe('active')

    // 未登录态卸载插件后干净回退到 free（登录/选后端引导）态
    const uninstalledPlugin = makeState({
      plan: 'signedOut',
      enabled: true,
      keyInitialized: true,
      backendId: PLUGIN_S3.id,
      availableBackends: [OFFICIAL_BACKEND, PLUGIN_WEBDAV],
    })
    expect(isUsingPluginSyncBackend(uninstalledPlugin)).toBe(false)
    expect(resolveSyncPageMode(uninstalledPlugin)).toBe('free')
  })

  it('能正确构建官方、自建 Relay 与插件后端选项，不再附加任何 Pro 付费墙提示', () => {
    const multiState = makeState({
      plan: 'free',
      enabled: false,
      keyInitialized: false,
      backendId: OFFICIAL_SYNC_BACKEND_ID,
      availableBackends: [OFFICIAL_BACKEND, OWN_RELAY_BACKEND, PLUGIN_S3, PLUGIN_WEBDAV],
    })
    expect(listInstalledPluginBackends(multiState)).toEqual([PLUGIN_S3, PLUGIN_WEBDAV])
    expect(resolveFreePluginBackendRowState(multiState)).toEqual({
      hasInstalledPlugins: true,
      pluginBackends: [PLUGIN_S3, PLUGIN_WEBDAV],
      selectedBackendId: '',
    })
    expect(
      buildSyncBackendOptions(multiState, {
        officialOption: 'Kettu Cloud（官方）',
        ownRelayOption: '自建 Relay',
      }),
    ).toEqual([
      { value: OFFICIAL_SYNC_BACKEND_ID, label: 'Kettu Cloud（官方）' },
      {
        value: OWN_RELAY_SYNC_BACKEND_ID,
        label: '自建 Relay',
        hint: 'https://relay.example.com',
      },
      { value: PLUGIN_S3.id, label: PLUGIN_S3.name, hint: PLUGIN_S3.description },
      { value: PLUGIN_WEBDAV.id, label: PLUGIN_WEBDAV.name, hint: PLUGIN_WEBDAV.description },
    ])
  })
})

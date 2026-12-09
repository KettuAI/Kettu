// 配置 E2EE 云同步页面状态机与第三方存储后端插件选择纯函数单元测试。

import { describe, expect, it } from 'vitest'
import {
  buildSyncBackendOptions,
  isUsingPluginSyncBackend,
  listInstalledPluginBackends,
  OFFICIAL_SYNC_BACKEND_ID,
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
  requiresPro: true,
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
    syncedDomainCount: 7,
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
    },
    optionalDomains: {
      botPersonas: true,
      routines: true,
      sshBookmarks: false,
      modelProviders: false,
    },
    backendId: OFFICIAL_SYNC_BACKEND_ID,
    availableBackends: [OFFICIAL_BACKEND],
    relayPushEnabled: true,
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

describe('配置云同步设置页三态推导与第三方后端插件选择', () => {
  it('能正确推导 Pro 开启态、Pro 首次引导态与 Free/未登录态', () => {
    expect(resolveSyncPageMode(null)).toBe('onboarding')
    expect(
      resolveSyncPageMode(makeState({ plan: 'pro', enabled: true, keyInitialized: true })),
    ).toBe('active')
    expect(
      resolveSyncPageMode(makeState({ plan: 'pro', enabled: false, keyInitialized: false })),
    ).toBe('onboarding')
    expect(
      resolveSyncPageMode(makeState({ plan: 'free', enabled: false, keyInitialized: false })),
    ).toBe('free')
    expect(
      resolveSyncPageMode(makeState({ plan: 'signedOut', enabled: false, keyInitialized: false })),
    ).toBe('free')
  })

  it('Free / 未登录账号选定已安装的第三方插件后端时按初始化状态进入 onboarding 或 active，消除死锁', () => {
    for (const plan of ['free', 'signedOut'] as const) {
      // 尚未选中插件后端（仍指向 kettu-cloud）时停留在 free 态
      const installedNotSelected = makeState({
        plan,
        enabled: false,
        keyInitialized: false,
        backendId: OFFICIAL_SYNC_BACKEND_ID,
        availableBackends: [OFFICIAL_BACKEND, PLUGIN_S3],
      })
      expect(isUsingPluginSyncBackend(installedNotSelected)).toBe(false)
      expect(resolveSyncPageMode(installedNotSelected)).toBe('free')

      // 选定插件后端但尚未初始化/未开启的三种组合均应进入 onboarding 态
      for (const flags of [
        { enabled: false, keyInitialized: false },
        { enabled: true, keyInitialized: false },
        { enabled: false, keyInitialized: true },
      ]) {
        const onboardingState = makeState({
          plan,
          ...flags,
          backendId: PLUGIN_S3.id,
          availableBackends: [OFFICIAL_BACKEND, PLUGIN_S3],
        })
        expect(isUsingPluginSyncBackend(onboardingState)).toBe(true)
        expect(resolveSyncPageMode(onboardingState)).toBe('onboarding')
      }

      // 选定插件后端且完成初始化并开启后进入 active 管理态
      const activeState = makeState({
        plan,
        enabled: true,
        keyInitialized: true,
        backendId: PLUGIN_S3.id,
        availableBackends: [OFFICIAL_BACKEND, PLUGIN_S3],
      })
      expect(isUsingPluginSyncBackend(activeState)).toBe(true)
      expect(resolveSyncPageMode(activeState)).toBe('active')
    }
  })

  it('Free / 未登录账号切回官方后端或卸载第三方插件后端时干净回退至 free 态', () => {
    // 即使本地曾初始化并开启同步，切回 kettu-cloud 立即回到 free 态
    const switchedBackToOfficial = makeState({
      plan: 'free',
      enabled: true,
      keyInitialized: true,
      backendId: OFFICIAL_SYNC_BACKEND_ID,
      availableBackends: [OFFICIAL_BACKEND, PLUGIN_S3],
    })
    expect(isUsingPluginSyncBackend(switchedBackToOfficial)).toBe(false)
    expect(resolveSyncPageMode(switchedBackToOfficial)).toBe('free')

    // 卸载当前正在使用的插件后端后（backendId 尚未重置但已不在 availableBackends 中），干净回退至 free 态
    const uninstalledOnlyPlugin = makeState({
      plan: 'free',
      enabled: true,
      keyInitialized: true,
      backendId: PLUGIN_S3.id,
      availableBackends: [OFFICIAL_BACKEND],
    })
    expect(isUsingPluginSyncBackend(uninstalledOnlyPlugin)).toBe(false)
    expect(resolveSyncPageMode(uninstalledOnlyPlugin)).toBe('free')

    // 卸载当前插件但仍存在另一个已安装插件时，同样回到 free 态且不残留失效选择
    const uninstalledWithOtherPlugin = makeState({
      plan: 'signedOut',
      enabled: false,
      keyInitialized: false,
      backendId: PLUGIN_S3.id,
      availableBackends: [OFFICIAL_BACKEND, PLUGIN_WEBDAV],
    })
    expect(isUsingPluginSyncBackend(uninstalledWithOtherPlugin)).toBe(false)
    expect(resolveSyncPageMode(uninstalledWithOtherPlugin)).toBe('free')

    // 非 plugin 类型的自定义后端不会误判为第三方插件后端
    const nonPluginBackend = makeState({
      plan: 'free',
      enabled: false,
      keyInitialized: false,
      backendId: 'official-alt',
      availableBackends: [
        OFFICIAL_BACKEND,
        { id: 'official-alt', name: 'Alt Official', kind: 'official', requiresPro: true },
      ],
    })
    expect(isUsingPluginSyncBackend(nonPluginBackend)).toBe(false)
    expect(resolveSyncPageMode(nonPluginBackend)).toBe('free')
  })

  it('能正确推导 Free 态第三方后端插件行、引导态后端行与下拉选项列表', () => {
    // 未安装任何插件后端：保持原有静态引导，不渲染 onboarding 后端行
    const noPluginState = makeState({
      plan: 'free',
      enabled: false,
      keyInitialized: false,
      availableBackends: [OFFICIAL_BACKEND],
    })
    expect(listInstalledPluginBackends(noPluginState)).toEqual([])
    expect(resolveFreePluginBackendRowState(noPluginState)).toEqual({
      hasInstalledPlugins: false,
      pluginBackends: [],
      selectedBackendId: '',
    })
    expect(shouldShowOnboardingBackendRow(noPluginState)).toBe(false)
    expect(resolveFreePluginBackendRowState(null)).toEqual({
      hasInstalledPlugins: false,
      pluginBackends: [],
      selectedBackendId: '',
    })

    // 已安装多个插件后端但当前停留在 kettu-cloud：展示插件选择器且占位值清空
    const multiPluginFreeState = makeState({
      plan: 'free',
      enabled: false,
      keyInitialized: false,
      backendId: OFFICIAL_SYNC_BACKEND_ID,
      availableBackends: [OFFICIAL_BACKEND, PLUGIN_S3, PLUGIN_WEBDAV],
    })
    expect(resolveFreePluginBackendRowState(multiPluginFreeState)).toEqual({
      hasInstalledPlugins: true,
      pluginBackends: [PLUGIN_S3, PLUGIN_WEBDAV],
      selectedBackendId: '',
    })
    expect(shouldShowOnboardingBackendRow(multiPluginFreeState)).toBe(true)

    // Free 态下拉控件仅列出已安装插件，且附带插件描述作为提示
    expect(
      buildSyncBackendOptions(
        multiPluginFreeState,
        { officialOption: 'Kettu Cloud（官方）', officialProHint: '需要 Pro 订阅' },
        { pluginsOnly: true },
      ),
    ).toEqual([
      {
        value: PLUGIN_S3.id,
        label: PLUGIN_S3.name,
        hint: PLUGIN_S3.description,
      },
      {
        value: PLUGIN_WEBDAV.id,
        label: PLUGIN_WEBDAV.name,
        hint: PLUGIN_WEBDAV.description,
      },
    ])

    // onboarding / active 态全量后端选项在 Free 下为官方项补充 Pro 提示，Pro 下不附加该提示
    expect(
      buildSyncBackendOptions(multiPluginFreeState, {
        officialOption: 'Kettu Cloud（官方）',
        officialProHint: '需要 Pro 订阅',
      }),
    ).toEqual([
      {
        value: OFFICIAL_SYNC_BACKEND_ID,
        label: 'Kettu Cloud（官方）',
        hint: '需要 Pro 订阅',
      },
      {
        value: PLUGIN_S3.id,
        label: PLUGIN_S3.name,
        hint: PLUGIN_S3.description,
      },
      {
        value: PLUGIN_WEBDAV.id,
        label: PLUGIN_WEBDAV.name,
        hint: PLUGIN_WEBDAV.description,
      },
    ])

    const proWithPluginState = makeState({
      plan: 'pro',
      enabled: false,
      keyInitialized: false,
      availableBackends: [OFFICIAL_BACKEND, PLUGIN_S3],
    })
    expect(shouldShowOnboardingBackendRow(proWithPluginState)).toBe(true)
    expect(
      buildSyncBackendOptions(proWithPluginState, {
        officialOption: 'Kettu Cloud（官方）',
        officialProHint: '需要 Pro 订阅',
      })[0],
    ).toEqual({
      value: OFFICIAL_SYNC_BACKEND_ID,
      label: 'Kettu Cloud（官方）',
    })

    // 已卸载旧插件但仍有其他插件时，selectedBackendId 回到空串以避免失效选中态
    const staleBackendIdState = makeState({
      plan: 'free',
      enabled: false,
      keyInitialized: false,
      backendId: PLUGIN_S3.id,
      availableBackends: [OFFICIAL_BACKEND, PLUGIN_WEBDAV],
    })
    expect(resolveFreePluginBackendRowState(staleBackendIdState)).toEqual({
      hasInstalledPlugins: true,
      pluginBackends: [PLUGIN_WEBDAV],
      selectedBackendId: '',
    })
  })
})

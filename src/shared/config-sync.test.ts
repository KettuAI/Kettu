// 配置 E2EE 云同步页面状态机与多后端选择纯函数单元测试（覆盖 Free 全面解禁、自建 Relay 与第三方插件后端）。

import { describe, expect, it } from 'vitest'
import enSettings from './locales/en/settings.json'
import zhSettings from './locales/zh-CN/settings.json'
import { CATALOG } from './settings-catalog'
import {
  buildSyncBackendOptions,
  CONFIG_SYNC_COLLECTION_DOMAINS,
  CONFIG_SYNC_CORE_DOMAINS,
  CONFIG_SYNC_DOMAINS,
  CONFIG_SYNC_OPTIONAL_KEYS,
  decodeSyncItemId,
  encodeSyncItemId,
  isConfiguredSyncBackendAvailable,
  isSyncDialogActionError,
  isSyncMasterKeyExistsError,
  isUsingOwnRelaySyncBackend,
  isUsingPluginSyncBackend,
  isValidSyncItemId,
  listInstalledPluginBackends,
  OFFICIAL_SYNC_BACKEND_ID,
  OWN_RELAY_SYNC_BACKEND_ID,
  resolveFreePluginBackendRowState,
  resolveSyncActionErrorTarget,
  resolveSyncHandoffDialogView,
  resolveSyncMasterStatusRowView,
  resolveSyncPageMode,
  shouldShowOnboardingBackendRow,
  shouldShowSyncRelayPushRow,
  SYNC_ENCODED_ITEM_ID_PREFIX,
  SYNC_HASHED_ITEM_ID_PREFIX,
  SYNC_ITEM_ID_MAX_LENGTH,
  SYNC_ITEM_ID_PATTERN,
  SYNC_MASTER_KEY_EXISTS_CODE,
  SYNC_MASTER_KEY_EXISTS_MESSAGE,
  syncActionErrorForTarget,
  type ConfigSyncBackendOption,
  type ConfigSyncKeyHandoffRequest,
  type ConfigSyncState,
  type SyncActionErrorTarget,
  type SyncBackendUnavailableReason,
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
      enabled: false,
      status: 'error',
      error: 'Sync backend plugin "plugin-s3" is not installed or enabled',
      keyInitialized: true,
      backendId: PLUGIN_S3.id,
      availableBackends: [OFFICIAL_BACKEND, PLUGIN_WEBDAV],
    })
    expect(isUsingPluginSyncBackend(uninstalledPlugin)).toBe(false)
    expect(isConfiguredSyncBackendAvailable(uninstalledPlugin)).toBe(false)
    expect(resolveSyncPageMode(uninstalledPlugin)).toBe('free')

    // Signed-in accounts keep the status and backend picker view accessible when the selected
    // plugin backend disappears so users see the error and can pick a replacement backend.
    const signedInRemovedPlugin = makeState({
      plan: 'free',
      enabled: false,
      status: 'error',
      error: 'Sync backend plugin "plugin-s3" is not installed or enabled',
      keyInitialized: true,
      backendId: PLUGIN_S3.id,
      availableBackends: [OFFICIAL_BACKEND],
    })
    expect(isConfiguredSyncBackendAvailable(signedInRemovedPlugin)).toBe(false)
    expect(resolveSyncPageMode(signedInRemovedPlugin)).toBe('active')
    expect(shouldShowOnboardingBackendRow(signedInRemovedPlugin)).toBe(true)

    // Disabled plugin entries also count as unavailable.
    const disabledPlugin = makeState({
      plan: 'signedOut',
      enabled: false,
      keyInitialized: false,
      backendId: PLUGIN_S3.id,
      availableBackends: [OFFICIAL_BACKEND, { ...PLUGIN_S3, disabled: true }],
    })
    expect(isUsingPluginSyncBackend(disabledPlugin)).toBe(false)
    expect(isConfiguredSyncBackendAvailable(disabledPlugin)).toBe(false)
    expect(resolveSyncPageMode(disabledPlugin)).toBe('free')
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

  it('自建 Relay 因缺 Access Key、不支持 sync 或探败不可选时保留禁用态选项与原因（KR-K0DVJW）', () => {
    const hints: Record<SyncBackendUnavailableReason, string> = {
      missing_access_key: '缺少访问密钥，请在中继设置中填写',
      sync_unsupported: '当前自建中继不支持同步，请升级 kettu-relay',
      probe_failed: '无法连接自建中继，未能检测同步能力',
    }
    for (const reason of ['missing_access_key', 'sync_unsupported', 'probe_failed'] as const) {
      const disabledOwn: ConfigSyncBackendOption = {
        ...OWN_RELAY_BACKEND,
        disabled: true,
        unavailableReason: reason,
      }
      const signedOutState = makeState({
        plan: 'signedOut',
        cloudOff: true,
        enabled: false,
        keyInitialized: false,
        backendId: OWN_RELAY_SYNC_BACKEND_ID,
        availableBackends: [OFFICIAL_BACKEND, disabledOwn],
      })
      expect(isUsingOwnRelaySyncBackend(signedOutState)).toBe(false)
      expect(resolveSyncPageMode(signedOutState)).toBe('free')
      expect(shouldShowOnboardingBackendRow(signedOutState)).toBe(true)

      const options = buildSyncBackendOptions(signedOutState, {
        officialOption: 'Kettu Cloud（官方）',
        ownRelayOption: '自建 Relay',
        ownRelayUnavailableHints: hints,
      })
      expect(options).toEqual([
        { value: OFFICIAL_SYNC_BACKEND_ID, label: 'Kettu Cloud（官方）' },
        {
          value: OWN_RELAY_SYNC_BACKEND_ID,
          label: '自建 Relay',
          hint: hints[reason],
          disabled: true,
        },
      ])
    }
  })
  it('keeps initialized devices on the management page when paused and returns to onboarding only when the master key is missing (#6405)', () => {
    for (const plan of ['pro', 'free'] as const) {
      expect(
        resolveSyncPageMode(
          makeState({ plan, enabled: false, status: 'disabled', keyInitialized: true }),
        ),
      ).toBe('active')
      expect(
        resolveSyncPageMode(
          makeState({ plan, enabled: true, status: 'locked', keyInitialized: false }),
        ),
      ).toBe('onboarding')
      expect(
        resolveSyncPageMode(
          makeState({ plan, enabled: false, status: 'disabled', keyInitialized: false }),
        ),
      ).toBe('onboarding')
    }

    const pausedOwnRelay = makeState({
      plan: 'signedOut',
      cloudOff: true,
      enabled: false,
      status: 'disabled',
      keyInitialized: true,
      backendId: OWN_RELAY_SYNC_BACKEND_ID,
      availableBackends: [OFFICIAL_BACKEND, OWN_RELAY_BACKEND],
    })
    expect(resolveSyncPageMode(pausedOwnRelay)).toBe('active')

    const pausedPlugin = makeState({
      plan: 'signedOut',
      enabled: false,
      status: 'disabled',
      keyInitialized: true,
      backendId: PLUGIN_S3.id,
      availableBackends: [OFFICIAL_BACKEND, PLUGIN_S3],
    })
    expect(resolveSyncPageMode(pausedPlugin)).toBe('active')
  })

  it('derives paused status row state with muted dot, disabled Sync now hint, and active master switch (#6405)', () => {
    const pausedView = resolveSyncMasterStatusRowView(
      makeState({ enabled: false, status: 'disabled', keyInitialized: true }),
    )
    expect(pausedView).toEqual({
      dotTone: 'muted',
      headline: 'paused',
      isPaused: true,
      isSyncing: false,
      syncNowDisabled: true,
      syncNowDisabledReason: 'paused',
      masterSwitchDisabled: false,
    })

    const activeRelayView = resolveSyncMasterStatusRowView(
      makeState({ enabled: true, status: 'idle', relayPushEnabled: true }),
    )
    expect(activeRelayView).toMatchObject({
      dotTone: 'ok',
      headline: 'synced_with_relay',
      isPaused: false,
      syncNowDisabled: false,
      syncNowDisabledReason: null,
      masterSwitchDisabled: false,
    })

    const activeCloudOnlyView = resolveSyncMasterStatusRowView(
      makeState({ enabled: true, status: 'idle', relayPushEnabled: false }),
    )
    expect(activeCloudOnlyView).toMatchObject({
      dotTone: 'ok',
      headline: 'synced_cloud_only',
      syncNowDisabled: false,
    })

    const syncingView = resolveSyncMasterStatusRowView(
      makeState({ enabled: true, status: 'syncing' }),
      { busy: 'sync-now' },
    )
    expect(syncingView).toMatchObject({
      dotTone: 'info',
      headline: 'syncing',
      isSyncing: true,
      syncNowDisabled: true,
      syncNowDisabledReason: 'syncing',
    })

    const mismatchView = resolveSyncMasterStatusRowView(
      makeState({ enabled: true, status: 'generation_mismatch' }),
    )
    expect(mismatchView).toMatchObject({
      dotTone: 'warn',
      headline: 'generation_mismatch',
      isPaused: false,
      syncNowDisabled: false,
    })

    const missingBackendView = resolveSyncMasterStatusRowView(
      makeState({
        enabled: false,
        status: 'error',
        error: 'Sync backend plugin "plugin-s3" is not installed or enabled',
        backendId: PLUGIN_S3.id,
        availableBackends: [OFFICIAL_BACKEND],
      }),
    )
    expect(missingBackendView).toMatchObject({
      dotTone: 'danger',
      headline: 'error',
      syncNowDisabled: true,
      syncNowDisabledReason: 'backend_unavailable',
      masterSwitchDisabled: true,
    })
  })

  it('isolates historical outgoing receive completion when opening Transfer to new device while preserving live receive completion (#6405)', () => {
    const completedReceive: ConfigSyncKeyHandoffRequest = {
      requestId: 'handoff-out-1',
      direction: 'outgoing',
      peerDeviceId: 'host-a',
      peerDeviceName: 'Mac A',
      viaLabel: 'noise',
      sasCode: '482 917',
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_000_060_000,
      status: 'completed',
    }
    const initializedWithCompletedReceive = makeState({
      enabled: true,
      keyInitialized: true,
      handoff: completedReceive,
    })

    // Opening "Transfer to new device" on an initialized device must never show historical receive state.
    expect(resolveSyncHandoffDialogView(initializedWithCompletedReceive, 'send')).toEqual({
      role: 'send',
      outgoingHandoff: null,
      pendingIncomingHandoff: null,
      showPeerList: false,
      showWaitingNewDeviceHint: true,
    })
    expect(resolveSyncHandoffDialogView(initializedWithCompletedReceive)).toEqual({
      role: 'send',
      outgoingHandoff: null,
      pendingIncomingHandoff: null,
      showPeerList: false,
      showWaitingNewDeviceHint: true,
    })

    // When the dialog was opened from onboarding to receive and completes live, keep showing completion.
    expect(resolveSyncHandoffDialogView(initializedWithCompletedReceive, 'receive')).toEqual({
      role: 'receive',
      outgoingHandoff: completedReceive,
      pendingIncomingHandoff: null,
      showPeerList: false,
      showWaitingNewDeviceHint: false,
    })

    // Completed incoming handoffs from earlier transfers still show the waiting hint for new requests.
    const approvedIncoming: ConfigSyncKeyHandoffRequest = {
      ...completedReceive,
      requestId: 'handoff-in-2',
      direction: 'incoming',
      status: 'approved',
    }
    expect(
      resolveSyncHandoffDialogView(
        makeState({ keyInitialized: true, handoff: approvedIncoming }),
        'send',
      ),
    ).toEqual({
      role: 'send',
      outgoingHandoff: null,
      pendingIncomingHandoff: null,
      showPeerList: false,
      showWaitingNewDeviceHint: true,
    })

    // Pending incoming handoff surfaces the approval card and hides the empty waiting hint.
    const pendingIncoming: ConfigSyncKeyHandoffRequest = {
      ...approvedIncoming,
      status: 'pending',
    }
    expect(
      resolveSyncHandoffDialogView(
        makeState({ keyInitialized: true, handoff: pendingIncoming }),
        'send',
      ),
    ).toEqual({
      role: 'send',
      outgoingHandoff: null,
      pendingIncomingHandoff: pendingIncoming,
      showPeerList: false,
      showWaitingNewDeviceHint: false,
    })

    // Uninitialized devices never render a stale "completed" receive message if keychain lost the key.
    expect(
      resolveSyncHandoffDialogView(
        makeState({ enabled: false, keyInitialized: false, handoff: completedReceive }),
        'receive',
      ),
    ).toEqual({
      role: 'receive',
      outgoingHandoff: null,
      pendingIncomingHandoff: null,
      showPeerList: true,
      showWaitingNewDeviceHint: false,
    })
  })

  it('recognizes master_key_exists errors across direct errors, nested causes, and stripped Electron IPC messages (#6405)', () => {
    const structured = Object.assign(new Error('already initialized'), {
      code: SYNC_MASTER_KEY_EXISTS_CODE,
    })
    const wrapped = new Error('outer error', { cause: structured })
    const strippedIpc = new Error(SYNC_MASTER_KEY_EXISTS_MESSAGE)
    const codedText = new Error(`Failed: ${SYNC_MASTER_KEY_EXISTS_CODE}`)

    expect(isSyncMasterKeyExistsError(structured)).toBe(true)
    expect(isSyncMasterKeyExistsError(wrapped)).toBe(true)
    expect(isSyncMasterKeyExistsError(strippedIpc)).toBe(true)
    expect(isSyncMasterKeyExistsError(codedText)).toBe(true)
    expect(isSyncMasterKeyExistsError(new Error('OS keychain locked'))).toBe(false)
    expect(isSyncMasterKeyExistsError(null)).toBe(false)
  })

  it('defines paused status, master_key_exists notice, and key replacement copy in both en and zh-CN settings locales (#6405)', () => {
    for (const locale of [enSettings, zhSettings]) {
      expect(locale.sync.status.paused.trim().length).toBeGreaterThan(0)
      expect(locale.sync.status.syncNowPausedHint.trim().length).toBeGreaterThan(0)
      expect(locale.sync.status.generationMismatch.trim().length).toBeGreaterThan(0)
      expect(locale.sync.onboarding.masterKeyExistsToast.trim().length).toBeGreaterThan(0)
      expect(locale.sync.dialogs.key.replaceWithRecoveryCode.trim().length).toBeGreaterThan(0)
      expect(locale.sync.dialogs.key.replaceLabel.trim().length).toBeGreaterThan(0)
      expect(locale.sync.dialogs.key.replaceWarn.trim().length).toBeGreaterThan(0)
      expect(locale.sync.dialogs.key.replaceSubmit.trim().length).toBeGreaterThan(0)
      expect(locale.sync.dialogs.key.backToRecovery.trim().length).toBeGreaterThan(0)
      expect(locale.sync.dialogs.key.replaceSuccessToast.trim().length).toBeGreaterThan(0)
    }
  })

  it('shows the live relay push row only in active sync mode and never in signed-out or onboarding views (#8369)', () => {
    expect(shouldShowSyncRelayPushRow(null)).toBe(false)

    // Signed out without an active self-hosted relay or plugin backend (mode === 'free').
    expect(
      shouldShowSyncRelayPushRow(
        makeState({
          plan: 'signedOut',
          enabled: false,
          keyInitialized: false,
          relayPushEnabled: true,
        }),
      ),
    ).toBe(false)
    expect(
      shouldShowSyncRelayPushRow(
        makeState({
          plan: 'signedOut',
          cloudOff: true,
          enabled: false,
          keyInitialized: false,
          relayPushEnabled: true,
          backendId: OWN_RELAY_SYNC_BACKEND_ID,
          availableBackends: [
            OFFICIAL_BACKEND,
            { ...OWN_RELAY_BACKEND, disabled: true, unavailableReason: 'sync_unsupported' },
          ],
        }),
      ),
    ).toBe(false)
    expect(
      shouldShowSyncRelayPushRow(
        makeState({
          plan: 'signedOut',
          enabled: false,
          keyInitialized: true,
          relayPushEnabled: true,
          backendId: PLUGIN_S3.id,
          availableBackends: [OFFICIAL_BACKEND],
        }),
      ),
    ).toBe(false)

    // Signed-in or local-backend onboarding before master key initialization (mode === 'onboarding').
    for (const plan of ['free', 'pro'] as const) {
      expect(
        shouldShowSyncRelayPushRow(
          makeState({ plan, enabled: false, keyInitialized: false, relayPushEnabled: true }),
        ),
      ).toBe(false)
    }
    expect(
      shouldShowSyncRelayPushRow(
        makeState({
          plan: 'signedOut',
          cloudOff: true,
          enabled: false,
          keyInitialized: false,
          relayPushEnabled: true,
          backendId: OWN_RELAY_SYNC_BACKEND_ID,
          availableBackends: [OFFICIAL_BACKEND, OWN_RELAY_BACKEND],
        }),
      ),
    ).toBe(false)
    expect(
      shouldShowSyncRelayPushRow(
        makeState({
          plan: 'signedOut',
          enabled: false,
          keyInitialized: false,
          relayPushEnabled: true,
          backendId: PLUGIN_S3.id,
          availableBackends: [OFFICIAL_BACKEND, PLUGIN_S3],
        }),
      ),
    ).toBe(false)

    // Active sync management mode (enabled or paused) keeps the relay push acceleration row.
    for (const plan of ['free', 'pro'] as const) {
      expect(
        shouldShowSyncRelayPushRow(makeState({ plan, enabled: true, keyInitialized: true })),
      ).toBe(true)
      expect(
        shouldShowSyncRelayPushRow(
          makeState({ plan, enabled: false, status: 'disabled', keyInitialized: true }),
        ),
      ).toBe(true)
    }
    expect(
      shouldShowSyncRelayPushRow(
        makeState({
          plan: 'signedOut',
          cloudOff: true,
          enabled: true,
          keyInitialized: true,
          backendId: OWN_RELAY_SYNC_BACKEND_ID,
          availableBackends: [OFFICIAL_BACKEND, OWN_RELAY_BACKEND],
        }),
      ),
    ).toBe(true)
    expect(
      shouldShowSyncRelayPushRow(
        makeState({
          plan: 'signedOut',
          enabled: true,
          keyInitialized: true,
          backendId: PLUGIN_S3.id,
          availableBackends: [OFFICIAL_BACKEND, PLUGIN_S3],
        }),
      ),
    ).toBe(true)
  })

  it('removes misleading signed-out relay sync copy and keeps active relay push copy accurate (#8369)', () => {
    const relayPushEntry = CATALOG['sync.relay-push']
    expect(relayPushEntry).toMatchObject({
      section: 'remote',
      row: 'relay-push',
      name: 'sync.backend.relayPushName',
      description: 'sync.backend.relayPushDesc',
    })

    for (const locale of [enSettings, zhSettings]) {
      const freeCopy = locale.sync.free as Record<string, unknown>
      expect('relaySyncName' in freeCopy).toBe(false)
      expect('relaySyncDesc' in freeCopy).toBe(false)
      expect(locale.sync.free.signedOutDesc.trim().length).toBeGreaterThan(0)
      expect(locale.sync.backend.relayPushName.trim().length).toBeGreaterThan(0)
      expect(locale.sync.backend.relayPushDesc.trim().length).toBeGreaterThan(0)
    }

    expect(enSettings.sync.free.signedOutDesc).toMatch(/storage backend/i)
    expect(enSettings.sync.backend.relayPushDesc).toMatch(/active sync backend/i)
    expect(zhSettings.sync.free.signedOutDesc).toContain('存储后端')
    expect(zhSettings.sync.backend.relayPushDesc).toContain('存储后端')
  })
})

describe('同步 itemId 契约校验与确定性可逆编码（#4911 / #4908）', () => {
  it('isValidSyncItemId 与 kettu-cloud / KettuAI/relay 正则及路径穿越防护规则 1:1 对齐', () => {
    expect(isValidSyncItemId('appearance')).toBe(true)
    expect(isValidSyncItemId('_builtin-disabled')).toBe(true)
    expect(isValidSyncItemId('_kettu-builtin')).toBe(true)
    expect(isValidSyncItemId('my.theme_1-v2')).toBe(true)
    expect(isValidSyncItemId('.hidden-file')).toBe(true)
    expect(isValidSyncItemId('a'.repeat(SYNC_ITEM_ID_MAX_LENGTH))).toBe(true)

    expect(isValidSyncItemId('')).toBe(false)
    expect(isValidSyncItemId('.')).toBe(false)
    expect(isValidSyncItemId('..')).toBe(false)
    expect(isValidSyncItemId('foo..bar')).toBe(false)
    expect(isValidSyncItemId('ref:kettu:abc')).toBe(false)
    expect(isValidSyncItemId('github:owner/repo')).toBe(false)
    expect(isValidSyncItemId('https://github.com/org/repo')).toBe(false)
    expect(isValidSyncItemId('hello world')).toBe(false)
    expect(isValidSyncItemId('中文键')).toBe(false)
    expect(isValidSyncItemId('a'.repeat(SYNC_ITEM_ID_MAX_LENGTH + 1))).toBe(false)
  })

  it('已有合法短键原样透传，且对空字符串抛出异常', () => {
    const validIds = [
      'general',
      'appearance',
      'agent-defaults',
      'nord',
      '_builtin-disabled',
      '_kettu-builtin',
      'workflow.v1_alpha-2',
      '.dot-prefixed',
      'x'.repeat(SYNC_ITEM_ID_MAX_LENGTH),
    ]
    for (const id of validIds) {
      expect(encodeSyncItemId(id)).toBe(id)
      expect(decodeSyncItemId(id)).toBe(id)
      expect(encodeSyncItemId(encodeSyncItemId(id))).toBe(id)
    }
    expect(() => encodeSyncItemId('')).toThrow(/non-empty/)
    expect(decodeSyncItemId('')).toBeNull()
  })

  it('对冒号、斜杠、URL、Unicode/中文、空格、下划线字面量与 `..` 执行确定性可逆往返编码并保持幂等', () => {
    const reversibleCases = [
      'ref:kettu:demo-skill',
      'custom:local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'server:io.example/remote',
      'server:manual:cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      'ref:github:GaryLee271/agent-skills/skills/project-orchestration',
      'github:https://github.com/KettuAI/kettu-plugin',
      'github:https://github.com/KettuAI/demo?ref=main&tag=v1#top',
      'kettu:publisher/demo-plugin',
      'command:review',
      'role:architect',
      'bot-persona:bot-1',
      'routine:r-0123456789ab',
      'ssh-bookmark:ssh-1',
      'model-provider:deepseek',
      'global:pref-style',
      'project:kettu:arch-note',
      'provider-key:deepseek',
      'service:own-relay-key',
      'relay-prefs:default',
      'prefs:default',
      'command:你好 世界',
      'bot-persona:🦊-助手',
      'command:my review command',
      '.',
      '..',
      '...',
      '....',
      'foo..bar',
      'a/../b/./c',
      'foo:_3a_bar__baz',
      'line1\nline2\0end',
    ]

    const encodedSet = new Set<string>()
    for (const raw of reversibleCases) {
      const encoded = encodeSyncItemId(raw)
      expect(encoded.startsWith(SYNC_ENCODED_ITEM_ID_PREFIX)).toBe(true)
      expect(SYNC_ITEM_ID_PATTERN.test(encoded)).toBe(true)
      expect(isValidSyncItemId(encoded)).toBe(true)
      expect(encoded.length).toBeLessThanOrEqual(SYNC_ITEM_ID_MAX_LENGTH)
      expect(encoded).not.toContain('..')
      expect(encoded).not.toContain(':')
      expect(encoded).not.toContain('/')

      // 确定性 + 幂等性 + 严格可逆往返
      expect(encodeSyncItemId(raw)).toBe(encoded)
      expect(encodeSyncItemId(encoded)).toBe(encoded)
      expect(decodeSyncItemId(encoded)).toBe(raw)
      encodedSet.add(encoded)
    }
    // 所有不同逻辑键映射出互不碰撞的传输键
    expect(encodedSet.size).toBe(reversibleCases.length)
  })

  it('超过 128 字符的逻辑键走可读前缀 + 短 SHA-256 哈希截断，保持严格合规、防碰撞与幂等', () => {
    const longValidCharsA = `${'a'.repeat(129)}`
    const longValidCharsB = `${'a'.repeat(128)}b`
    const longGithubUrlA = `github:https://github.com/some-organization/${'very-long-plugin-segment-'.repeat(6)}a`
    const longGithubUrlB = `github:https://github.com/some-organization/${'very-long-plugin-segment-'.repeat(6)}b`
    const longUnicodeA = `project:中文工作区:${'超长记忆条目名称'.repeat(12)}甲`
    const longUnicodeB = `project:中文工作区:${'超长记忆条目名称'.repeat(12)}乙`
    const pureChineseLong = '中'.repeat(50)
    const longDots = `${'a..'.repeat(60)}`

    for (const raw of [
      longValidCharsA,
      longValidCharsB,
      longGithubUrlA,
      longGithubUrlB,
      longUnicodeA,
      longUnicodeB,
      pureChineseLong,
      longDots,
    ]) {
      const encoded = encodeSyncItemId(raw)
      expect(encoded.startsWith(SYNC_HASHED_ITEM_ID_PREFIX)).toBe(true)
      expect(isValidSyncItemId(encoded)).toBe(true)
      expect(encoded.length).toBeLessThanOrEqual(SYNC_ITEM_ID_MAX_LENGTH)
      expect(encoded).not.toContain('..')
      // 确定性 + 幂等性
      expect(encodeSyncItemId(raw)).toBe(encoded)
      expect(encodeSyncItemId(encoded)).toBe(encoded)
      // 哈希截断键无法仅凭键名逆推，由解密 payload 还原
      expect(decodeSyncItemId(encoded)).toBeNull()
    }

    // 同前缀不同尾部绝不碰撞
    expect(encodeSyncItemId(longValidCharsA)).not.toBe(encodeSyncItemId(longValidCharsB))
    expect(encodeSyncItemId(longGithubUrlA)).not.toBe(encodeSyncItemId(longGithubUrlB))
    expect(encodeSyncItemId(longUnicodeA)).not.toBe(encodeSyncItemId(longUnicodeB))
    // 可读前缀保留域标识，纯中文退化为纯哈希形态
    expect(encodeSyncItemId(longGithubUrlA)).toContain('_h1_github-https-github-com-')
    expect(encodeSyncItemId(pureChineseLong)).toMatch(/^_h1_[0-9a-f]{32}$/)
  })

  it('畸形 _e1_ 编码串安全返回 null，历史未编码旧键原样透传', () => {
    expect(decodeSyncItemId('_e1_')).toBeNull()
    expect(decodeSyncItemId('_e1_abc_')).toBeNull()
    expect(decodeSyncItemId('_e1_abc_3')).toBeNull()
    expect(decodeSyncItemId('_e1_abc_zz')).toBeNull()
    expect(decodeSyncItemId('_e1_abc_3A')).toBeNull()
    expect(decodeSyncItemId('_e1__ff')).toBeNull()
    expect(decodeSyncItemId('_e1_bad:char')).toBeNull()
    expect(decodeSyncItemId('server:legacy-raw-id')).toBe('server:legacy-raw-id')
  })

  it('CONFIG_SYNC_COLLECTION_DOMAINS 从 CONFIG_SYNC_DOMAINS 单一真源动态派生，无遗漏全部集合域（#4912）', () => {
    expect(CONFIG_SYNC_COLLECTION_DOMAINS).toEqual(
      CONFIG_SYNC_DOMAINS.filter((domain) => domain !== 'settings'),
    )
    expect(CONFIG_SYNC_COLLECTION_DOMAINS).not.toContain('settings')
    for (const domain of [
      'memory',
      'secrets',
      'hosts-network',
      'tasks-board',
      'client-prefs',
    ] as const) {
      expect(CONFIG_SYNC_COLLECTION_DOMAINS).toContain(domain)
    }
    expect(new Set([...CONFIG_SYNC_CORE_DOMAINS, 'optional'])).toEqual(new Set(CONFIG_SYNC_DOMAINS))
  })
})

describe('sync action error routing', () => {
  const ALL_TARGETS: readonly SyncActionErrorTarget[] = [
    'master',
    ...CONFIG_SYNC_CORE_DOMAINS.map((key) => `domain:${key}` as const),
    ...CONFIG_SYNC_OPTIONAL_KEYS.map((key) => `domain:${key}` as const),
    'bot-personas-backup-only',
    'remote-bot-backups',
    'auto-trust-handoff',
    'require-executable-gate',
    'backend',
    'relay-push',
    'reset-vault',
    'onboarding-hero',
    'free-hero',
    'free-plugin-backend',
    'dialog-gate',
    'dialog-key',
    'dialog-conflict',
  ]

  it('routes every sync action to exactly one owning surface with no leaks to master or dialogs', () => {
    const cases: ReadonlyArray<readonly [string, SyncActionErrorTarget]> = [
      ['set-enabled', 'master'],
      ['sync-now', 'master'],
      ...CONFIG_SYNC_CORE_DOMAINS.map(
        (key) => [`domain:${key}`, `domain:${key}` as SyncActionErrorTarget] as const,
      ),
      ...CONFIG_SYNC_OPTIONAL_KEYS.map(
        (key) => [`domain:${key}`, `domain:${key}` as SyncActionErrorTarget] as const,
      ),
      ['bot-personas-backup-only', 'bot-personas-backup-only'],
      ['takeover:bot-1', 'remote-bot-backups'],
      ['auto-trust-handoff', 'auto-trust-handoff'],
      ['require-executable-gate', 'require-executable-gate'],
      ['set-backend', 'backend'],
      ['relay-push', 'relay-push'],
      ['reset-vault', 'reset-vault'],
      ['enable-fresh', 'onboarding-hero'],
      ['set-backend:own-relay', 'free-hero'],
      ['set-backend:plugin', 'free-plugin-backend'],
      ['resolve-gate', 'dialog-gate'],
      ['restore-code', 'dialog-key'],
      ['request-handoff', 'dialog-key'],
      ['approve-handoff', 'dialog-key'],
      ['reject-handoff', 'dialog-key'],
      ['get-recovery', 'dialog-key'],
      ['copy-recovery', 'dialog-key'],
      ['conflict:c-1', 'dialog-conflict'],
      ['snapshot:s-1', 'dialog-conflict'],
    ]

    const msg = 'saveConfig failed: disk full'
    for (const [action, expectedTarget] of cases) {
      expect(resolveSyncActionErrorTarget(action)).toBe(expectedTarget)
      const matchedTargets = ALL_TARGETS.filter(
        (target) => syncActionErrorForTarget(msg, action, target) === msg,
      )
      expect(matchedTargets).toEqual([expectedTarget])
    }

    // Empty or unknown actions never leak onto any surface.
    for (const unknown of [
      null,
      undefined,
      '',
      'unknown',
      'domain:unknown',
      'conflict:',
      'snapshot:',
      'takeover:',
    ]) {
      expect(resolveSyncActionErrorTarget(unknown)).toBeNull()
      for (const target of ALL_TARGETS) {
        expect(syncActionErrorForTarget(msg, unknown ?? null, target)).toBeNull()
      }
    }
    expect(syncActionErrorForTarget(null, 'sync-now', 'master')).toBeNull()
  })

  it('classifies only modal dialog actions as dialog-scoped errors', () => {
    for (const dialogAction of [
      'resolve-gate',
      'restore-code',
      'request-handoff',
      'approve-handoff',
      'reject-handoff',
      'get-recovery',
      'copy-recovery',
      'conflict:c-1',
      'snapshot:s-1',
    ]) {
      expect(isSyncDialogActionError(dialogAction)).toBe(true)
    }

    for (const pageAction of [
      'set-enabled',
      'sync-now',
      'domain:settings',
      'domain:botPersonas',
      'bot-personas-backup-only',
      'takeover:bot-1',
      'auto-trust-handoff',
      'require-executable-gate',
      'set-backend',
      'set-backend:own-relay',
      'set-backend:plugin',
      'relay-push',
      'reset-vault',
      'enable-fresh',
      null,
      undefined,
    ]) {
      expect(isSyncDialogActionError(pageAction)).toBe(false)
    }
  })
})

// 配置 E2EE 云同步页面状态机与多后端选择纯函数单元测试（覆盖 Free 全面解禁、自建 Relay 与第三方插件后端）。

import { describe, expect, it } from 'vitest'
import {
  buildSyncBackendOptions,
  CONFIG_SYNC_COLLECTION_DOMAINS,
  CONFIG_SYNC_CORE_DOMAINS,
  CONFIG_SYNC_DOMAINS,
  decodeSyncItemId,
  encodeSyncItemId,
  isConfiguredSyncBackendAvailable,
  isUsingOwnRelaySyncBackend,
  isUsingPluginSyncBackend,
  isValidSyncItemId,
  listInstalledPluginBackends,
  OFFICIAL_SYNC_BACKEND_ID,
  OWN_RELAY_SYNC_BACKEND_ID,
  resolveFreePluginBackendRowState,
  resolveSyncPageMode,
  shouldShowOnboardingBackendRow,
  SYNC_ENCODED_ITEM_ID_PREFIX,
  SYNC_HASHED_ITEM_ID_PREFIX,
  SYNC_ITEM_ID_MAX_LENGTH,
  SYNC_ITEM_ID_PATTERN,
  type ConfigSyncBackendOption,
  type ConfigSyncState,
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

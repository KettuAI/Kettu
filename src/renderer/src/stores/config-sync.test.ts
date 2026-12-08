// 配置 E2EE 云同步渲染层 Store 派生状态、格式化与三大弹窗交互纯函数单元测试。

import { describe, expect, it } from 'vitest'
import type { ConfigSyncState, PendingExecutableApproval } from '@shared/config-sync'
import {
  buildGateSubmitInput,
  computeQuotaPercent,
  createInitialGateSelection,
  describeAgeBucket,
  formatKeyFingerprint,
  formatQuotaSummary,
  isHighRiskPermission,
  pickActiveConflict,
  resolveKeyDialogMode,
  resolveSyncPageMode,
  splitRecoverySegments,
  summarizePendingApprovals,
  toggleGateSelection,
} from './config-sync'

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
    backendId: 'kettu-cloud',
    availableBackends: [
      { id: 'kettu-cloud', name: 'Kettu Cloud', kind: 'official', requiresPro: true },
    ],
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

describe('配置云同步设置页三态推导与格式化', () => {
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
    // Free 账号启用社区第三方插件后端时进入管理态
    expect(
      resolveSyncPageMode(
        makeState({
          plan: 'free',
          enabled: true,
          keyInitialized: true,
          backendId: 'plugin-webdav',
          availableBackends: [
            { id: 'kettu-cloud', name: 'Kettu Cloud', kind: 'official', requiresPro: true },
            { id: 'plugin-webdav', name: 'WebDAV Sync', kind: 'plugin' },
          ],
        }),
      ),
    ).toBe('active')
  })

  it('能正确格式化指纹、密文库配额与 256-bit 恢复码分段', () => {
    expect(formatKeyFingerprint('8f2a1122334491c4')).toBe('kt-8f2a…91c4')
    expect(formatKeyFingerprint('kt-8f2a1122334491c4')).toBe('kt-8f2a…91c4')
    expect(formatKeyFingerprint(null)).toBe('—')

    expect(computeQuotaPercent(0, 20 * 1024 * 1024 * 1024)).toBe(0)
    expect(computeQuotaPercent(1_500_000, 20 * 1024 * 1024 * 1024)).toBe(2)
    expect(computeQuotaPercent(10 * 1024 * 1024 * 1024, 20 * 1024 * 1024 * 1024)).toBe(50)
    expect(formatQuotaSummary(1_500_000, 20 * 1024 * 1024 * 1024)).toBe('1.4 MB / 20 GB')

    expect(splitRecoverySegments('KTSK-7N4P-9W2K-4X8M')).toEqual(['KTSK', '7N4P', '9W2K', '4X8M'])
    expect(splitRecoverySegments('ignored', ['KTSK', 'ABCD'])).toEqual(['KTSK', 'ABCD'])
  })

  it('能正确按时间差归类相对时间桶', () => {
    const now = 1_700_000_000_000
    expect(describeAgeBucket(null, now)).toEqual({ kind: 'none' })
    expect(describeAgeBucket(now - 20_000, now)).toEqual({ kind: 'justNow' })
    expect(describeAgeBucket(now - 5 * 60_000, now)).toEqual({ kind: 'minutes', count: 5 })
    expect(describeAgeBucket(now - 3 * 3_600_000, now)).toEqual({ kind: 'hours', count: 3 })
    expect(describeAgeBucket(now - 2 * 86_400_000, now)).toEqual({ kind: 'days', count: 2 })
  })
})

describe('三大原生弹窗状态机辅助函数', () => {
  const sampleGateItems: PendingExecutableApproval[] = [
    {
      id: 'mcp:postgres-readonly',
      kind: 'mcp_stdio',
      domain: 'mcp',
      itemId: 'postgres-readonly',
      sourceDevice: '公司 MacBook Pro',
      summary: 'Local stdio MCP "postgres-readonly"',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-postgres'],
      checksum: 'h1',
      status: 'pending',
      createdAt: 1000,
      updatedAt: 1000,
    },
    {
      id: 'plugins:dev-tunnel',
      kind: 'plugin_code',
      domain: 'plugins',
      itemId: 'dev-tunnel',
      sourceDevice: '公司 MacBook Pro',
      summary: 'Plugin "dev-tunnel"',
      permissions: ['remote.stream', 'remote.forward', 'remote.hosts'],
      checksum: 'h2',
      status: 'pending',
      createdAt: 1000,
      updatedAt: 1000,
    },
    {
      id: 'workflows:release-check',
      kind: 'workflow',
      domain: 'workflows',
      itemId: 'release-check',
      sourceDevice: '家里 Mac Studio',
      summary: 'Workflow "release-check"',
      checksum: 'h3',
      status: 'pending',
      createdAt: 1000,
      updatedAt: 1000,
    },
  ]

  it('S6 可执行资产门禁默认全选、支持反选并仅提交已勾选项', () => {
    expect(summarizePendingApprovals(sampleGateItems)).toEqual({
      total: 3,
      mcp: 1,
      plugin: 1,
      workflow: 1,
      sources: ['公司 MacBook Pro', '家里 Mac Studio'],
    })

    const initial = createInitialGateSelection(sampleGateItems)
    expect(initial.size).toBe(3)

    const toggled = toggleGateSelection(initial, 'plugins:dev-tunnel')
    expect(toggled.has('plugins:dev-tunnel')).toBe(false)
    expect(toggled.size).toBe(2)

    expect(buildGateSubmitInput(sampleGateItems, toggled, 'approve')).toEqual({
      approveIds: ['mcp:postgres-readonly', 'workflows:release-check'],
      rejectIds: [],
    })
    expect(buildGateSubmitInput(sampleGateItems, toggled, 'reject')).toEqual({
      approveIds: [],
      rejectIds: ['mcp:postgres-readonly', 'workflows:release-check'],
    })
  })

  it('高危权限标签识别准确', () => {
    expect(isHighRiskPermission('remote.stream')).toBe(true)
    expect(isHighRiskPermission('remote.forward')).toBe(true)
    expect(isHighRiskPermission('remote.hosts')).toBe(false)
  })

  it('主密钥弹窗与冲突对比弹窗状态推导准确', () => {
    expect(resolveKeyDialogMode(makeState({ keyInitialized: false }), 'recovery')).toBe('restore')
    expect(
      resolveKeyDialogMode(
        makeState({
          handoff: {
            requestId: 'h1',
            direction: 'incoming',
            peerDeviceId: 'dev-air',
            peerDeviceName: 'MacBook Air',
            viaLabel: 'Noise',
            sasCode: '482 917',
            createdAt: 1,
            expiresAt: 2,
            status: 'pending',
          },
        }),
        'handoff',
      ),
    ).toBe('recovery')

    const conflict = {
      id: 'c1',
      domain: 'commands-roles' as const,
      itemId: 'command:ship',
      title: '/ship.md',
      detectedAt: 100,
      localUpdatedAt: 90,
      remoteUpdatedAt: 95,
      localDeviceName: 'Mac Studio',
      remoteDeviceName: '家里 Mac',
      localPreview: 'local',
      remotePreview: 'remote',
    }
    expect(pickActiveConflict([], null)).toBeNull()
    expect(pickActiveConflict([conflict], null)?.id).toBe('c1')
    expect(pickActiveConflict([conflict], 'missing')?.id).toBe('c1')
  })
})

// 端口隧道与流式文件收件箱渲染层纯函数与远程主机只读安全边界单元测试。

import { describe, expect, it } from 'vitest'
import { DEFAULT_REMOTE_INBOX_SETTINGS } from '@shared/settings'
import {
  formatInboxDirDisplay,
  formatStorageBytes,
  groupActiveUserForwards,
  INBOX_MIN_FREE_PRESETS,
  isRemoteDataReadOnly,
  resolveRemoteDataSnapshot,
} from './remote-data-services'

describe('端口隧道与文件收件箱状态辅助函数', () => {
  it('严格判定远程主机只读边界（仅本机桌面可编辑）', () => {
    expect(isRemoteDataReadOnly(false, null)).toBe(false)
    expect(isRemoteDataReadOnly(false, 'host-linux-1')).toBe(true)
    expect(isRemoteDataReadOnly(true, null)).toBe(true)
    expect(isRemoteDataReadOnly(true, 'host-linux-1')).toBe(true)
  })

  it('按来源设备聚合活跃端口隧道并去重相同回环端点', () => {
    const grouped = groupActiveUserForwards([
      {
        id: 't1',
        deviceId: 'dev-1',
        deviceName: 'MacBook Air',
        host: '127.0.0.1',
        port: 5173,
        via: 'relay',
        openedAt: 1000,
      },
      {
        id: 't2',
        deviceId: 'dev-1',
        deviceName: 'MacBook Air',
        host: '127.0.0.1',
        port: 5432,
        via: 'relay',
        openedAt: 1100,
      },
      {
        id: 't3',
        deviceId: 'dev-1',
        deviceName: 'MacBook Air',
        host: '127.0.0.1',
        port: 5173,
        via: 'relay',
        openedAt: 1200,
      },
      {
        id: 't4',
        deviceId: 'dev-2',
        deviceName: 'iPad Pro',
        host: '::1',
        port: 3000,
        via: 'direct',
        openedAt: 1300,
      },
    ])

    expect(grouped).toEqual([
      {
        deviceId: 'dev-1',
        deviceName: 'MacBook Air',
        via: 'relay',
        endpoints: ['127.0.0.1:5173', '127.0.0.1:5432'],
      },
      {
        deviceId: 'dev-2',
        deviceName: 'iPad Pro',
        via: 'direct',
        endpoints: ['::1:3000'],
      },
    ])
  })

  it('正确格式化路径折叠、容量单位与磁盘保护预设档位', () => {
    expect(formatInboxDirDisplay('/Users/alice/Downloads/Kettu Drop')).toBe(
      '~/Downloads/Kettu Drop',
    )
    expect(formatInboxDirDisplay('/home/dev/Workspace/DropBox')).toBe('~/Workspace/DropBox')
    expect(formatInboxDirDisplay('   ')).toBe('~/Downloads/Kettu Drop')

    expect(formatStorageBytes(512)).toBe('512 B')
    expect(formatStorageBytes(512 * 1024 * 1024)).toBe('512 MB')
    expect(formatStorageBytes(142 * 1024 * 1024 * 1024)).toBe('142 GB')
    expect(formatStorageBytes(null)).toBe('0 B')

    expect(INBOX_MIN_FREE_PRESETS.map((p) => p.label)).toEqual([
      '256 MB',
      '512 MB',
      '1 GB',
      '2 GB',
      '5 GB',
    ])
    expect(
      INBOX_MIN_FREE_PRESETS.some((p) => p.bytes === DEFAULT_REMOTE_INBOX_SETTINGS.minFreeBytes),
    ).toBe(true)
  })

  it('在远端只读模式下屏蔽本机实时隧道和最近接收记录，仅展示远端主机只读配置', () => {
    const localForwards = {
      enabled: true,
      activeTunnels: [
        {
          id: 't1',
          deviceId: 'dev-1',
          deviceName: 'MacBook Air',
          host: '127.0.0.1' as const,
          port: 5173,
          via: 'relay' as const,
          openedAt: 1000,
        },
      ],
    }
    const localInbox = {
      resolvedDir: '/Users/alice/Workspace/DropBox',
      defaultDir: '/Users/alice/Downloads/Kettu Drop',
      isCustomDir: true,
      freeBytes: 142 * 1024 * 1024 * 1024,
      requireConfirm: true,
      minFreeBytes: 2 * 1024 * 1024 * 1024,
      activeTransfers: 0,
      recent: [
        {
          transferId: 'tr-1',
          filename: 'app.apk',
          savedPath: '/Users/alice/Workspace/DropBox/app.apk',
          sizeBytes: 48_000_000,
          deviceId: 'dev-1',
          deviceName: 'Linux Build Host',
          receivedAt: 2000,
          sha256Verified: true,
        },
      ],
    }

    const localResult = resolveRemoteDataSnapshot({
      readOnly: false,
      allowUserForwardsSetting: true,
      inboxSetting: {
        dir: '/Users/alice/Workspace/DropBox',
        requireConfirm: true,
        minFreeBytes: 2 * 1024 * 1024 * 1024,
      },
      localUserForwards: localForwards,
      localInbox,
    })
    expect(localResult.userForwards.activeTunnels).toHaveLength(1)
    expect(localResult.inbox.recent).toHaveLength(1)

    const remoteResult = resolveRemoteDataSnapshot({
      readOnly: true,
      allowUserForwardsSetting: false,
      inboxSetting: {
        dir: '/srv/kettu-drop',
        requireConfirm: true,
        minFreeBytes: 512 * 1024 * 1024,
      },
      localUserForwards: localForwards,
      localInbox,
    })
    expect(remoteResult.userForwards.enabled).toBe(false)
    expect(remoteResult.userForwards.activeTunnels).toEqual([])
    expect(remoteResult.inbox.resolvedDir).toBe('/srv/kettu-drop')
    expect(remoteResult.inbox.freeBytes).toBeNull()
    expect(remoteResult.inbox.recent).toEqual([])
  })
})

// 本机端口隧道与流式文件收件箱实时状态 Store，及远程主机只读安全边界辅助纯函数。

import { create } from 'zustand'
import type { HostInboxStatus } from '@shared/remote/inbox'
import type { ActiveUserForwardTunnel, UserForwardsStatus } from '@shared/remote/user-forwards'
import type { RemoteInboxSettings } from '@shared/settings'

const MIB = 1024 * 1024
const GIB = 1024 * 1024 * 1024

/** 文件收件箱最低剩余磁盘空间保护预设档位（默认 512 MB）。 */
export const INBOX_MIN_FREE_PRESETS = [
  { bytes: 256 * MIB, label: '256 MB' },
  { bytes: 512 * MIB, label: '512 MB' },
  { bytes: 1 * GIB, label: '1 GB' },
  { bytes: 2 * GIB, label: '2 GB' },
  { bytes: 5 * GIB, label: '5 GB' },
] as const

export interface RemoteDataServicesStore {
  userForwards: UserForwardsStatus | null
  inbox: HostInboxStatus | null
  loaded: boolean
  busy: boolean
}

export const useRemoteDataServicesStore = create<RemoteDataServicesStore>()(() => ({
  userForwards: null,
  inbox: null,
  loaded: false,
  busy: false,
}))

/** 判定当前查看的远程访问页是否处于远端只读安全边界（Web 端或查看其他配对主机）。 */
export function isRemoteDataReadOnly(isWebClient: boolean, hostId: string | null): boolean {
  return isWebClient || hostId !== null
}

/** 格式化字节容量，保留简洁可读的单位（B / KB / MB / GB / TB）。 */
export function formatStorageBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '0 B'
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 1
  const text = value.toFixed(decimals).replace(/\.0$/, '')
  return `${text} ${units[idx]}`
}

/** 将本机绝对路径中的用户主目录前缀折叠为 `~` 便于设置页紧凑显示。 */
export function formatInboxDirDisplay(dir: string): string {
  const normalized = dir.trim()
  if (!normalized) return '~/Downloads/Kettu Drop'
  const unixHome = normalized.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/)
  if (unixHome) return `~${unixHome[1] ?? ''}`
  return normalized
}

/** 按来源设备分组汇总活跃端口隧道，便于单行展示来源设备、通道与端口芯片。 */
export interface GroupedUserForwards {
  deviceId: string
  deviceName: string
  via: 'direct' | 'relay'
  endpoints: string[]
}

export function groupActiveUserForwards(
  tunnels: readonly ActiveUserForwardTunnel[],
): GroupedUserForwards[] {
  const byDevice = new Map<string, GroupedUserForwards>()
  for (const tunnel of tunnels) {
    const endpoint = `${tunnel.host}:${tunnel.port}`
    const existing = byDevice.get(tunnel.deviceId)
    if (existing) {
      if (!existing.endpoints.includes(endpoint)) existing.endpoints.push(endpoint)
      continue
    }
    byDevice.set(tunnel.deviceId, {
      deviceId: tunnel.deviceId,
      deviceName: tunnel.deviceName,
      via: tunnel.via,
      endpoints: [endpoint],
    })
  }
  return [...byDevice.values()]
}

/** 根据当前设置与主进程实时快照合成渲染层安全展示数据（远端只读时自动回退设置快照）。 */
export function resolveRemoteDataSnapshot(params: {
  readOnly: boolean
  allowUserForwardsSetting: boolean
  inboxSetting: RemoteInboxSettings
  localUserForwards: UserForwardsStatus | null
  localInbox: HostInboxStatus | null
}): {
  userForwards: UserForwardsStatus
  inbox: HostInboxStatus
} {
  if (!params.readOnly && params.localUserForwards && params.localInbox) {
    return {
      userForwards: {
        ...params.localUserForwards,
        enabled: params.allowUserForwardsSetting,
      },
      inbox: {
        ...params.localInbox,
        requireConfirm: params.inboxSetting.requireConfirm,
        minFreeBytes: params.inboxSetting.minFreeBytes,
      },
    }
  }
  const customDir = params.inboxSetting.dir?.trim() || null
  const defaultDir = '~/Downloads/Kettu Drop'
  return {
    userForwards: {
      enabled: params.allowUserForwardsSetting,
      activeTunnels: [],
    },
    inbox: {
      resolvedDir: customDir ?? defaultDir,
      defaultDir,
      isCustomDir: customDir !== null,
      freeBytes: null,
      requireConfirm: params.inboxSetting.requireConfirm,
      minFreeBytes: params.inboxSetting.minFreeBytes,
      activeTransfers: 0,
      recent: [],
    },
  }
}

let initialized = false

/** 在应用启动时订阅本机端口隧道与文件收件箱状态变更。 */
export async function initRemoteDataServices(): Promise<void> {
  if (initialized) return
  initialized = true
  window.kettu.remote.onUserForwardsChanged((userForwards) => {
    useRemoteDataServicesStore.setState({ userForwards, loaded: true })
  })
  window.kettu.remote.onInboxChanged((inbox) => {
    useRemoteDataServicesStore.setState({ inbox, loaded: true })
  })
  await refreshRemoteDataServices()
}

/** 主动拉取一次本机端口隧道与文件收件箱最新状态。 */
export async function refreshRemoteDataServices(): Promise<void> {
  try {
    const [userForwards, inbox] = await Promise.all([
      window.kettu.remote.userForwardsStatus(),
      window.kettu.remote.inboxStatus(),
    ])
    useRemoteDataServicesStore.setState({ userForwards, inbox, loaded: true })
  } catch (error) {
    console.warn('读取端口隧道与文件收件箱状态失败', error)
    useRemoteDataServicesStore.setState({ loaded: true })
  }
}

/** 一键断开本机全部活跃端口隧道。 */
export async function disconnectAllLocalForwards(): Promise<void> {
  useRemoteDataServicesStore.setState({ busy: true })
  try {
    const userForwards = await window.kettu.remote.disconnectAllUserForwards()
    useRemoteDataServicesStore.setState({ userForwards, loaded: true })
  } finally {
    useRemoteDataServicesStore.setState({ busy: false })
  }
}

/** 弹出系统目录选择器修改本机文件收件箱目录。 */
export async function chooseLocalInboxDir(): Promise<HostInboxStatus | null> {
  useRemoteDataServicesStore.setState({ busy: true })
  try {
    const next = await window.kettu.remote.chooseInboxDir()
    if (next) useRemoteDataServicesStore.setState({ inbox: next, loaded: true })
    return next
  } finally {
    useRemoteDataServicesStore.setState({ busy: false })
  }
}

/** 在系统文件管理器中打开本机文件收件箱目录。 */
export async function openLocalInboxDir(): Promise<void> {
  await window.kettu.remote.openInboxDir()
}

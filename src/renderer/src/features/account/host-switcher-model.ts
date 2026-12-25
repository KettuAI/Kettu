// 侧边栏顶部 HostSwitcher 的展示模式、连接态指标、单机/多机状态与菜单结构纯逻辑。

import {
  findHostWorkspace,
  resolveWorkspaceMemberNames,
  workspaceFilterOf,
  type HostWorkspace,
} from '@shared/host-workspaces'
import type { Platform } from '@shared/platform'
import { isHostOnline, type HostConnection } from '@shared/remote/hosts'
import type { WebHost } from '@renderer/stores/web-host'
import { ONLINE_HOSTS, THIS_COMPUTER } from '@renderer/stores/view'
import { chosenHost } from './model'

export type HostSwitcherMode = 'hidden' | 'hosted-readonly' | 'desktop-single' | 'desktop-multi'
export type HostDotState = 'online' | 'connecting'
export type HostNoteKind = 'connecting' | 'offline'

export interface HostConnectionIndicator {
  /** 图标角标状态点：在线显示绿点、连接中显示脉冲黄点、离线或未知不显示。 */
  dotState?: HostDotState
  /** 行尾紧凑状态短注类型：连接中或离线时展示，在线时不增加行内文字噪音。 */
  noteKind?: HostNoteKind
  /** 主机是否处于离线或已停止等不可达状态（用于降低图标与名称透明度）。 */
  away: boolean
  /** 主机是否正在建立连接。 */
  connecting: boolean
}

export interface HostedHostBadgeState {
  /** 顶部展示的主机名称（优先远端主机名，缺失或空白时回退本机兜底文案）。 */
  name: string
  /** 远端主机的操作系统标识；握手完成前为空字符串以显示通用电脑图标。 */
  platform: string
  /** 连接态视觉指标（角标点、短注类型与离线态）。 */
  indicator: HostConnectionIndicator
  /** 悬停提示与状态说明（存在连接态文案时拼接为“主机名 · 状态”）。 */
  title: string
}

export interface DesktopSwitcherHostSummary {
  id: string
  name: string
  platform: Platform
  connection: HostConnection
}

export interface DesktopSwitcherState<T extends DesktopSwitcherHostSummary> {
  /** 是否处于多机模式（至少已配置一台远端主机）。 */
  isMultiHost: boolean
  /**
   * 当前生效的主机选择值：
   * - 单机模式固定为 `THIS_COMPUTER`，忽略默认 `null`、`ONLINE_HOSTS` 或失效远端 ID；
   * - 多机模式按 `chosenHost(filter, hostIds)` 解析（可为 `null`、`ONLINE_HOSTS`、`THIS_COMPUTER` 或远端 ID）。
   */
  value: string | null
  /** 当前选中的远端主机；单机模式、选本机、选工作区、选全部电脑或选在线电脑时为 null。 */
  selectedRemote: T | null
  /** Active saved workspace when a workspace filter is selected and has paired members. */
  selectedWorkspace: HostWorkspace | null
  /** Display names of the active workspace's paired members (for button tooltip). */
  workspaceMemberNames: string[]
  /** 按钮是否处于“全部电脑”汇总态（仅多机且 `value === null`）。 */
  isAllSelected: boolean
  /** 按钮是否处于“在线电脑”动态筛选态（仅多机且 `value === ONLINE_HOSTS`）。 */
  isOnlineSelected: boolean
  /** 当前在线电脑数量（本机恒在线，加上 `connection.state === 'online'` 的远端主机数）。 */
  onlineHostCount: number
  /** 当前在线电脑名称列表（本机在前，其余按传入远端顺序排列，供顶栏 tooltip 展示）。 */
  onlineHostNames: string[]
  /** 按钮展示名称。 */
  name: string
  /** 按钮展示的操作系统平台；“全部电脑”与“在线电脑”态返回 null（改用汇总图标）。 */
  platform: Platform | null
  /** 按钮连接态指标（选远端主机时反映连接态；选在线电脑时显示在线绿点；本机与全部电脑静默）。 */
  indicator: HostConnectionIndicator
}

export type DesktopHostMenuEntry<T extends DesktopSwitcherHostSummary> =
  | {
      kind: 'self'
      checked: boolean
      shortcut?: string
      /** 仅多机模式需要点击切换回本机；单机模式点击仅关闭菜单，不改写持久化的 hostFilter。 */
      selectable: boolean
    }
  | {
      kind: 'remote'
      host: T
      checked: boolean
      shortcut?: string
      indicator: HostConnectionIndicator
    }
  | {
      kind: 'workspaces-heading'
      divider: true
    }
  | {
      kind: 'workspace'
      workspace: HostWorkspace
      memberNames: string[]
      checked: boolean
      disabled: boolean
    }
  | {
      kind: 'manage-workspaces'
      divider: false
    }
  | {
      kind: 'new-workspace'
      divider: true
    }
  | {
      kind: 'all'
      checked: boolean
      totalHosts: number
      divider: true
    }
  | {
      kind: 'online'
      checked: boolean
      onlineHosts: number
      totalHosts: number
      divider: false
    }
  | {
      kind: 'add'
      divider: true
    }

const IDLE_INDICATOR: HostConnectionIndicator = { away: false, connecting: false }
const ONLINE_FILTER_INDICATOR: HostConnectionIndicator = {
  dotState: 'online',
  away: false,
  connecting: false,
}

/**
 * 解析侧边栏顶部 HostSwitcher 的展示模式：
 * - 直连 / 自托管中继 Web 端（`isWeb && !isHosted`）：隐藏，避免与底栏主机名重复；
 * - 只有一台电脑的托管 Web 端：只读主机标识（主机名 + OS 图标 + 连接态）；多台时由底部电脑栏切换；
 * - 单机桌面端（`!isWeb && otherHostCount === 0`）：常驻轻量单机切换器；
 * - 多机桌面端（`!isWeb && otherHostCount > 0`）：完整多机切换器。
 */
export function resolveHostSwitcherMode({
  isWeb,
  isHosted,
  otherHostCount,
}: {
  isWeb: boolean
  isHosted: boolean
  otherHostCount: number
}): HostSwitcherMode {
  if (isWeb) return isHosted && otherHostCount === 0 ? 'hosted-readonly' : 'hidden'
  return otherHostCount > 0 ? 'desktop-multi' : 'desktop-single'
}

/** 根据远端主机连接状态计算角标圆点、行尾短注类型与不可达标记。 */
export function resolveHostConnectionIndicator(
  connection: HostConnection | null | undefined,
): HostConnectionIndicator {
  if (!connection) return IDLE_INDICATOR
  const connecting = connection.state === 'connecting'
  const away = connection.state !== 'online' && !connecting
  return {
    dotState: connecting ? 'connecting' : away ? undefined : 'online',
    noteKind: connecting ? 'connecting' : away ? 'offline' : undefined,
    away,
    connecting,
  }
}

/** 解析托管 Web 端顶部只读主机标识的展示数据。 */
export function resolveHostedHostBadge({
  host,
  fallbackName,
  statusText,
}: {
  host: Pick<WebHost, 'name' | 'platform' | 'connection'> | null
  fallbackName: string
  statusText: string
}): HostedHostBadgeState {
  const name = host?.name.trim() || fallbackName
  const platform = host?.platform ?? ''
  const indicator = resolveHostConnectionIndicator(host?.connection)
  const trimmedStatus = statusText.trim()
  return {
    name,
    platform,
    indicator,
    title: trimmedStatus ? `${name} · ${trimmedStatus}` : name,
  }
}

/** 解析桌面端 HostSwitcher 顶部按钮状态（覆盖单机轻量态、多机单选、全部电脑与在线电脑态）。 */
export function resolveDesktopSwitcherState<T extends DesktopSwitcherHostSummary>({
  hosts,
  filter,
  workspaces = [],
  selfName,
  localPlatform,
  allHostsLabel,
  onlineHostsLabel,
}: {
  hosts: readonly T[]
  filter: string | null
  workspaces?: readonly HostWorkspace[]
  selfName: string
  localPlatform: Platform
  allHostsLabel: string
  onlineHostsLabel: (count: number) => string
}): DesktopSwitcherState<T> {
  const onlineRemotes = hosts.filter((host) => isHostOnline(host.connection))
  const onlineHostNames = [selfName, ...onlineRemotes.map((host) => host.name)]
  const onlineHostCount = onlineHostNames.length
  const isMultiHost = hosts.length > 0
  if (!isMultiHost) {
    return {
      isMultiHost: false,
      value: THIS_COMPUTER,
      selectedRemote: null,
      selectedWorkspace: null,
      workspaceMemberNames: [],
      isAllSelected: false,
      isOnlineSelected: false,
      onlineHostCount,
      onlineHostNames,
      name: selfName,
      platform: localPlatform,
      indicator: IDLE_INDICATOR,
    }
  }
  const value = chosenHost(
    filter,
    hosts.map((host) => host.id),
    workspaces,
  )
  const selectedWorkspace = findHostWorkspace(workspaces, value)
  const workspaceMemberNames = selectedWorkspace
    ? resolveWorkspaceMemberNames(selectedWorkspace, selfName, hosts)
    : []
  const selectedRemote = hosts.find((host) => host.id === value) ?? null
  const isAllSelected = value === null
  const isOnlineSelected = value === ONLINE_HOSTS
  const isAggregate = isAllSelected || isOnlineSelected || selectedWorkspace !== null
  return {
    isMultiHost: true,
    value,
    selectedRemote,
    selectedWorkspace,
    workspaceMemberNames,
    isAllSelected,
    isOnlineSelected,
    onlineHostCount,
    onlineHostNames,
    name: selectedWorkspace
      ? selectedWorkspace.name
      : isAllSelected
        ? allHostsLabel
        : isOnlineSelected
          ? onlineHostsLabel(onlineHostCount)
          : (selectedRemote?.name ?? selfName),
    platform: isAggregate ? null : (selectedRemote?.platform ?? localPlatform),
    indicator: isOnlineSelected
      ? ONLINE_FILTER_INDICATOR
      : selectedRemote
        ? resolveHostConnectionIndicator(selectedRemote.connection)
        : IDLE_INDICATOR,
  }
}

/** Builds the desktop HostSwitcher menu structure with hosts, workspaces, aggregate views, and Add host. */
export function buildDesktopHostMenuPlan<T extends DesktopSwitcherHostSummary>({
  hosts,
  value,
  workspaces = [],
  selfName = '',
}: {
  hosts: readonly T[]
  value: string | null
  workspaces?: readonly HostWorkspace[]
  selfName?: string
}): DesktopHostMenuEntry<T>[] {
  const isMultiHost = hosts.length > 0
  if (!isMultiHost) {
    return [
      { kind: 'self', checked: true, selectable: false },
      { kind: 'add', divider: true },
    ]
  }
  const onlineHosts = 1 + hosts.filter((host) => isHostOnline(host.connection)).length
  const totalHosts = hosts.length + 1
  const workspaceEntries: DesktopHostMenuEntry<T>[] =
    workspaces.length > 0
      ? [
          { kind: 'workspaces-heading', divider: true },
          ...workspaces.map((workspace): DesktopHostMenuEntry<T> => {
            const memberNames = resolveWorkspaceMemberNames(workspace, selfName, hosts)
            return {
              kind: 'workspace',
              workspace,
              memberNames,
              checked: value === workspaceFilterOf(workspace.id),
              disabled: memberNames.length === 0,
            }
          }),
          { kind: 'manage-workspaces', divider: false },
        ]
      : [{ kind: 'new-workspace', divider: true }]
  return [
    {
      kind: 'self',
      checked: value === THIS_COMPUTER,
      shortcut: 'Mod+1',
      selectable: true,
    },
    ...hosts.map((host, index): DesktopHostMenuEntry<T> => {
      const indicator = resolveHostConnectionIndicator(host.connection)
      return {
        kind: 'remote',
        host,
        checked: value === host.id,
        // 离线或连接中时仍支持按 Mod+N 切换，但菜单行不再标注该快捷键。
        shortcut:
          index < 8 && !indicator.away && !indicator.connecting ? `Mod+${index + 2}` : undefined,
        indicator,
      }
    }),
    ...workspaceEntries,
    {
      kind: 'all',
      checked: value === null,
      totalHosts,
      divider: true,
    },
    {
      kind: 'online',
      checked: value === ONLINE_HOSTS,
      onlineHosts,
      totalHosts,
      divider: false,
    },
    { kind: 'add', divider: true },
  ]
}

/**
 * 解析菜单展开时按下的 `Mod+1..9` 目标主机：
 * 单机模式下禁用数字快捷键，返回 undefined；多机模式映射到 `[本机, ...远端主机]`。
 */
export function resolveHostShortcutChoice(
  code: string,
  hosts: readonly Pick<DesktopSwitcherHostSummary, 'id'>[],
): string | undefined {
  if (hosts.length === 0) return undefined
  const digit = /^Digit([1-9])$/.exec(code)?.[1]
  if (!digit) return undefined
  return [THIS_COMPUTER, ...hosts.map((host) => host.id)][Number(digit) - 1]
}

// Tier 2 QuickJS 插件远程数据原语共享契约：
// - `remote.hosts.list`、`remote.forward.*`、`remote.inbox.*`、`remote.stream.send` 及 `remote.message` 事件；
// - 用于 `agent-host ↔ main ↔ remote-host` 跨进程控制协议的类型安全桥接定义。

import type { Platform } from './platform'

/** Maximum payload size (10 MiB) a plugin may deliver via `remote.inbox.send`, matching `PluginFiles`. */
export const PLUGIN_REMOTE_INBOX_MAX_BYTES = 10 * 1024 * 1024

/** Tier 2 插件入站跨机消息事件名，同时作为持有 `remote.stream` 权限插件的激活触发器。 */
export const PLUGIN_REMOTE_MESSAGE_EVENT = 'remote.message'

/** `remote.hosts.list` 返回的最小已配对主机摘要（严格脱敏，不含地址、端口、密钥或令牌）。 */
export interface PluginRemoteHostSummary {
  id: string
  name: string
  platform: Platform | string
  online: boolean
  isSelf?: boolean
}

/** `remote.forward.listPorts` 返回的目标主机回环监听端口脱敏条目。 */
export interface PluginRemotePortSummary {
  port: number
  processName?: string
  protocol?: string
}

/** `remote.forward.open` 与 `remote.forward.list` 返回的受控端口隧道句柄。 */
export interface PluginRemoteForwardTunnel {
  id: string
  hostId: string
  localHost: '127.0.0.1'
  localPort: number
  remotePort: number
  createdAt: number
}

/** `remote.inbox.status` 返回的最近接收文件脱敏摘要（不暴露本机完整绝对路径）。 */
export interface PluginRemoteInboxRecentItem {
  transferId: string
  fileName: string
  sizeBytes: number
  fromDeviceId: string
  fromDeviceName: string
  receivedAt: number
  sha256Verified: boolean
}

/** `remote.inbox.status` 返回的本机收件箱配置摘要。 */
export interface PluginRemoteInboxStatus {
  /** 目录展示路径（已将用户主目录折叠为 `~`）。 */
  displayDir: string
  /** 是否开启接收前人工确认。 */
  requireConfirm: boolean
  /** 所在卷剩余可用磁盘空间（字节），无法探测时为 null。 */
  freeBytes: number | null
  /** 最低剩余磁盘空间保护阈值（字节）。 */
  minFreeBytes: number
  /** 最近成功接收并校验通过的文件摘要列表。 */
  recent: PluginRemoteInboxRecentItem[]
}

/** `remote.inbox.send` 返回的文件投递结果。 */
export interface PluginRemoteInboxSendResult {
  transferId: string
  fileName: string
  sizeBytes: number
  sha256: string
  status: 'completed' | 'rejected' | 'pending'
}

/** 入站 `remote.message` 事件载荷。 */
export interface PluginRemoteMessageEvent {
  fromHostId: string
  channel: string
  payload: unknown
}

/** 跨进程桥接的插件远程数据调用请求。 */
export type PluginRemoteCall =
  | { kind: 'hosts.list' }
  | { kind: 'forward.listPorts'; hostId: string }
  | { kind: 'forward.open'; hostId: string; remotePort: number; localPort?: number }
  | { kind: 'forward.close'; tunnelId: string }
  | { kind: 'forward.list' }
  | { kind: 'inbox.status' }
  | { kind: 'inbox.send'; hostId: string; fileName: string; dataBase64: string }
  | { kind: 'stream.send'; hostId: string; channel: string; payload: unknown }

/** 跨进程桥接的插件远程数据调用应答。 */
export type PluginRemoteAnswer =
  { ok: true; result: unknown } | { ok: false; code: string; message: string }

// Tier 3 客户端原生插件的共享数据模型：
// 描述本机桌面端按需装卸的原生程序（如 macOS 灵动岛、后续的 Mobile Devices / Computer Use
// 以及社区签名原生插件），涵盖清单条目、Ed25519 签名发版清单、安装态、运行态与聚合记录。

import type { Platform } from './platform'

/** 首个官方 Tier 3 客户端原生插件：macOS 灵动岛（Dynamic Island）。 */
export const DYNAMIC_ISLAND_PLUGIN_ID = 'sh.kettu.dynamic-island' as const

/** The protocol conversion sidecar, downloaded only when a provider needs conversion. */
export const PROTOCOL_BRIDGE_PLUGIN_ID = 'sh.kettu.protocol-bridge' as const

/** 已内置识别的客户端原生插件 ID（仍向后续官方与社区签名插件保持开放）。 */
export type KnownNativePluginId = typeof DYNAMIC_ISLAND_PLUGIN_ID | typeof PROTOCOL_BRIDGE_PLUGIN_ID

/** 客户端原生插件唯一标识（反向域名风格，例如 `sh.kettu.dynamic-island`）。 */
export type NativePluginId = KnownNativePluginId | (string & {})

/** 原生插件 ID 合法格式：点分或连字符分隔的小写字母/数字段，禁止路径穿越字符。 */
export const NATIVE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9.-]{1,126}[a-z0-9]$/

/** 客户端原生插件支持的目标操作系统。 */
export type NativePluginPlatform = 'darwin' | 'win32' | 'linux'

/** 客户端原生插件支持的目标 CPU 架构。 */
export type NativePluginArch = 'arm64' | 'x64'

/** 多语言本地化文案。 */
export interface NativePluginLocaleText {
  title: string
  description: string
  /** 简短一句话摘要，用于列表与页头展示。 */
  summary?: string
}

/** 原生插件二进制的多线路下载地址。 */
export interface NativePluginDownloadUrls {
  /** Kettu 下载服务 / CNB 加速镜像地址（自动线路优先使用）。 */
  mirror?: string
  /** GitHub Release 官方地址（回退线路及仅 GitHub / 本地模式专用）。 */
  github?: string
  /** 开发者直连 HTTPS 地址（仅在社区签名条目等场景作为补充来源）。 */
  direct?: string
}

/** 初始 stdio 握手消息类型：受管 Tier 3 原生子进程启动后由宿主下发的首条帧。 */
export const NATIVE_PLUGIN_HANDSHAKE_TYPE = 'kettu.handshake' as const

/** 受管 Tier 3 原生子进程启动时通过 stdio 收到的初始握手帧（绝不经由环境变量或命令行参数下发）。 */
export interface NativePluginHandshakeFrame {
  type: typeof NATIVE_PLUGIN_HANDSHAKE_TYPE
  protocolVersion: number
  pluginId: NativePluginId
  /** 仅当原生插件声明流总线能力或 `remote.stream` 权限时下发本地套接字路径与一次性 32 字节令牌。 */
  streamBus?: {
    socketPath: string
    /** 32 字节一次性会话令牌的 64 位小写十六进制编码。 */
    tokenHex: string
    protocolVersion: number
  }
}

/** 签名发版清单中的单个 Tier 3 原生插件条目。 */
export interface NativePluginManifestEntry {
  id: NativePluginId
  name: string
  version: string
  /** 发布者标识，例如 `@kettu-labs`。 */
  publisher: string
  /** 是否为官方发布。 */
  official: boolean
  /** 运行档位，客户端原生插件固定为 3。 */
  runtimeTier: 3
  /** 插件分类，例如 `desktop`、`hardware`、`automation`、`voice`。 */
  category: string
  /** 是否支持在无头守护进程运行（缺省或 false 仅限桌面 GUI，true 可在桌面端与守护进程运行）。 */
  headless?: boolean
  /** 是否声明使用本地二进制数据面流总线套接字。 */
  streamBus?: boolean
  /** 插件声明的权限列表（例如 `remote.stream`、`remote.hosts`）。 */
  permissions?: string[]
  /** 允许安装与显示的操作系统列表；非列表平台自动过滤。 */
  platforms: NativePluginPlatform[]
  /** 可选 CPU 架构限制；省略表示全架构通用（如 macOS Universal 二进制）。 */
  arches?: NativePluginArch[]
  /** 可执行文件名（严禁包含路径分隔符或相对路径）。 */
  binaryName: string
  /** 二进制精确字节数，用于下载限额与落盘前核验。 */
  sizeBytes: number
  /** 二进制完整 SHA-256 十六进制摘要（64 位小写 hex）。 */
  sha256: string
  /** 双线路或多线路下载地址。 */
  urls: NativePluginDownloadUrls
  /** 插件支持的最低本地 IPC 协议版本。 */
  minProtocolVersion: number
  /** 插件支持的最高本地 IPC 协议版本。 */
  maxProtocolVersion: number
  /** 可选条目级 Ed25519 签名（base64 或 base64url），用于单文件/社区独立验签。 */
  signature?: string
  /** 可选签名主体说明（例如 `KettuAI · Team 5PY8L3B2PV`）。 */
  signingIdentity?: string
  /** 可选开源协议标识（例如 `AGPL-3.0`）。 */
  license?: string
  /** 是否已完成系统公证（如 Apple Notarized）。 */
  notarized?: boolean
  /** 按语言标签索引的本地化标题与简介（如 `en`、`zh-CN`）。 */
  locales?: Record<string, NativePluginLocaleText>
}

/** 随 Kettu 发版生成并经发布私钥 Ed25519 签名的原生插件发版清单。 */
export interface SignedReleaseManifest {
  /** 对应的 Kettu 应用版本号；应用仅信任匹配版本的清单。 */
  kettuVersion: string
  /** 发版时间（ISO-8601 字符串）。 */
  releasedAt: string
  /** 该版本可用的 Tier 3 原生插件条目集合。 */
  plugins: NativePluginManifestEntry[]
  /** 对清单规范化载荷字节的 Ed25519 签名（base64 或 base64url）。 */
  signature: string
}

/** 客户端原生插件在当前电脑上的安装状态。 */
export type NativePluginInstallState =
  'not-installed' | 'downloading' | 'verifying' | 'installed' | 'error'

/** 客户端原生插件运行失败的具体原因。 */
export type NativePluginFailureReason = 'crashed' | 'protocol' | 'missing' | 'untrusted'

/** 客户端原生插件的当前进程运行状态。 */
export type NativePluginRunState =
  | { state: 'off' }
  | { state: 'starting' }
  | { state: 'running' }
  | { state: 'failed'; reason: NativePluginFailureReason; detail?: string }

/** 下载与校验过程中的实时进度载荷。 */
export interface NativePluginInstallProgress {
  id: NativePluginId
  stage: 'downloading' | 'verifying'
  receivedBytes: number
  totalBytes: number
  /** 0 到 100 的整数百分比。 */
  percent: number
}

/** 原生插件的通信通道、系统权限与签名信任信息。 */
export interface NativePluginPermissionInfo {
  /** 固定为受限本地 stdio JSON 行帧 IPC，不开放本地端口。 */
  transport: 'stdio-json'
  /** 所需的系统 TCC 权限列表；空数组表示无需任何系统敏感授权。 */
  tccPermissions: string[]
  /** 是否通过系统公证（例如 Apple Notarized）。 */
  notarized: boolean
  /** 本机受管二进制是否已完成 SHA-256 完整性校验。 */
  sha256Verified: boolean
  /** 签名主体标识（例如 `KettuAI · Team 5PY8L3B2PV`）。 */
  signingIdentity: string | null
  /** 默认英文权限说明。 */
  summary: string
  /** 按语言区分的权限标题与详细说明。 */
  locales?: Record<string, { title: string; description: string }>
}

/** 原生插件在桌面端出现的位置描述（用于 PluginHome 的 Where it shows up 卡片）。 */
export interface NativePluginWhereDescriptor {
  id: string
  icon: 'laptop' | 'bell' | 'device' | 'shield'
  title: string
  titles?: Record<string, string>
  description: string
  descriptions?: Record<string, string>
  badge: 'active' | 'off' | 'automatic'
}

/** 原生插件的专属设置项描述（用于 PluginHome 渲染）。 */
export interface NativePluginSettingDescriptor {
  key: string
  type: 'boolean' | 'select'
  value: boolean | string
  /** 是否为当前版本只读展示项（例如协议内置行为）。 */
  readOnly?: boolean
  options?: { value: string; label: string; labels?: Record<string, string> }[]
  title: string
  titles?: Record<string, string>
  description?: string
  descriptions?: Record<string, string>
}

/** 面向渲染进程与 UI 的聚合客户端原生插件记录。 */
export interface NativePluginRecord {
  id: NativePluginId
  manifest: NativePluginManifestEntry
  /** 当前操作系统与 CPU 架构是否兼容该原生插件。 */
  compatible: boolean
  /** 面向展示的平台标签，例如 `macOS`、`Windows`、`Linux`。 */
  platformLabel: string
  installState: NativePluginInstallState
  installProgress: NativePluginInstallProgress | null
  installError: string | null
  installedVersion: string | null
  /** 上一个保留的可用版本号，用于升级异常时回滚。 */
  previousVersion: string | null
  /** 受管目录内的二进制路径（未安装时为 null）。 */
  installedPath: string | null
  /** 本机实际占用的磁盘字节数（未安装时为 null）。 */
  diskBytes: number | null
  enabled: boolean
  runState: NativePluginRunState
  /** 运行态附带的可读说明（例如已挂载的显示器或退出详情）。 */
  runDetail: string | null
  permissions: NativePluginPermissionInfo
  where: NativePluginWhereDescriptor[]
  settings: NativePluginSettingDescriptor[]
}

/** `nativePlugins.onChanged` 推送给渲染进程的完整快照。 */
export interface NativePluginsSnapshot {
  plugins: NativePluginRecord[]
  progress: NativePluginInstallProgress | null
}

/** 判断字符串是否为合法的客户端原生插件 ID（拒绝空白与路径穿越字符）。 */
export function isNativePluginId(value: unknown): value is NativePluginId {
  return (
    typeof value === 'string' &&
    NATIVE_PLUGIN_ID_RE.test(value) &&
    !value.includes('..') &&
    !value.includes('/') &&
    !value.includes('\\')
  )
}

/** 判断二进制文件名是否安全（纯文件名，禁止路径分隔符、相对段与控制字符）。 */
export function isSafeNativeBinaryName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 128 &&
    name !== '.' &&
    name !== '..' &&
    !/[/\\:*?"<>|\s\p{Cc}]/u.test(name)
  )
}

/** 判断原生插件条目是否显式支持无头守护进程运行（缺省为 false，仅限桌面端）。 */
export function isNativePluginHeadless(
  entry: Pick<NativePluginManifestEntry, 'headless'>,
): boolean {
  return entry.headless === true
}

/** 判断原生插件条目是否声明了流总线能力（显式 `streamBus: true` 或声明 `remote.stream` 权限）。 */
export function nativePluginUsesStreamBus(
  entry: Pick<NativePluginManifestEntry, 'streamBus' | 'permissions'>,
): boolean {
  return entry.streamBus === true || Boolean(entry.permissions?.includes('remote.stream'))
}

/** 判断单个原生插件条目是否兼容给定的系统平台、CPU 架构与运行模式（是否仅限无头）。 */
export function isNativePluginCompatible(
  entry: Pick<NativePluginManifestEntry, 'platforms' | 'arches' | 'headless'>,
  platform: Platform | string,
  arch?: string,
  options?: { headlessOnly?: boolean },
): boolean {
  if (options?.headlessOnly && !isNativePluginHeadless(entry)) return false
  if (!entry.platforms.includes(platform as NativePluginPlatform)) return false
  if (entry.arches && entry.arches.length > 0 && arch) {
    return entry.arches.includes(arch as NativePluginArch)
  }
  return true
}

/** 返回原生插件平台列表的可读名称（例如 `macOS`）。 */
export function nativePluginPlatformLabel(platforms: readonly NativePluginPlatform[]): string {
  const names = platforms.map((item) =>
    item === 'darwin' ? 'macOS' : item === 'win32' ? 'Windows' : 'Linux',
  )
  return names.join(' / ')
}

/** 根据当前语言解析原生插件条目的标题、简介与摘要。 */
export function nativePluginLocaleText(
  entry: Pick<NativePluginManifestEntry, 'name' | 'locales'>,
  locale: string,
): NativePluginLocaleText {
  const locales = entry.locales ?? {}
  const short = locale.split('-')[0] ?? locale
  const picked = locales[locale] ?? locales[short] ?? locales.en
  return {
    title: picked?.title ?? entry.name,
    description: picked?.description ?? '',
    ...(picked?.summary ? { summary: picked.summary } : {}),
  }
}

/** 将字节数格式化为紧凑可读的体积文案（如 `1.3 MB`、`840 KB`）。 */
export function formatNativePluginBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : Number(kb.toFixed(1))} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : Number(mb.toFixed(1))} MB`
  const gb = mb / 1024
  return `${Number(gb.toFixed(2))} GB`
}

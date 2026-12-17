// 受控回环端口转发（core:forward）与只读回环端口发现（core:ports）的共享协议契约与纯校验器。
// 跨桌面端、无头守护进程、浏览器与移动端共享，不依赖任何 Node.js 专属 API。

import { classifyHost, isLoopbackHostLike } from '../network-host'

/** 允许转发与发现的唯一合法回环主机字面量（严格禁止局域网 IP、域名或 0.0.0.0）。 */
export const USER_FORWARD_LOOPBACK_HOSTS = ['127.0.0.1', '::1'] as const
export type UserForwardLoopbackHost = (typeof USER_FORWARD_LOOPBACK_HOSTS)[number]

/** 单台已配对设备允许同时保持的最大受控回环转发隧道数。 */
export const MAX_USER_FORWARDS_PER_DEVICE = 64

/** 受控回环转发隧道在双方向零字节流动后的默认空闲超时（10 分钟）。 */
export const DEFAULT_USER_FORWARD_IDLE_MS = 10 * 60 * 1000

/** 只读回环端口发现单次返回的最大监听条目数。 */
export const MAX_DISCOVERED_PORTS = 512

/** 端口发现返回的进程短名最大长度（仅限进程名，绝不含命令行参数或环境变量）。 */
export const MAX_PROCESS_NAME_CHARS = 64

/** `core:forward` 开流 `meta` 校验后的目标地址（默认仅回环；开启 `allowLanForwards` 后可为局域网主机）。 */
export interface UserForwardTarget {
  host: string
  port: number
}

/** `core:ports` 返回的单条本机回环监听端口记录。 */
export interface DiscoveredLoopbackPort {
  host: UserForwardLoopbackHost
  port: number
  process?: string
}

/** 当前处于活跃状态的受控端口转发隧道快照（供设置页实时展示与一键断开）。 */
export interface ActiveUserForwardTunnel {
  id: string
  deviceId: string
  deviceName: string
  host: string
  port: number
  via: 'direct' | 'relay'
  relayLabel?: string | null
  openedAt: number
}

/** 主机侧受控回环端口转发的实时状态快照。 */
export interface UserForwardsStatus {
  enabled: boolean
  activeTunnels: ActiveUserForwardTunnel[]
}

/** `core:forward` `meta` 解析结果，明确区分安全越界（forbidden）与参数畸形（invalid_params）。 */
export type ParsedUserForwardMeta =
  | { ok: true; target: UserForwardTarget }
  | { ok: false; code: 'invalid_params' | 'forbidden'; message: string }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

type ForwardDestinationCheck =
  { status: 'allowed'; host: string } | { status: 'forbidden' } | { status: 'invalid' }

function classifyForwardDestination(value: string): ForwardDestinationCheck {
  if (value.length === 0 || value.length > 253) return { status: 'invalid' }
  const classified = classifyHost(value)
  // Reject malformed hosts, bracketed forms, zone IDs, and all unspecified wildcard representations.
  if (
    classified.kind === 'invalid' ||
    classified.kind === 'unspecified' ||
    classified.bracketed ||
    classified.hasZone
  ) {
    return { status: 'invalid' }
  }
  // Reject deprecated IPv4-compatible, SIIT, and NAT64 prefixes outside standard RFC1918/ULA/loopback.
  if (classified.nonStandardIpv4Embedding) {
    return { status: 'forbidden' }
  }
  if (classified.kind === 'loopback' || classified.kind === 'private-lan') {
    return { status: 'allowed', host: classified.canonicalIp ?? value }
  }
  if (classified.kind === 'hostname' || classified.kind === 'private-hostname') {
    return { status: 'allowed', host: value }
  }
  return { status: 'forbidden' }
}

/** 严格校验目标主机是否为字面量 `'127.0.0.1'` 或 `'::1'`。 */
export function isLoopbackHost(value: unknown): value is UserForwardLoopbackHost {
  return value === '127.0.0.1' || value === '::1'
}

/** True when `value` is any canonical or aliased loopback destination (IP or `localhost`). */
export function isLoopbackForwardHost(value: unknown): boolean {
  return typeof value === 'string' && isLoopbackHostLike(value)
}

/** Validates a loopback, RFC1918/ULA LAN IP literal, or hostname for port forwarding. */
export function isValidForwardHost(value: unknown): value is string {
  return typeof value === 'string' && classifyForwardDestination(value).status === 'allowed'
}

/** 校验合法 TCP 端口号（1..65535 整数）。 */
export function isValidForwardPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
}

/**
 * 解析并校验 `core:forward` 逻辑流的 `meta` 元数据：
 * - 默认仅放行回环主机 `'127.0.0.1'` / `'::1'`，拒绝其他主机并标为 `forbidden`；
 * - 当 `options.allowLan === true` 时，放行合法局域网 IP / 主机名（仍拒绝 `0.0.0.0` / `::` 与非法字符）；
 * - 拒绝缺失或越界端口号（`< 1 || > 65535`）并标为 `invalid_params`。
 */
export function parseUserForwardMeta(
  meta: unknown,
  options?: { allowLan?: boolean },
): ParsedUserForwardMeta {
  if (!isPlainObject(meta)) {
    return {
      ok: false,
      code: 'invalid_params',
      message: 'Forward target metadata must be an object with host and port',
    }
  }
  const { host, port } = meta
  if (typeof host !== 'string' || host.length === 0) {
    return {
      ok: false,
      code: 'invalid_params',
      message: 'Forward target host must be a non-empty loopback address',
    }
  }
  const allowLan = options?.allowLan === true
  let normalizedHost = host
  if (!isLoopbackHost(host)) {
    if (!allowLan) {
      return {
        ok: false,
        code: 'forbidden',
        message: 'Only loopback hosts 127.0.0.1 and ::1 are allowed',
      }
    }
    const destination = classifyForwardDestination(host)
    if (destination.status === 'invalid') {
      return {
        ok: false,
        code: 'invalid_params',
        message: 'Forward target host is not a valid IP address or hostname',
      }
    }
    if (destination.status === 'forbidden') {
      return {
        ok: false,
        code: 'forbidden',
        message: 'Only loopback and private LAN (RFC1918/ULA) addresses are allowed',
      }
    }
    normalizedHost = destination.host
  }
  if (!isValidForwardPort(port)) {
    return {
      ok: false,
      code: 'invalid_params',
      message: 'Forward target port must be an integer between 1 and 65535',
    }
  }
  return { ok: true, target: { host: normalizedHost, port } }
}

/**
 * 脱敏进程短名：剥离任何路径前缀、空白后的命令行参数与控制字符，绝不暴露参数或环境变量。
 */
export function sanitizeProcessName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  // 还原 lsof 机器格式中可能出现的 `\x20` 等十六进制空格转义，再按空白截断确保不带参数
  const unescaped = raw.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  )
  const trimmed = unescaped.trim()
  if (!trimmed) return undefined
  // 仅保留首个空白分隔片段，彻底丢弃任何命令行参数与标志
  const firstToken = trimmed.split(/\s+/)[0] ?? ''
  if (!firstToken) return undefined
  // 若传入了可执行文件路径，仅提取最后一段文件名
  const lastSep = Math.max(firstToken.lastIndexOf('/'), firstToken.lastIndexOf('\\'))
  const base = lastSep >= 0 ? firstToken.slice(lastSep + 1) : firstToken
  // 剔除所有 ASCII 控制字符与不可见 DEL
  const cleaned = [...base]
    .filter((ch) => {
      const code = ch.charCodeAt(0)
      return code >= 0x20 && code !== 0x7f
    })
    .join('')
    .trim()
  if (!cleaned) return undefined
  return cleaned.slice(0, MAX_PROCESS_NAME_CHARS)
}

/** 校验并规范化来自 `core:ports` 流的回环监听端口列表。 */
export function parseDiscoveredLoopbackPorts(value: unknown): DiscoveredLoopbackPort[] | null {
  if (!Array.isArray(value) || value.length > MAX_DISCOVERED_PORTS) return null
  const out: DiscoveredLoopbackPort[] = []
  for (const item of value) {
    if (!isPlainObject(item)) return null
    if (!isLoopbackHost(item.host) || !isValidForwardPort(item.port)) return null
    const processName = item.process === undefined ? undefined : sanitizeProcessName(item.process)
    if (item.process !== undefined && processName === undefined) return null
    out.push({
      host: item.host,
      port: item.port,
      ...(processName !== undefined ? { process: processName } : {}),
    })
  }
  return out
}

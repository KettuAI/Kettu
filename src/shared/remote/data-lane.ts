// 独立数据面（Data Lane）协议常量、线缆消息定义与严格运行时校验器。
// 跨桌面端、无头守护进程、浏览器与移动端共享，不依赖任何 Node.js 专属 API。

import { isPortError, type PortError, type PortErrorCode } from '../port-rpc'
import type { StreamCancel, StreamEnd } from './streams'

/** 主机在 welcome.features 中声明的独立数据面能力标识。 */
export const DATA_LANE_FEATURE = 'data-lane'

/** 零活跃流时自动断开数据面连接并释放中继槽位的空闲超时（毫秒）。 */
export const DATA_LANE_IDLE_MS = 60_000

/** 单条逻辑流的默认初始接收窗口（512 KiB）。 */
export const DEFAULT_STREAM_WINDOW_BYTES = 512 * 1024

/** 单条逻辑流允许协商或授予的最大接收窗口（2 MiB）。 */
export const MAX_STREAM_WINDOW_BYTES = 2 * 1024 * 1024

/** 单条数据面连接上允许同时活跃的最大逻辑流数量。 */
export const MAX_LANE_STREAMS = 128

/** `lane.open.meta` 序列化后的最大 UTF-8 字节数，防止控制帧滥用。 */
export const MAX_LANE_META_BYTES = 16 * 1024

/** 接收端累计已消费字节达到接收窗口该比例时，批量下发一次 `lane.credit`。 */
export const LANE_CREDIT_THRESHOLD = 0.25

/** 回落至非 `bulk` 官方中继节点时的默认保守发送速率上限（2 MiB/s）。 */
export const FALLBACK_RATE_LIMIT_BYTES_PER_SEC = 2 * 1024 * 1024

/** 允许通过核心内置服务路由的数据面服务名。 */
export type CoreLaneService = 'forward' | 'inbox' | 'ports' | 'sync' | 'file-transfer'

const CORE_LANE_SERVICES: ReadonlySet<string> = new Set<CoreLaneService>([
  'forward',
  'inbox',
  'ports',
  'sync',
  'file-transfer',
])

/** 逻辑流的路由目标：插件命名空间或主体内置核心服务。 */
export type LaneTarget =
  { kind: 'plugin'; pluginId: string; channel: string } | { kind: 'core'; service: CoreLaneService }

/** 打开一条新逻辑流的握手请求消息。 */
export interface LaneOpen {
  type: 'lane.open'
  stream: number
  target: LaneTarget
  initWindow: number
  meta?: Record<string, unknown>
}

/** 对端对 `lane.open` 的确认或拒绝应答。 */
export interface LaneAck {
  type: 'lane.ack'
  stream: number
  ok: boolean
  initWindow?: number
  error?: PortError
}

/** 接收端向发送端补充单流发送信用窗口的流控消息。 */
export interface LaneCredit {
  type: 'lane.credit'
  stream: number
  addBytes: number
}

/** 数据面通道上传输的所有 JSON 控制消息联合类型（二进制载荷复用 Channel 的 bytes 帧）。 */
export type DataLaneControlMessage = LaneOpen | LaneAck | LaneCredit | StreamEnd | StreamCancel

const MAX_STREAM_ID = 0xffffffff
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const CHANNEL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$/
const SAFE_DIAGNOSTIC_TOKEN_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const MAX_ERROR_MESSAGE = 1024

const KNOWN_PORT_ERROR_CODES: ReadonlySet<string> = new Set<PortErrorCode>([
  'invalid_params',
  'unknown_method',
  'unsupported',
  'not_found',
  'busy',
  'restricted',
  'forbidden',
  'terminal_not_allowed',
  'agent_unavailable',
  'auth_required',
  'agent_error',
  'git_error',
  'conflict',
  'host_restarted',
  'window_revoked',
  'unavailable',
  'host_offline',
  'timeout',
  'internal',
])

const encoder = new TextEncoder()

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 校验 32 位正整数逻辑流 ID（1..0xffffffff）。 */
export function isLaneStreamId(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_STREAM_ID
  )
}

/** 校验发起端流 ID：32 位正奇数。 */
export function isInitiatorStreamId(value: unknown): value is number {
  return isLaneStreamId(value) && value % 2 === 1
}

/** 校验响应端流 ID：32 位正偶数。 */
export function isResponderStreamId(value: unknown): value is number {
  return isLaneStreamId(value) && value % 2 === 0
}

/** 校验插件 ID 格式：小写字母数字与安全分隔符，禁止路径穿越片段 `..`。 */
export function isValidPluginId(value: unknown): value is string {
  return typeof value === 'string' && PLUGIN_ID_RE.test(value) && !value.includes('..')
}

/** 校验插件通道名格式：字母数字与常见安全分隔符，禁止 `..` 与尾部斜杠。 */
export function isValidChannelName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    CHANNEL_NAME_RE.test(value) &&
    !value.includes('..') &&
    !value.endsWith('/')
  )
}

/** 校验流窗口或增量信用字节数：1 到 `MAX_STREAM_WINDOW_BYTES` 之间的安全正整数。 */
export function isValidLaneWindow(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_STREAM_WINDOW_BYTES
  )
}

/** 校验并清洗来自对端的 `PortError`，防止未知错误码或超长文本穿透。 */
function parseLaneError(value: unknown): PortError | null {
  if (!isPortError(value)) return null
  if (!KNOWN_PORT_ERROR_CODES.has(value.code)) return null
  if (value.message.length > MAX_ERROR_MESSAGE) return null
  const out: PortError = { code: value.code, message: value.message }
  if (typeof value.log === 'string' && value.log.length <= MAX_ERROR_MESSAGE) out.log = value.log
  if (value.data !== undefined) {
    try {
      const json = JSON.stringify(value.data)
      if (json !== undefined && encoder.encode(json).length <= MAX_LANE_META_BYTES) {
        out.data = value.data
      }
    } catch {
      return null
    }
  }
  return out
}

/** 校验并规范化 `lane.open.meta`，限制为普通对象且序列化大小不超过上限。 */
function parseLaneMeta(value: unknown): Record<string, unknown> | undefined | null {
  if (value === undefined) return undefined
  if (!isPlainObject(value)) return null
  let json: string | undefined
  try {
    json = JSON.stringify(value)
  } catch {
    return null
  }
  if (json === undefined || encoder.encode(json).length > MAX_LANE_META_BYTES) return null
  // 拷贝为无原型污染风险的浅拷贝对象
  const cleaned: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    cleaned[key] = entry
  }
  return cleaned
}

/** 解析并严格校验 `LaneTarget`。 */
export function parseLaneTarget(value: unknown): LaneTarget | null {
  if (!isPlainObject(value)) return null
  if (value.kind === 'core') {
    const service = value.service
    if (typeof service !== 'string' || !CORE_LANE_SERVICES.has(service)) return null
    return { kind: 'core', service: service as CoreLaneService }
  }
  if (value.kind === 'plugin') {
    const { pluginId, channel } = value
    if (!isValidPluginId(pluginId) || !isValidChannelName(channel)) return null
    return { kind: 'plugin', pluginId, channel }
  }
  return null
}

/** 解析并校验 `lane.open` 消息。 */
export function parseLaneOpen(value: unknown): LaneOpen | null {
  if (!isPlainObject(value) || value.type !== 'lane.open') return null
  const { stream, target, initWindow, meta } = value
  if (!isLaneStreamId(stream) || !isValidLaneWindow(initWindow)) return null
  const parsedTarget = parseLaneTarget(target)
  if (!parsedTarget) return null
  const parsedMeta = parseLaneMeta(meta)
  if (parsedMeta === null) return null
  return {
    type: 'lane.open',
    stream,
    target: parsedTarget,
    initWindow,
    ...(parsedMeta !== undefined ? { meta: parsedMeta } : {}),
  }
}

/** 解析并校验 `lane.ack` 消息。 */
export function parseLaneAck(value: unknown): LaneAck | null {
  if (!isPlainObject(value) || value.type !== 'lane.ack') return null
  const { stream, ok, initWindow, error } = value
  if (!isLaneStreamId(stream) || typeof ok !== 'boolean') return null
  if (ok) {
    if (!isValidLaneWindow(initWindow)) return null
    if (error !== undefined) return null
    return { type: 'lane.ack', stream, ok: true, initWindow }
  }
  if (initWindow !== undefined) return null
  if (error === undefined) return { type: 'lane.ack', stream, ok: false }
  const parsedError = parseLaneError(error)
  if (!parsedError) return null
  return { type: 'lane.ack', stream, ok: false, error: parsedError }
}

/** 解析并校验 `lane.credit` 消息。 */
export function parseLaneCredit(value: unknown): LaneCredit | null {
  if (!isPlainObject(value) || value.type !== 'lane.credit') return null
  const { stream, addBytes } = value
  if (!isLaneStreamId(stream) || !isValidLaneWindow(addBytes)) return null
  return { type: 'lane.credit', stream, addBytes }
}

/** 解析并校验数据面内的 `stream.end` 消息。 */
export function parseLaneStreamEnd(value: unknown): StreamEnd | null {
  if (!isPlainObject(value) || value.type !== 'stream.end') return null
  if (!isLaneStreamId(value.stream)) return null
  return { type: 'stream.end', stream: value.stream }
}

/** 解析并校验数据面内的 `stream.cancel` 消息。 */
export function parseLaneStreamCancel(value: unknown): StreamCancel | null {
  if (!isPlainObject(value) || value.type !== 'stream.cancel') return null
  if (!isLaneStreamId(value.stream)) return null
  if (value.error === undefined) return { type: 'stream.cancel', stream: value.stream }
  const parsedError = parseLaneError(value.error)
  if (!parsedError) return null
  return { type: 'stream.cancel', stream: value.stream, error: parsedError }
}

/** 解析失败的数据面控制消息脱敏诊断摘要（绝不包含路径、meta 或业务载荷）。 */
export interface InvalidDataLaneMessageInfo {
  /** 脱敏后的消息 `type`；若缺失或非字符串则省略，不安全字符脱敏为 `<redacted>`。 */
  type?: string
  /** 脱敏后的 `lane.open.target.kind`（仅当消息为 `lane.open` 且 target 为普通对象时提取）。 */
  targetKind?: string
  /** 脱敏后的 `lane.open.target.service`（仅当 `target.kind === 'core'` 时提取）。 */
  service?: string
  /** 结构化拒因摘要（纯协议层固定原因码，不含任何敏感字段）。 */
  reason: string
  /** 若本端已对该无效 `lane.open` 立即回发拒绝 `lane.ack`，标记为 true。 */
  repliedAck?: boolean
}

function sanitizeDiagnosticString(value: string): string {
  if (!SAFE_DIAGNOSTIC_TOKEN_RE.test(value) || value.includes('..')) return '<redacted>'
  return value
}

/**
 * 从解析失败的原始消息中提取 `lane.open` 的候选 `stream` ID：
 * 仅当消息为普通对象、`type === 'lane.open'` 且 `stream` 为合法 32 位正整数流 ID 时返回。
 */
export function extractInvalidLaneOpenStreamId(value: unknown): number | null {
  if (!isPlainObject(value) || value.type !== 'lane.open') return null
  return isLaneStreamId(value.stream) ? value.stream : null
}

/** 为解析失败的数据面控制消息生成严格脱敏的诊断摘要，绝不记录路径、meta 或业务内容。 */
export function describeInvalidDataLaneMessage(value: unknown): InvalidDataLaneMessageInfo {
  if (!isPlainObject(value)) {
    return { reason: 'not_object' }
  }
  if (typeof value.type !== 'string') {
    return { reason: 'missing_type' }
  }
  const type = sanitizeDiagnosticString(value.type)
  switch (value.type) {
    case 'lane.open': {
      let targetKind: string | undefined
      let service: string | undefined
      if (isPlainObject(value.target)) {
        if (typeof value.target.kind === 'string') {
          targetKind = sanitizeDiagnosticString(value.target.kind)
        }
        if (value.target.kind === 'core' && typeof value.target.service === 'string') {
          service = sanitizeDiagnosticString(value.target.service)
        }
      }
      const base: Omit<InvalidDataLaneMessageInfo, 'reason'> = {
        type,
        ...(targetKind !== undefined ? { targetKind } : {}),
        ...(service !== undefined ? { service } : {}),
      }
      if (!isLaneStreamId(value.stream)) {
        return { ...base, reason: 'invalid_stream_id' }
      }
      if (!isPlainObject(value.target)) {
        return { ...base, reason: 'invalid_target' }
      }
      if (value.target.kind === 'core') {
        if (typeof value.target.service !== 'string') {
          return { ...base, reason: 'invalid_core_service' }
        }
        if (!CORE_LANE_SERVICES.has(value.target.service)) {
          return { ...base, reason: 'unsupported_core_service' }
        }
      } else if (value.target.kind === 'plugin') {
        if (!isValidPluginId(value.target.pluginId) || !isValidChannelName(value.target.channel)) {
          return { ...base, reason: 'invalid_plugin_target' }
        }
      } else if (typeof value.target.kind === 'string') {
        return { ...base, reason: 'unsupported_target_kind' }
      } else {
        return { ...base, reason: 'invalid_target' }
      }
      if (!isValidLaneWindow(value.initWindow)) {
        return { ...base, reason: 'invalid_init_window' }
      }
      if (parseLaneMeta(value.meta) === null) {
        return { ...base, reason: 'invalid_meta' }
      }
      return { ...base, reason: 'invalid_lane_open' }
    }
    case 'lane.ack': {
      if (!isLaneStreamId(value.stream)) return { type, reason: 'invalid_stream_id' }
      if (typeof value.ok !== 'boolean') return { type, reason: 'invalid_ack_ok' }
      if (value.ok) {
        if (!isValidLaneWindow(value.initWindow)) return { type, reason: 'invalid_init_window' }
        if (value.error !== undefined) return { type, reason: 'unexpected_ack_error' }
      } else {
        if (value.initWindow !== undefined) return { type, reason: 'unexpected_ack_window' }
        if (value.error !== undefined && !parseLaneError(value.error)) {
          return { type, reason: 'invalid_error' }
        }
      }
      return { type, reason: 'invalid_lane_ack' }
    }
    case 'lane.credit': {
      if (!isLaneStreamId(value.stream)) return { type, reason: 'invalid_stream_id' }
      if (!isValidLaneWindow(value.addBytes)) return { type, reason: 'invalid_credit_bytes' }
      return { type, reason: 'invalid_lane_credit' }
    }
    case 'stream.end': {
      if (!isLaneStreamId(value.stream)) return { type, reason: 'invalid_stream_id' }
      return { type, reason: 'invalid_stream_end' }
    }
    case 'stream.cancel': {
      if (!isLaneStreamId(value.stream)) return { type, reason: 'invalid_stream_id' }
      if (value.error !== undefined && !parseLaneError(value.error)) {
        return { type, reason: 'invalid_error' }
      }
      return { type, reason: 'invalid_stream_cancel' }
    }
    default:
      return { type, reason: 'unknown_type' }
  }
}

/** 将脱敏后的无效数据面消息诊断摘要格式化为紧凑的结构化日志片段。 */
export function formatInvalidDataLaneMessage(info: InvalidDataLaneMessageInfo): string {
  const parts: string[] = [`type=${info.type ?? '<missing>'}`]
  if (info.targetKind !== undefined) parts.push(`target=${info.targetKind}`)
  if (info.service !== undefined) parts.push(`service=${info.service}`)
  parts.push(`reason=${info.reason}`)
  if (info.repliedAck) parts.push('ack=unsupported')
  return parts.join(' ')
}

/** 统一解析数据面 JSON 控制消息，任何畸形或未知类型均返回 null。 */
export function parseDataLaneMessage(value: unknown): DataLaneControlMessage | null {
  if (!isPlainObject(value) || typeof value.type !== 'string') return null
  switch (value.type) {
    case 'lane.open':
      return parseLaneOpen(value)
    case 'lane.ack':
      return parseLaneAck(value)
    case 'lane.credit':
      return parseLaneCredit(value)
    case 'stream.end':
      return parseLaneStreamEnd(value)
    case 'stream.cancel':
      return parseLaneStreamCancel(value)
    default:
      return null
  }
}

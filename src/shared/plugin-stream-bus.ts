// 插件流总线（Plugin Stream Bus）共享协议定义：
// - Tier 3 本地 Unix Domain Socket / Windows Named Pipe 的 32 字节一次性会话认证与紧凑二进制帧编解码
//   （大块数据零 JSON、零 base64 编码，严格校验魔数、版本、帧类型与载荷上限）；
// - Tier 2 轻量消息通道的长度前缀 UTF-8 JSON 分帧编解码（单条消息硬上限 256 KiB）；
// - 面向插件暴露的最小配对主机摘要类型（绝不包含网络地址、密钥或账号令牌）。
// 仅使用跨平台标准原语，不依赖 Node.js 专属 API。

import type { Platform } from './platform'
import { isPortError, PortRequestError, type PortError, type PortErrorCode } from './port-rpc'
import {
  DEFAULT_STREAM_WINDOW_BYTES,
  isLaneStreamId,
  isValidChannelName,
  isValidLaneWindow,
  isValidPluginId,
  MAX_LANE_META_BYTES,
} from './remote/data-lane'

/** 插件流总线二进制协议版本号。 */
export const PLUGIN_STREAM_BUS_PROTOCOL_VERSION = 1

/** Tier 3 本地套接字建连时首部一次性会话令牌的精确字节长度。 */
export const PLUGIN_STREAM_TOKEN_BYTES = 32

/** Tier 3 二进制帧头固定字节长度：2B magic + 1B version + 1B type + 4B streamId + 4B payloadLength。 */
export const PLUGIN_STREAM_FRAME_HEADER_BYTES = 12

/** 帧头魔数字节（ASCII `'KS'`）。 */
export const PLUGIN_STREAM_FRAME_MAGIC_0 = 0x4b
export const PLUGIN_STREAM_FRAME_MAGIC_1 = 0x53

/** 单帧二进制载荷硬上限（256 KiB）。 */
export const MAX_BUS_FRAME_PAYLOAD_BYTES = 256 * 1024

/** 控制帧 JSON 载荷硬上限（32 KiB）。 */
export const MAX_BUS_CONTROL_PAYLOAD_BYTES = 32 * 1024

/** Tier 2 轻量消息通道单条 JSON/UTF-8 消息硬上限（256 KiB = 262144 字节）。 */
export const TIER2_MAX_MESSAGE_BYTES = 256 * 1024

/** Tier 2 消息分帧长度头字节数（uint32 BE）。 */
export const TIER2_MESSAGE_HEADER_BYTES = 4

/** 帧类型编码常量。 */
export const PluginStreamFrameType = {
  OPEN: 0x01,
  ACK: 0x02,
  DATA: 0x03,
  CREDIT: 0x04,
  END: 0x05,
  CANCEL: 0x06,
  ERROR: 0x07,
} as const

export type PluginStreamFrameType =
  (typeof PluginStreamFrameType)[keyof typeof PluginStreamFrameType]

const VALID_FRAME_TYPES = new Set<number>(Object.values(PluginStreamFrameType))
const MAX_STREAM_ID = 0xffffffff
const MAX_ERROR_MESSAGE = 1024
const MAX_HOST_ID_CHARS = 128
const MAX_DEVICE_FIELD_CHARS = 128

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

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })
const EMPTY_BYTES = new Uint8Array(0)

/** 经过协议解码的 Tier 3 二进制帧结构。 */
export interface PluginStreamFrame {
  type: PluginStreamFrameType
  streamId: number
  payload: Uint8Array
}

/** `OPEN` 控制帧载荷：本地插件出向开流或宿主投递入站流时共享的握手元数据。 */
export interface PluginStreamOpenPayload {
  /** 出向开流时指定的目标已配对主机 ID。 */
  hostId?: string
  /**
   * 可选声明的插件 ID：宿主在出向路径会将其与当前套接字绑定的真实插件 ID 强比对，
   * 若不一致一律以 `forbidden` 拒绝，防止跨插件命名空间越权。
   */
  pluginId?: string
  /** 插件命名空间内的逻辑通道名称。 */
  channel: string
  /** 发起端期望的初始接收窗口（字节）。 */
  initWindow?: number
  /** 随流透传的轻量元数据对象（序列化上限 16 KiB）。 */
  meta?: Record<string, unknown>
  /** 入站流时由宿主填充的对端已配对设备 ID。 */
  peerDeviceId?: string
  /** 入站流时由宿主填充的对端已配对设备名称。 */
  peerDeviceName?: string
  /** 入站流所经传输路径。 */
  via?: 'direct' | 'relay'
}

/** `ACK` 控制帧载荷。 */
export type PluginStreamAckPayload =
  { ok: true; initWindow: number } | { ok: false; error?: PortError }

/** 面向持有 `remote.hosts` 权限的插件暴露的最小配对主机摘要（严格脱敏）。 */
export interface PairedHostSummary {
  id: string
  name: string
  platform: Platform
  online: boolean
}

/** Tier 2 插件轻量消息通道接口（每条消息严格限制 `<= 256 KiB`）。 */
export interface Tier2MessageChannel {
  readonly streamId: number
  readonly pluginId: string
  readonly channel: string
  readonly meta?: Record<string, unknown>
  readonly closed: boolean
  readonly done: Promise<void>
  send(message: unknown): Promise<void>
  onMessage(listener: (message: unknown) => void): () => void
  onEnd(listener: () => void): () => void
  onClose(listener: (error?: PortError) => void): () => void
  end(): Promise<void>
  cancel(error?: PortError): Promise<void>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isValidFrameType(value: number): value is PluginStreamFrameType {
  return VALID_FRAME_TYPES.has(value)
}

function maxPayloadBytesForType(type: PluginStreamFrameType): number {
  switch (type) {
    case PluginStreamFrameType.DATA:
      return MAX_BUS_FRAME_PAYLOAD_BYTES
    case PluginStreamFrameType.CREDIT:
      return 4
    case PluginStreamFrameType.END:
      return 0
    case PluginStreamFrameType.OPEN:
    case PluginStreamFrameType.ACK:
    case PluginStreamFrameType.CANCEL:
    case PluginStreamFrameType.ERROR:
      return MAX_BUS_CONTROL_PAYLOAD_BYTES
  }
}

function sanitizeMeta(value: unknown): Record<string, unknown> | undefined | null {
  if (value === undefined) return undefined
  if (!isPlainObject(value)) return null
  let json: string | undefined
  try {
    json = JSON.stringify(value)
  } catch {
    return null
  }
  if (json === undefined || textEncoder.encode(json).byteLength > MAX_LANE_META_BYTES) return null
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    out[key] = item
  }
  return out
}

function sanitizePortError(value: unknown): PortError | null {
  if (!isPortError(value)) return null
  if (!KNOWN_PORT_ERROR_CODES.has(value.code)) return null
  if (value.message.length > MAX_ERROR_MESSAGE) return null
  const out: PortError = { code: value.code, message: value.message }
  if (typeof value.log === 'string' && value.log.length <= MAX_ERROR_MESSAGE) out.log = value.log
  if (value.data !== undefined) {
    try {
      const json = JSON.stringify(value.data)
      if (json !== undefined && textEncoder.encode(json).byteLength <= MAX_LANE_META_BYTES) {
        out.data = value.data
      }
    } catch {
      return null
    }
  }
  return out
}

/** 将一条 Tier 3 二进制帧编码为大端序字节数组（12 字节帧头 + 原始载荷）。 */
export function encodeBusFrame(frame: PluginStreamFrame): Uint8Array {
  if (!isValidFrameType(frame.type)) {
    throw new RangeError(`Unknown plugin stream frame type: ${String(frame.type)}`)
  }
  const allowZeroStream = frame.type === PluginStreamFrameType.ERROR
  if (
    !Number.isInteger(frame.streamId) ||
    frame.streamId < (allowZeroStream ? 0 : 1) ||
    frame.streamId > MAX_STREAM_ID
  ) {
    throw new RangeError(`Invalid plugin stream id: ${String(frame.streamId)}`)
  }
  const payload = frame.payload ?? EMPTY_BYTES
  const maxBytes = maxPayloadBytesForType(frame.type)
  if (frame.type === PluginStreamFrameType.CREDIT && payload.byteLength !== 4) {
    throw new RangeError('CREDIT frame payload must be exactly 4 bytes')
  }
  if (frame.type === PluginStreamFrameType.END && payload.byteLength !== 0) {
    throw new RangeError('END frame payload must be empty')
  }
  if (payload.byteLength > maxBytes) {
    throw new RangeError(
      `Plugin stream frame payload exceeds limit (${payload.byteLength} > ${maxBytes})`,
    )
  }

  const out = new Uint8Array(PLUGIN_STREAM_FRAME_HEADER_BYTES + payload.byteLength)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  out[0] = PLUGIN_STREAM_FRAME_MAGIC_0
  out[1] = PLUGIN_STREAM_FRAME_MAGIC_1
  out[2] = PLUGIN_STREAM_BUS_PROTOCOL_VERSION
  out[3] = frame.type
  view.setUint32(4, frame.streamId, false)
  view.setUint32(8, payload.byteLength, false)
  if (payload.byteLength > 0) out.set(payload, PLUGIN_STREAM_FRAME_HEADER_BYTES)
  return out
}

/** 编码 `CREDIT` 帧的 4 字节大端无符号整数载荷。 */
export function encodeCreditPayload(addBytes: number): Uint8Array {
  if (!isValidLaneWindow(addBytes)) {
    throw new RangeError(`Invalid credit increment: ${String(addBytes)}`)
  }
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, addBytes, false)
  return out
}

/** 解码 `CREDIT` 帧的 4 字节载荷；非法长度或越界返回 null。 */
export function decodeCreditPayload(payload: Uint8Array): number | null {
  if (payload.byteLength !== 4) return null
  const value = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(
    0,
    false,
  )
  return isValidLaneWindow(value) ? value : null
}

/** 将控制帧 JSON 对象编码为 UTF-8 字节并校验体积上限。 */
export function encodeBusJsonPayload(
  value: unknown,
  maxBytes = MAX_BUS_CONTROL_PAYLOAD_BYTES,
): Uint8Array {
  const json = JSON.stringify(value)
  if (json === undefined) {
    throw new PortRequestError({
      code: 'invalid_params',
      message: 'Control payload is not JSON-serializable',
    })
  }
  const bytes = textEncoder.encode(json)
  if (bytes.byteLength > maxBytes) {
    throw new PortRequestError({
      code: 'invalid_params',
      message: `Control payload exceeds ${maxBytes} bytes`,
    })
  }
  return bytes
}

/** 解码控制帧 UTF-8 JSON 字节；超限或非法 UTF-8/JSON 返回 null。 */
export function decodeBusJsonPayload(
  payload: Uint8Array,
  maxBytes = MAX_BUS_CONTROL_PAYLOAD_BYTES,
): unknown | null {
  if (payload.byteLength === 0 || payload.byteLength > maxBytes) return null
  try {
    return JSON.parse(textDecoder.decode(payload)) as unknown
  } catch {
    return null
  }
}

/** 编码 `OPEN` 控制帧载荷。 */
export function encodeOpenPayload(payload: PluginStreamOpenPayload): Uint8Array {
  return encodeBusJsonPayload(payload, MAX_BUS_CONTROL_PAYLOAD_BYTES)
}

/** 严格解析并校验 `OPEN` 控制帧载荷。 */
export function decodeOpenPayload(payload: Uint8Array): PluginStreamOpenPayload | null {
  const raw = decodeBusJsonPayload(payload, MAX_BUS_CONTROL_PAYLOAD_BYTES)
  if (!isPlainObject(raw)) return null
  if (!isValidChannelName(raw.channel)) return null

  let hostId: string | undefined
  if (raw.hostId !== undefined) {
    if (
      typeof raw.hostId !== 'string' ||
      raw.hostId.length === 0 ||
      raw.hostId.length > MAX_HOST_ID_CHARS
    ) {
      return null
    }
    hostId = raw.hostId
  }

  let pluginId: string | undefined
  if (raw.pluginId !== undefined) {
    if (!isValidPluginId(raw.pluginId)) return null
    pluginId = raw.pluginId
  }

  let initWindow: number | undefined
  if (raw.initWindow !== undefined) {
    if (!isValidLaneWindow(raw.initWindow)) return null
    initWindow = raw.initWindow
  }

  const meta = sanitizeMeta(raw.meta)
  if (meta === null) return null

  let peerDeviceId: string | undefined
  if (raw.peerDeviceId !== undefined) {
    if (
      typeof raw.peerDeviceId !== 'string' ||
      raw.peerDeviceId.length === 0 ||
      raw.peerDeviceId.length > MAX_DEVICE_FIELD_CHARS
    ) {
      return null
    }
    peerDeviceId = raw.peerDeviceId
  }

  let peerDeviceName: string | undefined
  if (raw.peerDeviceName !== undefined) {
    if (
      typeof raw.peerDeviceName !== 'string' ||
      raw.peerDeviceName.length > MAX_DEVICE_FIELD_CHARS
    ) {
      return null
    }
    peerDeviceName = raw.peerDeviceName
  }

  let via: 'direct' | 'relay' | undefined
  if (raw.via !== undefined) {
    if (raw.via !== 'direct' && raw.via !== 'relay') return null
    via = raw.via
  }

  return {
    ...(hostId !== undefined ? { hostId } : {}),
    ...(pluginId !== undefined ? { pluginId } : {}),
    channel: raw.channel,
    ...(initWindow !== undefined ? { initWindow } : {}),
    ...(meta !== undefined ? { meta } : {}),
    ...(peerDeviceId !== undefined ? { peerDeviceId } : {}),
    ...(peerDeviceName !== undefined ? { peerDeviceName } : {}),
    ...(via !== undefined ? { via } : {}),
  }
}

/** 编码 `ACK` 控制帧载荷。 */
export function encodeAckPayload(payload: PluginStreamAckPayload): Uint8Array {
  return encodeBusJsonPayload(payload, MAX_BUS_CONTROL_PAYLOAD_BYTES)
}

/** 严格解析并校验 `ACK` 控制帧载荷。 */
export function decodeAckPayload(payload: Uint8Array): PluginStreamAckPayload | null {
  const raw = decodeBusJsonPayload(payload, MAX_BUS_CONTROL_PAYLOAD_BYTES)
  if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return null
  if (raw.ok) {
    const initWindow = raw.initWindow ?? DEFAULT_STREAM_WINDOW_BYTES
    if (!isValidLaneWindow(initWindow)) return null
    return { ok: true, initWindow }
  }
  if (raw.error === undefined) return { ok: false }
  const error = sanitizePortError(raw.error)
  if (!error) return null
  return { ok: false, error }
}

/** 编码 `CANCEL` 或 `ERROR` 帧的可选 `PortError` 载荷。 */
export function encodeErrorPayload(error?: PortError): Uint8Array {
  if (!error) return EMPTY_BYTES
  return encodeBusJsonPayload(error, MAX_BUS_CONTROL_PAYLOAD_BYTES)
}

/** 解码 `CANCEL` 或 `ERROR` 帧的 `PortError` 载荷；空载荷返回 undefined，非法返回 null。 */
export function decodeErrorPayload(payload: Uint8Array): PortError | undefined | null {
  if (payload.byteLength === 0) return undefined
  const raw = decodeBusJsonPayload(payload, MAX_BUS_CONTROL_PAYLOAD_BYTES)
  return sanitizePortError(raw)
}

export type FrameDecodeResult =
  | { ok: true; frames: PluginStreamFrame[] }
  | { ok: false; code: 'protocol_error' | 'frame_too_large'; message: string }

/**
 * 增量流式二进制帧解码器：
 * 接收本地套接字上任意切分或粘连的字节块，按 12 字节帧头与上限约束安全拆帧。
 */
export class PluginStreamFrameDecoder {
  private buffer: Uint8Array = EMPTY_BYTES
  private failed = false

  push(chunk: Uint8Array): FrameDecodeResult {
    if (this.failed) {
      return { ok: false, code: 'protocol_error', message: 'Decoder is in failed state' }
    }
    if (chunk.byteLength === 0) return { ok: true, frames: [] }

    if (this.buffer.byteLength === 0) {
      this.buffer = chunk.slice()
    } else {
      const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength)
      merged.set(this.buffer, 0)
      merged.set(chunk, this.buffer.byteLength)
      this.buffer = merged
    }

    const frames: PluginStreamFrame[] = []
    let offset = 0

    while (this.buffer.byteLength - offset >= PLUGIN_STREAM_FRAME_HEADER_BYTES) {
      const magic0 = this.buffer[offset]!
      const magic1 = this.buffer[offset + 1]!
      if (magic0 !== PLUGIN_STREAM_FRAME_MAGIC_0 || magic1 !== PLUGIN_STREAM_FRAME_MAGIC_1) {
        return this.fail('protocol_error', 'Invalid plugin stream frame magic')
      }
      const version = this.buffer[offset + 2]!
      if (version !== PLUGIN_STREAM_BUS_PROTOCOL_VERSION) {
        return this.fail('protocol_error', `Unsupported plugin stream bus version ${version}`)
      }
      const type = this.buffer[offset + 3]!
      if (!isValidFrameType(type)) {
        return this.fail('protocol_error', `Unknown plugin stream frame type ${type}`)
      }
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        PLUGIN_STREAM_FRAME_HEADER_BYTES,
      )
      const streamId = view.getUint32(4, false)
      const payloadLength = view.getUint32(8, false)

      if (type !== PluginStreamFrameType.ERROR && !isLaneStreamId(streamId)) {
        return this.fail('protocol_error', `Frame type ${type} requires non-zero streamId`)
      }

      const maxBytes = maxPayloadBytesForType(type)
      if (payloadLength > maxBytes) {
        return this.fail(
          'frame_too_large',
          `Frame payload length ${payloadLength} exceeds maximum ${maxBytes}`,
        )
      }
      if (type === PluginStreamFrameType.CREDIT && payloadLength !== 4) {
        return this.fail('protocol_error', 'CREDIT frame must carry exactly 4 bytes')
      }
      if (type === PluginStreamFrameType.END && payloadLength !== 0) {
        return this.fail('protocol_error', 'END frame must carry 0 bytes')
      }

      const totalLength = PLUGIN_STREAM_FRAME_HEADER_BYTES + payloadLength
      if (this.buffer.byteLength - offset < totalLength) break

      const payload =
        payloadLength === 0
          ? EMPTY_BYTES
          : this.buffer.slice(offset + PLUGIN_STREAM_FRAME_HEADER_BYTES, offset + totalLength)
      frames.push({ type, streamId, payload })
      offset += totalLength
    }

    if (offset > 0) {
      this.buffer = offset === this.buffer.byteLength ? EMPTY_BYTES : this.buffer.slice(offset)
    }

    return { ok: true, frames }
  }

  private fail(code: 'protocol_error' | 'frame_too_large', message: string): FrameDecodeResult {
    this.failed = true
    this.buffer = EMPTY_BYTES
    return { ok: false, code, message }
  }
}

/**
 * 将 Tier 2 消息编码为 4 字节大端长度头 + UTF-8 JSON 字节。
 * 若 UTF-8 字节长度超过 `TIER2_MAX_MESSAGE_BYTES`（256 KiB），立刻抛出 `PortRequestError`。
 */
export function encodeTier2Message(message: unknown): Uint8Array {
  let json: string | undefined
  try {
    json = JSON.stringify(message)
  } catch {
    throw new PortRequestError({
      code: 'invalid_params',
      message: 'Tier 2 message is not JSON-serializable',
    })
  }
  if (json === undefined) {
    throw new PortRequestError({
      code: 'invalid_params',
      message: 'Tier 2 message cannot be undefined',
    })
  }
  const body = textEncoder.encode(json)
  if (body.byteLength > TIER2_MAX_MESSAGE_BYTES) {
    throw new PortRequestError({
      code: 'invalid_params',
      message: `Tier 2 message exceeds ${TIER2_MAX_MESSAGE_BYTES} bytes (${body.byteLength} bytes)`,
    })
  }
  const out = new Uint8Array(TIER2_MESSAGE_HEADER_BYTES + body.byteLength)
  new DataView(out.buffer, out.byteOffset, TIER2_MESSAGE_HEADER_BYTES).setUint32(
    0,
    body.byteLength,
    false,
  )
  out.set(body, TIER2_MESSAGE_HEADER_BYTES)
  return out
}

export type Tier2DecodeResult =
  | { ok: true; messages: unknown[]; byteLengths: number[] }
  | { ok: false; code: 'message_too_large' | 'invalid_json'; message: string }

/**
 * Tier 2 轻量消息流式解码器：
 * 解析 4 字节大端长度前缀的 UTF-8 JSON 消息，收到长度头即拦截超过 256 KiB 的超大消息。
 */
export class Tier2MessageDecoder {
  private buffer: Uint8Array = EMPTY_BYTES
  private failed = false

  push(chunk: Uint8Array): Tier2DecodeResult {
    if (this.failed) {
      return { ok: false, code: 'invalid_json', message: 'Tier 2 decoder is in failed state' }
    }
    if (chunk.byteLength === 0) return { ok: true, messages: [], byteLengths: [] }

    if (this.buffer.byteLength === 0) {
      this.buffer = chunk.slice()
    } else {
      const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength)
      merged.set(this.buffer, 0)
      merged.set(chunk, this.buffer.byteLength)
      this.buffer = merged
    }

    const messages: unknown[] = []
    const byteLengths: number[] = []
    let offset = 0

    while (this.buffer.byteLength - offset >= TIER2_MESSAGE_HEADER_BYTES) {
      const length = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        TIER2_MESSAGE_HEADER_BYTES,
      ).getUint32(0, false)
      if (length === 0) {
        return this.fail('invalid_json', 'Tier 2 message body cannot be empty')
      }
      if (length > TIER2_MAX_MESSAGE_BYTES) {
        return this.fail(
          'message_too_large',
          `Tier 2 message exceeds ${TIER2_MAX_MESSAGE_BYTES} bytes (${length} bytes)`,
        )
      }
      const total = TIER2_MESSAGE_HEADER_BYTES + length
      if (this.buffer.byteLength - offset < total) break
      const slice = this.buffer.subarray(offset + TIER2_MESSAGE_HEADER_BYTES, offset + total)
      let parsed: unknown
      try {
        parsed = JSON.parse(textDecoder.decode(slice)) as unknown
      } catch {
        return this.fail('invalid_json', 'Tier 2 message is not valid UTF-8 JSON')
      }
      messages.push(parsed)
      byteLengths.push(total)
      offset += total
    }

    if (offset > 0) {
      this.buffer = offset === this.buffer.byteLength ? EMPTY_BYTES : this.buffer.slice(offset)
    }

    return { ok: true, messages, byteLengths }
  }

  /** Wire bytes currently buffered for an incomplete trailing message frame. */
  get bufferedBytes(): number {
    return this.buffer.byteLength
  }

  /** 判断在收到 EOF 时是否存在未完整收尾的截断尾部字节。 */
  hasTrailingBytes(): boolean {
    return this.buffer.byteLength > 0
  }

  private fail(code: 'message_too_large' | 'invalid_json', message: string): Tier2DecodeResult {
    this.failed = true
    this.buffer = EMPTY_BYTES
    return { ok: false, code, message }
  }
}

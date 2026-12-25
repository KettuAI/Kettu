// Shared models, runtime validators, and binary/JSON stream codecs for Remote Desktop.
// Uses only cross-platform standard primitives declared in `runtime.d.ts`.

import { compareNativePluginVersions } from './native-plugins'
import { PortRequestError, type PortConnectionState } from './port-rpc'
import {
  parseClipboardPart,
  type RemoteDesktopClipboardPart,
  type RemoteDesktopOwnClipboard,
} from './remote-desktop-clipboard'
import { wholeJson } from './whole-text'

/**
 * What its channels between computers, and its program's handshake, go by. It was a plugin once, and
 * older apps and phones still ask for it by that plugin's id.
 */
export const REMOTE_DESKTOP_ID = 'sh.kettu.remote-desktop' as const

/**
 * The version of the protocol with its program, in the initial `kettu.handshake` stdio frame.
 * Distinct from `PLUGIN_STREAM_BUS_PROTOCOL_VERSION` (1) and `REMOTE_DESKTOP_VIDEO_PROTOCOL_VERSION` (1).
 */
export const REMOTE_DESKTOP_IPC_PROTOCOL_VERSION = 4

/** Stream Bus / Data Lane logical channel for bidirectional length-prefixed UTF-8 JSON control. */
export const REMOTE_DESKTOP_CONTROL_CHANNEL = 'rd/control' as const

/** Stream Bus / Data Lane logical channel for unidirectional 24-byte-header video packets. */
export const REMOTE_DESKTOP_VIDEO_CHANNEL = 'rd/video' as const

/** Fixed Big-Endian header size for every packet on `rd/video`. */
export const REMOTE_DESKTOP_VIDEO_HEADER_BYTES = 24

/** Wire version stored in byte 0 of every 24-byte `rd/video` packet header. */
export const REMOTE_DESKTOP_VIDEO_PROTOCOL_VERSION = 1

/** Maximum encoded payload bytes in a single `rd/video` packet (4 MiB). */
export const REMOTE_DESKTOP_MAX_VIDEO_PAYLOAD_BYTES = 4_194_304

/** Maximum UTF-8 JSON byte length for a single `rd/control` message (64 KiB). */
export const REMOTE_DESKTOP_MAX_CONTROL_MESSAGE_BYTES = 65_536

/** Length header bytes for `rd/control` framing (uint32 Big-Endian). */
export const REMOTE_DESKTOP_CONTROL_HEADER_BYTES = 4

/** Maximum unacknowledged video frames per viewer on the JSON/base64 RPC path (legacy constant). */
export const REMOTE_DESKTOP_MAX_IN_FLIGHT_FRAMES = 2

/** Extreme runaway unacked frame ceiling on the RPC path before dropping cleanly to the next IDR once. */
export const REMOTE_DESKTOP_RUNAWAY_IN_FLIGHT_FRAMES = 45

/** Maximum underlying Data Lane / SCTP send buffer bytes before dropping whole delta frames to next IDR once. */
export const REMOTE_DESKTOP_SCTP_MAX_BUFFERED_BYTES = 1_572_864

/** Maximum display index allowed in the 24-byte video packet header. */
export const REMOTE_DESKTOP_MAX_DISPLAY_INDEX = 15

/** Maximum UTF-8 byte length of a single Unicode `text` input event. */
export const REMOTE_DESKTOP_MAX_TEXT_BYTES = 4_096

/** Bitmask flags stored in byte 3 of the `rd/video` header. */
export const REMOTE_DESKTOP_FLAG_CURSOR_INCLUDED = 0x01
export const REMOTE_DESKTOP_FLAG_HARDWARE_ENCODED = 0x02

/** Wire byte values for `frameKind` at offset 1 of the `rd/video` header. */
export const RemoteDesktopFrameKindByte = {
  H264_CONFIG: 0x01,
  H264_KEY: 0x02,
  H264_DELTA: 0x03,
  JPEG_FRAME: 0x10,
} as const

export type RemoteDesktopFrameKindByte =
  (typeof RemoteDesktopFrameKindByte)[keyof typeof RemoteDesktopFrameKindByte]

export type RemoteDesktopFrameKind = 'config' | 'key' | 'delta' | 'jpeg'

export const REMOTE_DESKTOP_QUALITIES = ['auto', 'smooth', 'crisp', 'native'] as const
export type RemoteDesktopQuality = (typeof REMOTE_DESKTOP_QUALITIES)[number]

export const REMOTE_DESKTOP_CODECS = ['h264', 'jpeg'] as const
export type RemoteDesktopCodec = (typeof REMOTE_DESKTOP_CODECS)[number]

export const REMOTE_DESKTOP_MODES = ['control', 'view'] as const
export type RemoteDesktopMode = (typeof REMOTE_DESKTOP_MODES)[number]

export const REMOTE_DESKTOP_MODIFIERS = ['meta', 'ctrl', 'alt', 'shift'] as const
export type RemoteDesktopModifier = (typeof REMOTE_DESKTOP_MODIFIERS)[number]

export const REMOTE_DESKTOP_MOUSE_BUTTONS = ['left', 'right', 'middle'] as const
export type RemoteDesktopMouseButton = (typeof REMOTE_DESKTOP_MOUSE_BUTTONS)[number]

export const REMOTE_DESKTOP_MOUSE_ACTIONS = ['down', 'up', 'click', 'doubleClick'] as const
export type RemoteDesktopMouseAction = (typeof REMOTE_DESKTOP_MOUSE_ACTIONS)[number]

export const REMOTE_DESKTOP_KEY_ACTIONS = ['down', 'up', 'press'] as const
export type RemoteDesktopKeyAction = (typeof REMOTE_DESKTOP_KEY_ACTIONS)[number]

export const REMOTE_DESKTOP_CURSOR_SHAPES = [
  'arrow',
  'ibeam',
  'pointingHand',
  'crosshair',
  'resizeHorizontal',
  'resizeVertical',
] as const
export type RemoteDesktopCursorShape = (typeof REMOTE_DESKTOP_CURSOR_SHAPES)[number]

export const REMOTE_DESKTOP_NOTICE_CODES = [
  'uipi_blocked',
  'uipi_cleared',
  'permission_lost',
  'encoder_fallback',
  'display_asleep',
  'no_active_display',
  'screen_saver_view_only',
  'screen_saver_protected',
  'screen_saver_active',
  'screen_saver_cleared',
  'screen_locked',
  'screen_unlocked',
] as const
export type RemoteDesktopNoticeCode = (typeof REMOTE_DESKTOP_NOTICE_CODES)[number]

/** The notices that only end earlier ones, and which ones they end. */
const REMOTE_DESKTOP_NOTICE_ENDS: Partial<
  Record<RemoteDesktopNoticeCode, readonly RemoteDesktopNoticeCode[]>
> = {
  uipi_cleared: ['uipi_blocked'],
  screen_saver_cleared: ['screen_saver_view_only', 'screen_saver_protected', 'screen_saver_active'],
  screen_unlocked: ['screen_locked'],
}

/**
 * The notice a viewer shows after `next` arrives. A code this version does not know, from a newer
 * host, leaves the shown one alone.
 */
export function remoteDesktopNoticeAfter<T extends { code: RemoteDesktopNoticeCode }>(
  shown: T | null,
  next: T,
): T | null {
  if (!isRemoteDesktopNoticeCode(next.code)) return shown
  const ends = REMOTE_DESKTOP_NOTICE_ENDS[next.code]
  if (!ends) return next
  return shown && ends.includes(shown.code) ? null : shown
}

export const REMOTE_DESKTOP_CLOSE_REASONS = [
  'host_disconnected',
  'kicked_by_owner',
  'plugin_stopped',
  'disabled',
  'idle_timeout',
] as const
export type RemoteDesktopCloseReason = (typeof REMOTE_DESKTOP_CLOSE_REASONS)[number]

/** Idle keep-alive timeout before a suspended background viewer session disconnects automatically. */
export const REMOTE_DESKTOP_IDLE_SUSPEND_MS = 5 * 60_000

export const REMOTE_DESKTOP_PERMISSION_KINDS = ['screenRecording', 'accessibility'] as const
export type RemoteDesktopPermissionKind = (typeof REMOTE_DESKTOP_PERMISSION_KINDS)[number]

/** Host-side persistent Remote Desktop settings slice (`settings.remoteDesktop`). */
export interface RemoteDesktopSettings {
  enabled: boolean
  defaultQuality: RemoteDesktopQuality
  autoLockOnDisconnect: boolean
  smartModifierMap: boolean
  /** Whether text copied on either side can be pasted on the other. */
  shareClipboard: boolean
}

export const DEFAULT_REMOTE_DESKTOP_SETTINGS: RemoteDesktopSettings = {
  enabled: false,
  defaultQuality: 'auto',
  autoLockOnDisconnect: false,
  smartModifierMap: true,
  shareClipboard: true,
}

export interface RemoteDesktopPermissions {
  screenRecording: boolean
  accessibility: boolean
}

export interface RemoteDesktopDisplay {
  id: number
  index: number
  name: string
  width: number
  height: number
  scaleFactor: number
  primary: boolean
}

export type RemoteDesktopRouteKind =
  'lan-direct' | 'direct' | 'p2p' | 'own-relay' | 'ssh' | 'local' | 'relay'

export type RemoteDesktopTransportHint = 'direct' | 'p2p' | 'relay'

export interface RemoteDesktopControllerInfo {
  viewerId: string
  deviceId: string
  deviceName: string
  via: 'direct' | 'p2p' | 'relay' | 'local'
  /** Distinguishes human viewers from automated `caller.kind = 'agent'` vision sessions. */
  callerKind?: 'local' | 'remote' | 'agent'
  /** Present when `callerKind === 'agent'`. */
  agentName?: string
  /** Display name of the paired computer driving an automated session, when cross-host. */
  sourceHostName?: string
}

export interface RemoteDesktopAgentOperator {
  sessionId: string
  agentName: string
  /** Display name of the paired computer whose local Agent is automating this host, if cross-host. */
  sourceHostName?: string
  /** Origin session id on the paired computer, if cross-host. */
  sourceSessionId?: string
}

/** State shown in the host's non-dismissible top-of-screen Remote Desktop indicator pill. */
export interface RemoteDesktopIndicatorState {
  mode: RemoteDesktopMode
  deviceId?: string
  deviceName: string
  viewerCount: number
  /** Present when the active controller is an Agent using Remote Desktop full-screen vision. */
  agentName?: string
  /** Present when a paired computer's Agent holds control via Remote Desktop vision. */
  sourceHostName?: string
}

export interface RemoteDesktopHostStatus {
  supported: boolean
  /** Whether it has the program. An older host has it only with the Remote Desktop plugin. */
  installed: boolean
  enabled: boolean
  permissions: RemoteDesktopPermissions
  permissionsReady: boolean
  hardwareEncoder: boolean
  displays: RemoteDesktopDisplay[]
  activeController: RemoteDesktopControllerInfo | null
  viewerCount: number
  agentOperator: RemoteDesktopAgentOperator | null
}

export interface RemoteDesktopOpenParams {
  mode?: RemoteDesktopMode
  takeOver?: boolean
  quality?: RemoteDesktopQuality
  codec?: RemoteDesktopCodec
  displayIndex?: number
  mapPrimaryModifier?: boolean
  /** Request local cursor rendering (`cursorIncluded === false` on video frames); defaults to `true`. */
  localCursor?: boolean
  /** The viewer can take part in sharing the clipboard. */
  clipboard?: boolean
}

export interface RemoteDesktopIdrReasons {
  initial: number
  reconfigure: number
  viewerRequest: number
  postEncodeDrop: number
}

export interface RemoteDesktopFrameTiming {
  captureToEncodeMs: number
  encodeMs: number
  encodeToSendMs: number
  sendMs: number
}

/** Periodic (~1 Hz) encoder and transport diagnostics emitted by the Remote Desktop program. */
export interface RemoteDesktopSessionStats {
  fps: number
  bitrateBps: number
  estimatedBandwidthBps: number
  width: number
  height: number
  rttMs: number
  minRttMs: number
  queueDelayMs: number
  decodeMs: number
  inFlightFrames: number
  inFlightBytes: number
  droppedFrames: number
  keyframesLastMinute: number
  idrReasons: RemoteDesktopIdrReasons
  timing: RemoteDesktopFrameTiming
  hardware: boolean
  localCursor: boolean
}

export interface RemoteDesktopOpenResult {
  viewerId: string
  mode: RemoteDesktopMode
  displays: RemoteDesktopDisplay[]
  activeDisplayIndex: number
  codec: RemoteDesktopCodec
  hardwareEncoder: boolean
  width: number
  height: number
  activeController: RemoteDesktopControllerInfo | null
}

export type RemoteDesktopInputEvent =
  | { kind: 'mouseMove'; x: number; y: number }
  | { kind: 'mouseMoveRel'; dx: number; dy: number }
  | {
      kind: 'mouseButton'
      button: RemoteDesktopMouseButton
      action: RemoteDesktopMouseAction
      x?: number
      y?: number
      modifiers?: RemoteDesktopModifier[]
    }
  | { kind: 'wheel'; deltaX: number; deltaY: number; x?: number; y?: number }
  | {
      kind: 'key'
      code: string
      action: RemoteDesktopKeyAction
      modifiers?: RemoteDesktopModifier[]
    }
  | { kind: 'text'; text: string }

/** The input events that move or use the pointer. */
export type RemoteDesktopPointerEvent = Exclude<
  RemoteDesktopInputEvent,
  { kind: 'key' } | { kind: 'text' }
>

/** Decoded `rd/video` packet with its 24-byte Big-Endian header fields and raw payload. */
export interface RemoteDesktopVideoPacket {
  kind: RemoteDesktopFrameKind
  displayIndex: number
  cursorIncluded: boolean
  hardwareEncoded: boolean
  seq: number
  timestampUs: number
  width: number
  height: number
  payload: Uint8Array
}

/** Control messages sent from host to the Remote Desktop program over `rd/control`. */
export type RemoteDesktopHostToPluginControl =
  | {
      type: 'session.start'
      viewerId: string
      mode: RemoteDesktopMode
      quality: RemoteDesktopQuality
      codec: RemoteDesktopCodec
      displayIndex: number
      mapPrimaryModifier: boolean
      localCursor?: boolean
      transportHint?: RemoteDesktopTransportHint
    }
  | { type: 'session.setMode'; mode: RemoteDesktopMode }
  | { type: 'session.setQuality'; quality: RemoteDesktopQuality }
  | { type: 'session.selectDisplay'; displayIndex: number }
  | { type: 'session.setModifierMap'; mapPrimaryModifier: boolean }
  | { type: 'session.setLocalCursor'; localCursor: boolean }
  | { type: 'video.pause'; paused: boolean }
  | { type: 'video.requestKeyframe' }
  | {
      type: 'video.ack'
      seq: number
      /** Viewer monotonic receive timestamp in microseconds (immediate receive-ack). */
      recvAtUs?: number
      /** Wire packet byte length received for BWE estimation. */
      bytes?: number
      /** Optional decode latency reported asynchronously after decode completes. */
      decodeMs?: number
    }
  | { type: 'input'; event: RemoteDesktopInputEvent }
  | { type: 'input.releaseAll' }

/** Control messages sent from viewer to host over the binary Data Lane `rd/control` channel. */
export type RemoteDesktopViewerToHostControl =
  | { type: 'input'; event: RemoteDesktopInputEvent }
  | { type: 'input.releaseAll' }
  | {
      type: 'video.ack'
      seq: number
      recvAtUs?: number
      bytes?: number
      decodeMs?: number
    }
  | { type: 'video.pause'; paused: boolean }
  | { type: 'video.requestKeyframe' }
  | { type: 'session.setQuality'; quality: RemoteDesktopQuality }
  | { type: 'session.selectDisplay'; displayIndex: number }
  | { type: 'session.setMode'; mode: RemoteDesktopMode }
  | { type: 'session.setLocalCursor'; localCursor: boolean }
  | { type: 'session.takeOver' }
  | { type: 'session.ping'; id: number; sentAtMs: number }
  | RemoteDesktopClipboardPart

/** Control messages sent from host to viewer over the binary Data Lane `rd/control` channel. */
export type RemoteDesktopHostToViewerControl =
  | {
      type: 'session.ready'
      viewerId: string
      mode?: RemoteDesktopMode
      displays: RemoteDesktopDisplay[]
      activeDisplayIndex: number
      codec: RemoteDesktopCodec
      hardware: boolean
      width: number
      height: number
      activeController?: RemoteDesktopControllerInfo | null
      agentOperator?: RemoteDesktopAgentOperator | null
      /** The computer shares its clipboard with the device that controls it. */
      clipboard?: boolean
    }
  | {
      type: 'displays.changed'
      displays: RemoteDesktopDisplay[]
      activeDisplayIndex: number
    }
  | {
      type: 'cursor.state'
      x: number
      y: number
      visible: boolean
      shape: RemoteDesktopCursorShape
    }
  | {
      type: 'mode.changed'
      viewerId: string
      mode: RemoteDesktopMode
      activeController: RemoteDesktopControllerInfo | null
    }
  | {
      type: 'notice'
      code: RemoteDesktopNoticeCode
      message: string
    }
  | ({ type: 'session.stats' } & RemoteDesktopSessionStats)
  | {
      type: 'session.closed'
      viewerId: string
      reason: RemoteDesktopCloseReason
    }
  | {
      type: 'session.pong'
      id: number
      sentAtMs: number
      hostTimeMs: number
    }
  | RemoteDesktopClipboardPart
  /** Something was copied there that is too long to be carried over. */
  | { type: 'clipboard.long' }

/** Control messages sent from the Remote Desktop program to host over `rd/control`. */
export type RemoteDesktopPluginToHostControl =
  | {
      type: 'session.ready'
      viewerId: string
      displays: RemoteDesktopDisplay[]
      activeDisplayIndex: number
      codec: RemoteDesktopCodec
      hardware: boolean
      width: number
      height: number
    }
  | {
      type: 'displays.changed'
      displays: RemoteDesktopDisplay[]
      activeDisplayIndex: number
    }
  | {
      type: 'cursor.state'
      x: number
      y: number
      visible: boolean
      shape: RemoteDesktopCursorShape
    }
  | {
      type: 'notice'
      code: RemoteDesktopNoticeCode
      message: string
    }
  | ({ type: 'session.stats' } & RemoteDesktopSessionStats)

/** RPC methods exposed to paired owner clients and local renderer windows. */
export interface RemoteDesktopRemoteContract {
  'remoteDesktop.status': {
    params: Record<string, never> | undefined
    result: RemoteDesktopHostStatus
  }
  'remoteDesktop.open': {
    params: RemoteDesktopOpenParams | undefined
    result: RemoteDesktopOpenResult
  }
  'remoteDesktop.close': { params: { viewerId: string }; result: { ok: true } }
  'remoteDesktop.takeOver': {
    params: { viewerId: string }
    result: { mode: RemoteDesktopMode; activeController: RemoteDesktopControllerInfo | null }
  }
  'remoteDesktop.setMode': {
    params: { viewerId: string; mode: RemoteDesktopMode }
    result: { mode: RemoteDesktopMode; activeController: RemoteDesktopControllerInfo | null }
  }
  'remoteDesktop.selectDisplay': {
    params: { viewerId: string; displayIndex: number }
    result: { activeDisplayIndex: number; display: RemoteDesktopDisplay }
  }
  'remoteDesktop.setQuality': {
    params: { viewerId: string; quality: RemoteDesktopQuality }
    result: { quality: RemoteDesktopQuality }
  }
  'remoteDesktop.pause': {
    params: { viewerId: string; paused: boolean }
    result: { paused: boolean }
  }
  'remoteDesktop.requestKeyframe': {
    params: { viewerId: string }
    result: { ok: true }
  }
  'remoteDesktop.ack': {
    params: {
      viewerId: string
      seq: number
      recvAtUs?: number
      bytes?: number
      decodeMs?: number
    }
    result: { ok: true }
  }
  'remoteDesktop.input': {
    params: { viewerId: string; event: RemoteDesktopInputEvent }
    result: { ok: true }
  }
  'remoteDesktop.releaseAll': {
    params: { viewerId: string }
    result: { ok: true }
  }
}

/** Local-only setup and emergency control methods (refused for paired remote devices). */
export interface RemoteDesktopLocalContract {
  'remoteDesktop.probePermissions': {
    params: Record<string, never> | undefined
    result: RemoteDesktopHostStatus
  }
  'remoteDesktop.requestPermission': {
    params: { permission: RemoteDesktopPermissionKind }
    result: RemoteDesktopHostStatus
  }
  'remoteDesktop.disconnectAll': {
    params: Record<string, never> | undefined
    result: { ok: true }
  }
}

export type RemoteDesktopContract = RemoteDesktopRemoteContract & RemoteDesktopLocalContract
export type RemoteDesktopRemoteMethod = keyof RemoteDesktopRemoteContract
export type RemoteDesktopLocalMethod = keyof RemoteDesktopLocalContract
export type RemoteDesktopMethod = keyof RemoteDesktopContract
export type RemoteDesktopParams<M extends RemoteDesktopMethod> = RemoteDesktopContract[M]['params']
export type RemoteDesktopResult<M extends RemoteDesktopMethod> = RemoteDesktopContract[M]['result']

export const REMOTE_DESKTOP_REMOTE_METHODS = [
  'remoteDesktop.status',
  'remoteDesktop.open',
  'remoteDesktop.close',
  'remoteDesktop.takeOver',
  'remoteDesktop.setMode',
  'remoteDesktop.selectDisplay',
  'remoteDesktop.setQuality',
  'remoteDesktop.pause',
  'remoteDesktop.requestKeyframe',
  'remoteDesktop.ack',
  'remoteDesktop.input',
  'remoteDesktop.releaseAll',
] as const satisfies readonly RemoteDesktopRemoteMethod[]

export const REMOTE_DESKTOP_LOCAL_METHODS = [
  'remoteDesktop.probePermissions',
  'remoteDesktop.requestPermission',
  'remoteDesktop.disconnectAll',
] as const satisfies readonly RemoteDesktopLocalMethod[]

export const REMOTE_DESKTOP_METHODS = [
  ...REMOTE_DESKTOP_REMOTE_METHODS,
  ...REMOTE_DESKTOP_LOCAL_METHODS,
] as const satisfies readonly RemoteDesktopMethod[]

const REMOTE_METHOD_SET: ReadonlySet<string> = new Set(REMOTE_DESKTOP_REMOTE_METHODS)
const LOCAL_METHOD_SET: ReadonlySet<string> = new Set(REMOTE_DESKTOP_LOCAL_METHODS)

export function isRemoteDesktopRemoteMethod(value: unknown): value is RemoteDesktopRemoteMethod {
  return typeof value === 'string' && REMOTE_METHOD_SET.has(value)
}

export function isRemoteDesktopLocalMethod(value: unknown): value is RemoteDesktopLocalMethod {
  return typeof value === 'string' && LOCAL_METHOD_SET.has(value)
}

export function isRemoteDesktopMethod(value: unknown): value is RemoteDesktopMethod {
  return isRemoteDesktopRemoteMethod(value) || isRemoteDesktopLocalMethod(value)
}

/** Real-time Remote Desktop events pushed from host to connected clients. */
export type RemoteDesktopEvent =
  | { type: 'remoteDesktop.status'; status: RemoteDesktopHostStatus }
  | {
      type: 'remoteDesktop.frame'
      viewerId: string
      kind: RemoteDesktopFrameKind
      displayIndex: number
      seq: number
      timestampUs: number
      width: number
      height: number
      cursorIncluded: boolean
      hardwareEncoded: boolean
      data: Uint8Array | string
    }
  | {
      type: 'remoteDesktop.cursor'
      viewerId: string
      x: number
      y: number
      visible: boolean
      shape: RemoteDesktopCursorShape
    }
  | {
      type: 'remoteDesktop.displays'
      viewerId: string
      displays: RemoteDesktopDisplay[]
      activeDisplayIndex: number
    }
  | {
      type: 'remoteDesktop.modeChanged'
      viewerId: string
      mode: RemoteDesktopMode
      activeController: RemoteDesktopControllerInfo | null
    }
  | {
      type: 'remoteDesktop.notice'
      viewerId: string
      code: RemoteDesktopNoticeCode
      message: string
    }
  | {
      type: 'remoteDesktop.stats'
      viewerId: string
      stats: RemoteDesktopSessionStats
    }
  | {
      type: 'remoteDesktop.closed'
      viewerId: string
      reason: RemoteDesktopCloseReason
    }

/** Error payload returned when a binary Remote Desktop viewer session fails or is restricted. */
export interface RemoteDesktopViewerError {
  code: string
  message: string
  officialRelayRestricted?: boolean
  p2pReason?: string
  retryAfterMs?: number
}

/** Parameters passed when opening a binary Data Lane Remote Desktop viewer session. */
export interface RemoteDesktopBinaryViewerOpenParams extends RemoteDesktopOpenParams {
  bypassP2pBackoff?: boolean
}

/** Messages flowing from the binary viewer bridge (`remote-host` or `WebDataLane`) to the viewer UI. */
export type RemoteDesktopViewerInbound =
  | {
      type: 'phase'
      phase: 'connecting' | 'p2p' | 'live'
      routeKind?: RemoteDesktopRouteKind
    }
  | { type: 'control'; message: RemoteDesktopHostToViewerControl }
  | { type: 'video'; packet: RemoteDesktopVideoPacket }
  | { type: 'fallback-rpc'; routeKind: RemoteDesktopRouteKind }
  | { type: 'error'; error: RemoteDesktopViewerError }
  | {
      type: 'closed'
      reason?: RemoteDesktopCloseReason
      transportDropped?: boolean
      routeKind?: RemoteDesktopRouteKind
    }

/** Messages flowing from the viewer UI to the binary viewer bridge. */
export type RemoteDesktopViewerOutbound =
  { type: 'control'; message: RemoteDesktopViewerToHostControl } | { type: 'close' }

/** Live binary viewer session handle (raw `Uint8Array` frames, zero base64, fire-and-forget input). */
export interface RemoteDesktopBinaryViewerHandle {
  send(message: RemoteDesktopViewerToHostControl): void
  onMessage(listener: (message: RemoteDesktopViewerInbound) => void): () => void
  close(): void
}

/** Renderer bridge exposed as `window.kettu.remoteDesktop`. */
export interface RemoteDesktopApi {
  request<M extends RemoteDesktopMethod>(
    method: M,
    params?: RemoteDesktopParams<M>,
  ): Promise<RemoteDesktopResult<M>>
  onEvent(listener: (event: RemoteDesktopEvent) => void): () => void
  onConnection(listener: (state: PortConnectionState) => void): () => void
  /**
   * Opens a zero-base64 binary Data Lane viewer session (`rd/control` + `rd/video`).
   * On Desktop, `hostId` is the target paired host; on Web, `hostId` is `null` (the active host).
   */
  openBinaryViewer?(
    hostId: string | null,
    params?: RemoteDesktopBinaryViewerOpenParams,
  ): RemoteDesktopBinaryViewerHandle
  /** This device's clipboard, which a page in a browser may not read by itself. */
  clipboard?: RemoteDesktopOwnClipboard
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })
const EMPTY_BYTES = new Uint8Array(0)
const KEY_CODE_RE = /^[A-Za-z][A-Za-z0-9]{0,31}$/
const PLUGIN_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]{1,64}))?$/

/**
 * Last version of the program that did not recognize `input.releaseAll`.
 * Binaries at or below this version reject unknown control variants and cancel `rd/control`.
 */
const INPUT_RELEASE_ALL_UNSUPPORTED_MAX_VERSION = '1.1.0'

/**
 * Returns true when the running program supports the `input.releaseAll` control message
 * (> 1.1.0).
 */
export function pluginSupportsRemoteDesktopInputReleaseAll(
  version: string | null | undefined,
): boolean {
  if (typeof version !== 'string') return false
  const trimmed = version.trim()
  if (!PLUGIN_SEMVER_RE.test(trimmed)) return false
  return compareNativePluginVersions(trimmed, INPUT_RELEASE_ALL_UNSUPPORTED_MAX_VERSION) > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function clampUnit(value: number): number {
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

export function isRemoteDesktopQuality(value: unknown): value is RemoteDesktopQuality {
  return (
    typeof value === 'string' && (REMOTE_DESKTOP_QUALITIES as readonly string[]).includes(value)
  )
}

export function isRemoteDesktopCodec(value: unknown): value is RemoteDesktopCodec {
  return typeof value === 'string' && (REMOTE_DESKTOP_CODECS as readonly string[]).includes(value)
}

export function isRemoteDesktopMode(value: unknown): value is RemoteDesktopMode {
  return typeof value === 'string' && (REMOTE_DESKTOP_MODES as readonly string[]).includes(value)
}

export function isRemoteDesktopPermissionKind(
  value: unknown,
): value is RemoteDesktopPermissionKind {
  return (
    typeof value === 'string' &&
    (REMOTE_DESKTOP_PERMISSION_KINDS as readonly string[]).includes(value)
  )
}

export function isRemoteDesktopCursorShape(value: unknown): value is RemoteDesktopCursorShape {
  return (
    typeof value === 'string' && (REMOTE_DESKTOP_CURSOR_SHAPES as readonly string[]).includes(value)
  )
}

export function isRemoteDesktopNoticeCode(value: unknown): value is RemoteDesktopNoticeCode {
  return (
    typeof value === 'string' && (REMOTE_DESKTOP_NOTICE_CODES as readonly string[]).includes(value)
  )
}

export function isRemoteDesktopDisplay(value: unknown): value is RemoteDesktopDisplay {
  if (!isRecord(value)) return false
  return (
    typeof value.id === 'number' &&
    Number.isSafeInteger(value.id) &&
    value.id >= 0 &&
    typeof value.index === 'number' &&
    Number.isInteger(value.index) &&
    value.index >= 0 &&
    value.index <= REMOTE_DESKTOP_MAX_DISPLAY_INDEX &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    value.name.length <= 256 &&
    typeof value.width === 'number' &&
    Number.isInteger(value.width) &&
    value.width > 0 &&
    value.width <= 32768 &&
    typeof value.height === 'number' &&
    Number.isInteger(value.height) &&
    value.height > 0 &&
    value.height <= 32768 &&
    isFiniteNum(value.scaleFactor) &&
    value.scaleFactor > 0 &&
    value.scaleFactor <= 16 &&
    typeof value.primary === 'boolean'
  )
}

function parseModifiers(value: unknown): RemoteDesktopModifier[] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > REMOTE_DESKTOP_MODIFIERS.length) return null
  const out: RemoteDesktopModifier[] = []
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      !(REMOTE_DESKTOP_MODIFIERS as readonly string[]).includes(item)
    ) {
      return null
    }
    const mod = item as RemoteDesktopModifier
    if (!out.includes(mod)) out.push(mod)
  }
  return out
}

/**
 * Validates and normalizes an untrusted Remote Desktop input event.
 * Clamps normalized `[0, 1]` coordinates to bounds while rejecting malformed fields or oversized text.
 */
export function sanitizeRemoteDesktopInputEvent(value: unknown): RemoteDesktopInputEvent | null {
  if (!isRecord(value) || typeof value.kind !== 'string') return null
  switch (value.kind) {
    case 'mouseMove': {
      if (!isFiniteNum(value.x) || !isFiniteNum(value.y)) return null
      return { kind: 'mouseMove', x: clampUnit(value.x), y: clampUnit(value.y) }
    }
    case 'mouseMoveRel': {
      if (!isFiniteNum(value.dx) || !isFiniteNum(value.dy)) return null
      if (Math.abs(value.dx) > 10_000 || Math.abs(value.dy) > 10_000) return null
      return { kind: 'mouseMoveRel', dx: value.dx, dy: value.dy }
    }
    case 'mouseButton': {
      if (
        typeof value.button !== 'string' ||
        !(REMOTE_DESKTOP_MOUSE_BUTTONS as readonly string[]).includes(value.button)
      ) {
        return null
      }
      if (
        typeof value.action !== 'string' ||
        !(REMOTE_DESKTOP_MOUSE_ACTIONS as readonly string[]).includes(value.action)
      ) {
        return null
      }
      const hasX = value.x !== undefined
      const hasY = value.y !== undefined
      if (hasX !== hasY) return null
      if (hasX && (!isFiniteNum(value.x) || !isFiniteNum(value.y))) return null
      const modifiers = parseModifiers(value.modifiers)
      if (modifiers === null) return null
      return {
        kind: 'mouseButton',
        button: value.button as RemoteDesktopMouseButton,
        action: value.action as RemoteDesktopMouseAction,
        ...(hasX ? { x: clampUnit(value.x as number), y: clampUnit(value.y as number) } : {}),
        ...(modifiers !== undefined ? { modifiers } : {}),
      }
    }
    case 'wheel': {
      if (!isFiniteNum(value.deltaX) || !isFiniteNum(value.deltaY)) return null
      if (Math.abs(value.deltaX) > 10_000 || Math.abs(value.deltaY) > 10_000) return null
      const hasX = value.x !== undefined
      const hasY = value.y !== undefined
      if (hasX !== hasY) return null
      if (hasX && (!isFiniteNum(value.x) || !isFiniteNum(value.y))) return null
      return {
        kind: 'wheel',
        deltaX: value.deltaX,
        deltaY: value.deltaY,
        ...(hasX ? { x: clampUnit(value.x as number), y: clampUnit(value.y as number) } : {}),
      }
    }
    case 'key': {
      if (typeof value.code !== 'string' || !KEY_CODE_RE.test(value.code)) return null
      if (
        typeof value.action !== 'string' ||
        !(REMOTE_DESKTOP_KEY_ACTIONS as readonly string[]).includes(value.action)
      ) {
        return null
      }
      const modifiers = parseModifiers(value.modifiers)
      if (modifiers === null) return null
      return {
        kind: 'key',
        code: value.code,
        action: value.action as RemoteDesktopKeyAction,
        ...(modifiers !== undefined ? { modifiers } : {}),
      }
    }
    case 'text': {
      if (typeof value.text !== 'string' || value.text.length === 0) return null
      if (textEncoder.encode(value.text).byteLength > REMOTE_DESKTOP_MAX_TEXT_BYTES) return null
      return { kind: 'text', text: value.text }
    }
    default:
      return null
  }
}

/** Strict runtime type guard for a valid `RemoteDesktopInputEvent` with normalized `[0, 1]` coords. */
export function isRemoteDesktopInputEvent(value: unknown): value is RemoteDesktopInputEvent {
  if (!isRecord(value)) return false
  const sanitized = sanitizeRemoteDesktopInputEvent(value)
  if (!sanitized) return false
  if ('x' in sanitized && sanitized.x !== undefined && value.x !== sanitized.x) return false
  if ('y' in sanitized && sanitized.y !== undefined && value.y !== sanitized.y) return false
  return true
}

/**
 * Validates and normalizes an untrusted viewer-to-host control message received over `rd/control`.
 * Returns `null` when the message type is unknown or required fields are malformed.
 */
export function parseRemoteDesktopViewerControl(
  value: unknown,
): RemoteDesktopViewerToHostControl | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null
  switch (value.type) {
    case 'input': {
      const event = sanitizeRemoteDesktopInputEvent(value.event)
      return event ? { type: 'input', event } : null
    }
    case 'input.releaseAll':
      return { type: 'input.releaseAll' }
    case 'video.ack': {
      if (typeof value.seq !== 'number' || !Number.isInteger(value.seq) || value.seq < 0) {
        return null
      }
      const recvAtUs =
        typeof value.recvAtUs === 'number' && Number.isFinite(value.recvAtUs) && value.recvAtUs >= 0
          ? value.recvAtUs
          : undefined
      const bytes =
        typeof value.bytes === 'number' && Number.isInteger(value.bytes) && value.bytes >= 0
          ? value.bytes
          : undefined
      const decodeMs =
        typeof value.decodeMs === 'number' && Number.isFinite(value.decodeMs) && value.decodeMs >= 0
          ? value.decodeMs
          : undefined
      return {
        type: 'video.ack',
        seq: value.seq,
        ...(recvAtUs !== undefined ? { recvAtUs } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
        ...(decodeMs !== undefined ? { decodeMs } : {}),
      }
    }
    case 'video.pause':
      return typeof value.paused === 'boolean'
        ? { type: 'video.pause', paused: value.paused }
        : null
    case 'video.requestKeyframe':
      return { type: 'video.requestKeyframe' }
    case 'session.setQuality':
      return isRemoteDesktopQuality(value.quality)
        ? { type: 'session.setQuality', quality: value.quality }
        : null
    case 'session.selectDisplay':
      return typeof value.displayIndex === 'number' &&
        Number.isInteger(value.displayIndex) &&
        value.displayIndex >= 0
        ? { type: 'session.selectDisplay', displayIndex: value.displayIndex }
        : null
    case 'session.setMode':
      return isRemoteDesktopMode(value.mode) ? { type: 'session.setMode', mode: value.mode } : null
    case 'session.setLocalCursor':
      return typeof value.localCursor === 'boolean'
        ? { type: 'session.setLocalCursor', localCursor: value.localCursor }
        : null
    case 'session.takeOver':
      return { type: 'session.takeOver' }
    case 'session.ping':
      return typeof value.id === 'number' &&
        Number.isInteger(value.id) &&
        typeof value.sentAtMs === 'number' &&
        Number.isFinite(value.sentAtMs)
        ? { type: 'session.ping', id: value.id, sentAtMs: value.sentAtMs }
        : null
    case 'clipboard':
      return parseClipboardPart(value)
    default:
      return null
  }
}

export function frameKindToByte(kind: RemoteDesktopFrameKind): RemoteDesktopFrameKindByte {
  switch (kind) {
    case 'config':
      return RemoteDesktopFrameKindByte.H264_CONFIG
    case 'key':
      return RemoteDesktopFrameKindByte.H264_KEY
    case 'delta':
      return RemoteDesktopFrameKindByte.H264_DELTA
    case 'jpeg':
      return RemoteDesktopFrameKindByte.JPEG_FRAME
  }
}

export function byteToFrameKind(byte: number): RemoteDesktopFrameKind | null {
  switch (byte) {
    case RemoteDesktopFrameKindByte.H264_CONFIG:
      return 'config'
    case RemoteDesktopFrameKindByte.H264_KEY:
      return 'key'
    case RemoteDesktopFrameKindByte.H264_DELTA:
      return 'delta'
    case RemoteDesktopFrameKindByte.JPEG_FRAME:
      return 'jpeg'
    default:
      return null
  }
}

/** Encodes a `rd/video` packet into its exact 24-byte Big-Endian header + payload bytes. */
export function encodeRemoteDesktopVideoFrame(packet: RemoteDesktopVideoPacket): Uint8Array {
  if (
    !Number.isInteger(packet.displayIndex) ||
    packet.displayIndex < 0 ||
    packet.displayIndex > REMOTE_DESKTOP_MAX_DISPLAY_INDEX
  ) {
    throw new RangeError(`Invalid displayIndex: ${String(packet.displayIndex)}`)
  }
  if (!Number.isInteger(packet.seq) || packet.seq < 0 || packet.seq > 0xffffffff) {
    throw new RangeError(`Invalid seq: ${String(packet.seq)}`)
  }
  if (!Number.isSafeInteger(packet.timestampUs) || packet.timestampUs < 0) {
    throw new RangeError(`Invalid timestampUs: ${String(packet.timestampUs)}`)
  }
  if (!Number.isInteger(packet.width) || packet.width < 0 || packet.width > 0xffff) {
    throw new RangeError(`Invalid width: ${String(packet.width)}`)
  }
  if (!Number.isInteger(packet.height) || packet.height < 0 || packet.height > 0xffff) {
    throw new RangeError(`Invalid height: ${String(packet.height)}`)
  }
  const payloadLen = packet.payload.byteLength
  if (payloadLen > REMOTE_DESKTOP_MAX_VIDEO_PAYLOAD_BYTES) {
    throw new RangeError(
      `Video payload exceeds maximum (${payloadLen} > ${REMOTE_DESKTOP_MAX_VIDEO_PAYLOAD_BYTES})`,
    )
  }

  const out = new Uint8Array(REMOTE_DESKTOP_VIDEO_HEADER_BYTES + payloadLen)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  out[0] = REMOTE_DESKTOP_VIDEO_PROTOCOL_VERSION
  out[1] = frameKindToByte(packet.kind)
  out[2] = packet.displayIndex
  out[3] =
    (packet.cursorIncluded ? REMOTE_DESKTOP_FLAG_CURSOR_INCLUDED : 0) |
    (packet.hardwareEncoded ? REMOTE_DESKTOP_FLAG_HARDWARE_ENCODED : 0)
  view.setUint32(4, packet.seq, false)
  view.setBigUint64(8, BigInt(packet.timestampUs), false)
  view.setUint16(16, packet.width, false)
  view.setUint16(18, packet.height, false)
  view.setUint32(20, payloadLen, false)
  if (payloadLen > 0) out.set(packet.payload, REMOTE_DESKTOP_VIDEO_HEADER_BYTES)
  return out
}

/** Decodes a single exact-sized `rd/video` packet; returns null on malformed header or length mismatch. */
export function decodeRemoteDesktopVideoFrame(bytes: Uint8Array): RemoteDesktopVideoPacket | null {
  if (bytes.byteLength < REMOTE_DESKTOP_VIDEO_HEADER_BYTES) return null
  if (bytes[0] !== REMOTE_DESKTOP_VIDEO_PROTOCOL_VERSION) return null
  const kind = byteToFrameKind(bytes[1]!)
  if (!kind) return null
  const displayIndex = bytes[2]!
  if (displayIndex > REMOTE_DESKTOP_MAX_DISPLAY_INDEX) return null
  const flags = bytes[3]!
  const view = new DataView(bytes.buffer, bytes.byteOffset, REMOTE_DESKTOP_VIDEO_HEADER_BYTES)
  const seq = view.getUint32(4, false)
  const tsBig = view.getBigUint64(8, false)
  if (tsBig > BigInt(Number.MAX_SAFE_INTEGER)) return null
  const width = view.getUint16(16, false)
  const height = view.getUint16(18, false)
  const payloadLength = view.getUint32(20, false)
  if (payloadLength > REMOTE_DESKTOP_MAX_VIDEO_PAYLOAD_BYTES) return null
  if (bytes.byteLength !== REMOTE_DESKTOP_VIDEO_HEADER_BYTES + payloadLength) return null
  const payload =
    payloadLength === 0
      ? EMPTY_BYTES
      : bytes.slice(
          REMOTE_DESKTOP_VIDEO_HEADER_BYTES,
          REMOTE_DESKTOP_VIDEO_HEADER_BYTES + payloadLength,
        )
  return {
    kind,
    displayIndex,
    cursorIncluded: (flags & REMOTE_DESKTOP_FLAG_CURSOR_INCLUDED) !== 0,
    hardwareEncoded: (flags & REMOTE_DESKTOP_FLAG_HARDWARE_ENCODED) !== 0,
    seq,
    timestampUs: Number(tsBig),
    width,
    height,
    payload,
  }
}

export type RemoteDesktopVideoDecodeResult =
  | { ok: true; packets: RemoteDesktopVideoPacket[] }
  | { ok: false; code: 'protocol_error' | 'frame_too_large'; message: string }

/** Streaming incremental decoder for 24-byte-header `rd/video` packets split across chunks. */
export class RemoteDesktopVideoStreamDecoder {
  private buffer: Uint8Array = EMPTY_BYTES
  private failed = false

  push(chunk: Uint8Array): RemoteDesktopVideoDecodeResult {
    if (this.failed) {
      return { ok: false, code: 'protocol_error', message: 'Video decoder is in failed state' }
    }
    if (chunk.byteLength === 0) return { ok: true, packets: [] }

    if (this.buffer.byteLength === 0) {
      this.buffer = chunk.slice()
    } else {
      const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength)
      merged.set(this.buffer, 0)
      merged.set(chunk, this.buffer.byteLength)
      this.buffer = merged
    }

    const packets: RemoteDesktopVideoPacket[] = []
    let offset = 0

    while (this.buffer.byteLength - offset >= REMOTE_DESKTOP_VIDEO_HEADER_BYTES) {
      const version = this.buffer[offset]!
      if (version !== REMOTE_DESKTOP_VIDEO_PROTOCOL_VERSION) {
        return this.fail('protocol_error', `Unsupported video packet version ${version}`)
      }
      const kind = byteToFrameKind(this.buffer[offset + 1]!)
      if (!kind) {
        return this.fail('protocol_error', `Unknown video frame kind ${this.buffer[offset + 1]!}`)
      }
      const displayIndex = this.buffer[offset + 2]!
      if (displayIndex > REMOTE_DESKTOP_MAX_DISPLAY_INDEX) {
        return this.fail('protocol_error', `Invalid display index ${displayIndex}`)
      }
      const flags = this.buffer[offset + 3]!
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        REMOTE_DESKTOP_VIDEO_HEADER_BYTES,
      )
      const seq = view.getUint32(4, false)
      const tsBig = view.getBigUint64(8, false)
      if (tsBig > BigInt(Number.MAX_SAFE_INTEGER)) {
        return this.fail('protocol_error', 'Video timestamp exceeds safe integer range')
      }
      const width = view.getUint16(16, false)
      const height = view.getUint16(18, false)
      const payloadLength = view.getUint32(20, false)
      if (payloadLength > REMOTE_DESKTOP_MAX_VIDEO_PAYLOAD_BYTES) {
        return this.fail(
          'frame_too_large',
          `Video payload ${payloadLength} exceeds maximum ${REMOTE_DESKTOP_MAX_VIDEO_PAYLOAD_BYTES}`,
        )
      }
      const total = REMOTE_DESKTOP_VIDEO_HEADER_BYTES + payloadLength
      if (this.buffer.byteLength - offset < total) break
      const payload =
        payloadLength === 0
          ? EMPTY_BYTES
          : this.buffer.slice(offset + REMOTE_DESKTOP_VIDEO_HEADER_BYTES, offset + total)
      packets.push({
        kind,
        displayIndex,
        cursorIncluded: (flags & REMOTE_DESKTOP_FLAG_CURSOR_INCLUDED) !== 0,
        hardwareEncoded: (flags & REMOTE_DESKTOP_FLAG_HARDWARE_ENCODED) !== 0,
        seq,
        timestampUs: Number(tsBig),
        width,
        height,
        payload,
      })
      offset += total
    }

    if (offset > 0) {
      this.buffer = offset === this.buffer.byteLength ? EMPTY_BYTES : this.buffer.slice(offset)
    }
    return { ok: true, packets }
  }

  hasTrailingBytes(): boolean {
    return this.buffer.byteLength > 0
  }

  private fail(
    code: 'protocol_error' | 'frame_too_large',
    message: string,
  ): RemoteDesktopVideoDecodeResult {
    this.failed = true
    this.buffer = EMPTY_BYTES
    return { ok: false, code, message }
  }
}

/** Encodes a `rd/control` JSON message with a 4-byte Big-Endian length prefix (max 64 KiB). */
export function encodeRemoteDesktopControlMessage(message: unknown): Uint8Array {
  let json: string | undefined
  try {
    json = JSON.stringify(message)
  } catch {
    throw new PortRequestError({
      code: 'invalid_params',
      message: 'Remote desktop control message is not JSON-serializable',
    })
  }
  if (json === undefined) {
    throw new PortRequestError({
      code: 'invalid_params',
      message: 'Remote desktop control message cannot be undefined',
    })
  }
  const body = textEncoder.encode(wholeJson(json))
  if (body.byteLength === 0 || body.byteLength > REMOTE_DESKTOP_MAX_CONTROL_MESSAGE_BYTES) {
    throw new PortRequestError({
      code: 'invalid_params',
      message: `Remote desktop control message exceeds ${REMOTE_DESKTOP_MAX_CONTROL_MESSAGE_BYTES} bytes`,
    })
  }
  const out = new Uint8Array(REMOTE_DESKTOP_CONTROL_HEADER_BYTES + body.byteLength)
  new DataView(out.buffer, out.byteOffset, REMOTE_DESKTOP_CONTROL_HEADER_BYTES).setUint32(
    0,
    body.byteLength,
    false,
  )
  out.set(body, REMOTE_DESKTOP_CONTROL_HEADER_BYTES)
  return out
}

export type RemoteDesktopControlDecodeResult =
  | { ok: true; messages: unknown[] }
  | { ok: false; code: 'message_too_large' | 'invalid_json'; message: string }

/** Streaming decoder for 4-byte BE length-prefixed UTF-8 JSON messages on `rd/control`. */
export class RemoteDesktopControlDecoder {
  private buffer: Uint8Array = EMPTY_BYTES
  private failed = false

  push(chunk: Uint8Array): RemoteDesktopControlDecodeResult {
    if (this.failed) {
      return { ok: false, code: 'invalid_json', message: 'Control decoder is in failed state' }
    }
    if (chunk.byteLength === 0) return { ok: true, messages: [] }

    if (this.buffer.byteLength === 0) {
      this.buffer = chunk.slice()
    } else {
      const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength)
      merged.set(this.buffer, 0)
      merged.set(chunk, this.buffer.byteLength)
      this.buffer = merged
    }

    const messages: unknown[] = []
    let offset = 0

    while (this.buffer.byteLength - offset >= REMOTE_DESKTOP_CONTROL_HEADER_BYTES) {
      const length = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        REMOTE_DESKTOP_CONTROL_HEADER_BYTES,
      ).getUint32(0, false)
      if (length === 0) {
        return this.fail('invalid_json', 'Remote desktop control message body cannot be empty')
      }
      if (length > REMOTE_DESKTOP_MAX_CONTROL_MESSAGE_BYTES) {
        return this.fail(
          'message_too_large',
          `Remote desktop control message exceeds ${REMOTE_DESKTOP_MAX_CONTROL_MESSAGE_BYTES} bytes (${length} bytes)`,
        )
      }
      const total = REMOTE_DESKTOP_CONTROL_HEADER_BYTES + length
      if (this.buffer.byteLength - offset < total) break
      const slice = this.buffer.subarray(
        offset + REMOTE_DESKTOP_CONTROL_HEADER_BYTES,
        offset + total,
      )
      try {
        messages.push(JSON.parse(textDecoder.decode(slice)) as unknown)
      } catch {
        return this.fail('invalid_json', 'Remote desktop control message is not valid UTF-8 JSON')
      }
      offset += total
    }

    if (offset > 0) {
      this.buffer = offset === this.buffer.byteLength ? EMPTY_BYTES : this.buffer.slice(offset)
    }
    return { ok: true, messages }
  }

  hasTrailingBytes(): boolean {
    return this.buffer.byteLength > 0
  }

  private fail(
    code: 'message_too_large' | 'invalid_json',
    message: string,
  ): RemoteDesktopControlDecodeResult {
    this.failed = true
    this.buffer = EMPTY_BYTES
    return { ok: false, code, message }
  }
}

/** Derives a WebCodecs `avc1.PPCCLL` codec string from an ISO/IEC 14496-15 `avcC` record. */
export function avcCodecFromConfig(avcC: Uint8Array): string {
  if (avcC.byteLength < 4) return 'avc1.42e01e'
  const hex = (byte: number): string => byte.toString(16).padStart(2, '0')
  return `avc1.${hex(avcC[1]!)}${hex(avcC[2]!)}${hex(avcC[3]!)}`
}

/** Maximum viewer-scoped events buffered while `remoteDesktop.open` is still in flight. */
export const REMOTE_DESKTOP_PRE_OPEN_BUFFER_LIMIT = 64

type ViewerScopedRemoteDesktopEvent = Exclude<RemoteDesktopEvent, { type: 'remoteDesktop.status' }>

/**
 * Buffers viewer-scoped `remoteDesktop.*` events that arrive on fast event lanes before
 * `remoteDesktop.open` resolves with its `viewerId`, then replays matching events synchronously
 * once `open` settles.
 */
export class RemoteDesktopOpenEventBuffer {
  private settled = false
  private viewerId: string | null = null
  private readonly buffered: ViewerScopedRemoteDesktopEvent[] = []

  constructor(private readonly maxBuffered = REMOTE_DESKTOP_PRE_OPEN_BUFFER_LIMIT) {}

  push(event: RemoteDesktopEvent, dispatch: (event: RemoteDesktopEvent) => void): void {
    if (event.type === 'remoteDesktop.status') {
      dispatch(event)
      return
    }
    if (!this.settled && this.viewerId === null) {
      if (this.buffered.length < this.maxBuffered) {
        this.buffered.push(event)
      }
      return
    }
    if (this.viewerId !== null && event.viewerId === this.viewerId) {
      dispatch(event)
    }
  }

  resolve(viewerId: string, dispatch: (event: RemoteDesktopEvent) => void): number {
    this.settled = true
    this.viewerId = viewerId
    const queued = this.buffered.splice(0)
    let replayed = 0
    for (const event of queued) {
      if (this.viewerId !== viewerId) break
      if (event.viewerId === viewerId) {
        dispatch(event)
        replayed++
      }
    }
    return replayed
  }

  clear(): void {
    this.settled = true
    this.viewerId = null
    this.buffered.length = 0
  }

  get pendingCount(): number {
    return this.buffered.length
  }
}

/** Key codes intercepted on the viewer stage even when full shortcut capture is off. */
export const REMOTE_DESKTOP_CAPTURE_BYPASS_CODES: ReadonlySet<string> = new Set([
  'Tab',
  'Escape',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
  'Space',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

/** Standalone system shortcut modifier key codes that can initiate OS/app focus switches. */
export const REMOTE_DESKTOP_SYSTEM_MODIFIER_CODES: ReadonlySet<string> = new Set([
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
])

export interface RemoteDesktopModifierFlagsLike {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}

export interface RemoteDesktopKeyboardInputLike extends RemoteDesktopModifierFlagsLike {
  code: string
  isComposing?: boolean
  keyCode?: number
}

export type RemoteDesktopKeyInputEvent = Extract<RemoteDesktopInputEvent, { kind: 'key' }>

export interface RemoteDesktopKeyPlan {
  event: RemoteDesktopKeyInputEvent | null
  intercept: boolean
}

export interface RemoteDesktopTrackedKeyPlan {
  events: RemoteDesktopKeyInputEvent[]
  intercept: boolean
}

function keyModifiersOf(key: RemoteDesktopModifierFlagsLike): RemoteDesktopModifier[] {
  const modifiers: RemoteDesktopModifier[] = []
  if (key.metaKey) modifiers.push('meta')
  if (key.ctrlKey) modifiers.push('ctrl')
  if (key.altKey) modifiers.push('alt')
  if (key.shiftKey) modifiers.push('shift')
  return modifiers
}

function modifierKindOfCode(code: string): RemoteDesktopModifier | null {
  switch (code) {
    case 'MetaLeft':
    case 'MetaRight':
    case 'OSLeft':
    case 'OSRight':
      return 'meta'
    case 'ControlLeft':
    case 'ControlRight':
      return 'ctrl'
    case 'AltLeft':
    case 'AltRight':
      return 'alt'
    case 'ShiftLeft':
    case 'ShiftRight':
      return 'shift'
    default:
      return null
  }
}

function isModifierFlagActive(
  flags: RemoteDesktopModifierFlagsLike,
  mod: RemoteDesktopModifier,
): boolean {
  switch (mod) {
    case 'meta':
      return flags.metaKey
    case 'ctrl':
      return flags.ctrlKey
    case 'alt':
      return flags.altKey
    case 'shift':
      return flags.shiftKey
  }
}

/**
 * Decides whether a viewer keyboard event should be intercepted locally and forwarded to the
 * remote host as a `key` input event.
 */
export function planRemoteDesktopKeyEvent(
  action: 'down' | 'up',
  key: RemoteDesktopKeyboardInputLike,
  options: { mode: RemoteDesktopMode; captureShortcuts?: boolean },
): RemoteDesktopKeyPlan {
  if (options.mode !== 'control') return { event: null, intercept: false }
  if (key.isComposing || key.keyCode === 229) return { event: null, intercept: false }

  const captureShortcuts = options.captureShortcuts === true
  const hasSystemMod = key.metaKey || key.ctrlKey || key.altKey
  const isStandaloneSystemMod = REMOTE_DESKTOP_SYSTEM_MODIFIER_CODES.has(key.code)
  // When shortcut capture is off, do not forward standalone OS-shortcut modifiers or local
  // window/clipboard/app-switch combos; otherwise local focus switches swallow keyup and strand
  // held modifiers on the remote host.
  const isUncapturedLocalShortcut =
    !captureShortcuts &&
    (isStandaloneSystemMod ||
      (hasSystemMod && (key.code === 'KeyW' || key.code === 'KeyQ')) ||
      ((key.metaKey || key.ctrlKey) && key.code === 'KeyV') ||
      ((key.metaKey || key.altKey) && key.code === 'Tab'))

  if (isUncapturedLocalShortcut) {
    return { event: null, intercept: false }
  }

  if (action === 'down') {
    const intercept =
      captureShortcuts || REMOTE_DESKTOP_CAPTURE_BYPASS_CODES.has(key.code) || hasSystemMod
    const event = key.code
      ? {
          kind: 'key' as const,
          code: key.code,
          action: 'down' as const,
          modifiers: keyModifiersOf(key),
        }
      : null
    return { event, intercept }
  }

  const event = key.code
    ? {
        kind: 'key' as const,
        code: key.code,
        action: 'up' as const,
        modifiers: keyModifiersOf(key),
      }
    : null
  return { event, intercept: false }
}

interface TrackedPressedKey {
  modKind: RemoteDesktopModifier | null
  /** Whether the initial down event reported this modifier active in DOM modifier flags. */
  reportedInModifiers: boolean
}

/**
 * Tracks physical key codes currently held down by a Remote Desktop viewer session so that:
 * - Unmatched `keyup` events (for keys suppressed by local shortcuts or IME) are never leaked.
 * - Previously sent `keydown` events always receive a matching `keyup` even if `captureShortcuts`
 *   changes mid-hold.
 * - Stale held modifiers whose `keyup` was swallowed by the local OS are healed on the next key
 *   or pointer event.
 * - `releaseAll()` emits symmetric `up` events in reverse press order on blur, visibility hide,
 *   capture toggle, mode switch, display switch, or disconnect.
 */
export class RemoteDesktopKeyTracker {
  private readonly pressed = new Map<string, TrackedPressedKey>()

  plan(
    action: 'down' | 'up',
    key: RemoteDesktopKeyboardInputLike,
    options: { mode: RemoteDesktopMode; captureShortcuts?: boolean },
  ): RemoteDesktopTrackedKeyPlan {
    if (options.mode !== 'control' || key.isComposing || key.keyCode === 229) {
      return { events: [], intercept: false }
    }

    const plan = planRemoteDesktopKeyEvent(action, key, options)
    const events: RemoteDesktopKeyInputEvent[] = []

    if (action === 'down') {
      this.collectStaleModifiers(key, key.code, events)
      if (!plan.event) {
        return { events, intercept: plan.intercept }
      }
      const modKind = modifierKindOfCode(plan.event.code)
      if (this.pressed.has(plan.event.code)) {
        // Deduplicate key-repeat downs for held modifiers while preserving regular key repeat.
        if (modKind !== null) {
          return { events, intercept: plan.intercept }
        }
      } else {
        this.pressed.set(plan.event.code, {
          modKind,
          reportedInModifiers: modKind !== null && isModifierFlagActive(key, modKind),
        })
      }
      events.push(plan.event)
      return { events, intercept: plan.intercept }
    }

    if (key.code && this.pressed.delete(key.code)) {
      events.push(
        plan.event ?? {
          kind: 'key',
          code: key.code,
          action: 'up',
          modifiers: keyModifiersOf(key),
        },
      )
    }
    this.collectStaleModifiers(key, undefined, events)
    return { events, intercept: plan.intercept }
  }

  /** Heals any tracked modifier whose flag is now inactive (e.g. after a swallowed keyup). */
  reconcileModifiers(flags: RemoteDesktopModifierFlagsLike): RemoteDesktopKeyInputEvent[] {
    const events: RemoteDesktopKeyInputEvent[] = []
    this.collectStaleModifiers(flags, undefined, events)
    return events
  }

  /** Keeps tracker state in sync when raw `RemoteDesktopInputEvent`s bypass `plan()`. */
  recordEvent(event: RemoteDesktopInputEvent): void {
    if (event.kind !== 'key') return
    if (event.action === 'down') {
      if (!this.pressed.has(event.code)) {
        const modKind = modifierKindOfCode(event.code)
        this.pressed.set(event.code, {
          modKind,
          reportedInModifiers: modKind !== null && (event.modifiers?.includes(modKind) ?? false),
        })
      }
    } else if (event.action === 'up') {
      this.pressed.delete(event.code)
    }
  }

  /** Releases every currently tracked pressed key in reverse press order (keys before modifiers). */
  releaseAll(): RemoteDesktopKeyInputEvent[] {
    if (this.pressed.size === 0) return []
    const codes = [...this.pressed.keys()].reverse()
    this.pressed.clear()
    return codes.map((code) => ({
      kind: 'key',
      code,
      action: 'up',
      modifiers: [],
    }))
  }

  clear(): void {
    this.pressed.clear()
  }

  has(code: string): boolean {
    return this.pressed.has(code)
  }

  pressedCodes(): string[] {
    return [...this.pressed.keys()]
  }

  get size(): number {
    return this.pressed.size
  }

  private collectStaleModifiers(
    flags: RemoteDesktopModifierFlagsLike,
    excludeCode: string | undefined,
    out: RemoteDesktopKeyInputEvent[],
  ): void {
    for (const [code, tracked] of [...this.pressed.entries()].reverse()) {
      if (code === excludeCode) continue
      if (!tracked.reportedInModifiers || tracked.modKind === null) continue
      if (!isModifierFlagActive(flags, tracked.modKind)) {
        this.pressed.delete(code)
        out.push({ kind: 'key', code, action: 'up', modifiers: [] })
      }
    }
  }
}

export interface RemoteDesktopSize {
  width: number
  height: number
}

export interface RemoteDesktopRectLike {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Computes the largest aspect-ratio-preserving (`contain`) viewport size inside `stage` for a
 * video frame of size `frame`. Scales both down (native/high-DPI frames) and up (low-resolution
 * smooth frames) so the viewport always fills the constraining stage axis.
 */
export function fitRemoteDesktopViewport(
  stage: RemoteDesktopSize | null | undefined,
  frame: RemoteDesktopSize | null | undefined,
): RemoteDesktopSize | null {
  if (!stage || !frame) return null
  const { width: stageWidth, height: stageHeight } = stage
  const { width: frameWidth, height: frameHeight } = frame
  if (
    !Number.isFinite(stageWidth) ||
    !Number.isFinite(stageHeight) ||
    !Number.isFinite(frameWidth) ||
    !Number.isFinite(frameHeight) ||
    stageWidth <= 0 ||
    stageHeight <= 0 ||
    frameWidth <= 0 ||
    frameHeight <= 0
  ) {
    return null
  }
  if (stageWidth * frameHeight <= stageHeight * frameWidth) {
    return {
      width: stageWidth,
      height: Math.min(stageHeight, (stageWidth * frameHeight) / frameWidth),
    }
  }
  return {
    width: Math.min(stageWidth, (stageHeight * frameWidth) / frameHeight),
    height: stageHeight,
  }
}

/**
 * Maps client pointer coordinates onto normalized `[0, 1]` remote desktop coordinates relative to
 * `rect`, clamping out-of-bounds and non-finite inputs.
 */
export function normalizeRemoteDesktopCoords(
  rect: RemoteDesktopRectLike,
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  if (
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return { x: 0, y: 0 }
  }
  const clamp01 = (value: number): number =>
    Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0
  return {
    x: clamp01((clientX - rect.left) / rect.width),
    y: clamp01((clientY - rect.top) / rect.height),
  }
}

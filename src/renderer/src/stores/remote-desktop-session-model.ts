// Pure types and snapshot constructors for the global Remote Desktop viewer session pool.

import type { HostConnection } from '@shared/remote/hosts'
import type {
  RemoteDesktopAgentOperator,
  RemoteDesktopBinaryViewerHandle,
  RemoteDesktopBinaryViewerOpenParams,
  RemoteDesktopCloseReason,
  RemoteDesktopCodec,
  RemoteDesktopControllerInfo,
  RemoteDesktopCursorShape,
  RemoteDesktopDisplay,
  RemoteDesktopMode,
  RemoteDesktopNoticeCode,
  RemoteDesktopQuality,
  RemoteDesktopRouteKind,
  RemoteDesktopSessionStats,
  RemoteDesktopViewerError,
} from '@shared/remote-desktop'
import type { ClipboardNotice } from '@shared/remote-desktop-viewer-clipboard'
import type {
  requestRemoteDesktop,
  subscribeRemoteDesktop,
} from '@renderer/features/remote-desktop/remote-desktop-client'

export type RemoteDesktopSessionPhase =
  'connecting' | 'p2p' | 'reconnecting-p2p' | 'live' | 'paused' | 'closed' | 'error'

export interface RemoteDesktopCursorState {
  x: number
  y: number
  visible: boolean
  shape: RemoteDesktopCursorShape
}

export interface RemoteDesktopLastConnection {
  startedAt: number
  endedAt: number
  routeKind: RemoteDesktopRouteKind | null
  closeReason?: RemoteDesktopCloseReason
}

export interface RemoteDesktopSessionSnapshot {
  key: string
  hostId: string | null
  hostName: string
  phase: RemoteDesktopSessionPhase
  attached: boolean
  routeKind: RemoteDesktopRouteKind | null
  /** Whether the picture has a lane of its own, which a window of its own needs. */
  ownLane: boolean
  viewerId: string | null
  mode: RemoteDesktopMode
  quality: RemoteDesktopQuality
  codec: RemoteDesktopCodec
  displays: RemoteDesktopDisplay[]
  activeDisplayIndex: number
  activeController: RemoteDesktopControllerInfo | null
  agentOperator: RemoteDesktopAgentOperator | null
  hasFirstFrame: boolean
  cursorIncluded: boolean
  cursor: RemoteDesktopCursorState
  notice: { code: RemoteDesktopNoticeCode; message: string } | null
  /** Whether the computer shares its clipboard with the device that controls it. */
  sharesClipboard: boolean
  clipboardNotice: ClipboardNotice | null
  /** The computer is locked: with pictures of it still coming, or with none since. */
  locked: 'pictured' | 'dark' | null
  closedReason: RemoteDesktopCloseReason | null
  viewerError: RemoteDesktopViewerError | null
  fps: number
  rttMs: number | null
  decodeMs: number | null
  bitrateKbps: number
  resolution: { width: number; height: number } | null
  idrPerMin: number
  droppedFrames: number
  hostStats: RemoteDesktopSessionStats | null
  connectedAt: number | null
  pausedAt: number | null
  pauseExpiresAt: number | null
  lastFrameDataUrl: string | null
  lastConnection: RemoteDesktopLastConnection | null
}

export interface RemoteDesktopCanvasSink {
  drawFrame(source: VideoFrame | ImageBitmap, width: number, height: number): void
  resizeCanvas(width: number, height: number): void
  captureThumbnail?(): string | null
}

export interface RemoteDesktopTransportAdapter {
  openBinaryViewer(
    hostId: string | null,
    params?: RemoteDesktopBinaryViewerOpenParams,
  ): RemoteDesktopBinaryViewerHandle | null
  request: typeof requestRemoteDesktop
  subscribe: typeof subscribeRemoteDesktop
  supportsWebCodecs(): boolean
  now(): number
  monotonicMs(): number
  idleSuspendMs: number
  connectTimeoutMs?: number
}

export interface RemoteDesktopSessionsState {
  byKey: Record<string, RemoteDesktopSessionSnapshot>
  lastActiveKey: string | null
}

export interface RemoteDesktopAttachOptions {
  initialMode?: RemoteDesktopMode
  quality?: RemoteDesktopQuality
  /** Takes the control from the viewer that has it, as another window of this app. */
  takeOver?: boolean
}

export function remoteDesktopSessionKey(hostId: string | null): string {
  return hostId ?? 'self'
}

export function isRemoteDesktopSessionAlive(phase: RemoteDesktopSessionPhase): boolean {
  return (
    phase === 'connecting' ||
    phase === 'p2p' ||
    phase === 'reconnecting-p2p' ||
    phase === 'live' ||
    phase === 'paused'
  )
}

export function isLostRemoteDesktopHost(connection: HostConnection): boolean {
  if (connection.state === 'stopped') return true
  return (
    connection.state === 'offline' &&
    (connection.relay === 'wrong_account' || connection.relay === 'signed_out')
  )
}

export type RemoteDesktopRouteCopyKey =
  | 'viewer.route.lan-direct'
  | 'viewer.route.direct'
  | 'viewer.route.p2p'
  | 'viewer.route.own-relay'
  | 'viewer.route.ssh'
  | 'viewer.route.local'
  | 'viewer.route.relay'
  | 'viewer.route.qualityRelay'

/**
 * Resolves the i18n key for a Remote Desktop route.
 * `'relay'` is only labeled Quality relay when confirmed to carry a live/paused Remote Desktop
 * video stream (sponsor/main relays reject video); uncertain or fallback states stay generic Relay.
 */
export function remoteDesktopRouteCopyKey(
  routeKind: RemoteDesktopRouteKind,
  confirmedVideoRelay: boolean,
): RemoteDesktopRouteCopyKey {
  if (routeKind === 'relay') {
    return confirmedVideoRelay ? 'viewer.route.qualityRelay' : 'viewer.route.relay'
  }
  return `viewer.route.${routeKind}`
}

export function createEmptyRemoteDesktopSnapshot(
  key: string,
  hostId: string | null,
  hostName: string,
  codec: RemoteDesktopCodec,
): RemoteDesktopSessionSnapshot {
  return {
    key,
    hostId,
    hostName,
    phase: 'closed',
    attached: false,
    routeKind: null,
    ownLane: false,
    viewerId: null,
    mode: 'control',
    quality: 'auto',
    codec,
    displays: [],
    activeDisplayIndex: 0,
    activeController: null,
    agentOperator: null,
    hasFirstFrame: false,
    cursorIncluded: true,
    cursor: { x: 0.5, y: 0.5, visible: false, shape: 'arrow' },
    notice: null,
    sharesClipboard: false,
    clipboardNotice: null,
    locked: null,
    closedReason: null,
    viewerError: null,
    fps: 0,
    rttMs: null,
    decodeMs: null,
    bitrateKbps: 0,
    resolution: null,
    idrPerMin: 0,
    droppedFrames: 0,
    hostStats: null,
    connectedAt: null,
    pausedAt: null,
    pauseExpiresAt: null,
    lastFrameDataUrl: null,
    lastConnection: null,
  }
}

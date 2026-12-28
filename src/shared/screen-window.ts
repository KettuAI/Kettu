// A computer's screen in a window of its own, beside the app's main window. The window connects for
// itself and takes the control over, so the main window lets go only once the new one shows it.

import type { Locale } from './locale'
import {
  isRemoteDesktopMode,
  isRemoteDesktopQuality,
  type RemoteDesktopApi,
  type RemoteDesktopMode,
  type RemoteDesktopQuality,
  type RemoteDesktopRouteKind,
} from './remote-desktop'
import type { ClipboardText } from './remote-desktop-clipboard'
import type { SettingsFile } from './settings'
import type { ThemesState } from './themes'

/** What a window needs to go on where another one is. */
export interface ScreenHandover {
  hostId: string
  hostName: string
  mode: RemoteDesktopMode
  quality: RemoteDesktopQuality
  /** How the computer was reached, to say until the new connection knows. */
  routeKind: RemoteDesktopRouteKind | null
  /** Wait to show the window until its own connection is live, so a failure leaves no blank window. */
  deferShow?: boolean
}

/** Failure reported by a screen window before its connection became live. */
export interface ScreenWindowError {
  code: string
  message: string
  officialRelayRestricted?: boolean
  p2pReason?: string
}

/** In-memory last rendered frame passed back when a screen window closes or hands back. */
export interface ScreenWindowLastFrame {
  hostId: string
  dataUrl: string
}

/** One open window, as the main window hears of it. */
export interface ScreenWindowState {
  hostId: string
  hostName: string
  /** Whether it has connected, so the main window lets go of the computer. */
  taken: boolean
}

export interface ScreenWindowsPart {
  /** Computers' screens in windows of their own, which only the desktop app has. */
  screenWindows?: ScreenWindowsApi
}

/** What the main window does with these windows, as `window.kettu.screenWindows`. */
export interface ScreenWindowsApi {
  list(): Promise<ScreenWindowState[]>
  onChanged(listener: (windows: ScreenWindowState[]) => void): () => void
  onOpenFailed(listener: (event: { hostId: string; error: ScreenWindowError }) => void): () => void
  onLastFrame(listener: (frame: ScreenWindowLastFrame) => void): () => void
  /** Opens a window for the computer, or shows the one it has. */
  open(handover: ScreenHandover): void
  focus(hostId: string): void
  /** Has the window hand its screen back, which comes as a `show-screen` command. */
  askBack(hostId: string): void
  close(hostId: string): void
}

/** Their part of the calls a page makes to main. */
export interface ScreenWindowInvokes {
  'screen-windows:list': { args: []; result: ScreenWindowState[] }
  /** What the calling window, one that shows a computer's screen, is to show. */
  'screen-window:target': { args: []; result: ScreenHandover | null }
  /** This computer's clipboard, for a page that shows another one's screen. */
  'remote-desktop:read-clipboard': { args: []; result: ClipboardText }
  'remote-desktop:write-clipboard': { args: [text: string]; result: void }
}

/** Their part of what main tells a page. */
export interface ScreenWindowEvents {
  'screen-windows:changed': ScreenWindowState[]
  'screen-window:open-failed': { hostId: string; error: ScreenWindowError }
  'screen-window:last-frame': ScreenWindowLastFrame
  /** To such a window: the main window wants its screen. */
  'screen-window:asked-back': null
}

/** Their part of what a page sends main without an answer. */
export interface ScreenWindowSends {
  /** Opens a computer's screen in a window of its own, or shows the one it has. */
  'screen-window:open': [handover: ScreenHandover]
  'screen-window:focus': [hostId: string]
  'screen-window:ask-back': [hostId: string]
  'screen-window:close': [hostId: string]
  /** From such a window's own page. */
  'screen-window:taken': []
  'screen-window:failed': [error: ScreenWindowError]
  'screen-window:last-frame': [dataUrl: string]
  'screen-window:give-back': [handover: ScreenHandover]
  'screen-window:close-own': []
}

/** What the preload of such a window exposes as `window.kettu`. */
export interface ScreenWindowApi {
  platform: NodeJS.Platform
  client: 'desktop'
  systemLocale: Locale
  settings: {
    get(): Promise<SettingsFile>
    onChanged(listener: (settings: SettingsFile) => void): () => void
  }
  themes: {
    get(): Promise<ThemesState>
    onChanged(listener: (state: ThemesState) => void): () => void
    readCss(id: string): Promise<string | null>
    readComponents(id: string): Promise<unknown>
  }
  window: { onFullScreen(listener: (fullScreen: boolean) => void): () => void }
  remoteDesktop: Pick<RemoteDesktopApi, 'openBinaryViewer' | 'clipboard'>
  screen: {
    target(): Promise<ScreenHandover | null>
    /** Says that the window is connected. */
    taken(): void
    /** Reports that connecting failed before the window took over. */
    failed(error: ScreenWindowError): void
    /** Sends the last decoded thumbnail in memory so the hub card keeps showing it. */
    saveLastFrame(dataUrl: string): void
    /** Goes on in the main window, which closes this one once it is connected. */
    giveBack(handover: ScreenHandover): void
    /** The main window asks for the screen. */
    onAskedBack(listener: () => void): () => void
    close(): void
  }
}

const NAME_LIMIT = 200
const HOST_ID_LIMIT = 128
const ERROR_CODE_LIMIT = 64
const ERROR_MESSAGE_LIMIT = 512
const LAST_FRAME_PREFIX = 'data:image/jpeg;base64,'
const LAST_FRAME_MAX_LENGTH = 350_000
const ROUTE_KINDS: ReadonlySet<string> = new Set<RemoteDesktopRouteKind>([
  'lan-direct',
  'direct',
  'p2p',
  'own-relay',
  'ssh',
  'local',
  'relay',
])

/** The computer id a page sent, or null when it is none. */
export function screenHostId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' && value.length <= HOST_ID_LIMIT
    ? value
    : null
}

/** What a page sent to hand a screen over, or null when it does not hold together. */
export function parseScreenHandover(value: unknown): ScreenHandover | null {
  if (typeof value !== 'object' || value === null) return null
  const { hostId, hostName, mode, quality, routeKind, deferShow } = value as Record<string, unknown>
  const id = screenHostId(hostId)
  if (id === null || typeof hostName !== 'string') return null
  if (!isRemoteDesktopMode(mode) || !isRemoteDesktopQuality(quality)) return null
  return {
    hostId: id,
    hostName: hostName.slice(0, NAME_LIMIT),
    mode,
    quality,
    routeKind:
      typeof routeKind === 'string' && ROUTE_KINDS.has(routeKind)
        ? (routeKind as RemoteDesktopRouteKind)
        : null,
    ...(deferShow === true ? { deferShow: true } : {}),
  }
}

/** Validates an error reported by a screen window before its stream goes live. */
export function parseScreenWindowError(value: unknown): ScreenWindowError | null {
  if (typeof value !== 'object' || value === null) return null
  const { code, message, officialRelayRestricted, p2pReason } = value as Record<string, unknown>
  if (typeof code !== 'string' || typeof message !== 'string') return null
  const trimmedCode = code.trim().slice(0, ERROR_CODE_LIMIT)
  const trimmedMessage = message.trim().slice(0, ERROR_MESSAGE_LIMIT)
  if (!trimmedCode || !trimmedMessage) return null
  return {
    code: trimmedCode,
    message: trimmedMessage,
    ...(officialRelayRestricted === true ? { officialRelayRestricted: true } : {}),
    ...(typeof p2pReason === 'string' && p2pReason.trim()
      ? { p2pReason: p2pReason.trim().slice(0, ERROR_CODE_LIMIT) }
      : {}),
  }
}

/** Validates a JPEG data URL thumbnail sent from a screen window (in-memory only). */
export function parseScreenLastFrameDataUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (!value.startsWith(LAST_FRAME_PREFIX) || value.length > LAST_FRAME_MAX_LENGTH) return null
  if (value.length === LAST_FRAME_PREFIX.length) return null
  return value
}

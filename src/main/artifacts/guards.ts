// What keeps an artifact's page in its frame, beyond its own policy: main's request filter, the
// navigation guard, forwarded shortcuts and the watch for a page whose process stopped.

import type { Input, Session, WebContents, WebFrameMain } from 'electron'
import type {
  ArtifactBlockedEvent,
  ArtifactFrameFailedEvent,
  ArtifactNavigatedEvent,
  ArtifactStoppedEvent,
  ForwardedKey,
} from '@shared/ipc'
import {
  CUSTOMIZABLE_SHORTCUTS,
  isCustomizedShortcut,
  matchesShortcutEvent,
  pageHandlesCustomizableShortcut,
  resolveShortcut,
  type CustomShortcutOverrides,
} from '@shared/shortcuts'
import { ARTIFACT_SCHEME, artifactHost } from './origins'
import { frameGenUi, genUiHost } from '../genui/frames'
import { onPageGone } from '../page-cleanup'
import { refuseRequests } from '../request-filter'
import { mayRequest } from './policy'

/** How often main looks for an artifact frame whose process stopped; Electron reports none. */
const STOPPED_POLL_MS = 1_000

/** The artifact a frame belongs to: its own origin's, or the nearest ancestor's that is one. */
export function frameArtifact(frame: WebFrameMain | null | undefined): string | null {
  try {
    for (let at = frame ?? null; at; at = at.parent) {
      const host = artifactHost(at.origin)
      if (host) return host
    }
  } catch {
    // A frame whose document went away mid-walk.
  }
  return null
}

/** Whether the frame is one the main frame holds, not a frame inside another. */
function isBranch(frame: WebFrameMain): boolean {
  return frame.parent !== null && frame.parent.parent === null
}

export interface RequestSource {
  initiatorOrigin?: string
  frame?: WebFrameMain | null
}

/**
 * The artifact origin a request comes from, or null when no artifact made it. A shared worker's
 * requests have no frame, but carry the worker's origin as their initiator.
 */
export function requestingArtifact(source: RequestSource): string | null {
  return artifactHost(source.initiatorOrigin) ?? frameArtifact(source.frame)
}

/**
 * Cancels every request an artifact makes for anything but its own origin, `data:`, `blob:` or a
 * CDN; the CDNs too for an artifact `strict` names.
 */
export function filterArtifactRequests(
  session: Session,
  strict: (host: string) => boolean = () => false,
): void {
  refuseRequests(session, (details) => {
    const host = requestingArtifact(details)
    return host !== null && !mayRequest(host, details.url, strict(host))
  })
}

/**
 * Where a frame inside an artifact may navigate: its own origin, and, for a frame of the page's
 * own, the empty documents that inherit it. The frame the app holds commits nothing else, or the
 * frame guard would revoke the app's access.
 */
export function mayNavigate(host: string, url: string, branch: boolean): boolean {
  if (artifactHost(url) === host) return true
  return !branch && (url === 'about:blank' || url === 'about:srcdoc')
}

/** Whether a key in a page's frame is an app shortcut main passes on to the app's page. */
export function forwardedKey(
  input: Input,
  platform: NodeJS.Platform,
  overrides?: CustomShortcutOverrides,
  captureArea?: string,
): ForwardedKey | null {
  if (input.type !== 'keyDown' || input.isComposing) return null
  const key: ForwardedKey = {
    key: input.key,
    code: input.code,
    shiftKey: input.shift,
    ctrlKey: input.control,
    metaKey: input.meta,
    altKey: input.alt,
    ...(input.isAutoRepeat ? { repeat: true } : {}),
  }
  if (platform === 'darwin' && captureArea && matchesShortcutEvent(key, captureArea, platform)) {
    return key
  }
  // 动态匹配当前生效的可自定义快捷键：只要已自定义覆写或由页面接管（非 macOS 原生菜单已注册项），均转发到渲染进程。
  for (const def of CUSTOMIZABLE_SHORTCUTS) {
    if (def.focusScope) continue
    if (
      def.id === 'toggleSwarm' ||
      def.id === 'jumpToMessage' ||
      def.id === 'sideChat' ||
      def.id === 'newSideChat' ||
      def.id === 'searchSessions'
    ) {
      // 这几项仅在自定义覆写或原转发规则放行时转发，避免无故拦截第三方网页默认按键。
      if (!isCustomizedShortcut(def.id, overrides, platform)) continue
    }
    if (!pageHandlesCustomizableShortcut(def.id, overrides, platform, 'desktop')) continue
    const binding = resolveShortcut(def.id, overrides)
    if (matchesShortcutEvent(key, binding, platform)) return key
  }
  const mac = platform === 'darwin'
  // Back and forward outside macOS, Alt and an arrow; Alt with anything else stays the page's.
  if (input.alt) {
    const arrow = input.code === 'ArrowLeft' || input.code === 'ArrowRight'
    return !mac && arrow && !input.control && !input.meta && !input.shift ? key : null
  }
  if (input.code === 'Backquote' && input.control && !input.meta) return key
  if (mac ? !input.meta || input.control : !input.control || input.meta) return null
  const lower = input.key.toLowerCase()
  if (lower === 'l' && !input.shift) return key
  // The previous and next session with Shift; back and forward on macOS without it.
  if (input.code === 'BracketLeft' || input.code === 'BracketRight') {
    return input.shift || mac ? key : null
  }
  // Focus a pane of the split view, which has no menu item either.
  if (/^[1-9]$/.test(input.key)) return key
  // On macOS the app menu's accelerators take the rest.
  if (mac) return null
  if (['=', '+', '-', '_', '0'].includes(input.key)) return key
  // Ctrl+Q 转发给渲染进程以触发 Windows/Linux 的二次按键退出提示（与 macOS 菜单 Cmd+Q 对齐）。
  if (matchesShortcutEvent(key, 'Mod+Q', platform)) return key
  // Ctrl+H opens the history dialog, which macOS's History menu opens on Cmd+Y.
  return !input.shift && lower === 'h' ? key : null
}

export interface ArtifactFrameDeps {
  platform: NodeJS.Platform
  /** 读取当前自定义快捷键覆写表，用于动态转发改键后的应用快捷键。 */
  shortcuts?(): CustomShortcutOverrides
  /** The shortcut that captures an area of the screen; empty when it has none. */
  captureArea?(): string
  /** Whether app shortcuts typed in a frame that is no artifact's are passed on too. */
  passesKeys?(frame: WebFrameMain | null): boolean
  blocked(event: ArtifactBlockedEvent): void
  stopped(event: ArtifactStoppedEvent): void
  failed(event: ArtifactFrameFailedEvent): void
  navigated(event: ArtifactNavigatedEvent): void
  shortcut(key: ForwardedKey): void
}

/**
 * Keeps the artifacts in a window's frames on their own origins and tells the app's page what it
 * cannot see: a navigation main cancelled, a page whose process stopped, and app shortcuts typed
 * in a page.
 */
export function guardArtifactFrames(contents: WebContents, deps: ArtifactFrameDeps): void {
  // The app's policy refuses a page's own navigation to anything but an artifact before this
  // event, and a page's policy its frames'; this cancels what they let through, as another
  // artifact's origin, which would otherwise commit.
  contents.on('will-frame-navigate', (details) => {
    const frame = details.frame
    if (details.isMainFrame || details.isSameDocument || !frame) return
    const host = frameArtifact(frame)
    if (host !== null && !mayNavigate(host, details.url, isBranch(frame))) details.preventDefault()
  })
  // Every navigation off the page's origin fails, so an http(s) one is offered to the user.
  contents.on('did-start-navigation', (details) => {
    const frame = details.frame
    if (details.isMainFrame || details.isSameDocument || !frame) return
    const host = frameArtifact(frame)
    if (host === null || mayNavigate(host, details.url, isBranch(frame))) return
    const protocol = URL.parse(details.url)?.protocol
    if (protocol !== 'http:' && protocol !== 'https:') return
    deps.blocked({
      origin: `${ARTIFACT_SCHEME}://${host}`,
      url: details.url,
      reload: isBranch(frame),
    })
  })

  contents.on('before-input-event', (event, input) => {
    const { focusedFrame } = contents
    if (frameArtifact(focusedFrame) === null && !deps.passesKeys?.(focusedFrame)) return
    const key = forwardedKey(input, deps.platform, deps.shortcuts?.(), deps.captureArea?.())
    if (!key) return
    event.preventDefault()
    deps.shortcut(key)
  })

  // A stopped frame's process sends no event; its frame stays in the page, detached.
  const shown = new Map<number, string>()
  let poll: NodeJS.Timeout | null = null
  const check = (): void => {
    if (contents.isDestroyed()) return
    for (const [id, origin] of shown) {
      const frame = contents.mainFrame.frames.find((f) => f.frameTreeNodeId === id)
      if (frame && !frame.detached) continue
      shown.delete(id)
      if (frame) deps.stopped({ origin })
    }
    if (shown.size === 0 && poll) {
      clearInterval(poll)
      poll = null
    }
  }
  contents.on('did-frame-navigate', (_, url, code, _status, isMainFrame, processId, routingId) => {
    if (isMainFrame) return shown.clear()
    // Only the frames the app's page holds; a page's own frames share its process.
    const frame = contents.mainFrame.frames.find(
      (f) => f.processId === processId && f.routingId === routingId,
    )
    if (!frame) return
    const host = frameArtifact(frame)
    if (!host) return void shown.delete(frame.frameTreeNodeId)
    // A page the host could not give, as a version's file gone from its store.
    if (code >= 400) deps.failed({ origin: `${ARTIFACT_SCHEME}://${host}`, url, status: code })
    else deps.navigated({ origin: `${ARTIFACT_SCHEME}://${host}`, url })
    shown.set(frame.frameTreeNodeId, `${ARTIFACT_SCHEME}://${host}`)
    poll ??= setInterval(check, STOPPED_POLL_MS)
  })
  onPageGone(contents, () => {
    if (poll) clearInterval(poll)
  })
}

/**
 * Whether a window may open `url`: never while an artifact or GenUI frame has focus, nor an
 * artifact or GenUI URL.
 */
export function mayOpenWindow(contents: WebContents, url: string): boolean {
  return (
    artifactHost(url) === null &&
    genUiHost(url) === null &&
    frameArtifact(contents.focusedFrame) === null &&
    frameGenUi(contents.focusedFrame) === null
  )
}

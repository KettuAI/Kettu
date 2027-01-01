import { BrowserWindow, type WebContents } from 'electron'
import type { AppCommand, IpcEventChannel, IpcEventContract } from '@shared/ipc'
import { rawSessionId, sessionKey } from '@shared/session-keys'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import {
  bringForward,
  isDevToolsWindow,
  isHiddenBrowserHostWindow,
  isOverlayWindow,
  mainWindow,
  sessionWindowOf,
  showMainWindow,
} from './window'

const log = createLogger('events')

// Chromium net::ERR_ABORTED: navigation cancelled (e.g. window.stop()) or superseded by another load.
const ERR_ABORTED = -3

export function sendEvent<C extends IpcEventChannel>(
  webContents: WebContents | null,
  channel: C,
  payload: IpcEventContract[C],
): void {
  if (webContents && !webContents.isDestroyed()) webContents.send(channel, payload)
}

// Pages that take only some broadcasts, as the menu bar panel takes its few while it shows.
const limited = new WeakMap<WebContents, ReadonlySet<IpcEventChannel>>()

/** Sends `webContents` only the broadcasts on `channels` from now on; null lifts the limit. */
export function limitBroadcasts(
  webContents: WebContents | null,
  channels: readonly IpcEventChannel[] | null,
): void {
  if (!webContents) return
  if (channels) limited.set(webContents, new Set(channels))
  else limited.delete(webContents)
}

/** Sends an event to every page of the app, or to those of the windows `to` takes. */
export function broadcast<C extends IpcEventChannel>(
  channel: C,
  payload: IpcEventContract[C],
  to?: (window: BrowserWindow) => boolean,
): void {
  for (const window of BrowserWindow.getAllWindows()) {
    const contents = liveContents(window)
    if (!contents) continue
    if (isOverlayWindow(window) || isHiddenBrowserHostWindow(window) || isDevToolsWindow(window)) {
      continue
    }
    if (limited.get(contents)?.has(channel) === false || to?.(window) === false) continue
    sendEvent(contents, channel, payload)
  }
}

const pendingCommands = new WeakMap<WebContents, AppCommand[]>()

function queueCommand(webContents: WebContents, command: AppCommand): void {
  const existing = pendingCommands.get(webContents)
  if (existing) {
    existing.push(command)
    return
  }

  const commands: AppCommand[] = [command]
  let settled = false

  const detach = (): void => {
    if (settled) return
    settled = true
    pendingCommands.delete(webContents)
    commands.length = 0
    webContents.off('did-finish-load', onFinish)
    webContents.off('did-fail-load', onFailLoad)
    webContents.off('did-fail-provisional-load', onFailLoad)
    webContents.off('render-process-gone', onRenderProcessGone)
    webContents.off('destroyed', onDestroyed)
  }

  const drop = (reason: string, detail?: Record<string, unknown>): void => {
    if (settled) return
    const count = commands.length
    detach()
    if (count > 0) {
      log.warn('Dropped queued app commands before delivery', { count, reason, ...detail })
    }
  }

  const onFinish = (): void => {
    if (settled) return
    const batch = commands.slice()
    detach()
    for (const queued of batch) {
      if (webContents.isDestroyed()) break
      sendEvent(webContents, 'app:command', queued)
    }
  }

  const onFailLoad = (
    _event: Electron.Event,
    errorCode: number,
    _errorDescription: string,
    _validatedURL: string,
    isMainFrame: boolean,
  ): void => {
    // Subframe load failures do not end the main window's load.
    if (isMainFrame === false) return
    drop(errorCode === ERR_ABORTED ? 'load-aborted' : 'load-failed', { errorCode })
  }

  const onRenderProcessGone = (
    _event: Electron.Event,
    details: Electron.RenderProcessGoneDetails,
  ): void => {
    drop('render-process-gone', { goneReason: details?.reason })
  }

  const onDestroyed = (): void => {
    drop('destroyed')
  }

  pendingCommands.set(webContents, commands)
  webContents.on('did-finish-load', onFinish)
  webContents.on('did-fail-load', onFailLoad)
  webContents.on('did-fail-provisional-load', onFailLoad)
  webContents.on('render-process-gone', onRenderProcessGone)
  webContents.on('destroyed', onDestroyed)
}

/** The window of its own that shows the session a command is about, or null when none does. */
function windowOfCommand(command: AppCommand): BrowserWindow | null {
  if (command.kind === 'show-tab' || command.kind === 'compose-tab') {
    const { sessionId } = command.tab
    return sessionId === null ? null : sessionWindowOf(sessionId)
  }
  if (command.kind === 'show-view') {
    const { panel } = command.view
    return panel ? sessionWindowOf(panel.sessionId) : null
  }
  if (command.kind !== 'open-session') return null
  const { hostId, sessionId } = command
  // This computer may name itself, which its own sessions' keys do not.
  return (
    (hostId ? sessionWindowOf(sessionKey(hostId, sessionId)) : null) ??
    sessionWindowOf(rawSessionId(sessionId))
  )
}

/**
 * Brings a window forward and sends it a command once its current page load succeeds: the main
 * window, or for a session with a window of its own that one. A quiet command leaves the window
 * where it is.
 */
export function sendCommand(command: AppCommand, { quiet = false } = {}): void {
  const own = windowOfCommand(command)
  const there = quiet ? (own ?? mainWindow()) : null
  const webContents = liveContents(there ?? (own ? bringForward(own) : showMainWindow()))
  if (!webContents) return
  if (webContents.isLoadingMainFrame()) {
    queueCommand(webContents, command)
  } else {
    sendEvent(webContents, 'app:command', command)
  }
}

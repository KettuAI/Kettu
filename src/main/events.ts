import { BrowserWindow, type WebContents } from 'electron'
import type { AppCommand, IpcEventChannel, IpcEventContract } from '@shared/ipc'
import {
  isDevToolsWindow,
  isHiddenBrowserHostWindow,
  isOverlayWindow,
  showMainWindow,
} from './window'

export function sendEvent<C extends IpcEventChannel>(
  webContents: WebContents,
  channel: C,
  payload: IpcEventContract[C],
): void {
  if (!webContents.isDestroyed()) webContents.send(channel, payload)
}

// Pages that take only some broadcasts, as the menu bar panel takes its few while it shows.
const limited = new WeakMap<WebContents, ReadonlySet<IpcEventChannel>>()

/** Sends `webContents` only the broadcasts on `channels` from now on; null lifts the limit. */
export function limitBroadcasts(
  webContents: WebContents,
  channels: readonly IpcEventChannel[] | null,
): void {
  if (channels) limited.set(webContents, new Set(channels))
  else limited.delete(webContents)
}

export function broadcast<C extends IpcEventChannel>(
  channel: C,
  payload: IpcEventContract[C],
): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue
    if (isOverlayWindow(window) || isHiddenBrowserHostWindow(window) || isDevToolsWindow(window)) {
      continue
    }
    const contents = window.webContents
    if (!contents || contents.isDestroyed()) continue
    if (limited.get(contents)?.has(channel) === false) continue
    sendEvent(contents, channel, payload)
  }
}

/** Brings a window forward and sends it a command once its page has loaded. */
export function sendCommand(command: AppCommand): void {
  const window = showMainWindow()
  if (window.isDestroyed()) return
  const { webContents } = window
  if (webContents.isDestroyed()) return
  if (webContents.isLoadingMainFrame()) {
    webContents.once('did-finish-load', () => sendEvent(webContents, 'app:command', command))
  } else {
    sendEvent(webContents, 'app:command', command)
  }
}

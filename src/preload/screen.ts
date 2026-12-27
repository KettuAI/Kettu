// The preload of a window that shows another computer's screen: the look, the language, the
// connection to that computer and the window's own calls, exposed as window.kettu so that the code
// it shares with the main window runs unchanged.

import { contextBridge } from 'electron'
import { isLocale, type Locale } from '@shared/locale'
import type { ScreenWindowApi } from '@shared/screen-window'
import { invoke, send, subscribe } from './ipc'
import { openRemoteDesktopBinaryViewer, ownClipboard } from './rd-viewer'

const NO_LANE = {
  code: 'unavailable',
  message: 'This computer can only show its screen in the main window.',
}

function systemLocale(): Locale {
  const prefix = '--kettu-system-locale='
  const value = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length)
  return isLocale(value) ? value : 'en'
}

const api: ScreenWindowApi = {
  platform: process.platform,
  client: 'desktop',
  systemLocale: systemLocale(),
  settings: {
    get: () => invoke('settings:get'),
    onChanged: subscribe('settings:changed'),
  },
  themes: {
    get: () => invoke('themes:get'),
    onChanged: subscribe('themes:changed'),
    readCss: (id) => invoke('themes:read-css', id),
    readComponents: (id) => invoke('themes:read-components', id),
  },
  window: { onFullScreen: subscribe('window:fullscreen') },
  remoteDesktop: {
    clipboard: ownClipboard,
    openBinaryViewer: (hostId, params) => {
      const handle = openRemoteDesktopBinaryViewer(hostId, params)
      return {
        ...handle,
        // An older computer sends its picture among its events, which only the main window gets.
        onMessage: (listener) =>
          handle.onMessage((message) =>
            listener(message.type === 'fallback-rpc' ? { type: 'error', error: NO_LANE } : message),
          ),
      }
    },
  },
  screen: {
    target: () => invoke('screen-window:target'),
    taken: () => send('screen-window:taken'),
    failed: (error) => send('screen-window:failed', error),
    saveLastFrame: (dataUrl) => send('screen-window:last-frame', dataUrl),
    giveBack: (handover) => send('screen-window:give-back', handover),
    onAskedBack: (listener) => subscribe('screen-window:asked-back')(() => listener()),
    close: () => send('screen-window:close-own'),
  },
}

contextBridge.exposeInMainWorld('kettu', api)

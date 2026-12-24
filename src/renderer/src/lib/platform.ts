import type { Platform } from '@shared/platform'
import { i18n } from './i18n'

export const platform = window.kettu.platform
export const isMac = platform === 'darwin'
export const isWindows = platform === 'win32'

/** The web client in a browser: no main process, no window of its own to frame. */
export const isWeb = window.kettu.client === 'web'

/** The hosted web client, which signs in to a Kettu account and reaches its hosts through the relay. */
export const isHosted = isWeb && window.kettu.hosted === true

/** The web client a relay the owner runs serves, which reaches its hosts through that relay. */
export const isRelayPage = isWeb && window.kettu.relayPage === true

/**
 * Whether the window shows several computers together: the desktop app, and the web clients that
 * reach theirs through a relay. The page a computer serves itself shows that one alone.
 */
export const multiHost = !isWeb || isHosted || isRelayPage

export type WebClientMode = 'hosted' | 'relay' | 'direct'

/** How the web client reaches hosts: Kettu's hosted page, an owner's relay, or a host's direct port. */
export const webMode: WebClientMode | null = isWeb
  ? isHosted
    ? 'hosted'
    : isRelayPage
      ? 'relay'
      : 'direct'
  : null

/** The web client's own build version; null in the desktop app. */
export const webVersion: string | null = isWeb ? (window.kettu.clientVersion ?? null) : null

/**
 * What the title row holds of the window itself: macOS's traffic lights at its left end, the
 * caption buttons Windows and Linux draw at its right end, or nothing in a browser.
 */
export const windowFrame: 'mac' | 'caption' | 'none' = isWeb ? 'none' : isMac ? 'mac' : 'caption'

/** Whether the system draws its minimize, maximize and close buttons over the row's right end. */
export const hasCaptionButtons = windowFrame === 'caption'

/** The title row's height at 100% zoom, --title-row. */
export const TITLE_ROW = 44

/**
 * What a menu keeps clear of the window's edges: the window's own controls lie over the title row,
 * and the other edges keep Base UI's 5 px. A menu taller than the room left scrolls inside it.
 */
export const menuCollisionPadding =
  windowFrame === 'none' ? undefined : { top: TITLE_ROW, right: 5, bottom: 5, left: 5 }

/** The system of the host whose paths the page shows, which in the web client is another's. */
export function hostPlatform(): Platform {
  return window.kettu.hostPlatform()
}

/** The label of the platform's main modifier, as shown in menus and tooltips. */
export const modLabel = isMac ? '⌘' : 'Ctrl+'

const MAC_MODIFIERS = ['Ctrl', 'Alt', 'Shift', 'Mod']

/**
 * A shortcut's keys, split on `+` (a trailing `+` is the plus key), with macOS's modifiers in the
 * order its menus write them: Control, Option, Shift, Command.
 */
export function shortcutKeys(shortcut: string): string[] {
  const keys = shortcut.split(/\+(?=.)/)
  if (!isMac) return keys
  const rank = (key: string) => {
    const index = MAC_MODIFIERS.indexOf(key)
    return index < 0 ? MAC_MODIFIERS.length : index
  }
  return keys.sort((a, b) => rank(a) - rank(b))
}

/** Formats a shortcut such as `Mod+Shift+[` for the platform: `⇧⌘[` or `Ctrl+Shift+[`. */
export function formatShortcut(shortcut: string): string {
  const parts = shortcutKeys(shortcut)
  if (isMac) {
    return parts
      .map((part) => {
        switch (part) {
          case 'Mod':
            return '⌘'
          case 'Shift':
            return '⇧'
          case 'Alt':
            return '⌥'
          case 'Ctrl':
            return '⌃'
          case 'Enter':
            return '↩'
          case 'Backspace':
            return '⌫'
          case 'Delete':
            return '⌦'
          case 'Tab':
            return '⇥'
          case 'Up':
            return '↑'
          case 'Down':
            return '↓'
          case 'Left':
            return '←'
          case 'Right':
            return '→'
          case 'Esc':
            return 'Esc'
          default:
            return part
        }
      })
      .join('')
  }
  return parts
    .map((part) => {
      switch (part) {
        case 'Mod':
          return 'Ctrl'
        case 'Up':
          return '↑'
        case 'Down':
          return '↓'
        case 'Left':
          return '←'
        case 'Right':
          return '→'
        default:
          return part
      }
    })
    .join('+')
}

/** Whether the event carries the platform's main modifier and no other. */
export function isMod(
  event: Pick<KeyboardEvent | MouseEvent | React.KeyboardEvent, 'metaKey' | 'ctrlKey'>,
): boolean {
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}

/** The platform's file manager, in the interface language: Finder, Explorer or the file manager. */
export function fileManagerName(): string {
  return i18n.t(isMac ? 'fileManager.mac' : isWindows ? 'fileManager.windows' : 'fileManager.linux')
}

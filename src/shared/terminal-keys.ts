/** The parts of a key event that decide whether it reaches a terminal a turn uses. */
export interface HeldKey {
  key: string
  code: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}

/** Narrow keyboard event surface inspected by the terminal key handler. */
export interface TerminalKeyEvent extends HeldKey {
  type: string
  repeat: boolean
  preventDefault(): void
}

/** Narrow paste event surface inspected by the terminal capture listener. */
export interface TerminalPasteEvent {
  preventDefault(): void
  stopImmediatePropagation(): void
}

/** Host and terminal callbacks wired into the key/paste controller. */
export interface TerminalKeyActions {
  isMac: boolean
  /** True in a browser, whose own paste answers the paste keys instead of `paste`. */
  pastesItself?: boolean
  ctrlCopyPaste(): boolean
  holdsInput(): boolean
  readOnly?(): boolean
  hasSelection(): boolean
  getSelection(): string
  clearSelection(): void
  copy(): void
  paste(): void
  askSelection(): void
  openSearch?(): void
  /** Returns true when the event matches the configured toggle-terminal shortcut. */
  isToggleTerminalKey?(event: TerminalKeyEvent): boolean
  jumpCommand?(direction: 'prev' | 'next'): boolean
  notifyHeld(): void
  now?: () => number
}

export interface TerminalKeyController {
  handleKey(event: TerminalKeyEvent): boolean
  /** Returns true when the paste event was intercepted and stopped. */
  handlePaste(event: TerminalPasteEvent): boolean
}

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn'])

// Guard window to suppress a native DOM paste event emitted right after a handled paste shortcut.
const PASTE_SUPPRESS_MS = 100

/**
 * Matches a physical key code, falling back to `event.key` only when `event.code` is empty
 * (e.g. synthetic OS clipboard-history Ctrl+V events without a hardware scan code).
 */
export function matchesTerminalKey(
  event: Pick<HeldKey, 'code' | 'key'>,
  code: string,
  key: string,
): boolean {
  return (
    event.code === code || (!event.code && (event.key ?? '').toLowerCase() === key.toLowerCase())
  )
}

/**
 * Whether a key still goes through while an agent's turn uses the terminal: Ctrl+C, to stop its
 * command, and what types nothing into it, such as a modifier alone, copying, finding and, on
 * macOS, the app's Command shortcuts. Everything else is held back until the user takes it over.
 */
export function passesHeld(event: HeldKey, mac: boolean): boolean {
  if (MODIFIERS.has(event.key)) return true
  if (
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    matchesTerminalKey(event, 'KeyC', 'c')
  ) {
    return true
  }
  // Command never reaches the shell on macOS; a paste is held back as it arrives.
  if (mac) return event.metaKey
  return (
    event.ctrlKey &&
    event.shiftKey &&
    !event.altKey &&
    (matchesTerminalKey(event, 'KeyC', 'c') || matchesTerminalKey(event, 'KeyF', 'f'))
  )
}

/**
 * Coordinates terminal keyboard shortcuts and capture-phase paste filtering.
 * Keeps Ctrl+Shift+C/V working on Windows and Linux at all times, and optionally maps Ctrl+C
 * (when text is selected) and Ctrl+V to copy/paste without double-pasting or affecting macOS.
 */
export function createTerminalKeyController(actions: TerminalKeyActions): TerminalKeyController {
  const now = actions.now ?? (() => Date.now())
  let ctrlCCopied = false
  let suppressPasteUntil = 0

  const suppressNextPaste = (): void => {
    suppressPasteUntil = now() + PASTE_SUPPRESS_MS
  }

  return {
    handleKey(event: TerminalKeyEvent): boolean {
      const readOnly = actions.readOnly?.() ?? false
      if (readOnly) {
        if (MODIFIERS.has(event.key)) return true
        if (event.type !== 'keydown') return true
        const mod = actions.isMac
          ? event.metaKey && !event.ctrlKey
          : event.ctrlKey && !event.metaKey
        if (
          actions.openSearch &&
          matchesTerminalKey(event, 'KeyF', 'f') &&
          !event.altKey &&
          (actions.isMac
            ? event.metaKey && !event.ctrlKey && !event.shiftKey
            : event.ctrlKey && event.shiftKey && !event.metaKey)
        ) {
          event.preventDefault()
          actions.openSearch()
          return false
        }
        if (
          actions.jumpCommand &&
          (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
          !event.altKey &&
          (actions.isMac
            ? event.metaKey && !event.ctrlKey && !event.shiftKey
            : event.ctrlKey && event.shiftKey && !event.metaKey)
        ) {
          const direction = event.key === 'ArrowUp' ? 'prev' : 'next'
          if (actions.jumpCommand(direction)) {
            event.preventDefault()
            return false
          }
        }
        if (actions.isMac && event.metaKey && !event.ctrlKey && !event.altKey) {
          if (matchesTerminalKey(event, 'KeyV', 'v')) {
            event.preventDefault()
            if (!event.repeat) actions.notifyHeld()
            return false
          }
          return false
        }
        if (
          !actions.isMac &&
          event.ctrlKey &&
          event.shiftKey &&
          !event.altKey &&
          !event.metaKey &&
          matchesTerminalKey(event, 'KeyC', 'c')
        ) {
          event.preventDefault()
          actions.copy()
          return false
        }
        if (
          !actions.isMac &&
          actions.ctrlCopyPaste() &&
          mod &&
          !event.shiftKey &&
          !event.altKey &&
          matchesTerminalKey(event, 'KeyC', 'c') &&
          actions.hasSelection() &&
          actions.getSelection().length > 0
        ) {
          event.preventDefault()
          actions.copy()
          actions.clearSelection()
          return false
        }
        if (!event.repeat) actions.notifyHeld()
        return false
      }
      if (actions.holdsInput() && !passesHeld(event, actions.isMac)) {
        if (event.type === 'keydown' && !event.repeat) actions.notifyHeld()
        return false
      }
      if (event.type !== 'keydown') {
        if (
          event.type === 'keyup' &&
          (matchesTerminalKey(event, 'KeyC', 'c') || event.key === 'Control')
        ) {
          ctrlCCopied = false
        }
        return true
      }
      if (!matchesTerminalKey(event, 'KeyC', 'c')) ctrlCCopied = false
      if (actions.isToggleTerminalKey?.(event)) return false
      // Hand built-in new-terminal (Ctrl+Shift+`) and fallback default Ctrl+` to the app shell.
      if (
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        event.code === 'Backquote' &&
        (event.shiftKey || !actions.isToggleTerminalKey)
      ) {
        return false
      }
      const mod = actions.isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      if (
        (event.key ?? '').toLowerCase() === 'l' &&
        mod &&
        !event.shiftKey &&
        actions.hasSelection()
      ) {
        event.preventDefault()
        actions.askSelection()
        return false
      }
      // Terminal find: Cmd+F on macOS, Ctrl+Shift+F on Windows/Linux (leaving Ctrl+F to the shell).
      if (
        actions.openSearch &&
        matchesTerminalKey(event, 'KeyF', 'f') &&
        !event.altKey &&
        (actions.isMac
          ? event.metaKey && !event.ctrlKey && !event.shiftKey
          : event.ctrlKey && event.shiftKey && !event.metaKey)
      ) {
        event.preventDefault()
        actions.openSearch()
        return false
      }
      // OSC 133 command jump: Cmd+Up/Down on macOS, Ctrl+Shift+Up/Down on Windows/Linux.
      if (
        actions.jumpCommand &&
        (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
        !event.altKey &&
        (actions.isMac
          ? event.metaKey && !event.ctrlKey && !event.shiftKey
          : event.ctrlKey && event.shiftKey && !event.metaKey)
      ) {
        const direction = event.key === 'ArrowUp' ? 'prev' : 'next'
        if (actions.jumpCommand(direction)) {
          event.preventDefault()
          return false
        }
      }
      if (actions.isMac) return !event.metaKey
      if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
        if (matchesTerminalKey(event, 'KeyC', 'c')) {
          event.preventDefault()
          actions.copy()
          return false
        }
        if (matchesTerminalKey(event, 'KeyV', 'v')) {
          if (actions.pastesItself) return false
          event.preventDefault()
          suppressNextPaste()
          actions.paste()
          return false
        }
      }
      if (
        actions.ctrlCopyPaste() &&
        event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        !event.metaKey
      ) {
        if (matchesTerminalKey(event, 'KeyC', 'c')) {
          if (!event.repeat) ctrlCCopied = false
          if (ctrlCCopied) {
            event.preventDefault()
            return false
          }
          if (actions.hasSelection() && actions.getSelection().length > 0) {
            event.preventDefault()
            ctrlCCopied = true
            actions.copy()
            actions.clearSelection()
            return false
          }
          return true
        }
        if (matchesTerminalKey(event, 'KeyV', 'v')) {
          if (actions.pastesItself) return false
          event.preventDefault()
          suppressNextPaste()
          actions.paste()
          return false
        }
      }
      return true
    },

    handlePaste(event: TerminalPasteEvent): boolean {
      if (actions.holdsInput() || actions.readOnly?.()) {
        event.preventDefault()
        event.stopImmediatePropagation()
        actions.notifyHeld()
        return true
      }
      if (suppressPasteUntil > 0 && now() <= suppressPasteUntil) {
        suppressPasteUntil = 0
        event.preventDefault()
        event.stopImmediatePropagation()
        return true
      }
      suppressPasteUntil = 0
      return false
    },
  }
}

/** Label shown for the Copy item in the terminal context menu. */
export function terminalCopyShortcut(mac: boolean, ctrlCopyPaste: boolean): string {
  if (mac) return '\u2318C'
  return ctrlCopyPaste ? 'Ctrl+C' : 'Ctrl+Shift+C'
}

/** Label shown for the Paste item in the terminal context menu. */
export function terminalPasteShortcut(mac: boolean, ctrlCopyPaste: boolean): string {
  if (mac) return '\u2318V'
  return ctrlCopyPaste ? 'Ctrl+V' : 'Ctrl+Shift+V'
}

/** Label shown for the Find item in the terminal context menu. */
export function terminalFindShortcut(mac: boolean): string {
  return mac ? '\u2318F' : 'Ctrl+Shift+F'
}

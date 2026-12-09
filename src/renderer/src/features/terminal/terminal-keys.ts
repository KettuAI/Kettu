import { passesHeld } from './held-keys'

/** Narrow keyboard event surface inspected by the terminal key handler. */
export interface TerminalKeyEvent {
  type: string
  code: string
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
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
  /** 判断按键是否为当前配置的切换终端快捷键，命中时放行给外层应用处理而不写入 PTY。 */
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

// Guard window to suppress a native DOM paste event emitted right after a handled paste shortcut.
const PASTE_SUPPRESS_MS = 100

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
        const isModifier =
          event.key === 'Shift' ||
          event.key === 'Control' ||
          event.key === 'Alt' ||
          event.key === 'Meta' ||
          event.key === 'CapsLock' ||
          event.key === 'Fn'
        if (isModifier) return true
        if (event.type !== 'keydown') return true
        const mod = actions.isMac
          ? event.metaKey && !event.ctrlKey
          : event.ctrlKey && !event.metaKey
        if (
          actions.openSearch &&
          event.code === 'KeyF' &&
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
          if (event.code === 'KeyV') {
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
          event.code === 'KeyC'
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
          event.code === 'KeyC' &&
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
        if (event.type === 'keyup' && (event.code === 'KeyC' || event.key === 'Control')) {
          ctrlCCopied = false
        }
        return true
      }
      if (event.code !== 'KeyC') ctrlCCopied = false
      if (actions.isToggleTerminalKey?.(event)) return false
      // 固定内置的新建终端（Ctrl+Shift+`）以及未注入动态回调时的默认 Ctrl+` 均交由外层应用处理。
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
      if (event.key.toLowerCase() === 'l' && mod && !event.shiftKey && actions.hasSelection()) {
        event.preventDefault()
        actions.askSelection()
        return false
      }
      // Terminal find: Cmd+F on macOS, Ctrl+Shift+F on Windows/Linux (leaving Ctrl+F to the shell).
      if (
        actions.openSearch &&
        event.code === 'KeyF' &&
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
        if (event.code === 'KeyC') {
          event.preventDefault()
          actions.copy()
          return false
        }
        if (event.code === 'KeyV') {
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
        if (event.code === 'KeyC') {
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
        if (event.code === 'KeyV') {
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

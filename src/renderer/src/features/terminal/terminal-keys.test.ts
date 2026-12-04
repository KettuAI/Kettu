import { describe, expect, it, vi } from 'vitest'
import {
  createTerminalKeyController,
  terminalCopyShortcut,
  terminalFindShortcut,
  terminalPasteShortcut,
  type TerminalKeyEvent,
  type TerminalPasteEvent,
} from './terminal-keys'

function makeKey(
  code: string,
  key: string,
  overrides: Partial<TerminalKeyEvent> = {},
): TerminalKeyEvent & { defaultPrevented: boolean } {
  const event = {
    type: 'keydown',
    code,
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true
    },
    ...overrides,
  }
  return event
}

function makePaste(): TerminalPasteEvent & {
  defaultPrevented: boolean
  propagationStopped: boolean
} {
  return {
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true
    },
    stopImmediatePropagation() {
      this.propagationStopped = true
    },
  }
}

function makeHarness(
  options: {
    isMac?: boolean
    ctrlCopyPaste?: boolean
    holdsInput?: boolean
    readOnly?: boolean
    selection?: string
  } = {},
) {
  let selection = options.selection ?? ''
  let ctrlCopyPaste = options.ctrlCopyPaste ?? false
  let holdsInput = options.holdsInput ?? false
  let readOnly = options.readOnly ?? false
  let time = 1_000

  const copy = vi.fn()
  const paste = vi.fn()
  const askSelection = vi.fn()
  const openSearch = vi.fn()
  const notifyHeld = vi.fn()
  const clearSelection = vi.fn(() => {
    selection = ''
  })

  const controller = createTerminalKeyController({
    isMac: options.isMac ?? false,
    ctrlCopyPaste: () => ctrlCopyPaste,
    holdsInput: () => holdsInput,
    readOnly: () => readOnly,
    hasSelection: () => selection.length > 0,
    getSelection: () => selection,
    clearSelection,
    copy,
    paste,
    askSelection,
    openSearch,
    notifyHeld,
    now: () => time,
  })

  return {
    controller,
    copy,
    paste,
    askSelection,
    openSearch,
    notifyHeld,
    clearSelection,
    setSelection(text: string) {
      selection = text
    },
    setCtrlCopyPaste(value: boolean) {
      ctrlCopyPaste = value
    },
    setHoldsInput(value: boolean) {
      holdsInput = value
    },
    setReadOnly(value: boolean) {
      readOnly = value
    },
    advance(ms: number) {
      time += ms
    },
  }
}

describe('terminal clipboard key handling', () => {
  it('preserves Ctrl+Shift+C/V and leaves Ctrl+C/V for the shell when setting is false', () => {
    const h = makeHarness({ isMac: false, ctrlCopyPaste: false, selection: 'selected output' })

    const ctrlC = makeKey('KeyC', 'c', { ctrlKey: true })
    expect(h.controller.handleKey(ctrlC)).toBe(true)
    expect(ctrlC.defaultPrevented).toBe(false)
    expect(h.copy).not.toHaveBeenCalled()

    const ctrlV = makeKey('KeyV', 'v', { ctrlKey: true })
    expect(h.controller.handleKey(ctrlV)).toBe(true)
    expect(ctrlV.defaultPrevented).toBe(false)
    expect(h.paste).not.toHaveBeenCalled()

    const ctrlShiftC = makeKey('KeyC', 'C', { ctrlKey: true, shiftKey: true })
    expect(h.controller.handleKey(ctrlShiftC)).toBe(false)
    expect(ctrlShiftC.defaultPrevented).toBe(true)
    expect(h.copy).toHaveBeenCalledTimes(1)

    const ctrlShiftV = makeKey('KeyV', 'V', { ctrlKey: true, shiftKey: true })
    expect(h.controller.handleKey(ctrlShiftV)).toBe(false)
    expect(ctrlShiftV.defaultPrevented).toBe(true)
    expect(h.paste).toHaveBeenCalledTimes(1)
  })

  it('copies selection on Ctrl+C without sending SIGINT when enabled, then sends SIGINT with no selection', () => {
    const h = makeHarness({ isMac: false, ctrlCopyPaste: true, selection: 'hello world' })

    const copyEvent = makeKey('KeyC', 'c', { ctrlKey: true })
    expect(h.controller.handleKey(copyEvent)).toBe(false)
    expect(copyEvent.defaultPrevented).toBe(true)
    expect(h.copy).toHaveBeenCalledTimes(1)
    expect(h.clearSelection).toHaveBeenCalledTimes(1)

    // Holding Ctrl+C down past the repeat delay does not accidentally send SIGINT.
    const repeatEvent = makeKey('KeyC', 'c', { ctrlKey: true, repeat: true })
    expect(h.controller.handleKey(repeatEvent)).toBe(false)
    expect(repeatEvent.defaultPrevented).toBe(true)
    expect(h.copy).toHaveBeenCalledTimes(1)

    // Releasing and pressing Ctrl+C again with no selection sends SIGINT to the PTY.
    expect(h.controller.handleKey(makeKey('KeyC', 'c', { type: 'keyup', ctrlKey: true }))).toBe(
      true,
    )
    const sigintEvent = makeKey('KeyC', 'c', { ctrlKey: true })
    expect(h.controller.handleKey(sigintEvent)).toBe(true)
    expect(sigintEvent.defaultPrevented).toBe(false)
    expect(h.copy).toHaveBeenCalledTimes(1)
  })

  it('passes Ctrl+C through as SIGINT when enabled and nothing is selected', () => {
    const h = makeHarness({ isMac: false, ctrlCopyPaste: true, selection: '' })

    const sigint = makeKey('KeyC', 'c', { ctrlKey: true })
    expect(h.controller.handleKey(sigint)).toBe(true)
    expect(sigint.defaultPrevented).toBe(false)
    expect(h.copy).not.toHaveBeenCalled()
    expect(h.clearSelection).not.toHaveBeenCalled()
  })

  it('pastes once on Ctrl+V when enabled and suppresses a follow-up native paste event', () => {
    const h = makeHarness({ isMac: false, ctrlCopyPaste: true })

    const ctrlV = makeKey('KeyV', 'v', { ctrlKey: true })
    expect(h.controller.handleKey(ctrlV)).toBe(false)
    expect(ctrlV.defaultPrevented).toBe(true)
    expect(h.paste).toHaveBeenCalledTimes(1)

    // A synthetic or browser-emitted native paste event right after Ctrl+V is suppressed.
    const duplicatePaste = makePaste()
    expect(h.controller.handlePaste(duplicatePaste)).toBe(true)
    expect(duplicatePaste.defaultPrevented).toBe(true)
    expect(duplicatePaste.propagationStopped).toBe(true)

    // A later native paste event (such as Shift+Insert) is not blocked.
    h.advance(200)
    const shiftInsertPaste = makePaste()
    expect(h.controller.handlePaste(shiftInsertPaste)).toBe(false)
    expect(shiftInsertPaste.defaultPrevented).toBe(false)
  })

  it('keeps Ctrl+Shift+C/V working when Ctrl+C/V is enabled and ignores Alt/Meta combinations', () => {
    const h = makeHarness({ isMac: false, ctrlCopyPaste: true, selection: 'line' })

    const ctrlAltC = makeKey('KeyC', 'c', { ctrlKey: true, altKey: true })
    expect(h.controller.handleKey(ctrlAltC)).toBe(true)
    expect(h.copy).not.toHaveBeenCalled()

    const ctrlMetaV = makeKey('KeyV', 'v', { ctrlKey: true, metaKey: true })
    expect(h.controller.handleKey(ctrlMetaV)).toBe(true)
    expect(h.paste).not.toHaveBeenCalled()

    const ctrlShiftC = makeKey('KeyC', 'C', { ctrlKey: true, shiftKey: true })
    expect(h.controller.handleKey(ctrlShiftC)).toBe(false)
    expect(ctrlShiftC.defaultPrevented).toBe(true)
    expect(h.copy).toHaveBeenCalledTimes(1)

    const ctrlShiftV = makeKey('KeyV', 'V', { ctrlKey: true, shiftKey: true })
    expect(h.controller.handleKey(ctrlShiftV)).toBe(false)
    expect(ctrlShiftV.defaultPrevented).toBe(true)
    expect(h.paste).toHaveBeenCalledTimes(1)
  })

  it('blocks Ctrl+V paste while an agent turn holds terminal input but allows Ctrl+C copy/interrupt', () => {
    const h = makeHarness({
      isMac: false,
      ctrlCopyPaste: true,
      holdsInput: true,
      selection: 'agent output',
    })

    const ctrlV = makeKey('KeyV', 'v', { ctrlKey: true })
    expect(h.controller.handleKey(ctrlV)).toBe(false)
    expect(h.paste).not.toHaveBeenCalled()
    expect(h.notifyHeld).toHaveBeenCalledTimes(1)

    const nativePaste = makePaste()
    expect(h.controller.handlePaste(nativePaste)).toBe(true)
    expect(nativePaste.defaultPrevented).toBe(true)

    const ctrlCCopy = makeKey('KeyC', 'c', { ctrlKey: true })
    expect(h.controller.handleKey(ctrlCCopy)).toBe(false)
    expect(h.copy).toHaveBeenCalledTimes(1)

    const ctrlCSigint = makeKey('KeyC', 'c', { ctrlKey: true })
    expect(h.controller.handleKey(ctrlCSigint)).toBe(true)
  })

  it('leaves macOS completely unaffected even if ctrlCopyPaste is true', () => {
    const h = makeHarness({ isMac: true, ctrlCopyPaste: true, selection: 'mac text' })

    const ctrlC = makeKey('KeyC', 'c', { ctrlKey: true })
    expect(h.controller.handleKey(ctrlC)).toBe(true)
    expect(ctrlC.defaultPrevented).toBe(false)
    expect(h.copy).not.toHaveBeenCalled()

    const ctrlV = makeKey('KeyV', 'v', { ctrlKey: true })
    expect(h.controller.handleKey(ctrlV)).toBe(true)
    expect(ctrlV.defaultPrevented).toBe(false)
    expect(h.paste).not.toHaveBeenCalled()

    const cmdV = makeKey('KeyV', 'v', { metaKey: true })
    expect(h.controller.handleKey(cmdV)).toBe(false)
    expect(h.paste).not.toHaveBeenCalled()

    const macPaste = makePaste()
    expect(h.controller.handlePaste(macPaste)).toBe(false)
    expect(macPaste.defaultPrevented).toBe(false)
  })

  it('formats context menu copy/paste shortcuts for platform and setting', () => {
    expect(terminalCopyShortcut(true, false)).toBe('\u2318C')
    expect(terminalCopyShortcut(true, true)).toBe('\u2318C')
    expect(terminalCopyShortcut(false, false)).toBe('Ctrl+Shift+C')
    expect(terminalCopyShortcut(false, true)).toBe('Ctrl+C')

    expect(terminalPasteShortcut(true, false)).toBe('\u2318V')
    expect(terminalPasteShortcut(true, true)).toBe('\u2318V')
    expect(terminalPasteShortcut(false, false)).toBe('Ctrl+Shift+V')
    expect(terminalPasteShortcut(false, true)).toBe('Ctrl+V')

    expect(terminalFindShortcut(true)).toBe('\u2318F')
    expect(terminalFindShortcut(false)).toBe('Ctrl+Shift+F')
  })

  it('opens terminal find on Cmd+F on macOS and Ctrl+Shift+F on Windows/Linux without hijacking Ctrl+F', () => {
    const mac = makeHarness({ isMac: true })
    const cmdF = makeKey('KeyF', 'f', { metaKey: true })
    expect(mac.controller.handleKey(cmdF)).toBe(false)
    expect(cmdF.defaultPrevented).toBe(true)
    expect(mac.openSearch).toHaveBeenCalledTimes(1)

    const macCtrlF = makeKey('KeyF', 'f', { ctrlKey: true })
    expect(mac.controller.handleKey(macCtrlF)).toBe(true)
    expect(macCtrlF.defaultPrevented).toBe(false)
    expect(mac.openSearch).toHaveBeenCalledTimes(1)

    const linux = makeHarness({ isMac: false })
    const ctrlF = makeKey('KeyF', 'f', { ctrlKey: true })
    expect(linux.controller.handleKey(ctrlF)).toBe(true)
    expect(ctrlF.defaultPrevented).toBe(false)
    expect(linux.openSearch).not.toHaveBeenCalled()

    const ctrlShiftF = makeKey('KeyF', 'F', { ctrlKey: true, shiftKey: true })
    expect(linux.controller.handleKey(ctrlShiftF)).toBe(false)
    expect(ctrlShiftF.defaultPrevented).toBe(true)
    expect(linux.openSearch).toHaveBeenCalledTimes(1)
  })

  it('allows opening terminal find while an agent turn holds input', () => {
    const linuxHeld = makeHarness({ isMac: false, holdsInput: true })
    const ctrlShiftF = makeKey('KeyF', 'F', { ctrlKey: true, shiftKey: true })
    expect(linuxHeld.controller.handleKey(ctrlShiftF)).toBe(false)
    expect(ctrlShiftF.defaultPrevented).toBe(true)
    expect(linuxHeld.openSearch).toHaveBeenCalledTimes(1)
    expect(linuxHeld.notifyHeld).not.toHaveBeenCalled()

    const ctrlF = makeKey('KeyF', 'f', { ctrlKey: true })
    expect(linuxHeld.controller.handleKey(ctrlF)).toBe(false)
    expect(linuxHeld.openSearch).toHaveBeenCalledTimes(1)
    expect(linuxHeld.notifyHeld).toHaveBeenCalledTimes(1)
  })

  it('blocks shell typing, paste, and Ctrl+C while allowing copy and find on read-only Bot work terminals (#3901)', () => {
    const linux = makeHarness({ isMac: false, readOnly: true, selection: 'log line' })

    // Copy and Find stay enabled.
    const ctrlShiftC = makeKey('KeyC', 'C', { ctrlKey: true, shiftKey: true })
    expect(linux.controller.handleKey(ctrlShiftC)).toBe(false)
    expect(linux.copy).toHaveBeenCalledTimes(1)
    expect(linux.notifyHeld).not.toHaveBeenCalled()

    const ctrlShiftF = makeKey('KeyF', 'F', { ctrlKey: true, shiftKey: true })
    expect(linux.controller.handleKey(ctrlShiftF)).toBe(false)
    expect(linux.openSearch).toHaveBeenCalledTimes(1)
    expect(linux.notifyHeld).not.toHaveBeenCalled()

    // Ctrl+C without ctrlCopyPaste is blocked (never interrupts Bot's shell).
    const ctrlC = makeKey('KeyC', 'c', { ctrlKey: true })
    expect(linux.controller.handleKey(ctrlC)).toBe(false)
    expect(linux.notifyHeld).toHaveBeenCalledTimes(1)

    // Plain typing and paste are blocked.
    const keyA = makeKey('KeyA', 'a')
    expect(linux.controller.handleKey(keyA)).toBe(false)
    expect(linux.notifyHeld).toHaveBeenCalledTimes(2)

    const pasteEvent = makePaste()
    expect(linux.controller.handlePaste(pasteEvent)).toBe(true)
    expect(pasteEvent.defaultPrevented).toBe(true)
    expect(linux.notifyHeld).toHaveBeenCalledTimes(3)
  })
})

import { describe, expect, it, vi } from 'vitest'
import {
  createTerminalKeyController,
  matchesTerminalKey,
  passesHeld,
  type TerminalKeyActions,
  type TerminalKeyEvent,
  type TerminalPasteEvent,
} from './terminal-keys'

function makeKeyEvent(
  overrides: Partial<Omit<TerminalKeyEvent, 'preventDefault'>> = {},
): TerminalKeyEvent & {
  preventDefault: ReturnType<typeof vi.fn<() => void>>
} {
  return {
    type: 'keydown',
    code: '',
    key: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    ...overrides,
    preventDefault: vi.fn<() => void>(),
  }
}

function makePasteEvent(): TerminalPasteEvent & {
  preventDefault: ReturnType<typeof vi.fn<() => void>>
  stopImmediatePropagation: ReturnType<typeof vi.fn<() => void>>
} {
  return {
    preventDefault: vi.fn<() => void>(),
    stopImmediatePropagation: vi.fn<() => void>(),
  }
}

interface HarnessOptions {
  isMac?: boolean
  pastesItself?: boolean
  ctrlCopyPaste?: boolean
  holdsInput?: boolean
  readOnly?: boolean
  selection?: string
  now?: () => number
}

function createHarness(options: HarnessOptions = {}) {
  let selection = options.selection ?? ''
  let ctrlCopyPasteEnabled = options.ctrlCopyPaste ?? true
  let holdsInput = options.holdsInput ?? false
  let readOnly = options.readOnly ?? false
  let time = 1000

  const copy = vi.fn<() => void>()
  const paste = vi.fn<() => void>()
  const clearSelection = vi.fn<() => void>(() => {
    selection = ''
  })
  const askSelection = vi.fn<() => void>()
  const openSearch = vi.fn<() => void>()
  const notifyHeld = vi.fn<() => void>()

  const actions: TerminalKeyActions = {
    isMac: options.isMac ?? false,
    pastesItself: options.pastesItself,
    ctrlCopyPaste: () => ctrlCopyPasteEnabled,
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
    now: options.now ?? (() => time),
  }

  return {
    controller: createTerminalKeyController(actions),
    copy,
    paste,
    clearSelection,
    askSelection,
    openSearch,
    notifyHeld,
    setSelection(next: string) {
      selection = next
    },
    setCtrlCopyPaste(next: boolean) {
      ctrlCopyPasteEnabled = next
    },
    setHoldsInput(next: boolean) {
      holdsInput = next
    },
    setReadOnly(next: boolean) {
      readOnly = next
    },
    advanceTime(ms: number) {
      time += ms
    },
  }
}

describe('matchesTerminalKey', () => {
  it('matches physical event.code when present', () => {
    expect(matchesTerminalKey({ code: 'KeyV', key: 'v' }, 'KeyV', 'v')).toBe(true)
    expect(matchesTerminalKey({ code: 'KeyV', key: 'м' }, 'KeyV', 'v')).toBe(true)
  })

  it('keeps event.code precedence on non-QWERTY layouts', () => {
    // e.g. Dvorak physical Period key outputs 'v', but physical code is not KeyV.
    expect(matchesTerminalKey({ code: 'Period', key: 'v' }, 'KeyV', 'v')).toBe(false)
    expect(matchesTerminalKey({ code: 'KeyK', key: 'c' }, 'KeyC', 'c')).toBe(false)
  })

  it('falls back to case-insensitive event.key only when event.code is empty', () => {
    expect(matchesTerminalKey({ code: '', key: 'v' }, 'KeyV', 'v')).toBe(true)
    expect(matchesTerminalKey({ code: '', key: 'V' }, 'KeyV', 'v')).toBe(true)
    expect(matchesTerminalKey({ code: '', key: 'c' }, 'KeyC', 'c')).toBe(true)
    expect(matchesTerminalKey({ code: '', key: 'F' }, 'KeyF', 'f')).toBe(true)
    expect(matchesTerminalKey({ code: '', key: 'Control' }, 'KeyV', 'v')).toBe(false)
    expect(matchesTerminalKey({ code: '', key: '' }, 'KeyV', 'v')).toBe(false)
  })
})

describe('createTerminalKeyController', () => {
  it('handles standard KeyV, KeyC, and KeyF shortcuts on Windows/Linux', () => {
    const h = createHarness({ isMac: false, ctrlCopyPaste: true, selection: 'hello' })

    const ctrlV = makeKeyEvent({ code: 'KeyV', key: 'v', ctrlKey: true })
    expect(h.controller.handleKey(ctrlV)).toBe(false)
    expect(ctrlV.preventDefault).toHaveBeenCalledTimes(1)
    expect(h.paste).toHaveBeenCalledTimes(1)

    const ctrlC = makeKeyEvent({ code: 'KeyC', key: 'c', ctrlKey: true })
    expect(h.controller.handleKey(ctrlC)).toBe(false)
    expect(ctrlC.preventDefault).toHaveBeenCalledTimes(1)
    expect(h.copy).toHaveBeenCalledTimes(1)
    expect(h.clearSelection).toHaveBeenCalledTimes(1)

    const ctrlShiftF = makeKeyEvent({ code: 'KeyF', key: 'F', ctrlKey: true, shiftKey: true })
    expect(h.controller.handleKey(ctrlShiftF)).toBe(false)
    expect(ctrlShiftF.preventDefault).toHaveBeenCalledTimes(1)
    expect(h.openSearch).toHaveBeenCalledTimes(1)
  })

  it('intercepts synthetic Win+V paste events with empty code and suppresses duplicate native paste', () => {
    const h = createHarness({ isMac: false, ctrlCopyPaste: true })

    // Windows clipboard history injects modifier keydown then synthetic Ctrl+V without scan code.
    const modDown = makeKeyEvent({ code: '', key: 'Control', ctrlKey: true })
    expect(h.controller.handleKey(modDown)).toBe(true)
    expect(h.paste).not.toHaveBeenCalled()

    const winVLower = makeKeyEvent({ code: '', key: 'v', ctrlKey: true })
    expect(h.controller.handleKey(winVLower)).toBe(false)
    expect(winVLower.preventDefault).toHaveBeenCalledTimes(1)
    expect(h.paste).toHaveBeenCalledTimes(1)

    // Follow-up native DOM paste (~16ms later) is suppressed within the guard window.
    h.advanceTime(16)
    const nativePaste = makePasteEvent()
    expect(h.controller.handlePaste(nativePaste)).toBe(true)
    expect(nativePaste.preventDefault).toHaveBeenCalledTimes(1)
    expect(nativePaste.stopImmediatePropagation).toHaveBeenCalledTimes(1)

    // Caps Lock synthetic Win+V reports uppercase key "V".
    h.advanceTime(200)
    const winVUpper = makeKeyEvent({ code: '', key: 'V', ctrlKey: true })
    expect(h.controller.handleKey(winVUpper)).toBe(false)
    expect(winVUpper.preventDefault).toHaveBeenCalledTimes(1)
    expect(h.paste).toHaveBeenCalledTimes(2)
  })

  it('respects ctrlCopyPaste off for both manual Ctrl+V and synthetic Win+V while keeping Ctrl+Shift+C/V', () => {
    const h = createHarness({ isMac: false, ctrlCopyPaste: false, selection: 'selected' })

    const manualCtrlV = makeKeyEvent({ code: 'KeyV', key: 'v', ctrlKey: true })
    expect(h.controller.handleKey(manualCtrlV)).toBe(true)
    expect(manualCtrlV.preventDefault).not.toHaveBeenCalled()
    expect(h.paste).not.toHaveBeenCalled()

    const syntheticWinV = makeKeyEvent({ code: '', key: 'v', ctrlKey: true })
    expect(h.controller.handleKey(syntheticWinV)).toBe(true)
    expect(syntheticWinV.preventDefault).not.toHaveBeenCalled()
    expect(h.paste).not.toHaveBeenCalled()

    const syntheticCtrlC = makeKeyEvent({ code: '', key: 'c', ctrlKey: true })
    expect(h.controller.handleKey(syntheticCtrlC)).toBe(true)
    expect(h.copy).not.toHaveBeenCalled()

    // Ctrl+Shift+C/V stay active regardless of ctrlCopyPaste, including scan-code-less input.
    const shiftCopy = makeKeyEvent({ code: '', key: 'C', ctrlKey: true, shiftKey: true })
    expect(h.controller.handleKey(shiftCopy)).toBe(false)
    expect(h.copy).toHaveBeenCalledTimes(1)

    const shiftPaste = makeKeyEvent({ code: '', key: 'V', ctrlKey: true, shiftKey: true })
    expect(h.controller.handleKey(shiftPaste)).toBe(false)
    expect(h.paste).toHaveBeenCalledTimes(1)
  })

  it('preserves non-QWERTY event.code precedence for KeyV, KeyC, and KeyF', () => {
    const h = createHarness({ isMac: false, ctrlCopyPaste: true, selection: 'text' })

    // Physical KeyV on a Cyrillic layout still pastes.
    const cyrillicCtrlV = makeKeyEvent({ code: 'KeyV', key: 'м', ctrlKey: true })
    expect(h.controller.handleKey(cyrillicCtrlV)).toBe(false)
    expect(h.paste).toHaveBeenCalledTimes(1)

    // Physical Period mapped to 'v' on Dvorak must not hijack Ctrl+V.
    const dvorakPeriodV = makeKeyEvent({ code: 'Period', key: 'v', ctrlKey: true })
    expect(h.controller.handleKey(dvorakPeriodV)).toBe(true)
    expect(h.paste).toHaveBeenCalledTimes(1)

    // Physical KeyC on a non-Latin layout still copies when text is selected.
    const cyrillicCtrlC = makeKeyEvent({ code: 'KeyC', key: 'с', ctrlKey: true })
    expect(h.controller.handleKey(cyrillicCtrlC)).toBe(false)
    expect(h.copy).toHaveBeenCalledTimes(1)

    // Physical KeyF on a non-Latin layout still opens search.
    const cyrillicCtrlShiftF = makeKeyEvent({
      code: 'KeyF',
      key: 'А',
      ctrlKey: true,
      shiftKey: true,
    })
    expect(h.controller.handleKey(cyrillicCtrlShiftF)).toBe(false)
    expect(h.openSearch).toHaveBeenCalledTimes(1)
  })

  it('handles synthetic Ctrl+C copy, repeat guard, keyup reset, and SIGINT fallback', () => {
    const h = createHarness({ isMac: false, ctrlCopyPaste: true, selection: 'line' })

    // First press copies selection and clears it.
    const first = makeKeyEvent({ code: '', key: 'c', ctrlKey: true })
    expect(h.controller.handleKey(first)).toBe(false)
    expect(h.copy).toHaveBeenCalledTimes(1)
    expect(h.clearSelection).toHaveBeenCalledTimes(1)

    // Key repeat while still held does not leak SIGINT to xterm.
    const repeat = makeKeyEvent({ code: '', key: 'c', ctrlKey: true, repeat: true })
    expect(h.controller.handleKey(repeat)).toBe(false)
    expect(repeat.preventDefault).toHaveBeenCalledTimes(1)

    // Keyup clears the copy guard so the next Ctrl+C with no selection sends SIGINT.
    const up = makeKeyEvent({ type: 'keyup', code: '', key: 'c' })
    expect(h.controller.handleKey(up)).toBe(true)

    const sigint = makeKeyEvent({ code: '', key: 'c', ctrlKey: true })
    expect(h.controller.handleKey(sigint)).toBe(true)
    expect(h.copy).toHaveBeenCalledTimes(1)
  })

  it('handles synthetic search and copy shortcuts in read-only and macOS modes', () => {
    const winReadOnly = createHarness({
      isMac: false,
      ctrlCopyPaste: true,
      readOnly: true,
      selection: 'out',
    })

    const roSearch = makeKeyEvent({ code: '', key: 'F', ctrlKey: true, shiftKey: true })
    expect(winReadOnly.controller.handleKey(roSearch)).toBe(false)
    expect(winReadOnly.openSearch).toHaveBeenCalledTimes(1)

    const roCopy = makeKeyEvent({ code: '', key: 'c', ctrlKey: true })
    expect(winReadOnly.controller.handleKey(roCopy)).toBe(false)
    expect(winReadOnly.copy).toHaveBeenCalledTimes(1)

    const mac = createHarness({ isMac: true, ctrlCopyPaste: true })
    const cmdF = makeKeyEvent({ code: '', key: 'f', metaKey: true })
    expect(mac.controller.handleKey(cmdF)).toBe(false)
    expect(mac.openSearch).toHaveBeenCalledTimes(1)

    mac.setReadOnly(true)
    const cmdV = makeKeyEvent({ code: '', key: 'v', metaKey: true })
    expect(mac.controller.handleKey(cmdV)).toBe(false)
    expect(cmdV.preventDefault).toHaveBeenCalledTimes(1)
    expect(mac.notifyHeld).toHaveBeenCalledTimes(1)
  })

  it('passes Ctrl+R through to xterm for shell reverse history search across platforms (#6855)', () => {
    for (const isMac of [true, false]) {
      const h = createHarness({ isMac, ctrlCopyPaste: true, selection: 'selected' })
      const ctrlR = makeKeyEvent({ code: 'KeyR', key: 'r', ctrlKey: true })
      expect(h.controller.handleKey(ctrlR)).toBe(true)
      expect(ctrlR.preventDefault).not.toHaveBeenCalled()
    }

    // Held agent turns and read-only terminals still block Ctrl+R.
    const held = createHarness({ isMac: true, holdsInput: true })
    const heldCtrlR = makeKeyEvent({ code: 'KeyR', key: 'r', ctrlKey: true })
    expect(passesHeld(heldCtrlR, true)).toBe(false)
    expect(held.controller.handleKey(heldCtrlR)).toBe(false)
    expect(held.notifyHeld).toHaveBeenCalledTimes(1)

    const ro = createHarness({ isMac: false, readOnly: true })
    const roCtrlR = makeKeyEvent({ code: 'KeyR', key: 'r', ctrlKey: true })
    expect(ro.controller.handleKey(roCtrlR)).toBe(false)
    expect(ro.notifyHeld).toHaveBeenCalledTimes(1)
  })

  it('still blocks synthetic Win+V when an agent holds terminal input', () => {
    const h = createHarness({ isMac: false, ctrlCopyPaste: true, holdsInput: true })

    const syntheticWinV = makeKeyEvent({ code: '', key: 'v', ctrlKey: true })
    expect(passesHeld(syntheticWinV, false)).toBe(false)
    expect(h.controller.handleKey(syntheticWinV)).toBe(false)
    expect(h.paste).not.toHaveBeenCalled()
    expect(h.notifyHeld).toHaveBeenCalledTimes(1)

    const syntheticCtrlC = makeKeyEvent({ code: '', key: 'c', ctrlKey: true })
    expect(passesHeld(syntheticCtrlC, false)).toBe(true)
  })

  it("leaves the paste keys to a browser's own paste", () => {
    const h = createHarness({ isMac: false, ctrlCopyPaste: true, pastesItself: true })
    for (const shiftKey of [true, false]) {
      const key = makeKeyEvent({ code: 'KeyV', key: 'v', ctrlKey: true, shiftKey })
      expect(h.controller.handleKey(key)).toBe(false)
      expect(key.preventDefault).not.toHaveBeenCalled()
      expect(h.controller.handlePaste(makePasteEvent())).toBe(false)
    }
    expect(h.paste).not.toHaveBeenCalled()
  })
})

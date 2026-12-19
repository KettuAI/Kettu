import { describe, expect, it } from 'vitest'
import {
  IME_COMPOSITION_END_ENTER_GUARD_MS,
  createImeCompositionGuard,
  isImeComposingKeyEvent,
  resolveCollaborationStreamFieldKey,
  shouldSubmitOnEnterKeyDown,
} from './ime-guard'

describe('isImeComposingKeyEvent', () => {
  it('returns false for plain Enter key events', () => {
    expect(
      isImeComposingKeyEvent({
        key: 'Enter',
        keyCode: 13,
        which: 13,
        isComposing: false,
        nativeEvent: { isComposing: false, keyCode: 13, which: 13 },
      }),
    ).toBe(false)
  })

  it('detects composing via nativeEvent.isComposing, isComposing, keyCode/which 229, and Process key', () => {
    expect(isImeComposingKeyEvent({ key: 'Enter', nativeEvent: { isComposing: true } })).toBe(true)
    expect(isImeComposingKeyEvent({ key: 'Enter', isComposing: true })).toBe(true)
    expect(isImeComposingKeyEvent({ key: 'Enter', keyCode: 229 })).toBe(true)
    expect(isImeComposingKeyEvent({ key: 'Enter', which: 229 })).toBe(true)
    expect(isImeComposingKeyEvent({ key: 'Enter', nativeEvent: { keyCode: 229 } })).toBe(true)
    expect(isImeComposingKeyEvent({ key: 'Enter', nativeEvent: { which: 229 } })).toBe(true)
    expect(isImeComposingKeyEvent({ key: 'Process', keyCode: 13 })).toBe(true)
  })
})

describe('createImeCompositionGuard', () => {
  const plainEnter = { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } }

  it('blocks keydowns while between compositionstart and compositionend even if isComposing is false', () => {
    const guard = createImeCompositionGuard()
    guard.onCompositionStart()
    expect(guard.isComposingKeyDown(plainEnter, 1000)).toBe(true)
    expect(guard.isComposingKeyDown({ key: 'Escape', keyCode: 27 }, 1005)).toBe(true)
  })

  it('blocks a trailing Enter immediately after compositionend and allows the next Enter', () => {
    const guard = createImeCompositionGuard()
    guard.onCompositionStart()
    guard.onCompositionEnd(1000)

    // WebKit / macOS IME emits Enter right after compositionend with isComposing === false.
    expect(guard.isComposingKeyDown(plainEnter, 1000)).toBe(true)
    // Only that single trailing Enter is swallowed; the user's deliberate second Enter sends.
    expect(guard.isComposingKeyDown(plainEnter, 1010)).toBe(false)
  })

  it('allows Enter once the post-compositionend guard window has elapsed', () => {
    const guard = createImeCompositionGuard()
    guard.onCompositionStart()
    guard.onCompositionEnd(1000)

    expect(
      guard.isComposingKeyDown(plainEnter, 1000 + IME_COMPOSITION_END_ENTER_GUARD_MS + 1),
    ).toBe(false)
  })

  it('does not block non-Enter keys after compositionend and clears the trailing Enter window', () => {
    const guard = createImeCompositionGuard()
    guard.onCompositionStart()
    guard.onCompositionEnd(1000)

    expect(guard.isComposingKeyDown({ key: 'a', keyCode: 65 }, 1002)).toBe(false)
    expect(guard.isComposingKeyDown(plainEnter, 1005)).toBe(false)
  })

  it('clears active and trailing composition state on reset (such as blur)', () => {
    const guard = createImeCompositionGuard()
    guard.onCompositionStart()
    guard.reset()
    expect(guard.isComposingKeyDown(plainEnter, 1000)).toBe(false)

    guard.onCompositionStart()
    guard.onCompositionEnd(2000)
    guard.reset()
    expect(guard.isComposingKeyDown(plainEnter, 2005)).toBe(false)
  })
})

describe('resolveCollaborationStreamFieldKey', () => {
  const plainEnter = {
    key: 'Enter',
    keyCode: 13,
    shiftKey: false,
    nativeEvent: { isComposing: false },
  }

  it('blocks send and mention selection during IME composition and trailing post-compositionend Enter', () => {
    const guard = createImeCompositionGuard()

    // Direct isComposing and keyCode 229 signals block both sending and mention selection.
    expect(
      resolveCollaborationStreamFieldKey(
        { key: 'Enter', shiftKey: false, nativeEvent: { isComposing: true } },
        { menuOpen: false, hasReply: false, imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolveCollaborationStreamFieldKey(
        { key: 'Enter', keyCode: 229, shiftKey: false, nativeEvent: { isComposing: false } },
        { menuOpen: true, hasReply: false, imeGuard: guard, now: 100 },
      ),
    ).toBe('none')

    // Active composition blocks arrow navigation, mention pick, and Escape clearing reply.
    guard.onCompositionStart()
    expect(
      resolveCollaborationStreamFieldKey(
        { key: 'ArrowDown', keyCode: 40 },
        { menuOpen: true, hasReply: true, imeGuard: guard, now: 200 },
      ),
    ).toBe('none')
    expect(
      resolveCollaborationStreamFieldKey(
        { key: 'Escape', keyCode: 27 },
        { menuOpen: false, hasReply: true, imeGuard: guard, now: 205 },
      ),
    ).toBe('none')

    // Trailing Enter right after compositionend is blocked for both mention menu and send.
    guard.onCompositionEnd(300)
    expect(
      resolveCollaborationStreamFieldKey(plainEnter, {
        menuOpen: true,
        hasReply: false,
        imeGuard: guard,
        now: 305,
      }),
    ).toBe('none')

    // Next deliberate Enter selects the mention when menu is open or sends when menu is closed.
    expect(
      resolveCollaborationStreamFieldKey(plainEnter, {
        menuOpen: true,
        hasReply: false,
        imeGuard: guard,
        now: 400,
      }),
    ).toBe('menu_select')
    expect(
      resolveCollaborationStreamFieldKey(plainEnter, {
        menuOpen: false,
        hasReply: false,
        imeGuard: guard,
        now: 500,
      }),
    ).toBe('send')
  })

  it('preserves Shift+Enter newline, mention navigation, and reply Escape when not composing', () => {
    const guard = createImeCompositionGuard()

    expect(
      resolveCollaborationStreamFieldKey(
        { key: 'Enter', shiftKey: true, nativeEvent: { isComposing: false } },
        { menuOpen: false, hasReply: false, imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolveCollaborationStreamFieldKey(
        { key: 'ArrowDown' },
        { menuOpen: true, hasReply: false, imeGuard: guard, now: 100 },
      ),
    ).toBe('menu_next')
    expect(
      resolveCollaborationStreamFieldKey(
        { key: 'ArrowUp' },
        { menuOpen: true, hasReply: false, imeGuard: guard, now: 100 },
      ),
    ).toBe('menu_prev')
    expect(
      resolveCollaborationStreamFieldKey(
        { key: 'Tab' },
        { menuOpen: true, hasReply: false, imeGuard: guard, now: 100 },
      ),
    ).toBe('menu_select')
    expect(
      resolveCollaborationStreamFieldKey(
        { key: 'Escape' },
        { menuOpen: true, hasReply: true, imeGuard: guard, now: 100 },
      ),
    ).toBe('menu_close')
    expect(
      resolveCollaborationStreamFieldKey(
        { key: 'Escape' },
        { menuOpen: false, hasReply: true, imeGuard: guard, now: 100 },
      ),
    ).toBe('clear_reply')
  })
})

describe('shouldSubmitOnEnterKeyDown', () => {
  const plainEnter = { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } }

  it('blocks feedback input Enter during IME composition and immediately after compositionend', () => {
    const guard = createImeCompositionGuard()

    expect(
      shouldSubmitOnEnterKeyDown(
        { key: 'Enter', nativeEvent: { isComposing: true } },
        { allowShift: true, imeGuard: guard, now: 100 },
      ),
    ).toBe(false)
    expect(
      shouldSubmitOnEnterKeyDown(
        { key: 'Enter', keyCode: 229, nativeEvent: { isComposing: false } },
        { allowShift: true, imeGuard: guard, now: 100 },
      ),
    ).toBe(false)

    guard.onCompositionStart()
    guard.onCompositionEnd(500)
    expect(
      shouldSubmitOnEnterKeyDown(plainEnter, { allowShift: true, imeGuard: guard, now: 505 }),
    ).toBe(false)

    // Subsequent Enter submits the completed feedback.
    expect(
      shouldSubmitOnEnterKeyDown(plainEnter, { allowShift: true, imeGuard: guard, now: 600 }),
    ).toBe(true)
  })

  it('ignores non-Enter keys and respects allowShift', () => {
    expect(shouldSubmitOnEnterKeyDown({ key: 'a' })).toBe(false)
    expect(shouldSubmitOnEnterKeyDown({ key: 'Enter', shiftKey: true })).toBe(false)
    expect(shouldSubmitOnEnterKeyDown({ key: 'Enter', shiftKey: true }, { allowShift: true })).toBe(
      true,
    )
  })
})

import { describe, expect, it } from 'vitest'
import {
  IME_COMPOSITION_END_ENTER_GUARD_MS,
  createImeCompositionGuard,
  isImeComposingKeyEvent,
  resolveApprovalCardKey,
  resolveCollaborationStreamFieldKey,
  resolveOverviewBlockingCardCaptureKey,
  resolvePermissionRequestKey,
  resolvePlanCardNoteKey,
  resolveReviewNoteKey,
  resolveSearchEnterNavigationDelta,
  shouldBlurFieldOnEscape,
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

  it('blocks a trailing Escape immediately after compositionend and allows the next Escape', () => {
    const guard = createImeCompositionGuard()
    const plainEscape = {
      key: 'Escape',
      keyCode: 27,
      nativeEvent: { isComposing: false, keyCode: 27 },
    }
    guard.onCompositionStart()
    guard.onCompositionEnd(1000)

    expect(guard.isComposingKeyDown(plainEscape, 1005)).toBe(true)
    expect(guard.isComposingKeyDown(plainEscape, 1010)).toBe(false)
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

describe('resolveApprovalCardKey', () => {
  const modEnter = {
    key: 'Enter',
    keyCode: 13,
    metaKey: true,
    nativeEvent: { isComposing: false, keyCode: 13 },
  }
  const plainEscape = {
    key: 'Escape',
    keyCode: 27,
    nativeEvent: { isComposing: false, keyCode: 27 },
  }

  it('ignores Cmd/Ctrl+Enter and Escape during IME composition and trailing compositionend window', () => {
    const guard = createImeCompositionGuard()

    expect(
      resolveApprovalCardKey(
        { key: 'Enter', metaKey: true, nativeEvent: { isComposing: true } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolveApprovalCardKey(
        { key: 'Enter', ctrlKey: true, keyCode: 229, nativeEvent: { isComposing: false } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolveApprovalCardKey(
        { key: 'Escape', nativeEvent: { isComposing: true } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolveApprovalCardKey(
        { key: 'Escape', keyCode: 229, nativeEvent: { isComposing: false } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolveApprovalCardKey({ key: 'Process', metaKey: true }, { imeGuard: guard, now: 100 }),
    ).toBe('none')

    guard.onCompositionStart()
    expect(resolveApprovalCardKey(modEnter, { imeGuard: guard, now: 200 })).toBe('none')
    expect(resolveApprovalCardKey(plainEscape, { imeGuard: guard, now: 205 })).toBe('none')

    guard.onCompositionEnd(300)
    expect(resolveApprovalCardKey(plainEscape, { imeGuard: guard, now: 305 })).toBe('none')
    expect(resolveApprovalCardKey(plainEscape, { imeGuard: guard, now: 320 })).toBe('deny')

    guard.onCompositionStart()
    guard.onCompositionEnd(400)
    expect(resolveApprovalCardKey(modEnter, { imeGuard: guard, now: 410 })).toBe('none')
    expect(resolveApprovalCardKey(modEnter, { imeGuard: guard, now: 430 })).toBe('approve')
  })

  it('approves on Cmd/Ctrl+Enter, denies on Escape, and respects disabled/defaultPrevented', () => {
    expect(resolveApprovalCardKey(modEnter)).toBe('approve')
    expect(resolveApprovalCardKey({ key: 'Enter', ctrlKey: true })).toBe('approve')
    expect(resolveApprovalCardKey({ key: 'Enter' })).toBe('none')
    expect(resolveApprovalCardKey(plainEscape)).toBe('deny')
    expect(resolveApprovalCardKey(modEnter, { disabled: true })).toBe('none')
    expect(resolveApprovalCardKey({ ...plainEscape, defaultPrevented: true })).toBe('none')
  })
})

describe('resolvePermissionRequestKey', () => {
  const plainEnter = {
    key: 'Enter',
    keyCode: 13,
    nativeEvent: { isComposing: false, keyCode: 13 },
  }
  const modEnter = {
    key: 'Enter',
    keyCode: 13,
    metaKey: true,
    nativeEvent: { isComposing: false, keyCode: 13 },
  }
  const plainEscape = {
    key: 'Escape',
    keyCode: 27,
    nativeEvent: { isComposing: false, keyCode: 27 },
  }

  it('ignores Enter and Escape during IME composition and trailing compositionend window', () => {
    const guard = createImeCompositionGuard()

    expect(
      resolvePermissionRequestKey(
        { key: 'Enter', nativeEvent: { isComposing: true } },
        { targetTagName: 'INPUT', imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolvePermissionRequestKey(
        { key: 'Enter', keyCode: 229, nativeEvent: { isComposing: false } },
        { targetTagName: 'INPUT', imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolvePermissionRequestKey(
        { key: 'Escape', nativeEvent: { isComposing: true } },
        { targetTagName: 'INPUT', imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolvePermissionRequestKey(
        { key: 'Escape', keyCode: 229, nativeEvent: { isComposing: false } },
        { targetTagName: 'INPUT', imeGuard: guard, now: 100 },
      ),
    ).toBe('none')

    guard.onCompositionStart()
    expect(
      resolvePermissionRequestKey(plainEnter, { targetTagName: 'DIV', imeGuard: guard, now: 200 }),
    ).toBe('none')
    expect(
      resolvePermissionRequestKey(plainEscape, { targetTagName: 'DIV', imeGuard: guard, now: 205 }),
    ).toBe('none')

    guard.onCompositionEnd(300)
    expect(
      resolvePermissionRequestKey(plainEnter, { targetTagName: 'DIV', imeGuard: guard, now: 305 }),
    ).toBe('none')
    expect(
      resolvePermissionRequestKey(plainEnter, { targetTagName: 'DIV', imeGuard: guard, now: 320 }),
    ).toBe('allow')

    guard.onCompositionStart()
    guard.onCompositionEnd(400)
    expect(
      resolvePermissionRequestKey(plainEscape, { targetTagName: 'DIV', imeGuard: guard, now: 405 }),
    ).toBe('none')
    expect(
      resolvePermissionRequestKey(plainEscape, { targetTagName: 'DIV', imeGuard: guard, now: 420 }),
    ).toBe('deny')
  })

  it('preserves non-composing allow, destructive modifier guard, button exclusion, and Escape deny', () => {
    expect(resolvePermissionRequestKey(plainEnter, { targetTagName: 'DIV' })).toBe('allow')
    expect(resolvePermissionRequestKey(plainEnter, { targetTagName: 'BUTTON' })).toBe('none')
    expect(
      resolvePermissionRequestKey(plainEnter, { targetTagName: 'DIV', destructive: true }),
    ).toBe('none')
    expect(resolvePermissionRequestKey(modEnter, { targetTagName: 'DIV', destructive: true })).toBe(
      'allow',
    )
    expect(
      resolvePermissionRequestKey(
        { ...modEnter, altKey: true },
        { targetTagName: 'DIV', destructive: true },
      ),
    ).toBe('none')
    expect(resolvePermissionRequestKey(plainEscape, { targetTagName: 'BUTTON' })).toBe('deny')
    expect(resolvePermissionRequestKey(plainEnter, { disabled: true, targetTagName: 'DIV' })).toBe(
      'none',
    )
    expect(
      resolvePermissionRequestKey(
        { ...plainEscape, defaultPrevented: true },
        { targetTagName: 'DIV' },
      ),
    ).toBe('none')
  })
})

describe('resolvePlanCardNoteKey', () => {
  const plainEnter = {
    key: 'Enter',
    keyCode: 13,
    nativeEvent: { isComposing: false, keyCode: 13 },
  }
  const plainEscape = {
    key: 'Escape',
    keyCode: 27,
    nativeEvent: { isComposing: false, keyCode: 27 },
  }

  it('ignores both Escape blur and Enter submit during IME composition and trailing compositionend', () => {
    const guard = createImeCompositionGuard()

    expect(
      resolvePlanCardNoteKey(
        { key: 'Escape', nativeEvent: { isComposing: true } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolvePlanCardNoteKey(
        { key: 'Escape', keyCode: 229, nativeEvent: { isComposing: false } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolvePlanCardNoteKey(
        { key: 'Enter', nativeEvent: { isComposing: true } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolvePlanCardNoteKey(
        { key: 'Enter', keyCode: 229, nativeEvent: { isComposing: false } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe('none')

    guard.onCompositionStart()
    expect(resolvePlanCardNoteKey(plainEscape, { imeGuard: guard, now: 200 })).toBe('none')
    expect(resolvePlanCardNoteKey(plainEnter, { imeGuard: guard, now: 205 })).toBe('none')

    guard.onCompositionEnd(300)
    expect(resolvePlanCardNoteKey(plainEnter, { imeGuard: guard, now: 305 })).toBe('none')
    expect(resolvePlanCardNoteKey(plainEnter, { imeGuard: guard, now: 320 })).toBe('submit')

    guard.onCompositionStart()
    guard.onCompositionEnd(400)
    expect(resolvePlanCardNoteKey(plainEscape, { imeGuard: guard, now: 405 })).toBe('none')
    expect(resolvePlanCardNoteKey(plainEscape, { imeGuard: guard, now: 420 })).toBe('blur')
  })

  it('blurs on Escape, submits on plain Enter, and lets Cmd/Ctrl+Enter bubble to ApprovalCard', () => {
    expect(resolvePlanCardNoteKey(plainEscape)).toBe('blur')
    expect(resolvePlanCardNoteKey(plainEnter)).toBe('submit')
    expect(resolvePlanCardNoteKey({ ...plainEnter, metaKey: true })).toBe('none')
    expect(resolvePlanCardNoteKey({ ...plainEnter, ctrlKey: true })).toBe('none')
    expect(resolvePlanCardNoteKey({ key: 'a' })).toBe('none')
  })
})

describe('resolveReviewNoteKey (#11341)', () => {
  const plainEnter = {
    key: 'Enter',
    keyCode: 13,
    nativeEvent: { isComposing: false, keyCode: 13 },
  }
  const modEnter = {
    key: 'Enter',
    keyCode: 13,
    metaKey: true,
    nativeEvent: { isComposing: false, keyCode: 13 },
  }
  const ctrlEnter = {
    key: 'Enter',
    keyCode: 13,
    ctrlKey: true,
    nativeEvent: { isComposing: false, keyCode: 13 },
  }
  const plainEscape = {
    key: 'Escape',
    keyCode: 27,
    nativeEvent: { isComposing: false, keyCode: 27 },
  }

  it('consumes Cmd/Ctrl+Enter so typing a send-back note never bubbles to ApprovalCard approve', () => {
    expect(resolveReviewNoteKey(modEnter)).toBe('consume')
    expect(resolveReviewNoteKey(ctrlEnter)).toBe('consume')
    // Plain Enter keeps inserting newlines in the multiline note field.
    expect(resolveReviewNoteKey(plainEnter)).toBe('none')
    expect(resolveReviewNoteKey({ ...plainEnter, shiftKey: true })).toBe('none')
    expect(resolveReviewNoteKey(plainEscape)).toBe('blur')
  })

  it('ignores Escape and Cmd/Ctrl+Enter during IME composition and trailing compositionend window', () => {
    const guard = createImeCompositionGuard()
    expect(
      resolveReviewNoteKey(
        { key: 'Escape', nativeEvent: { isComposing: true } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolveReviewNoteKey(
        { key: 'Enter', metaKey: true, keyCode: 229, nativeEvent: { isComposing: false } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe('none')

    guard.onCompositionStart()
    expect(resolveReviewNoteKey(plainEscape, { imeGuard: guard, now: 200 })).toBe('none')
    expect(resolveReviewNoteKey(modEnter, { imeGuard: guard, now: 205 })).toBe('none')

    guard.onCompositionEnd(300)
    expect(resolveReviewNoteKey(plainEscape, { imeGuard: guard, now: 305 })).toBe('none')
    expect(resolveReviewNoteKey(plainEscape, { imeGuard: guard, now: 320 })).toBe('blur')

    guard.onCompositionStart()
    guard.onCompositionEnd(400)
    expect(resolveReviewNoteKey(modEnter, { imeGuard: guard, now: 405 })).toBe('none')
    expect(resolveReviewNoteKey(modEnter, { imeGuard: guard, now: 420 })).toBe('consume')
  })
})

describe('shouldBlurFieldOnEscape', () => {
  const plainEscape = {
    key: 'Escape',
    keyCode: 27,
    nativeEvent: { isComposing: false, keyCode: 27 },
  }

  it('ignores Escape during IME composition and trailing compositionend window', () => {
    const guard = createImeCompositionGuard()

    expect(
      shouldBlurFieldOnEscape(
        { key: 'Escape', nativeEvent: { isComposing: true } },
        { inEditableField: true, imeGuard: guard, now: 100 },
      ),
    ).toBe(false)
    expect(
      shouldBlurFieldOnEscape(
        { key: 'Escape', keyCode: 229, nativeEvent: { isComposing: false } },
        { inEditableField: true, imeGuard: guard, now: 100 },
      ),
    ).toBe(false)

    guard.onCompositionStart()
    expect(
      shouldBlurFieldOnEscape(plainEscape, { inEditableField: true, imeGuard: guard, now: 200 }),
    ).toBe(false)

    guard.onCompositionEnd(300)
    expect(
      shouldBlurFieldOnEscape(plainEscape, { inEditableField: true, imeGuard: guard, now: 305 }),
    ).toBe(false)
    expect(
      shouldBlurFieldOnEscape(plainEscape, { inEditableField: true, imeGuard: guard, now: 320 }),
    ).toBe(true)
  })

  it('blurs editable fields on non-composing Escape and ignores non-editable targets or other keys', () => {
    expect(shouldBlurFieldOnEscape(plainEscape, { inEditableField: true })).toBe(true)
    expect(shouldBlurFieldOnEscape(plainEscape, { inEditableField: false })).toBe(false)
    expect(shouldBlurFieldOnEscape({ key: 'Enter' }, { inEditableField: true })).toBe(false)
  })
})

describe('resolveOverviewBlockingCardCaptureKey', () => {
  const modEnter = {
    key: 'Enter',
    keyCode: 13,
    metaKey: true,
    nativeEvent: { isComposing: false, keyCode: 13 },
  }
  const plainEscape = {
    key: 'Escape',
    keyCode: 27,
    nativeEvent: { isComposing: false, keyCode: 27 },
  }

  it('ignores Escape and Cmd/Ctrl+Enter during IME composition for both decision and non-decision cards', () => {
    const guard = createImeCompositionGuard()

    expect(
      resolveOverviewBlockingCardCaptureKey(
        { key: 'Escape', nativeEvent: { isComposing: true } },
        { isDecision: false, imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolveOverviewBlockingCardCaptureKey(
        { key: 'Escape', keyCode: 229, nativeEvent: { isComposing: false } },
        { isDecision: false, imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolveOverviewBlockingCardCaptureKey(
        { key: 'Enter', metaKey: true, nativeEvent: { isComposing: true } },
        { isDecision: false, imeGuard: guard, now: 100 },
      ),
    ).toBe('none')
    expect(
      resolveOverviewBlockingCardCaptureKey(
        { key: 'Enter', ctrlKey: true, keyCode: 229, nativeEvent: { isComposing: false } },
        { isDecision: true, imeGuard: guard, now: 100 },
      ),
    ).toBe('none')

    guard.onCompositionStart()
    expect(
      resolveOverviewBlockingCardCaptureKey(plainEscape, {
        isDecision: false,
        imeGuard: guard,
        now: 200,
      }),
    ).toBe('none')
    expect(
      resolveOverviewBlockingCardCaptureKey(modEnter, {
        isDecision: true,
        imeGuard: guard,
        now: 205,
      }),
    ).toBe('none')

    guard.onCompositionEnd(300)
    expect(
      resolveOverviewBlockingCardCaptureKey(plainEscape, {
        isDecision: false,
        imeGuard: guard,
        now: 305,
      }),
    ).toBe('none')
    expect(
      resolveOverviewBlockingCardCaptureKey(plainEscape, {
        isDecision: false,
        imeGuard: guard,
        now: 320,
      }),
    ).toBe('denied')

    guard.onCompositionStart()
    guard.onCompositionEnd(400)
    expect(
      resolveOverviewBlockingCardCaptureKey(modEnter, {
        isDecision: true,
        imeGuard: guard,
        now: 405,
      }),
    ).toBe('none')
    expect(
      resolveOverviewBlockingCardCaptureKey(modEnter, {
        isDecision: true,
        imeGuard: guard,
        now: 420,
      }),
    ).toBe('acted')
  })

  it('preserves non-composing capture hints for decision and non-decision cards', () => {
    expect(resolveOverviewBlockingCardCaptureKey(plainEscape, { isDecision: false })).toBe('denied')
    expect(resolveOverviewBlockingCardCaptureKey(modEnter, { isDecision: false })).toBe('allowed')
    expect(
      resolveOverviewBlockingCardCaptureKey({ key: 'Enter', ctrlKey: true }, { isDecision: false }),
    ).toBe('allowed')
    expect(resolveOverviewBlockingCardCaptureKey({ key: 'Enter' }, { isDecision: false })).toBe(
      'none',
    )
    expect(resolveOverviewBlockingCardCaptureKey(plainEscape, { isDecision: true })).toBe('none')
    expect(resolveOverviewBlockingCardCaptureKey(modEnter, { isDecision: true })).toBe('acted')
    expect(
      resolveOverviewBlockingCardCaptureKey(
        { ...plainEscape, defaultPrevented: true },
        { isDecision: false },
      ),
    ).toBe('none')
  })
})

describe('resolveSearchEnterNavigationDelta', () => {
  const plainEnter = {
    key: 'Enter',
    keyCode: 13,
    shiftKey: false,
    nativeEvent: { isComposing: false, keyCode: 13 },
  }
  const shiftEnter = {
    key: 'Enter',
    keyCode: 13,
    shiftKey: true,
    nativeEvent: { isComposing: false, keyCode: 13 },
  }

  it('ignores Enter and Shift+Enter while IME composition signals are active', () => {
    const guard = createImeCompositionGuard()

    expect(
      resolveSearchEnterNavigationDelta(
        { key: 'Enter', nativeEvent: { isComposing: true } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe(0)
    expect(
      resolveSearchEnterNavigationDelta(
        { key: 'Enter', shiftKey: true, isComposing: true },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe(0)
    expect(
      resolveSearchEnterNavigationDelta(
        { key: 'Enter', keyCode: 229, nativeEvent: { isComposing: false } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe(0)
    expect(
      resolveSearchEnterNavigationDelta(
        { key: 'Enter', shiftKey: true, nativeEvent: { keyCode: 229 } },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe(0)
    expect(
      resolveSearchEnterNavigationDelta(
        { key: 'Process', keyCode: 13 },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe(0)
    expect(
      resolveSearchEnterNavigationDelta(
        { key: 'Process', shiftKey: true, keyCode: 13 },
        { imeGuard: guard, now: 100 },
      ),
    ).toBe(0)
  })

  it('blocks active composition spans and trailing post-compositionend Enter and Shift+Enter', () => {
    const guard = createImeCompositionGuard()

    // Active composition blocks both Enter and Shift+Enter even if isComposing is false.
    guard.onCompositionStart()
    expect(resolveSearchEnterNavigationDelta(plainEnter, { imeGuard: guard, now: 200 })).toBe(0)
    expect(resolveSearchEnterNavigationDelta(shiftEnter, { imeGuard: guard, now: 205 })).toBe(0)

    // Trailing Enter immediately after compositionend is left to the IME; next Enter navigates.
    guard.onCompositionEnd(300)
    expect(resolveSearchEnterNavigationDelta(plainEnter, { imeGuard: guard, now: 305 })).toBe(0)
    expect(resolveSearchEnterNavigationDelta(plainEnter, { imeGuard: guard, now: 310 })).toBe(1)

    // Trailing Shift+Enter immediately after compositionend is also ignored; next one steps back.
    guard.onCompositionStart()
    guard.onCompositionEnd(400)
    expect(resolveSearchEnterNavigationDelta(shiftEnter, { imeGuard: guard, now: 405 })).toBe(0)
    expect(resolveSearchEnterNavigationDelta(shiftEnter, { imeGuard: guard, now: 410 })).toBe(-1)

    // Enter once the post-compositionend guard window has elapsed navigates immediately.
    guard.onCompositionStart()
    guard.onCompositionEnd(500)
    expect(
      resolveSearchEnterNavigationDelta(plainEnter, {
        imeGuard: guard,
        now: 500 + IME_COMPOSITION_END_ENTER_GUARD_MS + 1,
      }),
    ).toBe(1)
  })

  it('restores Enter and Shift+Enter navigation immediately after guard reset on blur or close', () => {
    const guard = createImeCompositionGuard()

    guard.onCompositionStart()
    guard.reset()
    expect(resolveSearchEnterNavigationDelta(plainEnter, { imeGuard: guard, now: 1000 })).toBe(1)
    expect(resolveSearchEnterNavigationDelta(shiftEnter, { imeGuard: guard, now: 1005 })).toBe(-1)

    guard.onCompositionStart()
    guard.onCompositionEnd(2000)
    guard.reset()
    expect(resolveSearchEnterNavigationDelta(plainEnter, { imeGuard: guard, now: 2005 })).toBe(1)
    expect(resolveSearchEnterNavigationDelta(shiftEnter, { imeGuard: guard, now: 2010 })).toBe(-1)
  })

  it('navigates forward on committed Enter, backward on Shift+Enter, and ignores other keys', () => {
    expect(resolveSearchEnterNavigationDelta(plainEnter)).toBe(1)
    expect(resolveSearchEnterNavigationDelta(shiftEnter)).toBe(-1)
    expect(resolveSearchEnterNavigationDelta({ keyCode: 13 })).toBe(1)
    expect(resolveSearchEnterNavigationDelta({ keyCode: 13, shiftKey: true })).toBe(-1)
    expect(resolveSearchEnterNavigationDelta({ key: 'a' })).toBe(0)
    expect(resolveSearchEnterNavigationDelta({ key: 'Escape' })).toBe(0)
    expect(resolveSearchEnterNavigationDelta({ key: 'ArrowDown' })).toBe(0)
  })
})

/** Minimal keyboard event shape needed to detect IME composition across React and DOM events. */
export interface ImeKeyEventLike {
  key?: string
  keyCode?: number
  which?: number
  shiftKey?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  defaultPrevented?: boolean
  isComposing?: boolean
  nativeEvent?: {
    isComposing?: boolean
    keyCode?: number
    which?: number
  }
}

/**
 * Window after `compositionend` during which a trailing Enter or Escape `keydown` is still part of
 * the IME candidate confirmation/cancellation (WebKit and some macOS IMEs fire `compositionend`
 * right before the keydown, with `isComposing` already `false`).
 */
export const IME_COMPOSITION_END_ENTER_GUARD_MS = 50

function isEnterKey(event: ImeKeyEventLike): boolean {
  if (event.key !== undefined) return event.key === 'Enter'
  return event.keyCode === 13 || event.nativeEvent?.keyCode === 13
}

function isEscapeKey(event: ImeKeyEventLike): boolean {
  if (event.key !== undefined) return event.key === 'Escape'
  return event.keyCode === 27 || event.nativeEvent?.keyCode === 27
}

/**
 * Returns true when a keyboard event carries an IME composition signal (`isComposing`,
 * `nativeEvent.isComposing`, `keyCode`/`which === 229`, or `key === 'Process'`).
 */
export function isImeComposingKeyEvent(event: ImeKeyEventLike): boolean {
  return Boolean(
    event.isComposing ||
    event.nativeEvent?.isComposing ||
    event.keyCode === 229 ||
    event.which === 229 ||
    event.nativeEvent?.keyCode === 229 ||
    event.nativeEvent?.which === 229 ||
    event.key === 'Process',
  )
}

/** Tracks IME composition lifecycle for a single editable field across composition and keydown events. */
export interface ImeCompositionGuard {
  onCompositionStart: () => void
  onCompositionEnd: (now?: number) => void
  reset: () => void
  isComposingKeyDown: (event: ImeKeyEventLike, now?: number) => boolean
}

/**
 * Creates a per-field IME composition guard that covers `isComposing`, `keyCode === 229`, active
 * `compositionstart`..`compositionend` spans, and the trailing Enter/Escape immediately after
 * `compositionend`.
 */
export function createImeCompositionGuard(
  postCompositionEndGuardMs = IME_COMPOSITION_END_ENTER_GUARD_MS,
): ImeCompositionGuard {
  let composing = false
  let endedAt: number | null = null

  return {
    onCompositionStart() {
      composing = true
      endedAt = null
    },
    onCompositionEnd(now = Date.now()) {
      composing = false
      endedAt = now
    },
    reset() {
      composing = false
      endedAt = null
    },
    isComposingKeyDown(event: ImeKeyEventLike, now = Date.now()): boolean {
      if (isImeComposingKeyEvent(event)) return true
      if (composing) return true
      if (endedAt !== null) {
        const elapsed = now - endedAt
        endedAt = null
        if (
          (isEnterKey(event) || isEscapeKey(event)) &&
          elapsed >= 0 &&
          elapsed <= postCompositionEndGuardMs
        ) {
          return true
        }
      }
      return false
    },
  }
}

function isComposing(
  event: ImeKeyEventLike,
  imeGuard?: ImeCompositionGuard,
  now?: number,
): boolean {
  return imeGuard ? imeGuard.isComposingKeyDown(event, now) : isImeComposingKeyEvent(event)
}

/** Returns true when an Enter keydown should submit the input rather than confirm IME candidates. */
export function shouldSubmitOnEnterKeyDown(
  event: ImeKeyEventLike,
  options?: {
    allowShift?: boolean
    imeGuard?: ImeCompositionGuard
    now?: number
  },
): boolean {
  if (isComposing(event, options?.imeGuard, options?.now)) return false
  if (!isEnterKey(event)) return false
  if (!options?.allowShift && event.shiftKey) return false
  return true
}

export type CollaborationStreamFieldKeyAction =
  'none' | 'menu_next' | 'menu_prev' | 'menu_select' | 'menu_close' | 'clear_reply' | 'send'

/**
 * Resolves the keyboard action for the Swarm CollaborationStream composer textarea while skipping
 * all mention-menu, reply-dismiss, and send triggers during IME composition.
 */
export function resolveCollaborationStreamFieldKey(
  event: ImeKeyEventLike,
  state: {
    menuOpen: boolean
    hasReply: boolean
    imeGuard?: ImeCompositionGuard
    now?: number
  },
): CollaborationStreamFieldKeyAction {
  if (isComposing(event, state.imeGuard, state.now)) return 'none'

  if (state.menuOpen) {
    if (event.key === 'ArrowDown') return 'menu_next'
    if (event.key === 'ArrowUp') return 'menu_prev'
    if (event.key === 'Enter' || event.key === 'Tab') return 'menu_select'
    if (event.key === 'Escape') return 'menu_close'
  }
  if (event.key === 'Escape' && state.hasReply) return 'clear_reply'
  if (event.key === 'Enter' && !event.shiftKey) return 'send'
  return 'none'
}

export type ApprovalCardKeyAction = 'none' | 'approve' | 'deny'

/**
 * Resolves the keyboard shortcut for ApprovalCard (`Cmd/Ctrl+Enter` to approve, `Escape` to deny)
 * while ignoring IME composition events.
 */
export function resolveApprovalCardKey(
  event: ImeKeyEventLike,
  state?: {
    disabled?: boolean
    imeGuard?: ImeCompositionGuard
    now?: number
  },
): ApprovalCardKeyAction {
  if (state?.disabled || event.defaultPrevented) return 'none'
  if (isComposing(event, state?.imeGuard, state?.now)) return 'none'
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) return 'approve'
  if (event.key === 'Escape') return 'deny'
  return 'none'
}

export type PermissionRequestKeyAction = 'none' | 'allow' | 'deny'

/**
 * Resolves the keyboard shortcut for PermissionRequest (`Enter` or `Cmd/Ctrl+Enter` for
 * destructive permissions to allow, `Escape` to deny) while ignoring IME composition events.
 */
export function resolvePermissionRequestKey(
  event: ImeKeyEventLike,
  state: {
    disabled?: boolean
    destructive?: boolean
    targetTagName?: string | null
    imeGuard?: ImeCompositionGuard
    now?: number
  },
): PermissionRequestKeyAction {
  if (state.disabled || event.defaultPrevented) return 'none'
  if (isComposing(event, state.imeGuard, state.now)) return 'none'
  if (event.key === 'Enter' && state.targetTagName?.toUpperCase() !== 'BUTTON') {
    if (state.destructive && (!(event.metaKey || event.ctrlKey) || event.altKey)) {
      return 'none'
    }
    return 'allow'
  }
  if (event.key === 'Escape') return 'deny'
  return 'none'
}

export type PlanCardNoteKeyAction = 'none' | 'blur' | 'submit'

/**
 * Resolves the keyboard action for the PlanCard note input (`Escape` blurs the field without
 * declining the card; plain `Enter` submits the note; `Cmd/Ctrl+Enter` bubbles to ApprovalCard)
 * while ignoring IME composition events.
 */
export function resolvePlanCardNoteKey(
  event: ImeKeyEventLike,
  options?: {
    imeGuard?: ImeCompositionGuard
    now?: number
  },
): PlanCardNoteKeyAction {
  if (isComposing(event, options?.imeGuard, options?.now)) return 'none'
  if (event.key === 'Escape') return 'blur'
  if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) return 'submit'
  return 'none'
}

export type ReviewNoteKeyAction = 'none' | 'blur' | 'consume'

/**
 * Resolves the keyboard action for a review card's send-back note textarea (`Escape` blurs the
 * field without triggering send-back; `Cmd/Ctrl+Enter` is consumed so writing feedback never
 * bubbles to ApprovalCard and approves the review), ignoring IME composition events.
 */
export function resolveReviewNoteKey(
  event: ImeKeyEventLike,
  options?: {
    imeGuard?: ImeCompositionGuard
    now?: number
  },
): ReviewNoteKeyAction {
  if (isComposing(event, options?.imeGuard, options?.now)) return 'none'
  if (isEscapeKey(event)) return 'blur'
  if (isEnterKey(event) && (event.metaKey || event.ctrlKey)) return 'consume'
  return 'none'
}

/**
 * Returns true when an Escape keydown inside an editable form field should blur the field rather
 * than declining its surrounding card, while skipping Escape events belonging to IME composition.
 */
export function shouldBlurFieldOnEscape(
  event: ImeKeyEventLike,
  options: {
    inEditableField: boolean
    imeGuard?: ImeCompositionGuard
    now?: number
  },
): boolean {
  if (isComposing(event, options.imeGuard, options.now)) return false
  return options.inEditableField && event.key === 'Escape'
}

export type OverviewBlockingCardCaptureKeyAction = 'none' | 'acted' | 'allowed' | 'denied'

/**
 * Resolves the capture-phase action hint for Overview's embedded blocking card hosts while
 * ignoring IME composition events so CJK confirmation/cancellation never marks a card as acted.
 */
export function resolveOverviewBlockingCardCaptureKey(
  event: ImeKeyEventLike,
  options: {
    isDecision: boolean
    imeGuard?: ImeCompositionGuard
    now?: number
  },
): OverviewBlockingCardCaptureKeyAction {
  if (event.defaultPrevented) return 'none'
  if (isComposing(event, options.imeGuard, options.now)) return 'none'
  const modEnter = event.key === 'Enter' && Boolean(event.metaKey || event.ctrlKey)
  if (options.isDecision) {
    return modEnter ? 'acted' : 'none'
  }
  if (event.key === 'Escape') return 'denied'
  if (modEnter) return 'allowed'
  return 'none'
}

export type SearchEnterNavigationDelta = -1 | 0 | 1

/**
 * Resolves the match-navigation step (`1` for `Enter`, `-1` for `Shift+Enter`, `0` otherwise)
 * for a search input while ignoring IME composition and post-`compositionend` confirmation events.
 */
export function resolveSearchEnterNavigationDelta(
  event: ImeKeyEventLike,
  options?: {
    imeGuard?: ImeCompositionGuard
    now?: number
  },
): SearchEnterNavigationDelta {
  if (isComposing(event, options?.imeGuard, options?.now)) return 0
  if (!isEnterKey(event)) return 0
  return event.shiftKey ? -1 : 1
}

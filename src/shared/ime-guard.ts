/** Minimal keyboard event shape needed to detect IME composition across React and DOM events. */
export interface ImeKeyEventLike {
  key?: string
  keyCode?: number
  which?: number
  shiftKey?: boolean
  isComposing?: boolean
  nativeEvent?: {
    isComposing?: boolean
    keyCode?: number
    which?: number
  }
}

/**
 * Window after `compositionend` during which a trailing Enter `keydown` is still part of the IME
 * candidate confirmation (WebKit and some macOS IMEs fire `compositionend` right before the Enter
 * `keydown`, with `isComposing` already `false`).
 */
export const IME_COMPOSITION_END_ENTER_GUARD_MS = 50

function isEnterKey(event: ImeKeyEventLike): boolean {
  if (event.key !== undefined) return event.key === 'Enter'
  return event.keyCode === 13 || event.nativeEvent?.keyCode === 13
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
 * `compositionstart`..`compositionend` spans, and the trailing Enter immediately after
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
        if (isEnterKey(event) && elapsed >= 0 && elapsed <= postCompositionEndGuardMs) {
          return true
        }
      }
      return false
    },
  }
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
  const composing = options?.imeGuard
    ? options.imeGuard.isComposingKeyDown(event, options.now)
    : isImeComposingKeyEvent(event)
  if (composing) return false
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
  const composing = state.imeGuard
    ? state.imeGuard.isComposingKeyDown(event, state.now)
    : isImeComposingKeyEvent(event)
  if (composing) return 'none'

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

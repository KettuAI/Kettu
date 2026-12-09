// Pure helpers for picking the visible composer attachment to remove on empty-box Backspace.

export interface KeyedAttachment {
  key: string
}

export interface BackspaceAttachmentKey {
  key: string
  repeat?: boolean
  isComposing?: boolean
  keyCode?: number
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

export interface EmptyBackspaceAttachmentInput<T extends KeyedAttachment> {
  event: BackspaceAttachmentKey
  text: string
  /** Current editor selection when available; must be collapsed at offset 0. */
  selection?: { from: number; to: number } | null
  disabled?: boolean
  /** True when any completion list, picker, or modal dialog owned by the prompt box is open. */
  popoverOpen: boolean
  /** True while an IME composition session is active, supplementing `event.isComposing`. */
  composing?: boolean
  attachments: readonly T[]
  /** Keys represented by inline chips in the text, which are omitted from the attachment tray. */
  hidden?: ReadonlySet<string>
}

/** Returns the last attachment visible in the tray, skipping inline-chip-backed hidden keys. */
export function lastVisibleComposerAttachment<T extends KeyedAttachment>(
  attachments: readonly T[],
  hidden?: ReadonlySet<string>,
): T | null {
  for (let i = attachments.length - 1; i >= 0; i--) {
    const item = attachments[i]!
    if (!hidden?.has(item.key)) return item
  }
  return null
}

/**
 * Picks the last visible attachment to remove when Backspace is pressed in an empty prompt box,
 * or returns null when the key must not delete an attachment.
 */
export function resolveEmptyBackspaceAttachment<T extends KeyedAttachment>({
  event,
  text,
  selection = null,
  disabled = false,
  popoverOpen,
  composing = false,
  attachments,
  hidden,
}: EmptyBackspaceAttachmentInput<T>): T | null {
  if (disabled) return null
  if (event.key !== 'Backspace') return null
  // Ignore key-repeat events so holding Backspace to clear text stops cleanly before attachments.
  if (event.repeat) return null
  if (composing || event.isComposing || event.keyCode === 229) return null
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null
  if (popoverOpen) return null
  if (text.length !== 0) return null
  if (selection !== null && (selection.from !== 0 || selection.to !== 0)) return null
  return lastVisibleComposerAttachment(attachments, hidden)
}

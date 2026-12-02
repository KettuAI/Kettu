// How long a message the thread was taken to stays marked.
const FOUND_MS = 1800

/**
 * Marks the message that holds `entryId` for a moment, as Search and the outline do after a jump.
 * An entry nested in a message, such as a reply's part, marks the message around it.
 */
export function markFound(content: HTMLElement, entryId: string): void {
  const escaped = CSS.escape(entryId)
  const direct = content.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`)
  const nested = direct ? null : content.querySelector<HTMLElement>(`[data-entry-id="${escaped}"]`)
  const message =
    direct ??
    (nested && typeof nested.closest === 'function'
      ? nested.closest<HTMLElement>('[data-message-id]')
      : null) ??
    nested
  if (!message) return
  message.dataset.found = ''
  setTimeout(() => {
    delete message.dataset.found
  }, FOUND_MS)
}

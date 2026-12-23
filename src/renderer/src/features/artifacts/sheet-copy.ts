// Cells a sheet's frame copied. The frame may not write the clipboard, so this window does, and only
// for the user: whatever a frame asks for by itself is left alone.

import { toast } from '@renderer/components/ui/toast'
import { copyTableOrTell } from '@renderer/lib/clipboard'
import { i18n } from '@renderer/lib/i18n'

/**
 * Whether the user is in `frame` and has just pressed something: it has the keyboard, and the
 * browser, which counts a press in a frame for the pages around it, still holds the press.
 */
function pressedIn(frame: HTMLIFrameElement | null): boolean {
  return (
    frame !== null &&
    document.activeElement === frame &&
    document.hasFocus() &&
    navigator.userActivation?.isActive === true
  )
}

/** Puts the cells copied in `frame` on the clipboard, as text and as a table. */
export async function copyFromSheet(
  frame: HTMLIFrameElement | null,
  cells: { text: string | null; html: string | null },
): Promise<void> {
  if (!pressedIn(frame)) return
  if (cells.text === null) {
    toast(i18n.t('artifacts:sheet.copyTooLong'), undefined, { tone: 'warning' })
    return
  }
  await copyTableOrTell(cells.text, cells.html)
}

import { copySessionIdWith, type CopyableSessionIdTarget } from '@shared/copy-session-id'
import { toast } from '@renderer/components/ui/toast'
import { copyTable, copyText } from './copy-text'
import { i18n } from './i18n'
import { formatShortcut } from './platform'

/** Copies text and runs `done` once it is copied; says so when the browser allows no copy. */
export async function copyOrTell(text: string, done?: () => void): Promise<boolean> {
  const copied = await copyText(text)
  if (copied) done?.()
  else tellCopyFailed()
  return copied
}

/** Copies a table, for a spreadsheet and for plain text; says so when the browser allows no copy. */
export async function copyTableOrTell(text: string, html: string | null): Promise<void> {
  if (!(await copyTable(text, html))) tellCopyFailed()
}

function tellCopyFailed(): void {
  toast(i18n.t('common:copyFailed'), undefined, { tone: 'warning' })
}

/** Copies text to the clipboard and shows a toast with the result. */
export function copyWithToast(text: string, done: string): void {
  void copyOrTell(text, () => toast(done))
}

/**
 * Copies the canonical Kettu session ID for any session, Bot chat, or raw ID and shows the shared
 * session-ID toast. Returns false without copying when an empty Bot chat has no backing session.
 */
export function copySessionId(target: CopyableSessionIdTarget): boolean {
  return copySessionIdWith(target, (id) => copyWithToast(id, i18n.t('sidebar:row.copiedSessionId')))
}

/**
 * Says that the browser doesn't let the page read the clipboard, and what pastes instead: `keys`,
 * by default the device's own, or pressing and holding on a touch screen.
 */
export function tellPasteBlocked(keys = formatShortcut('Mod+V')): void {
  const touch = window.matchMedia('(hover: none) and (pointer: coarse)').matches
  toast(
    touch
      ? i18n.t('common:clipboard.pasteByHolding')
      : i18n.t('common:clipboard.pasteByKeys', { keys }),
    undefined,
    { tone: 'warning' },
  )
}

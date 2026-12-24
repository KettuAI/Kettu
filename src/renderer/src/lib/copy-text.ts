import { writeClipboardItem } from './clipboard-access'

/** What keeps the focus inside itself or closes once it leaves. */
const HOLDS_FOCUS = '[role="dialog"], [role="alertdialog"], [role="menu"]'

/**
 * Copies text to the clipboard, falling back to a temporary textarea when `navigator.clipboard`
 * is unavailable (for example over cleartext LAN HTTP on a headless NAS). The textarea takes the
 * focus for a moment: `within` holds it where the focus may not leave, by default the dialog or
 * menu that has the focus. Call it in the press itself, or the browser may refuse.
 */
export async function copyText(text: string, within?: HTMLElement | null): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to legacy selection copy in insecure or restricted browser contexts.
  }
  return copyBySelection(text, null, within)
}

/** Copies a table as text and as HTML, falling back as `copyText` does; `html` null for text alone. */
export async function copyTable(text: string, html: string | null): Promise<boolean> {
  if (html === null) return copyText(text)
  try {
    await writeClipboardItem({
      'text/plain': new Blob([text], { type: 'text/plain' }),
      'text/html': new Blob([html], { type: 'text/html' }),
    })
    return true
  } catch {
    return copyBySelection(text, html)
  }
}

/** Copies a textarea's selection, which a page may do in a press where it has no clipboard. */
function copyBySelection(text: string, html: string | null, within?: HTMLElement | null): boolean {
  if (typeof document === 'undefined' || !document.body) return false
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  area.style.pointerEvents = 'none'
  const focused = document.activeElement
  ;(within ?? focused?.closest(HOLDS_FOCUS) ?? document.body).appendChild(area)
  area.focus({ preventScroll: true })
  area.select()
  if (html !== null) {
    area.addEventListener('copy', (event) => {
      if (!event.clipboardData) return
      event.preventDefault()
      event.stopPropagation()
      event.clipboardData.setData('text/plain', text)
      event.clipboardData.setData('text/html', html)
    })
  }
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
    area.remove()
  }
}

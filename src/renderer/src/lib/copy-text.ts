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
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
    area.remove()
  }
}

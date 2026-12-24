// What the page may do with the clipboard besides copying text, which copy-text.ts does. A page over
// plain http has no `navigator.clipboard`, and a browser may refuse one over https.

/** The browser doesn't let this page read the clipboard, or write more than text to it. */
export class ClipboardBlocked extends Error {
  constructor() {
    super('The browser refused the clipboard')
    this.name = 'ClipboardBlocked'
  }
}

const refused = (error: unknown): boolean =>
  error instanceof DOMException &&
  (error.name === 'NotAllowedError' || error.name === 'SecurityError')

/** The clipboard's text; throws `ClipboardBlocked` where the page may not read it. */
export async function readClipboardText(): Promise<string> {
  if (!navigator.clipboard?.readText) throw new ClipboardBlocked()
  try {
    return await navigator.clipboard.readText()
  } catch (error) {
    throw refused(error) ? new ClipboardBlocked() : error
  }
}

/** Writes one item in each of its types; throws `ClipboardBlocked` where the page may not. */
export async function writeClipboardItem(item: Record<string, Blob>): Promise<void> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    throw new ClipboardBlocked()
  }
  try {
    await navigator.clipboard.write([new ClipboardItem(item)])
  } catch (error) {
    throw refused(error) ? new ClipboardBlocked() : error
  }
}

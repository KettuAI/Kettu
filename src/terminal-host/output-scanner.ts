// Reads the few terminal modes and URLs the host tracks from a pty's output stream: the window
// title a program sets (OSC 0 or 2), bracketed paste (DECSET 2004), alternate screen buffer
// (DECSET 1049/1047/47), and localhost dev-server URLs.

import { findLocalUrl } from '@shared/terminal-text'

const MAX_CARRY = 1024
const MAX_TITLE = 256
const URL_TAIL = 200
// eslint-disable-next-line no-control-regex
const TITLE = /\x1b\](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/g
// eslint-disable-next-line no-control-regex
const BRACKETED_PASTE = /\x1b\[\?2004([hl])/g
// eslint-disable-next-line no-control-regex
const ALT_SCREEN = /\x1b\[\?(?:1049|1047|47)([hl])/g
const MAX_DECSET_LEN = '\x1b[?2004h'.length

export class OutputScanner {
  private carry = ''
  private urlTail = ''
  private titleValue: string | null = null
  private bracketedPasteValue = false
  private alternateScreenValue = false
  private localUrlValue: string | null = null

  get title(): string | null {
    return this.titleValue
  }

  get bracketedPaste(): boolean {
    return this.bracketedPasteValue
  }

  /** Whether a full-screen TUI (vim, htop, less, etc.) currently holds the alternate screen. */
  get alternateScreen(): boolean {
    return this.alternateScreenValue
  }

  /** Last localhost address with a port printed by the terminal, or null. */
  get localUrl(): string | null {
    return this.localUrlValue
  }

  reset(): void {
    this.carry = ''
    this.urlTail = ''
    this.titleValue = null
    this.bracketedPasteValue = false
    this.alternateScreenValue = false
    this.localUrlValue = null
  }

  /** Scans a chunk; sequences and URLs split across chunks are completed by the next one. */
  scan(chunk: string): void {
    this.scanLocalUrl(chunk)
    if (!chunk.includes('\x1b') && !this.carry) return
    const text = this.carry + chunk
    for (const match of text.matchAll(TITLE)) {
      // eslint-disable-next-line no-control-regex
      const title = match[1].replace(/[\x00-\x1f\x7f]/g, '').trim()
      this.titleValue = title.length > 0 ? title.slice(0, MAX_TITLE) : null
    }
    for (const match of text.matchAll(BRACKETED_PASTE)) this.bracketedPasteValue = match[1] === 'h'
    for (const match of text.matchAll(ALT_SCREEN)) this.alternateScreenValue = match[1] === 'h'
    this.carry = unfinishedTail(text)
  }

  private scanLocalUrl(chunk: string): void {
    const prev = this.urlTail
    this.urlTail =
      chunk.length >= URL_TAIL ? chunk.slice(-URL_TAIL) : (prev + chunk).slice(-URL_TAIL)
    const seam = prev.slice(-2) + chunk.slice(0, 2)
    if (!chunk.includes('://') && !prev.includes('://') && !seam.includes('://')) return
    const url = findLocalUrl(prev + chunk)
    if (url) this.localUrlValue = url
  }
}

/** The part of `text` that may be the start of a sequence the next chunk completes. */
function unfinishedTail(text: string): string {
  const escape = text.lastIndexOf('\x1b')
  if (escape < 0) return ''
  const tail = text.slice(escape)
  const isOsc = tail.startsWith('\x1b]')
  if (isOsc) {
    const finished = tail.includes('\x07') || tail.includes('\x1b\\', 2)
    return finished || tail.length > MAX_CARRY ? '' : tail
  }
  // eslint-disable-next-line no-control-regex
  if (/^\x1b\[\?(?:2004|1049|1047|47)[hl]/.test(tail)) return ''
  // Shorter than the longest watched DECSET sequence; anything longer is some other sequence.
  return tail.length < MAX_DECSET_LEN ? tail : ''
}

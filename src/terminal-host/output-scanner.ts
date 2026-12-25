// Reads the few terminal modes, prompt marks, and URLs the host tracks from a pty's output stream:
// the window title (OSC 0 or 2), shell integration prompt marks (OSC 133), bracketed paste
// (DECSET 2004), alternate screen buffer (DECSET 1049/1047/47), and localhost dev-server URLs.

import { findLocalUrl } from '@shared/terminal-text'

const MAX_CARRY = 1024
const MAX_TITLE = 256
const URL_TAIL = 200
// eslint-disable-next-line no-control-regex
const TITLE = /\x1b\](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/g
// OSC 133 shell integration marks (FinalTerm / iTerm2 / VS Code / zsh / bash / fish / pwsh):
// A = prompt start (optional params such as k=s/k=c for continuation prompts), B = prompt end,
// C = command output start, D = command finished.
// eslint-disable-next-line no-control-regex
const OSC_133 = /\x1b\]133;([ABCD])(?:;([^\x07\x1b]*))?(?:\x07|\x1b\\)/g
// Private modes set (h) or reset (l), several in one sequence: ESC [ ? 1049 ; 2004 h. No program
// names more than a few, so a longer list is something else.
const MAX_MODES = 256
const PRIVATE_MODES = new RegExp(`\\x1b\\[\\?([\\d;]{1,${MAX_MODES}})([hl])`, 'g')
const UNFINISHED_MODES = new RegExp(`^\\x1b(?:\\[(?:\\?[\\d;]{0,${MAX_MODES}})?)?$`)
const BRACKETED_PASTE_MODE = 2004
const ALT_SCREEN_MODES = new Set([1049, 1047, 47])

export class OutputScanner {
  private carry = ''
  private urlTail = ''
  private titleValue: string | null = null
  private bracketedPasteValue = false
  private alternateScreenValue = false
  private localUrlValue: string | null = null
  private promptSeqValue = 0
  private inSecondaryPrompt = false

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

  /** Monotonic count incremented whenever a primary OSC 133 prompt mark (A or B) is seen. */
  get promptSeq(): number {
    return this.promptSeqValue
  }

  reset(): void {
    this.carry = ''
    this.urlTail = ''
    this.titleValue = null
    this.bracketedPasteValue = false
    this.alternateScreenValue = false
    this.localUrlValue = null
    this.promptSeqValue = 0
    this.inSecondaryPrompt = false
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
    for (const match of text.matchAll(OSC_133)) {
      const kind = match[1]!
      if (kind === 'A') {
        const params = (match[2] ?? '').split(';')
        if (params.includes('k=s') || params.includes('k=c')) {
          this.inSecondaryPrompt = true
        } else if (!params.includes('k=r')) {
          this.inSecondaryPrompt = false
          this.promptSeqValue += 1
        }
      } else if (kind === 'B') {
        if (!this.inSecondaryPrompt) this.promptSeqValue += 1
      } else {
        this.inSecondaryPrompt = false
      }
    }
    for (const match of text.matchAll(PRIVATE_MODES)) {
      const on = match[2] === 'h'
      for (const mode of match[1]!.split(';').map(Number)) {
        if (mode === BRACKETED_PASTE_MODE) this.bracketedPasteValue = on
        else if (ALT_SCREEN_MODES.has(mode)) this.alternateScreenValue = on
      }
    }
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
  let escape = text.lastIndexOf('\x1b')
  if (escape < 0) return ''
  // A trailing ESC may be the first byte of ST (`ESC \`) closing an OSC earlier in this chunk.
  if (escape === text.length - 1 && escape > 0) {
    const earlier = text.lastIndexOf('\x1b]', escape - 1)
    if (
      earlier >= 0 &&
      !text.slice(earlier, escape).includes('\x07') &&
      !text.slice(earlier + 2, escape).includes('\x1b\\') &&
      text.length - earlier <= MAX_CARRY
    ) {
      escape = earlier
    }
  }
  const tail = text.slice(escape)
  const isOsc = tail.startsWith('\x1b]')
  if (isOsc) {
    const finished = tail.includes('\x07') || tail.includes('\x1b\\', 2)
    return finished || tail.length > MAX_CARRY ? '' : tail
  }
  return UNFINISHED_MODES.test(tail) ? tail : ''
}

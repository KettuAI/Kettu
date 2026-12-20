// Fence-aware streaming stripper for hidden reply-tail next-message suggestion markers
// (`<!--kettu-next: MESSAGE-->`). Runs on the host before patches reach ThreadDb or any client so
// raw markers never leak to UIs or stored threads, while leaving comments inside CommonMark fenced
// code blocks untouched.

import { suggestionText } from './next-message'

export type MarkerSuggestStatus = 'hit' | 'miss' | 'malformed'

export interface MarkerOutcome {
  status: MarkerSuggestStatus
  suggestion: string | null
}

export interface StripFinishResult {
  text: string
  suggestion: string | null
  status: MarkerSuggestStatus | 'ignored'
}

const OPEN_TAG = '<!--'
const KEYWORD = 'kettu-next'
/** Safety cap on a single unclosed marker line so malformed output never grows unboundedly. */
const MAX_MARKER_BODY_CHARS = 2048
/** Bounded lookahead caps while inside an open fence so ordinary code never buffers unboundedly. */
const MAX_IN_FENCE_LEADING_CHARS = 256
const MAX_IN_FENCE_AFTER_CHARS = 256

type FenceStage =
  'prefix' | 'list_digits' | 'list_space' | 'fence_chars' | 'info' | 'close_tail' | 'other'
type MarkerStage = 'idle' | 'leading' | 'prefix' | 'body' | 'after' | 'discard_line'
type PrefixStep = 'open' | 'ws1' | 'keyword' | 'ws2'

interface OpenFence {
  char: '`' | '~'
  length: number
  /** Max leading spaces/tabs width allowed on the closing fence line (3 at top level, or list col + 3). */
  maxCloseIndent: number
  /** Number of leading `>` blockquote markers on the opening line. */
  blockquoteDepth: number
}

function parseMarkerBody(rawBody: string): MarkerOutcome {
  const trimmed = rawBody.trim()
  if (trimmed === '') return { status: 'malformed', suggestion: null }
  if (/^none\.?$/i.test(trimmed)) return { status: 'miss', suggestion: null }
  const cleaned = suggestionText(trimmed)
  if (cleaned === null) return { status: 'malformed', suggestion: null }
  return { status: 'hit', suggestion: cleaned }
}

/**
 * Stateful streaming stripper for a single agent reply stream.
 *
 * Tracks CommonMark fenced code blocks (backticks and tildes, >= 3 chars, 0-3 leading spaces,
 * including list-item and blockquote prefixes) across arbitrary chunk boundaries so HTML comments
 * inside balanced code fences are emitted verbatim. Holds back only the minimal bounded trailing
 * suffix that could be a `<!--kettu-next: MESSAGE-->` line: inside an open fence it flushes the
 * held text once subsequent characters (including a closing fence) prove it is literal code, while
 * outside fences a well-formed marker is never flushed back as visible text (its suggestion is
 * extracted and any trailing text is kept). Still strips and extracts a complete trailing marker if
 * an earlier code fence was left open.
 */
export class AgySuggestionStripper {
  // CommonMark fenced code block state (always synchronized with the raw input stream).
  private fence: OpenFence | null = null
  private lineStage: FenceStage = 'prefix'
  private lineCol = 0
  private lineSpaces = 0
  private lineBlockquotes = 0
  private lineAfterBq = false
  private lineListCol = 0
  private lineListDigits = 0
  private lineFenceChar: '`' | '~' = '`'
  private lineFenceLen = 0

  // Inline code span state on the current line outside fenced code blocks.
  private inlineCodeLen = 0
  private backtickRun = 0
  private escapeNext = false

  // Trailing marker match state (active both outside fences and with bounded lookahead inside open fences).
  private stage: MarkerStage = 'leading'
  private hold = ''
  /** True when the candidate marker follows visible text on the same line rather than line start. */
  private sameLine = false
  /** True when at column 0 (start of message or right after `\n`) with only `[ \t]*` so far. */
  private leadingReady = true
  private prefixStep: PrefixStep = 'open'
  private openIndex = 0
  private keywordIndex = 0
  /** Index in `hold` where the current candidate marker's `<!--` begins. */
  private markerStart = 0
  private markerBodyStart = 0
  private rawBody = ''
  private markerEnd = 0
  /** Index in `hold` of the first line break after `-->`, or -1 if still on the marker's line. */
  private afterLineBreak = -1
  /** Latest stripped marker outcome seen earlier in this message block (well-formed or malformed). */
  private lastMarker: MarkerOutcome | null = null

  /** Resets both fence and marker state for a fresh message block or turn. */
  reset(): void {
    this.fence = null
    this.resetLineFenceState()
    this.lineFenceChar = '`'
    this.resetInlineCodeState()
    this.stage = 'leading'
    this.hold = ''
    this.sameLine = false
    this.leadingReady = true
    this.prefixStep = 'open'
    this.openIndex = 0
    this.keywordIndex = 0
    this.markerStart = 0
    this.markerBodyStart = 0
    this.rawBody = ''
    this.markerEnd = 0
    this.afterLineBreak = -1
    this.lastMarker = null
  }

  private resetLineFenceState(): void {
    this.lineStage = 'prefix'
    this.lineCol = 0
    this.lineSpaces = 0
    this.lineBlockquotes = 0
    this.lineAfterBq = false
    this.lineListCol = 0
    this.lineListDigits = 0
    this.lineFenceLen = 0
  }

  private resetInlineCodeState(): void {
    this.inlineCodeLen = 0
    this.backtickRun = 0
    this.escapeNext = false
  }

  private finishBacktickRun(): void {
    if (this.backtickRun === 0) return
    if (this.inlineCodeLen === 0) {
      this.inlineCodeLen = this.backtickRun
    } else if (this.backtickRun === this.inlineCodeLen) {
      this.inlineCodeLen = 0
    }
    this.backtickRun = 0
  }

  private feedInlineCodeChar(ch: string, inFence: boolean): void {
    if (inFence || ch === '\n' || ch === '\r') {
      this.resetInlineCodeState()
      return
    }
    // Keep backticks or backslashes inside a stripped marker body from corrupting inline code state.
    if (this.stage === 'body' || this.stage === 'discard_line') return
    if (ch === '`') {
      if (this.inlineCodeLen === 0 && this.backtickRun === 0 && this.escapeNext) {
        this.escapeNext = false
        return
      }
      this.escapeNext = false
      this.backtickRun++
      return
    }
    this.finishBacktickRun()
    if (ch === '\\' && this.inlineCodeLen === 0) {
      this.escapeNext = !this.escapeNext
    } else {
      this.escapeNext = false
    }
  }

  private resetMarkerToIdle(): void {
    this.stage = 'idle'
    this.hold = ''
    this.sameLine = false
    this.leadingReady = false
    this.prefixStep = 'open'
    this.openIndex = 0
    this.keywordIndex = 0
    this.markerStart = 0
    this.markerBodyStart = 0
    this.rawBody = ''
    this.markerEnd = 0
    this.afterLineBreak = -1
  }

  private feedFenceChar(ch: string): void {
    if (ch === '\n') {
      if (this.fence === null) {
        if (
          this.lineStage === 'info' ||
          (this.lineStage === 'fence_chars' && this.lineFenceLen >= 3)
        ) {
          this.fence = {
            char: this.lineFenceChar,
            length: this.lineFenceLen,
            maxCloseIndent: this.lineListCol + 3,
            blockquoteDepth: this.lineBlockquotes,
          }
        }
      } else if (
        this.lineBlockquotes === this.fence.blockquoteDepth &&
        (this.lineStage === 'close_tail' ||
          (this.lineStage === 'fence_chars' &&
            this.lineFenceChar === this.fence.char &&
            this.lineFenceLen >= this.fence.length))
      ) {
        this.fence = null
      }
      this.resetLineFenceState()
      return
    }
    switch (this.lineStage) {
      case 'prefix':
        if (ch === ' ') {
          if (this.lineAfterBq) {
            // CommonMark 5.1: one optional space after `>` belongs to the blockquote marker.
            this.lineAfterBq = false
            break
          }
          this.lineCol++
          this.lineSpaces++
          const maxIndent = this.fence === null ? 3 : this.fence.maxCloseIndent
          if (this.lineSpaces > maxIndent) this.lineStage = 'other'
        } else if (ch === '\t') {
          const width = 4 - (this.lineCol % 4)
          if (this.lineAfterBq) {
            this.lineAfterBq = false
            this.lineCol += width - 1
            this.lineSpaces += width - 1
          } else {
            this.lineCol += width
            this.lineSpaces += width
          }
          const maxIndent = this.fence === null ? 3 : this.fence.maxCloseIndent
          if (this.lineSpaces > maxIndent) this.lineStage = 'other'
        } else if (
          ch === '>' &&
          this.lineSpaces <= 3 &&
          (this.fence === null || this.lineBlockquotes < this.fence.blockquoteDepth)
        ) {
          this.lineBlockquotes++
          this.lineCol = 0
          this.lineListCol = 0
          this.lineSpaces = 0
          this.lineAfterBq = true
        } else if (this.fence === null && (ch === '-' || ch === '*' || ch === '+')) {
          this.lineAfterBq = false
          this.lineCol++
          this.lineStage = 'list_space'
        } else if (this.fence === null && ch >= '0' && ch <= '9') {
          this.lineAfterBq = false
          this.lineCol++
          this.lineListDigits = 1
          this.lineStage = 'list_digits'
        } else if (ch === '`' || ch === '~') {
          this.lineAfterBq = false
          this.lineFenceChar = ch
          this.lineFenceLen = 1
          this.lineStage = 'fence_chars'
        } else {
          this.lineAfterBq = false
          this.lineStage = 'other'
        }
        break
      case 'list_digits':
        if (ch >= '0' && ch <= '9' && this.lineListDigits < 9) {
          this.lineCol++
          this.lineListDigits++
        } else if (ch === '.' || ch === ')') {
          this.lineCol++
          this.lineStage = 'list_space'
        } else {
          this.lineStage = 'other'
        }
        break
      case 'list_space':
        if (ch === ' ' || ch === '\t') {
          const width = ch === '\t' ? 4 - (this.lineCol % 4) : 1
          this.lineCol += width
          this.lineListCol = this.lineCol
          this.lineSpaces = 0
          this.lineStage = 'prefix'
        } else {
          this.lineStage = 'other'
        }
        break
      case 'fence_chars':
        if (ch === this.lineFenceChar) {
          this.lineFenceLen++
        } else if (this.fence === null) {
          this.lineStage = this.lineFenceLen >= 3 ? 'info' : 'other'
        } else if (
          this.lineFenceChar === this.fence.char &&
          this.lineFenceLen >= this.fence.length &&
          (ch === ' ' || ch === '\t' || ch === '\r')
        ) {
          this.lineStage = 'close_tail'
        } else {
          this.lineStage = 'other'
        }
        break
      case 'info':
        // CommonMark 4.5: info strings for backtick code blocks cannot contain backticks.
        if (this.lineFenceChar === '`' && ch === '`') this.lineStage = 'other'
        break
      case 'close_tail':
        if (ch !== ' ' && ch !== '\t' && ch !== '\r') this.lineStage = 'other'
        break
      case 'other':
        break
    }
  }

  /** Processes one streaming chunk and returns text safe to emit immediately. */
  push(chunk: string): string {
    if (chunk === '') return ''
    let out = ''
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!
      this.feedFenceChar(ch)
      const inFence = this.fence !== null
      this.feedInlineCodeChar(ch, inFence)
      const inInlineCode = this.inlineCodeLen > 0 || this.lineStage === 'info'
      out += this.processChar(ch, inFence, inInlineCode)
    }
    return out
  }

  private trimInFenceLeading(): string {
    if (this.hold.length <= MAX_IN_FENCE_LEADING_CHARS) return ''
    const lastNl = this.hold.lastIndexOf('\n')
    if (lastNl > 0) {
      const cut = this.hold[lastNl - 1] === '\r' ? lastNl - 1 : lastNl
      if (cut > 0) {
        const flushed = this.hold.slice(0, cut)
        this.hold = this.hold.slice(cut)
        if (this.hold.length <= MAX_IN_FENCE_LEADING_CHARS) return flushed
        const rest = this.hold
        this.resetMarkerToIdle()
        return flushed + rest
      }
    }
    const flushed = this.hold
    this.resetMarkerToIdle()
    return flushed
  }

  private trimInFenceAfter(): string {
    if (this.hold.length - this.markerEnd <= MAX_IN_FENCE_AFTER_CHARS) return ''
    if (this.afterLineBreak >= 0) {
      const flushed = this.hold.slice(0, this.afterLineBreak)
      const tail = this.hold.slice(this.afterLineBreak)
      this.resetMarkerToIdle()
      this.stage = 'leading'
      this.hold = tail
      this.leadingReady = !tail.endsWith('\r')
      return flushed + this.trimInFenceLeading()
    }
    const flushed = this.hold
    this.resetMarkerToIdle()
    return flushed
  }

  private processChar(ch: string, inFence: boolean, inInlineCode: boolean): string {
    switch (this.stage) {
      case 'idle':
        if (ch === '\n') {
          this.stage = 'leading'
          this.sameLine = false
          this.hold = '\n'
          this.leadingReady = true
          return ''
        }
        if (ch === '\r') {
          this.stage = 'leading'
          this.sameLine = false
          this.hold = '\r'
          this.leadingReady = false
          return ''
        }
        if (!inFence && !inInlineCode) {
          if (ch === ' ' || ch === '\t') {
            this.stage = 'leading'
            this.sameLine = true
            this.hold = ch
            this.leadingReady = true
            return ''
          }
          if (ch === '<') {
            this.stage = 'prefix'
            this.sameLine = true
            this.hold = '<'
            this.markerStart = 0
            this.prefixStep = 'open'
            this.openIndex = 1
            return ''
          }
        }
        return ch

      case 'leading':
        if (ch === '\n') {
          if (this.sameLine) {
            const flushed = this.hold
            this.sameLine = false
            this.hold = '\n'
            this.leadingReady = true
            return flushed
          }
          this.hold += ch
          this.leadingReady = true
          return inFence ? this.trimInFenceLeading() : ''
        }
        if (ch === '\r') {
          if (this.sameLine) {
            const flushed = this.hold
            this.sameLine = false
            this.hold = '\r'
            this.leadingReady = false
            return flushed
          }
          if (this.hold.endsWith('\r')) {
            // Two consecutive lone CRs without LF: flush the held prefix and start anew.
            const flushed = this.hold
            this.hold = '\r'
            this.leadingReady = false
            return flushed
          }
          this.hold += ch
          this.leadingReady = false
          return inFence ? this.trimInFenceLeading() : ''
        }
        if (this.leadingReady && (ch === ' ' || ch === '\t')) {
          this.hold += ch
          return inFence ? this.trimInFenceLeading() : ''
        }
        if (this.leadingReady && !inInlineCode && ch === '<') {
          this.markerStart = this.hold.length
          this.hold += ch
          this.stage = 'prefix'
          this.prefixStep = 'open'
          this.openIndex = 1
          return ''
        }
        {
          const flushed = this.hold
          this.resetMarkerToIdle()
          return flushed + this.processChar(ch, inFence, inInlineCode)
        }

      case 'prefix': {
        const matched = this.advancePrefix(ch)
        if (matched) return ''
        const flushed = this.hold
        this.resetMarkerToIdle()
        return flushed + this.processChar(ch, inFence, inInlineCode)
      }

      case 'body':
        if (ch === '\n' || ch === '\r') {
          if (inFence) {
            // Inside a code fence, never discard non-trailing unclosed marker lines.
            const flushed = this.hold
            this.resetMarkerToIdle()
            this.stage = 'leading'
            this.hold = ch
            this.leadingReady = ch === '\n'
            return flushed
          }
          // Unclosed `<!--kettu-next:` line: discard without leaking and keep line separation.
          this.lastMarker = { status: 'malformed', suggestion: null }
          this.resetMarkerToIdle()
          this.stage = 'leading'
          this.hold = ch
          this.leadingReady = ch === '\n'
          return ''
        }
        this.hold += ch
        if (this.hold.length - this.markerBodyStart >= 3 && this.hold.endsWith('-->')) {
          this.rawBody = this.hold.slice(this.markerBodyStart, this.hold.length - 3)
          this.markerEnd = this.hold.length
          this.afterLineBreak = -1
          this.stage = 'after'
          return ''
        }
        if (this.hold.length - this.markerBodyStart > MAX_MARKER_BODY_CHARS) {
          if (inFence) {
            const flushed = this.hold
            this.resetMarkerToIdle()
            return flushed
          }
          this.lastMarker = { status: 'malformed', suggestion: null }
          this.hold = ''
          this.stage = 'discard_line'
        }
        return ''

      case 'discard_line':
        if (ch === '\n' || ch === '\r') {
          this.stage = 'leading'
          this.sameLine = false
          this.hold = ch
          this.leadingReady = ch === '\n'
        }
        return ''

      case 'after':
        if (ch === ' ' || ch === '\t') {
          this.hold += ch
          return inFence ? this.trimInFenceAfter() : ''
        }
        if (ch === '\r') {
          this.hold += ch
          return inFence ? this.trimInFenceAfter() : ''
        }
        if (ch === '\n') {
          if (this.afterLineBreak < 0) {
            this.afterLineBreak =
              this.hold.length > this.markerEnd && this.hold.endsWith('\r')
                ? this.hold.length - 1
                : this.hold.length
          }
          this.hold += ch
          return inFence ? this.trimInFenceAfter() : ''
        }
        // Inside an open fence, non-whitespace after `-->` (including a closing fence) proves
        // the marker is literal code rather than a trailing suggestion.
        if (inFence) {
          if (this.afterLineBreak >= 0) {
            const flushed = this.hold.slice(0, this.afterLineBreak)
            const tail = this.hold.slice(this.afterLineBreak)
            this.resetMarkerToIdle()
            this.stage = 'leading'
            this.hold = tail
            this.leadingReady = !tail.includes('\r', tail.lastIndexOf('\n') + 1)
            return flushed + this.processChar(ch, inFence, inInlineCode)
          }
          const flushed = this.hold
          this.resetMarkerToIdle()
          return flushed + this.processChar(ch, inFence, inInlineCode)
        }
        // Outside a fence, never flush a well-formed marker back as visible text: extract its
        // suggestion, drop the marker itself, and continue processing any trailing text.
        {
          this.lastMarker = parseMarkerBody(this.rawBody)
          const wasSameLine = this.sameLine
          const leading = this.hold.slice(0, this.markerStart)
          if (this.afterLineBreak >= 0) {
            const tail = this.hold.slice(this.afterLineBreak)
            let keptLeading: string
            if (wasSameLine) {
              keptLeading = tail
            } else {
              const leadingNl = leading.lastIndexOf('\n')
              const leadingPrefix = leadingNl >= 0 ? leading.slice(0, leadingNl + 1) : ''
              const tailAfterBreak = tail.startsWith('\r\n')
                ? tail.slice(2)
                : tail.startsWith('\n')
                  ? tail.slice(1)
                  : tail
              keptLeading = leadingPrefix + tailAfterBreak
            }
            this.resetMarkerToIdle()
            this.stage = 'leading'
            this.sameLine = false
            this.hold = keptLeading
            this.leadingReady = !keptLeading.includes('\r', keptLeading.lastIndexOf('\n') + 1)
            return this.processChar(ch, inFence, inInlineCode)
          }
          if (wasSameLine) {
            const after = this.hold.slice(this.markerEnd)
            const keptLeading = leading !== '' ? leading : after
            this.resetMarkerToIdle()
            if (keptLeading !== '') {
              this.stage = 'leading'
              const hasCr = keptLeading.includes('\r')
              this.sameLine = !hasCr
              this.hold = keptLeading
              this.leadingReady = !hasCr
            }
            return this.processChar(ch, inFence, inInlineCode)
          }
          this.resetMarkerToIdle()
          this.stage = 'leading'
          this.sameLine = false
          this.hold = leading
          this.leadingReady = !leading.includes('\r', leading.lastIndexOf('\n') + 1)
          return this.processChar(ch, inFence, inInlineCode)
        }
    }
  }

  private advancePrefix(ch: string): boolean {
    switch (this.prefixStep) {
      case 'open':
        if (ch === OPEN_TAG[this.openIndex]) {
          this.hold += ch
          this.openIndex++
          if (this.openIndex === OPEN_TAG.length) this.prefixStep = 'ws1'
          return true
        }
        return false
      case 'ws1':
        if (ch === ' ' || ch === '\t') {
          this.hold += ch
          return true
        }
        if (ch.toLowerCase() === KEYWORD[0]) {
          this.hold += ch
          this.prefixStep = 'keyword'
          this.keywordIndex = 1
          return true
        }
        return false
      case 'keyword':
        if (ch.toLowerCase() === KEYWORD[this.keywordIndex]) {
          this.hold += ch
          this.keywordIndex++
          if (this.keywordIndex === KEYWORD.length) this.prefixStep = 'ws2'
          return true
        }
        return false
      case 'ws2':
        if (ch === ' ' || ch === '\t') {
          this.hold += ch
          return true
        }
        if (ch === ':' || ch === '\uff1a') {
          this.hold += ch
          this.markerBodyStart = this.hold.length
          this.stage = 'body'
          return true
        }
        return false
    }
  }

  /**
   * Flushes held text at an entry boundary (tool call, thought, messageId switch, background wait,
   * or steered turn). Strips a complete or clearly partial Kettu marker so it never leaks, and
   * resets state for the next message block.
   */
  flushBoundary(): { text: string; marker: MarkerOutcome | null } {
    let text = ''
    let marker: MarkerOutcome | null = null
    const inFence = this.fence !== null

    switch (this.stage) {
      case 'after':
        marker = parseMarkerBody(this.rawBody)
        break
      case 'body':
      case 'discard_line':
        if (inFence) {
          text += this.hold
        } else {
          marker = { status: 'malformed', suggestion: null }
        }
        break
      case 'prefix':
        if (!inFence && (this.prefixStep === 'keyword' || this.prefixStep === 'ws2')) {
          marker = { status: 'malformed', suggestion: null }
        } else {
          text += this.hold
        }
        break
      case 'leading':
        text += this.hold
        break
      case 'idle':
        break
    }

    if (marker === null && this.lastMarker !== null) {
      marker = this.lastMarker
    }
    this.reset()
    return { text, marker }
  }

  /**
   * Finalizes the stream at turn end (`end`), turn cancellation/error (`abort`), or history replay
   * / subagent end (`replay`), returning any remaining non-marker text and extracted suggestion.
   */
  finish(mode: 'end' | 'abort' | 'replay'): StripFinishResult {
    if (mode === 'abort') {
      let text = ''
      switch (this.stage) {
        case 'leading':
          text += this.hold
          break
        case 'prefix':
          // Discard `<!--` and any `<!--k...` partial marker; flush ordinary `<`/`<!`/`<!-` prose.
          if (this.prefixStep === 'open') text += this.hold
          break
        case 'idle':
        case 'body':
        case 'after':
        case 'discard_line':
          break
      }
      this.reset()
      return { text, suggestion: null, status: 'ignored' }
    }

    const { text, marker } = this.flushBoundary()
    if (mode === 'replay') {
      return { text, suggestion: null, status: 'ignored' }
    }
    if (marker !== null) {
      return { text, suggestion: marker.suggestion, status: marker.status }
    }
    return { text, suggestion: null, status: 'miss' }
  }
}

/**
 * Strips a trailing `<!--kettu-next: MESSAGE-->` marker from a complete Markdown reply using the
 * exact same CommonMark fence-aware state machine as streaming.
 */
export function stripSuggestionMarker(markdown: string): {
  text: string
  suggestion: string | null
  status: MarkerSuggestStatus
} {
  if (!markdown.includes('<!--')) {
    return { text: markdown, suggestion: null, status: 'miss' }
  }
  const stripper = new AgySuggestionStripper()
  const head = stripper.push(markdown)
  const tail = stripper.finish('end')
  return {
    text: head + tail.text,
    suggestion: tail.suggestion,
    status: tail.status === 'ignored' ? 'miss' : tail.status,
  }
}

export { AgySuggestionStripper as SuggestionMarkerStripper }

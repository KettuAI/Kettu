// Fence-aware streaming stripper for Antigravity's hidden reply-tail next-message suggestion marker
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

type FenceStage = 'indent' | 'fence_chars' | 'info' | 'close_tail' | 'other'
type MarkerStage = 'idle' | 'leading' | 'prefix' | 'body' | 'after' | 'discard_line'
type PrefixStep = 'open' | 'ws1' | 'keyword' | 'ws2'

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
 * Tracks CommonMark fenced code blocks (backticks and tildes, >= 3 chars, 0-3 leading spaces)
 * across arbitrary chunk boundaries so HTML comments inside code fences are emitted verbatim.
 * Outside code fences, holds back only the minimal trailing suffix that could be a trailing
 * `<!--kettu-next: MESSAGE-->` line and flushes it immediately once subsequent characters prove it
 * is ordinary prose.
 */
export class AgySuggestionStripper {
  // CommonMark fenced code block state (always synchronized with the raw input stream).
  private fence: { char: '`' | '~'; length: number } | null = null
  private lineStage: FenceStage = 'indent'
  private indentSpaces = 0
  private lineFenceChar: '`' | '~' = '`'
  private lineFenceLen = 0
  /** Holds a trailing `\r` on a closing fence line until `\n` confirms the CRLF break. */
  private pendingCr = false

  // Trailing marker match state (only active outside fenced code blocks).
  private stage: MarkerStage = 'leading'
  private hold = ''
  /** True when at column 0 (start of message or right after `\n`) with only `[ \t]*` so far. */
  private leadingReady = true
  private prefixStep: PrefixStep = 'open'
  private openIndex = 0
  private keywordIndex = 0
  private markerBodyStart = 0
  private rawBody = ''
  private markerEnd = 0
  /** Index in `hold` of the first line break after `-->`, or -1 if still on the marker's line. */
  private afterLineBreak = -1
  /** True if an unclosed `<!--kettu-next:` line was discarded earlier in this message block. */
  private sawMalformed = false

  /** Resets both fence and marker state for a fresh message block or turn. */
  reset(): void {
    this.fence = null
    this.lineStage = 'indent'
    this.indentSpaces = 0
    this.lineFenceChar = '`'
    this.lineFenceLen = 0
    this.pendingCr = false
    this.stage = 'leading'
    this.hold = ''
    this.leadingReady = true
    this.prefixStep = 'open'
    this.openIndex = 0
    this.keywordIndex = 0
    this.markerBodyStart = 0
    this.rawBody = ''
    this.markerEnd = 0
    this.afterLineBreak = -1
    this.sawMalformed = false
  }

  private resetMarkerToIdle(): void {
    this.stage = 'idle'
    this.hold = ''
    this.leadingReady = false
    this.prefixStep = 'open'
    this.openIndex = 0
    this.keywordIndex = 0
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
          this.fence = { char: this.lineFenceChar, length: this.lineFenceLen }
        }
      } else if (
        this.lineStage === 'close_tail' ||
        (this.lineStage === 'fence_chars' &&
          this.lineFenceChar === this.fence.char &&
          this.lineFenceLen >= this.fence.length)
      ) {
        this.fence = null
      }
      this.lineStage = 'indent'
      this.indentSpaces = 0
      this.lineFenceLen = 0
      return
    }
    switch (this.lineStage) {
      case 'indent':
        if (ch === ' ') {
          this.indentSpaces++
          if (this.indentSpaces > 3) this.lineStage = 'other'
        } else if (ch === '`' || ch === '~') {
          this.lineFenceChar = ch
          this.lineFenceLen = 1
          this.lineStage = 'fence_chars'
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
      const wasInFence = this.fence !== null
      if (this.pendingCr) {
        this.pendingCr = false
        this.feedFenceChar(ch)
        if (ch === '\n' && this.fence === null) {
          this.stage = 'leading'
          this.hold = '\r\n'
          this.leadingReady = true
          continue
        }
        out += '\r'
        if (this.fence !== null) {
          if (ch === '\r' && this.lineStage === 'close_tail') this.pendingCr = true
          else out += ch
          continue
        }
        out += this.processOutsideFence(ch)
        continue
      }

      this.feedFenceChar(ch)

      if (this.fence !== null) {
        if (this.hold !== '') {
          out += this.hold
          this.resetMarkerToIdle()
        }
        if (ch === '\r' && this.lineStage === 'close_tail') {
          this.pendingCr = true
        } else {
          out += ch
        }
        continue
      }

      if (wasInFence && ch === '\n') {
        // Closing fence just ended at this newline; hold it in case a trailing marker follows.
        this.stage = 'leading'
        this.hold = '\n'
        this.leadingReady = true
        continue
      }

      out += this.processOutsideFence(ch)
    }
    return out
  }

  private processOutsideFence(ch: string): string {
    switch (this.stage) {
      case 'idle':
        if (ch === '\n') {
          this.stage = 'leading'
          this.hold = '\n'
          this.leadingReady = true
          return ''
        }
        if (ch === '\r') {
          this.stage = 'leading'
          this.hold = '\r'
          this.leadingReady = false
          return ''
        }
        return ch

      case 'leading':
        if (ch === '\n') {
          this.hold += ch
          this.leadingReady = true
          return ''
        }
        if (ch === '\r') {
          if (this.hold.endsWith('\r')) {
            // Two consecutive lone CRs without LF: flush the held prefix and start anew.
            const flushed = this.hold
            this.hold = '\r'
            this.leadingReady = false
            return flushed
          }
          this.hold += ch
          this.leadingReady = false
          return ''
        }
        if (this.leadingReady && (ch === ' ' || ch === '\t')) {
          this.hold += ch
          return ''
        }
        if (this.leadingReady && ch === '<') {
          this.hold += ch
          this.stage = 'prefix'
          this.prefixStep = 'open'
          this.openIndex = 1
          return ''
        }
        {
          const flushed = this.hold
          this.resetMarkerToIdle()
          return flushed + this.processOutsideFence(ch)
        }

      case 'prefix': {
        const matched = this.advancePrefix(ch)
        if (matched) return ''
        const flushed = this.hold
        this.resetMarkerToIdle()
        return flushed + this.processOutsideFence(ch)
      }

      case 'body':
        if (ch === '\n' || ch === '\r') {
          // Unclosed `<!--kettu-next:` line: discard without leaking and keep line separation.
          this.sawMalformed = true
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
          this.sawMalformed = true
          this.hold = ''
          this.stage = 'discard_line'
        }
        return ''

      case 'discard_line':
        if (ch === '\n' || ch === '\r') {
          this.stage = 'leading'
          this.hold = ch
          this.leadingReady = ch === '\n'
        }
        return ''

      case 'after':
        if (ch === ' ' || ch === '\t') {
          this.hold += ch
          return ''
        }
        if (ch === '\r') {
          this.hold += ch
          return ''
        }
        if (ch === '\n') {
          if (this.afterLineBreak < 0) {
            this.afterLineBreak =
              this.hold.length > this.markerEnd && this.hold.endsWith('\r')
                ? this.hold.length - 1
                : this.hold.length
          }
          this.hold += ch
          return ''
        }
        // Non-whitespace arrived after `-->`, proving it is not a trailing marker.
        if (this.afterLineBreak >= 0) {
          const flushed = this.hold.slice(0, this.afterLineBreak)
          const tail = this.hold.slice(this.afterLineBreak)
          this.resetMarkerToIdle()
          this.stage = 'leading'
          this.hold = tail
          this.leadingReady = !tail.endsWith('\r')
          return flushed + this.processOutsideFence(ch)
        }
        {
          const flushed = this.hold
          this.resetMarkerToIdle()
          return flushed + this.processOutsideFence(ch)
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
    const cr = this.pendingCr ? '\r' : ''
    let text = cr
    let marker: MarkerOutcome | null = null

    switch (this.stage) {
      case 'after':
        marker = parseMarkerBody(this.rawBody)
        break
      case 'body':
      case 'discard_line':
        marker = { status: 'malformed', suggestion: null }
        break
      case 'prefix':
        if (this.prefixStep === 'keyword' || this.prefixStep === 'ws2') {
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

    if (marker === null && this.sawMalformed) {
      marker = { status: 'malformed', suggestion: null }
    }
    this.reset()
    return { text, marker }
  }

  /**
   * Finalizes the stream at turn end (`end`), turn cancellation/error (`abort`), or history replay
   * / subagent end (`replay`), returning any remaining non-marker text and extracted suggestion.
   */
  finish(mode: 'end' | 'abort' | 'replay'): StripFinishResult {
    const cr = this.pendingCr ? '\r' : ''
    if (mode === 'abort') {
      let text = cr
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

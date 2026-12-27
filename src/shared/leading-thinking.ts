// Extracts an optional leading `<thinking>...</thinking>` block from assistant text.
// One streaming state machine powers both live Codex streaming and one-shot display/replay of
// stored history so chunk boundaries never change the result or flash tags into body text.

const OPEN_TAG = '<thinking>'
const CLOSE_TAG = '</thinking>'
const PLACEHOLDER_MAX_LEN = 48

const PLACEHOLDER_NOUNS = ['reasoning', 'thinking', 'thought'] as const
const PLACEHOLDER_STATES = [
  'unavailable',
  'not available',
  'redacted',
  'omitted',
  'hidden',
  'suppressed',
  'encrypted',
] as const

const PLACEHOLDER_CANDIDATES: readonly string[] = (['[]', '()'] as const).flatMap(([open, close]) =>
  PLACEHOLDER_NOUNS.flatMap((noun) =>
    PLACEHOLDER_STATES.flatMap((state) => [
      `${open}${noun} ${state}${close}`,
      `${open}${noun} ${state}${close}.`,
    ]),
  ),
)

const PLACEHOLDER_EXACT = new Set<string>(PLACEHOLDER_CANDIDATES)

function isWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
}

/** Normalizes internal spacing around bracketed/parenthesized placeholder text for prefix checks. */
function normalizePlaceholder(text: string): string {
  const collapsed = text.trim().toLowerCase().replace(/\s+/g, ' ')
  return collapsed.replace(/^([[(]) /, '$1').replace(/ ([\])])(\.?)$/, '$1$2')
}

/** Whether `text` is only an upstream reasoning placeholder such as `[reasoning unavailable]`. */
export function isReasoningPlaceholder(text: string): boolean {
  const normalized = normalizePlaceholder(text)
  return normalized !== '' && PLACEHOLDER_EXACT.has(normalized)
}

function couldBePlaceholderPrefix(text: string): boolean {
  if (text.length === 0 || text.length > PLACEHOLDER_MAX_LEN) return false
  const first = text[0]
  if (first !== '[' && first !== '(') return false
  const normalized = normalizePlaceholder(text)
  return PLACEHOLDER_CANDIDATES.some((candidate) => candidate.startsWith(normalized))
}

export interface LeadingThinkingChunk {
  /** New markdown belonging to the leading thought block, if any. */
  thoughtDelta: string
  /** New markdown belonging to the visible assistant body, if any. */
  bodyDelta: string
  /** True once a streamed leading thought block has finished (`</thinking>` or end of message). */
  thoughtDone: boolean
}

export interface SplitLeadingThinkingResult {
  /** Leading thought content, or null when absent or stripped as a placeholder. */
  thought: string | null
  /** Visible assistant body text after any leading `<thinking>...</thinking>` block. */
  body: string
}

type State = 'leading' | 'match_open' | 'in_thinking' | 'after_close' | 'body'

/**
 * Streaming parser for one or more consecutive leading `<thinking>...</thinking>` blocks at the
 * start of an assistant message.
 *
 * Unclosed `<thinking>` policy (lossless):
 * - When non-placeholder content arrived inside an unclosed `<thinking>`, keep it in `thought`
 *   (including any partial closing tag tail) and finish the thought block on `finish()`.
 * - When an unclosed `<thinking>` holds only a placeholder such as `[reasoning unavailable]`,
 *   drop the placeholder.
 * - When an unclosed `<thinking>` has no inner content at all (for example a literal `<thinking>`),
 *   restore the raw text to `body` on `finish()` so nothing is lost.
 */
export class LeadingThinkingStream {
  private state: State = 'leading'
  private finished = false
  private anyThoughtEmitted = false
  private thoughtClosed = false

  // State: 'leading' | 'match_open'
  private pendingPrefix = ''
  private lineSpaces = 0
  private lineHasTab = false
  private openMatched = 0

  // State: 'in_thinking' (reset per block)
  private rawOpenPrefix = ''
  private rawLeadingThoughtWs = ''
  private blockFlushed = false
  private thoughtHold = ''
  private wsBuf = ''
  private closeBuf = ''

  // State: 'after_close'
  private afterCloseNewline = false
  private afterCloseLineBuf = ''
  private afterCloseLineSpaces = 0
  private afterCloseLineHasTab = false

  push(chunk: string): LeadingThinkingChunk {
    if (this.finished || chunk === '') {
      return { thoughtDelta: '', bodyDelta: '', thoughtDone: false }
    }
    if (this.state === 'body') {
      return { thoughtDelta: '', bodyDelta: chunk, thoughtDone: false }
    }

    let thoughtDelta = ''
    let bodyDelta = ''
    let thoughtDone = false

    const emitThought = (text: string): void => {
      if (text === '') return
      if (!this.blockFlushed) {
        if (this.anyThoughtEmitted) thoughtDelta += '\n\n'
        this.blockFlushed = true
        this.anyThoughtEmitted = true
      }
      thoughtDelta += text
    }

    const appendThought = (text: string): void => {
      if (text === '') return
      if (this.blockFlushed) {
        thoughtDelta += text
        return
      }
      this.thoughtHold += text
      if (!couldBePlaceholderPrefix(this.thoughtHold)) {
        const held = this.thoughtHold
        this.thoughtHold = ''
        emitThought(held)
      }
    }

    const closeThought = (): void => {
      if (this.anyThoughtEmitted && !this.thoughtClosed) {
        this.thoughtClosed = true
        thoughtDone = true
      }
    }

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!

      if (this.state === 'leading') {
        if (ch === ' ') {
          this.pendingPrefix += ch
          this.lineSpaces += 1
        } else if (ch === '\t') {
          this.pendingPrefix += ch
          this.lineHasTab = true
        } else if (ch === '\r') {
          this.pendingPrefix += ch
        } else if (ch === '\n') {
          this.pendingPrefix += ch
          this.lineSpaces = 0
          this.lineHasTab = false
        } else if (ch === '<' && !this.lineHasTab && this.lineSpaces <= 3) {
          this.pendingPrefix += ch
          this.openMatched = 1
          this.state = 'match_open'
        } else {
          bodyDelta += this.pendingPrefix + chunk.slice(i)
          this.pendingPrefix = ''
          this.state = 'body'
          break
        }
        continue
      }

      if (this.state === 'match_open') {
        if (ch.toLowerCase() === OPEN_TAG[this.openMatched]) {
          this.pendingPrefix += ch
          this.openMatched += 1
          if (this.openMatched === OPEN_TAG.length) {
            this.rawOpenPrefix = this.pendingPrefix
            this.pendingPrefix = ''
            this.rawLeadingThoughtWs = ''
            this.blockFlushed = false
            this.thoughtHold = ''
            this.wsBuf = ''
            this.closeBuf = ''
            this.state = 'in_thinking'
          }
        } else {
          closeThought()
          bodyDelta += this.pendingPrefix + chunk.slice(i)
          this.pendingPrefix = ''
          this.state = 'body'
          break
        }
        continue
      }

      if (this.state === 'in_thinking') {
        for (;;) {
          if (this.closeBuf !== '') {
            if (ch.toLowerCase() === CLOSE_TAG[this.closeBuf.length]) {
              this.closeBuf += ch
              if (this.closeBuf.length === CLOSE_TAG.length) {
                this.wsBuf = ''
                this.closeBuf = ''
                if (
                  !this.blockFlushed &&
                  this.thoughtHold !== '' &&
                  !isReasoningPlaceholder(this.thoughtHold)
                ) {
                  emitThought(this.thoughtHold)
                }
                this.thoughtHold = ''
                this.rawOpenPrefix = ''
                this.rawLeadingThoughtWs = ''
                this.blockFlushed = false
                this.state = 'after_close'
                this.afterCloseNewline = false
                this.afterCloseLineBuf = ''
                this.afterCloseLineSpaces = 0
                this.afterCloseLineHasTab = false
              }
              break
            }
            const failed = this.wsBuf + this.closeBuf
            this.wsBuf = ''
            this.closeBuf = ''
            appendThought(failed)
            continue
          }

          if (ch === '<') {
            this.closeBuf = '<'
            break
          }
          if (isWs(ch)) {
            if (!this.blockFlushed && this.thoughtHold === '') {
              this.rawLeadingThoughtWs += ch
            } else {
              this.wsBuf += ch
            }
            break
          }
          if (this.wsBuf !== '') {
            appendThought(this.wsBuf)
            this.wsBuf = ''
          }
          appendThought(ch)
          break
        }
        continue
      }

      // state === 'after_close': look for another adjacent `<thinking>` block before body starts.
      if (!this.afterCloseNewline) {
        if (ch === ' ' || ch === '\t' || ch === '\r') continue
        if (ch === '\n') {
          this.afterCloseNewline = true
          this.afterCloseLineBuf = ''
          this.afterCloseLineSpaces = 0
          this.afterCloseLineHasTab = false
          continue
        }
        if (ch === '<') {
          this.pendingPrefix = '<'
          this.openMatched = 1
          this.state = 'match_open'
          continue
        }
        closeThought()
        bodyDelta += chunk.slice(i)
        this.state = 'body'
        break
      }
      if (ch === ' ') {
        this.afterCloseLineBuf += ch
        this.afterCloseLineSpaces += 1
        continue
      }
      if (ch === '\t') {
        this.afterCloseLineBuf += ch
        this.afterCloseLineHasTab = true
        continue
      }
      if (ch === '\r') {
        this.afterCloseLineBuf += ch
        continue
      }
      if (ch === '\n') {
        this.afterCloseLineBuf = ''
        this.afterCloseLineSpaces = 0
        this.afterCloseLineHasTab = false
        continue
      }
      if (ch === '<' && !this.afterCloseLineHasTab && this.afterCloseLineSpaces <= 3) {
        this.pendingPrefix = this.afterCloseLineBuf + '<'
        this.afterCloseLineBuf = ''
        this.openMatched = 1
        this.state = 'match_open'
        continue
      }
      closeThought()
      bodyDelta += this.afterCloseLineBuf + chunk.slice(i)
      this.afterCloseLineBuf = ''
      this.state = 'body'
      break
    }

    return { thoughtDelta, bodyDelta, thoughtDone }
  }

  finish(): LeadingThinkingChunk {
    if (this.finished) {
      return { thoughtDelta: '', bodyDelta: '', thoughtDone: false }
    }
    this.finished = true

    const closeThought = (): boolean => {
      if (this.anyThoughtEmitted && !this.thoughtClosed) {
        this.thoughtClosed = true
        return true
      }
      return false
    }

    if (this.state === 'leading' || this.state === 'match_open') {
      const bodyDelta = this.pendingPrefix
      this.pendingPrefix = ''
      this.state = 'body'
      return { thoughtDelta: '', bodyDelta, thoughtDone: closeThought() }
    }

    if (this.state === 'in_thinking') {
      let thoughtDelta = ''
      let bodyDelta = ''
      if (this.blockFlushed) {
        if (this.closeBuf !== '') thoughtDelta = this.wsBuf + this.closeBuf
      } else if (this.thoughtHold !== '') {
        const full =
          this.closeBuf !== '' ? this.thoughtHold + this.wsBuf + this.closeBuf : this.thoughtHold
        if (!isReasoningPlaceholder(full)) {
          thoughtDelta = (this.anyThoughtEmitted ? '\n\n' : '') + full
          this.blockFlushed = true
          this.anyThoughtEmitted = true
        }
      } else {
        bodyDelta = this.rawOpenPrefix + this.rawLeadingThoughtWs + this.wsBuf + this.closeBuf
      }
      this.thoughtHold = ''
      this.wsBuf = ''
      this.closeBuf = ''
      this.state = 'body'
      return { thoughtDelta, bodyDelta, thoughtDone: closeThought() }
    }

    if (this.state === 'after_close') {
      this.afterCloseLineBuf = ''
      this.state = 'body'
      return { thoughtDelta: '', bodyDelta: '', thoughtDone: closeThought() }
    }

    return { thoughtDelta: '', bodyDelta: '', thoughtDone: false }
  }
}

/** Splits a complete assistant message using the exact same rules as `LeadingThinkingStream`. */
export function splitLeadingThinking(text: string): SplitLeadingThinkingResult {
  if (text === '') return { thought: null, body: '' }
  // Fast exit when there is no `<` in the leading whitespace window.
  let i = 0
  let lineSpaces = 0
  let lineHasTab = false
  while (i < text.length) {
    const ch = text[i]!
    if (ch === ' ') {
      lineSpaces += 1
      i += 1
    } else if (ch === '\t') {
      lineHasTab = true
      i += 1
    } else if (ch === '\r') {
      i += 1
    } else if (ch === '\n') {
      lineSpaces = 0
      lineHasTab = false
      i += 1
    } else {
      break
    }
  }
  if (i >= text.length || lineHasTab || lineSpaces > 3 || text[i] !== '<') {
    return { thought: null, body: text }
  }
  const stream = new LeadingThinkingStream()
  const first = stream.push(text)
  const end = stream.finish()
  const thought = first.thoughtDelta + end.thoughtDelta
  const body = first.bodyDelta + end.bodyDelta
  return {
    thought: thought !== '' ? thought : null,
    body,
  }
}

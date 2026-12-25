// Fence- and inline-code-aware streaming stripper for leaked upstream Antigravity internal
// `<SYSTEM_MESSAGE>` turn blocks, made-up user turns (`<USER_REQUEST>` / `<ADDITIONAL_METADATA>`),
// and leaked `<USER_SETTINGS_CHANGE>` blocks. Runs on the host before patches reach ThreadDb or
// any client so leaked wrappers never pollute persisted threads or UIs, while keeping literal
// examples inside fenced code blocks, inline code, blockquotes, and ordinary prose untouched.

import type { SessionTarget } from '../connection'
import { t } from '../i18n'
import { applyAgyNotice } from './agy-access'

const USER_LINE = 'user'
const PREAMBLE_PREFIX = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.'
const PREAMBLE_SECOND_PREFIX = 'It is provided by the system'
const OPEN_TAG = '<SYSTEM_MESSAGE>'
const CLOSE_TAG = '</SYSTEM_MESSAGE>'

/** Role names seen on their own line above a made-up user turn: user, Chinese and Japanese. */
const TURN_ROLES = [USER_LINE, '\u7528\u6237', '\u30e6\u30fc\u30b6\u30fc'] as const
const REQUEST_OPEN = '<USER_REQUEST>'
const REQUEST_CLOSE = '</USER_REQUEST>'
const METADATA_OPEN = '<ADDITIONAL_METADATA>'
const METADATA_CLOSE = '</ADDITIONAL_METADATA>'
const SETTINGS_OPEN = '<USER_SETTINGS_CHANGE>'
const SETTINGS_CLOSE = '</USER_SETTINGS_CHANGE>'
const MAX_TURN_OPEN_LEN = Math.max(REQUEST_OPEN.length, METADATA_OPEN.length, SETTINGS_OPEN.length)
/** How agy starts every metadata block, which tells a real template from an example of one. */
const METADATA_HEADER = 'The current local time is:'
/** Cap on the text held while a made-up turn is unproven; a longer one is shown as it is. */
const MAX_HELD_TURN_CHARS = 65_536

/** Stripped volume above which a turn emits a visible warning notice suggesting compaction. */
export const AGY_STRIPPED_NOTICE_THRESHOLD_BYTES = 4 * 1024

export interface AgyStrippedSummary {
  /** Number of made-up turns and `<USER_SETTINGS_CHANGE>` blocks removed. */
  count: number
  /** Total UTF-8 bytes of those removed blocks. */
  bytes: number
}

/** Max trailing spaces/tabs accepted on standalone header and tag lines. */
const MAX_LINE_TRAILING_SPACES = 32
/** Max characters accepted after `It is provided by the system` on the preamble line. */
const MAX_PREAMBLE_SECOND_REST = 160
/** Max blank lines accepted between `user` -> preamble and preamble -> `<SYSTEM_MESSAGE>`. */
const MAX_INTERVENING_BLANK_LINES = 2
/** Cap on held leading newline characters so long runs of blank lines stay O(1) in memory. */
const MAX_HELD_NEWLINE_CHARS = 256

type FenceStage =
  'prefix' | 'list_digits' | 'list_space' | 'fence_chars' | 'info' | 'close_tail' | 'other'

type StripStage =
  | 'idle'
  | 'leading'
  | 'user_prefix'
  | 'after_user'
  | 'preamble_prefix'
  | 'preamble_tail'
  | 'after_preamble'
  | 'open_tag_prefix'
  | 'in_block'
  | 'turn_open'
  | 'turn_body'

/** Which part of a made-up turn or settings block is being read; `gap` lies between request and metadata. */
type TurnPart = 'request' | 'gap' | 'metadata' | 'settings'

type PreambleTailPhase = 'ws' | 'second_prefix' | 'second_rest'
type CloseLineState = 'col0' | 'matching' | 'trailing_ws' | 'other'

interface OpenFence {
  char: '`' | '~'
  length: number
  /** Max leading spaces/tabs width allowed on the closing fence line (3 at top level, or list col + 3). */
  maxCloseIndent: number
  /** Number of leading `>` blockquote markers on the opening line. */
  blockquoteDepth: number
}

function hasDoubleNewline(text: string): boolean {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      count++
      if (count >= 2) return true
    }
  }
  return false
}

/** Whether `line` is `tag` at column 0 with nothing but whitespace after it. */
function isTagLine(line: string, tag: string): boolean {
  return line.startsWith(tag) && line.slice(tag.length).trim() === ''
}

function isTurnOpenLine(line: string): boolean {
  return (
    isTagLine(line, REQUEST_OPEN) ||
    isTagLine(line, METADATA_OPEN) ||
    isTagLine(line, SETTINGS_OPEN)
  )
}

/** Splits off the trailing `\r`/`\n` run at the end of a held multi-line candidate buffer. */
function splitTrailingNewlines(text: string): { prefix: string; newlines: string } {
  let cut = text.length
  while (cut > 0 && (text[cut - 1] === '\n' || text[cut - 1] === '\r')) {
    cut--
  }
  return {
    prefix: text.slice(0, cut),
    newlines: text.slice(cut),
  }
}

/**
 * Stateful streaming stripper for leaked upstream Antigravity `<SYSTEM_MESSAGE>` blocks within a
 * single assistant reply stream.
 *
 * Matches only the strict Antigravity internal injection template at column 0 outside CommonMark
 * fenced code blocks and inline code spans:
 * - optional standalone `user` line (with up to 2 blank lines following)
 * - `The following is a <SYSTEM_MESSAGE> not actually sent by the user.` (optionally followed on
 *   the same line by `It is provided by the system...`)
 * - up to 2 blank lines followed by a standalone `<SYSTEM_MESSAGE>` line
 * - body discarded with O(1) memory until a standalone `</SYSTEM_MESSAGE>` line or stream end
 *
 * It also removes made-up user turns: an optional role line, a `<USER_REQUEST>` block and an
 * `<ADDITIONAL_METADATA>` block that starts with agy's time line, or that metadata block alone.
 * Their text is held, up to a cap, until the whole structure is proven. When it is not, the text
 * is scanned again as ordinary reply text and released. A turn still open at the end is dropped.
 */
export class AgySystemMessageStripper {
  // CommonMark fenced code block state (synchronized with visible non-stripped input).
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

  // CommonMark paragraph-scoped inline code span state outside fenced code blocks.
  private inlineCodeLen = 0
  private backtickRun = 0
  private escapeNext = false
  private lineHasNonWs = false

  // Leaked block matcher state.
  private stage: StripStage = 'leading'
  private hold = ''
  /** Length of the leading newline prefix inside `hold` before the candidate header starts. */
  private leadingLen = 0
  /** True when `hold` starts at column 0 (start of message or right after `\n`). */
  private leadingReady = true
  /** True when `hold` carries separator newlines preserved across a stripped block. */
  private discardableLeading = false
  /** True once any non-empty visible text has been emitted in this message block. */
  private hasEmitted = false

  // Sub-state for header matching.
  private userIndex = 0
  private userTrailingSpaces = 0
  private preambleIndex = 0
  private tailPhase: PreambleTailPhase = 'ws'
  private tailWs = 0
  private secondIndex = 0
  private secondRest = 0
  private blankLines = 0
  private blankSpaces = 0
  private tagIndex = 0
  private tagTrailingSpaces = 0
  private sawCr = false

  // Sub-state for discarding the confirmed `<SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>` body.
  private savedLeading = ''
  private closeState: CloseLineState = 'col0'
  private closeIndex = 0
  private closeTrailingSpaces = 0

  // Sub-state for a possible made-up user turn. `hold` keeps what came up to its opening line.
  private role: string = USER_LINE
  private turnPart: TurnPart = 'request'
  /** True when a role line or a removed block right above rules out a mere mention of the tag. */
  private turnCertain = false
  private turnHeaderSeen = false
  private turnBody = ''
  private turnLine = ''
  /** Made-up turns and settings blocks removed since the last drain; outlives `reset`. */
  private removedTurns = 0
  private removedBytes = 0
  // Per-turn accumulators for warning notice thresholding (at most one notice per turn).
  private turnRemovedCount = 0
  private turnRemovedBytes = 0
  private turnHadVisibleReply = false
  private turnNoticeEmitted = false

  /** Returns how many made-up user turns and settings blocks were removed since the last call. */
  takeRemovedTurns(): number {
    return this.takeRemovedStats().count
  }

  /** Returns count and UTF-8 bytes of removed made-up turns and settings blocks, resetting both. */
  takeRemovedStats(): AgyStrippedSummary {
    const stats = { count: this.removedTurns, bytes: this.removedBytes }
    this.removedTurns = 0
    this.removedBytes = 0
    return stats
  }

  /** Resets streaming state and per-turn counters for a fresh prompt turn. */
  beginTurn(): void {
    this.reset()
    this.removedTurns = 0
    this.removedBytes = 0
    this.turnRemovedCount = 0
    this.turnRemovedBytes = 0
    this.turnHadVisibleReply = false
    this.turnNoticeEmitted = false
  }

  /** Marks that this turn produced visible assistant content. */
  noteVisibleOutput(hasContent = true): void {
    if (hasContent) this.turnHadVisibleReply = true
  }

  /** Marks that this turn produced non-whitespace visible assistant text. */
  noteVisibleText(text: string): void {
    if (text.trim() !== '') this.turnHadVisibleReply = true
  }

  /** Commits completed message stats into the turn totals at an in-turn message boundary. */
  commitMessageStats(): AgyStrippedSummary {
    const stats = this.takeRemovedStats()
    this.turnRemovedCount += stats.count
    this.turnRemovedBytes += stats.bytes
    return stats
  }

  /** Discards un-committed current-message stats when a full snapshot replaces the same message. */
  discardMessageStats(): void {
    this.removedTurns = 0
    this.removedBytes = 0
  }

  /**
   * Drains newly stripped stats and returns at most one warning notice per turn when stripping
   * left nothing or exceeded 4 KB. Never emits a notice during replay.
   */
  settleTurn(
    mode: 'end' | 'abort' | 'replay',
    replaying: boolean,
  ): { stats: AgyStrippedSummary; notice: { title: string; description: string } | null } {
    const stats = this.commitMessageStats()
    let notice: { title: string; description: string } | null = null
    if (mode !== 'replay' && !replaying && !this.turnNoticeEmitted) {
      notice = agyStrippedWarningNotice({
        removedCount: this.turnRemovedCount,
        removedBytes: this.turnRemovedBytes,
        hadVisibleReply: this.turnHadVisibleReply,
      })
      if (notice) this.turnNoticeEmitted = true
    }
    if (mode !== 'abort') {
      this.turnRemovedCount = 0
      this.turnRemovedBytes = 0
      this.turnHadVisibleReply = false
      this.turnNoticeEmitted = false
    }
    return { stats, notice }
  }

  private recordRemovedBlock(closingLine: string): void {
    this.removedTurns++
    this.removedBytes +=
      Buffer.byteLength(this.hold.slice(this.leadingLen), 'utf8') +
      Buffer.byteLength(this.turnBody, 'utf8') +
      Buffer.byteLength(closingLine, 'utf8')
  }

  /** Resets fence, inline code, and matcher state for a fresh message block or turn. */
  reset(): void {
    this.fence = null
    this.resetLineFenceState()
    this.lineFenceChar = '`'
    this.resetInlineCodeState()
    this.stage = 'leading'
    this.hold = ''
    this.leadingLen = 0
    this.leadingReady = true
    this.discardableLeading = false
    this.hasEmitted = false
    this.resetMatchSubState()
    this.savedLeading = ''
    this.closeState = 'col0'
    this.closeIndex = 0
    this.closeTrailingSpaces = 0
    this.resetTurnState()
  }

  private resetTurnState(): void {
    this.turnPart = 'request'
    this.turnCertain = false
    this.turnHeaderSeen = false
    this.turnBody = ''
    this.turnLine = ''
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
    this.lineHasNonWs = false
  }

  private resetMatchSubState(): void {
    this.userIndex = 0
    this.userTrailingSpaces = 0
    this.preambleIndex = 0
    this.tailPhase = 'ws'
    this.tailWs = 0
    this.secondIndex = 0
    this.secondRest = 0
    this.blankLines = 0
    this.blankSpaces = 0
    this.tagIndex = 0
    this.tagTrailingSpaces = 0
    this.sawCr = false
  }

  private resetToIdle(): void {
    this.stage = 'idle'
    this.hold = ''
    this.leadingLen = 0
    this.leadingReady = false
    this.discardableLeading = false
    this.resetMatchSubState()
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

  private feedInlineCodeChar(ch: string, wasInFence: boolean, nowInFence: boolean): void {
    if (wasInFence || nowInFence) {
      this.resetInlineCodeState()
      return
    }
    if (ch === '\r') {
      this.finishBacktickRun()
      this.escapeNext = false
      return
    }
    if (ch === '\n') {
      this.finishBacktickRun()
      if (!this.lineHasNonWs) {
        // CommonMark: a blank line ends the paragraph, terminating any unclosed code span.
        this.inlineCodeLen = 0
      }
      this.lineHasNonWs = false
      this.escapeNext = false
      return
    }
    if (ch !== ' ' && ch !== '\t') {
      this.lineHasNonWs = true
    }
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

  private isClosingFenceLine(): boolean {
    if (this.fence === null) return false
    return (
      this.lineBlockquotes === this.fence.blockquoteDepth &&
      (this.lineStage === 'close_tail' ||
        (this.lineStage === 'fence_chars' &&
          this.lineFenceChar === this.fence.char &&
          this.lineFenceLen >= this.fence.length))
    )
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
      } else if (this.isClosingFenceLine()) {
        this.fence = null
      }
      this.resetLineFenceState()
      return
    }
    switch (this.lineStage) {
      case 'prefix':
        if (ch === ' ') {
          if (this.lineAfterBq) {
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
      if (this.stage === 'in_block') {
        this.processInBlockChar(ch)
        continue
      }
      if (this.stage === 'turn_body') {
        out += this.processTurnChar(ch)
        continue
      }
      const wasInFence = this.fence !== null
      this.feedFenceChar(ch)
      const nowInFence = this.fence !== null
      this.feedInlineCodeChar(ch, wasInFence, nowInFence)
      const inInlineCode =
        this.inlineCodeLen > 0 || this.backtickRun > 0 || this.lineStage === 'info'
      const emitted = this.processChar(ch, nowInFence, inInlineCode)
      if (emitted !== '') {
        this.hasEmitted = true
        out += emitted
      }
    }
    return out
  }

  private trimLeading(): string {
    if (this.discardableLeading || this.hold.length <= MAX_HELD_NEWLINE_CHARS) return ''
    const keep = this.hold.endsWith('\r\n') ? 2 : 1
    const cut = this.hold.length - keep
    if (cut <= 0) return ''
    const flushed = this.hold.slice(0, cut)
    this.hold = this.hold.slice(cut)
    this.hasEmitted = true
    return flushed
  }

  private mismatchAtLineStart(ch: string, inFence: boolean, inInlineCode: boolean): string {
    const { prefix, newlines } = splitTrailingNewlines(this.hold)
    if (prefix !== '') this.hasEmitted = true
    this.resetMatchSubState()
    this.stage = 'leading'
    this.hold = newlines
    this.leadingLen = 0
    this.discardableLeading = false
    this.leadingReady = true
    return prefix + this.processChar(ch, inFence, inInlineCode)
  }

  private mismatchMidLine(ch: string, inFence: boolean, inInlineCode: boolean): string {
    const flushed = this.hold
    if (flushed !== '') this.hasEmitted = true
    this.resetToIdle()
    return flushed + this.processChar(ch, inFence, inInlineCode)
  }

  /** Resumes clean state right after a removed block, keeping the separator that led it. */
  private resumeAfterBlock(leading: string): void {
    this.resetLineFenceState()
    this.resetInlineCodeState()
    this.resetMatchSubState()
    this.stage = 'leading'
    this.hold = leading
    this.leadingLen = 0
    this.leadingReady = true
    this.discardableLeading = true
  }

  private startTurnTag(ch: string): void {
    this.turnCertain = this.discardableLeading || this.hold.length > this.leadingLen
    this.hold += ch
    this.turnLine = ch
    this.sawCr = false
    this.stage = 'turn_open'
  }

  /** Reads one character after a turn's opening line, returning text only when it is no turn. */
  private processTurnChar(ch: string): string {
    this.turnLine += ch
    const matches = ch === '\n' ? this.endTurnLine() : this.fitsTurnLine()
    if (this.stage !== 'turn_body') return ''
    if (!matches || this.turnBody.length + this.turnLine.length > MAX_HELD_TURN_CHARS) {
      return this.releaseTurn()
    }
    return ''
  }

  /** Whether the unfinished line can still belong to a made-up turn. */
  private fitsTurnLine(): boolean {
    const line = this.turnLine
    if (this.turnPart === 'gap') {
      return (
        line.length <= METADATA_OPEN.length + MAX_LINE_TRAILING_SPACES + 1 &&
        (line.trim() === '' || METADATA_OPEN.startsWith(line) || isTagLine(line, METADATA_OPEN))
      )
    }
    if (this.turnPart === 'metadata' && !this.turnHeaderSeen) {
      if (line === METADATA_HEADER) {
        this.turnHeaderSeen = true
        return true
      }
      return (
        METADATA_HEADER.startsWith(line) ||
        (line.length <= MAX_LINE_TRAILING_SPACES && line.trim() === '')
      )
    }
    return true
  }

  /** Takes a finished line in, and closes the turn at the end of its metadata. */
  private endTurnLine(): boolean {
    const line = this.turnLine
    if (this.turnPart === 'gap') {
      if (isTagLine(line, METADATA_OPEN)) this.turnPart = 'metadata'
      else if (line.trim() !== '') return false
    } else {
      // Neither block nests, so another opening line means this one was only mentioned.
      if (isTurnOpenLine(line)) return false
      if (this.turnPart === 'request') {
        if (isTagLine(line, REQUEST_CLOSE)) this.turnPart = 'gap'
      } else if (this.turnPart === 'settings') {
        if (isTagLine(line, SETTINGS_CLOSE)) {
          this.recordRemovedBlock(line)
          this.resetTurnState()
          this.resumeAfterBlock(this.hasEmitted ? this.hold.slice(0, this.leadingLen) : '')
          return true
        }
      } else if (!this.turnHeaderSeen) {
        if (line.trim() !== '') return false
      } else if (isTagLine(line, METADATA_CLOSE)) {
        this.recordRemovedBlock(line)
        this.resetTurnState()
        this.resumeAfterBlock(this.hasEmitted ? this.hold.slice(0, this.leadingLen) : '')
        return true
      }
    }
    this.turnBody += line
    this.turnLine = ''
    return true
  }

  /** Lets go of text that is no made-up turn, scanning what followed its opening line again. */
  private releaseTurn(): string {
    const { prefix, newlines } = splitTrailingNewlines(this.hold)
    const rest = this.turnBody + this.turnLine
    this.resetTurnState()
    this.resetMatchSubState()
    this.hasEmitted = true
    this.stage = 'leading'
    this.hold = newlines
    this.leadingLen = 0
    this.leadingReady = true
    this.discardableLeading = false
    return prefix + this.push(rest)
  }

  /** Settles a turn the text ends in: an open one is dropped, a mere mention of a tag is kept. */
  private settleOpenTurn(mode: 'end' | 'abort' | 'replay'): string {
    const certain = this.turnCertain || mode === 'abort'
    if (this.stage === 'turn_open') {
      if (certain && isTurnOpenLine(this.turnLine)) {
        this.removedTurns++
        this.removedBytes += Buffer.byteLength(this.hold.slice(this.leadingLen), 'utf8')
      } else {
        return this.hold
      }
      return ''
    }
    const nested = this.turnPart !== 'gap' && isTurnOpenLine(this.turnLine)
    const empty = this.turnBody.trim() === '' && this.turnLine.trim() === ''
    if (nested || (empty && !certain)) return this.releaseTurn() + this.finish(mode)
    this.recordRemovedBlock(this.turnLine)
    return ''
  }

  private processInBlockChar(ch: string): void {
    if (ch === '\n') {
      if (this.closeState === 'trailing_ws') {
        // Standalone `</SYSTEM_MESSAGE>` closed the leaked block; resume clean state.
        this.resumeAfterBlock(this.savedLeading)
        this.savedLeading = ''
        this.closeState = 'col0'
        this.closeIndex = 0
        this.closeTrailingSpaces = 0
        return
      }
      this.closeState = 'col0'
      this.closeIndex = 0
      this.closeTrailingSpaces = 0
      this.sawCr = false
      return
    }

    switch (this.closeState) {
      case 'other':
        return
      case 'col0':
        if (ch === CLOSE_TAG[0]) {
          this.closeState = 'matching'
          this.closeIndex = 1
        } else {
          this.closeState = 'other'
        }
        return
      case 'matching':
        if (ch === CLOSE_TAG[this.closeIndex]) {
          this.closeIndex++
          if (this.closeIndex === CLOSE_TAG.length) {
            this.closeState = 'trailing_ws'
            this.closeTrailingSpaces = 0
            this.sawCr = false
          }
        } else {
          this.closeState = 'other'
        }
        return
      case 'trailing_ws':
        if (
          !this.sawCr &&
          (ch === ' ' || ch === '\t') &&
          this.closeTrailingSpaces < MAX_LINE_TRAILING_SPACES
        ) {
          this.closeTrailingSpaces++
        } else if (!this.sawCr && ch === '\r') {
          this.sawCr = true
        } else {
          this.closeState = 'other'
        }
        return
    }
  }

  private processChar(ch: string, inFence: boolean, inInlineCode: boolean): string {
    switch (this.stage) {
      case 'idle':
        if (ch === '\n') {
          if (!inFence && !inInlineCode) {
            this.stage = 'leading'
            this.hold = '\n'
            this.leadingLen = 0
            this.leadingReady = true
            this.discardableLeading = false
            return ''
          }
          return ch
        }
        if (ch === '\r') {
          // Also hold `\r` on a closing fence line so CRLF closing fences leave no stray `\r`.
          if ((!inFence && !inInlineCode) || this.isClosingFenceLine()) {
            this.stage = 'leading'
            this.hold = '\r'
            this.leadingLen = 0
            this.leadingReady = false
            this.discardableLeading = false
            return ''
          }
          return ch
        }
        return ch

      case 'leading':
        if (ch === '\n') {
          if (inFence) {
            const flushed = this.hold
            this.resetToIdle()
            return flushed + ch
          }
          if (this.discardableLeading) {
            if (this.hasEmitted && !hasDoubleNewline(this.hold)) {
              this.hold += '\n'
            }
            this.leadingReady = true
            return ''
          }
          this.hold += '\n'
          this.leadingReady = true
          return this.trimLeading()
        }
        if (ch === '\r') {
          if (inFence && !this.isClosingFenceLine()) {
            const flushed = this.hold
            this.resetToIdle()
            return flushed + ch
          }
          if (this.discardableLeading) {
            if (this.hasEmitted && !hasDoubleNewline(this.hold) && !this.hold.endsWith('\r')) {
              this.hold += '\r'
            }
            this.leadingReady = false
            return ''
          }
          if (this.hold.endsWith('\r')) {
            const flushed = this.hold
            if (flushed !== '') this.hasEmitted = true
            this.hold = '\r'
            this.leadingReady = false
            return flushed
          }
          this.hold += '\r'
          this.leadingReady = false
          return this.trimLeading()
        }
        if (this.leadingReady && !inFence && !inInlineCode) {
          if (ch === '<') {
            this.leadingLen = this.hold.length
            this.startTurnTag(ch)
            return ''
          }
          const role = TURN_ROLES.find((name) => name[0] === ch)
          if (role !== undefined) {
            this.role = role
            this.leadingLen = this.hold.length
            this.hold += ch
            this.stage = 'user_prefix'
            this.userIndex = 1
            this.userTrailingSpaces = 0
            this.sawCr = false
            return ''
          }
          if (ch === PREAMBLE_PREFIX[0]) {
            this.leadingLen = this.hold.length
            this.hold += ch
            this.stage = 'preamble_prefix'
            this.preambleIndex = 1
            return ''
          }
        }
        {
          const flushed = this.hold
          if (flushed !== '') this.hasEmitted = true
          this.resetToIdle()
          return flushed + this.processChar(ch, inFence, inInlineCode)
        }

      case 'user_prefix':
        if (this.userIndex < this.role.length) {
          if (ch === this.role[this.userIndex]) {
            this.hold += ch
            this.userIndex++
            return ''
          }
          return this.mismatchMidLine(ch, inFence, inInlineCode)
        }
        if (
          !this.sawCr &&
          (ch === ' ' || ch === '\t') &&
          this.userTrailingSpaces < MAX_LINE_TRAILING_SPACES
        ) {
          this.hold += ch
          this.userTrailingSpaces++
          return ''
        }
        if (!this.sawCr && ch === '\r') {
          this.hold += ch
          this.sawCr = true
          return ''
        }
        if (ch === '\n') {
          this.hold += ch
          this.stage = 'after_user'
          this.blankLines = 0
          this.blankSpaces = 0
          this.sawCr = false
          return ''
        }
        return this.mismatchMidLine(ch, inFence, inInlineCode)

      case 'after_user':
        // Only `user` heads a `<SYSTEM_MESSAGE>` template; the other names need a turn right below.
        if (this.role !== USER_LINE && ch !== '<') {
          return this.mismatchAtLineStart(ch, inFence, inInlineCode)
        }
        if (
          !this.sawCr &&
          (ch === ' ' || ch === '\t') &&
          this.blankSpaces < MAX_LINE_TRAILING_SPACES
        ) {
          this.hold += ch
          this.blankSpaces++
          return ''
        }
        if (!this.sawCr && ch === '\r') {
          this.hold += ch
          this.sawCr = true
          return ''
        }
        if (ch === '\n') {
          if (this.blankLines < MAX_INTERVENING_BLANK_LINES) {
            this.hold += ch
            this.blankLines++
            this.blankSpaces = 0
            this.sawCr = false
            return ''
          }
          return this.mismatchMidLine(ch, inFence, inInlineCode)
        }
        if (!this.sawCr && this.blankSpaces === 0 && this.blankLines === 0 && ch === '<') {
          this.startTurnTag(ch)
          return ''
        }
        if (!this.sawCr && this.blankSpaces === 0 && ch === PREAMBLE_PREFIX[0]) {
          this.hold += ch
          this.stage = 'preamble_prefix'
          this.preambleIndex = 1
          return ''
        }
        if (!this.sawCr && this.blankSpaces === 0) {
          return this.mismatchAtLineStart(ch, inFence, inInlineCode)
        }
        return this.mismatchMidLine(ch, inFence, inInlineCode)

      case 'preamble_prefix':
        if (ch === PREAMBLE_PREFIX[this.preambleIndex]) {
          this.hold += ch
          this.preambleIndex++
          if (this.preambleIndex === PREAMBLE_PREFIX.length) {
            this.stage = 'preamble_tail'
            this.tailPhase = 'ws'
            this.tailWs = 0
            this.secondIndex = 0
            this.secondRest = 0
            this.sawCr = false
          }
          return ''
        }
        return this.mismatchMidLine(ch, inFence, inInlineCode)

      case 'preamble_tail':
        if (ch === '\n') {
          if (this.tailPhase === 'ws' || this.tailPhase === 'second_rest') {
            this.hold += ch
            this.stage = 'after_preamble'
            this.blankLines = 0
            this.blankSpaces = 0
            this.sawCr = false
            return ''
          }
          return this.mismatchMidLine(ch, inFence, inInlineCode)
        }
        if (this.sawCr) {
          return this.mismatchMidLine(ch, inFence, inInlineCode)
        }
        if (ch === '\r') {
          if (this.tailPhase === 'ws' || this.tailPhase === 'second_rest') {
            this.hold += ch
            this.sawCr = true
            return ''
          }
          return this.mismatchMidLine(ch, inFence, inInlineCode)
        }
        return this.advancePreambleTail(ch, inFence, inInlineCode)

      case 'after_preamble':
        if (
          !this.sawCr &&
          (ch === ' ' || ch === '\t') &&
          this.blankSpaces < MAX_LINE_TRAILING_SPACES
        ) {
          this.hold += ch
          this.blankSpaces++
          return ''
        }
        if (!this.sawCr && ch === '\r') {
          this.hold += ch
          this.sawCr = true
          return ''
        }
        if (ch === '\n') {
          if (this.blankLines < MAX_INTERVENING_BLANK_LINES) {
            this.hold += ch
            this.blankLines++
            this.blankSpaces = 0
            this.sawCr = false
            return ''
          }
          return this.mismatchMidLine(ch, inFence, inInlineCode)
        }
        if (!this.sawCr && this.blankSpaces === 0 && ch === OPEN_TAG[0]) {
          this.hold += ch
          this.stage = 'open_tag_prefix'
          this.tagIndex = 1
          this.tagTrailingSpaces = 0
          this.sawCr = false
          return ''
        }
        if (!this.sawCr && this.blankSpaces === 0) {
          return this.mismatchAtLineStart(ch, inFence, inInlineCode)
        }
        return this.mismatchMidLine(ch, inFence, inInlineCode)

      case 'open_tag_prefix':
        if (this.tagIndex < OPEN_TAG.length) {
          if (ch === OPEN_TAG[this.tagIndex]) {
            this.hold += ch
            this.tagIndex++
            return ''
          }
          return this.mismatchMidLine(ch, inFence, inInlineCode)
        }
        if (
          !this.sawCr &&
          (ch === ' ' || ch === '\t') &&
          this.tagTrailingSpaces < MAX_LINE_TRAILING_SPACES
        ) {
          this.hold += ch
          this.tagTrailingSpaces++
          return ''
        }
        if (!this.sawCr && ch === '\r') {
          this.hold += ch
          this.sawCr = true
          return ''
        }
        if (ch === '\n') {
          this.savedLeading = this.hasEmitted ? this.hold.slice(0, this.leadingLen) : ''
          this.hold = ''
          this.leadingLen = 0
          this.discardableLeading = false
          this.resetMatchSubState()
          this.stage = 'in_block'
          this.closeState = 'col0'
          this.closeIndex = 0
          this.closeTrailingSpaces = 0
          return ''
        }
        return this.mismatchMidLine(ch, inFence, inInlineCode)

      case 'turn_open': {
        const line = this.turnLine + ch
        const fits =
          REQUEST_OPEN.startsWith(line) ||
          METADATA_OPEN.startsWith(line) ||
          SETTINGS_OPEN.startsWith(line) ||
          (!this.sawCr &&
            line.length <= MAX_TURN_OPEN_LEN + MAX_LINE_TRAILING_SPACES &&
            isTurnOpenLine(line))
        if (ch !== '\n') {
          if (!fits) return this.mismatchMidLine(ch, inFence, inInlineCode)
          this.hold += ch
          this.turnLine = line
          this.sawCr = ch === '\r'
          return ''
        }
        if (!isTurnOpenLine(this.turnLine)) return this.mismatchMidLine(ch, inFence, inInlineCode)
        this.hold += ch
        this.turnPart = isTagLine(this.turnLine, REQUEST_OPEN)
          ? 'request'
          : isTagLine(this.turnLine, METADATA_OPEN)
            ? 'metadata'
            : 'settings'
        this.turnLine = ''
        this.stage = 'turn_body'
        return ''
      }

      case 'in_block':
        this.processInBlockChar(ch)
        return ''
      case 'turn_body':
        return this.processTurnChar(ch)
    }
  }

  private advancePreambleTail(ch: string, inFence: boolean, inInlineCode: boolean): string {
    switch (this.tailPhase) {
      case 'ws':
        if ((ch === ' ' || ch === '\t') && this.tailWs < MAX_LINE_TRAILING_SPACES) {
          this.hold += ch
          this.tailWs++
          return ''
        }
        if (this.tailWs > 0 && ch === PREAMBLE_SECOND_PREFIX[0]) {
          this.hold += ch
          this.tailPhase = 'second_prefix'
          this.secondIndex = 1
          return ''
        }
        return this.mismatchMidLine(ch, inFence, inInlineCode)
      case 'second_prefix':
        if (ch === PREAMBLE_SECOND_PREFIX[this.secondIndex]) {
          this.hold += ch
          this.secondIndex++
          if (this.secondIndex === PREAMBLE_SECOND_PREFIX.length) {
            this.tailPhase = 'second_rest'
            this.secondRest = 0
          }
          return ''
        }
        return this.mismatchMidLine(ch, inFence, inInlineCode)
      case 'second_rest':
        if (ch !== '`' && this.secondRest < MAX_PREAMBLE_SECOND_REST) {
          this.hold += ch
          this.secondRest++
          return ''
        }
        return this.mismatchMidLine(ch, inFence, inInlineCode)
    }
  }

  /**
   * Flushes held non-leaked text at an entry boundary (tool call, messageId switch, background
   * wait, inline warning, or steered turn) without leaking confirmed `<SYSTEM_MESSAGE>` blocks or
   * made-up user turns, and resets state for the next message block.
   */
  flushBoundary(): string {
    let text = ''
    switch (this.stage) {
      case 'idle':
      case 'in_block':
        break
      case 'leading':
        if (!this.discardableLeading) text = this.hold
        break
      case 'open_tag_prefix':
        if (this.tagIndex < OPEN_TAG.length) text = this.hold
        break
      case 'user_prefix':
      case 'after_user':
      case 'preamble_prefix':
      case 'preamble_tail':
      case 'after_preamble':
        text = this.hold
        break
      case 'turn_open':
      case 'turn_body':
        text = this.settleOpenTurn('end')
        break
    }
    this.reset()
    return text
  }

  /**
   * Finalizes held text at turn end (`end`), turn cancellation/error (`abort`), or history replay
   * / subagent end (`replay`). On `abort`, partial headers past the exact preamble signature are
   * discarded rather than leaked; on `end` / `replay`, only confirmed `<SYSTEM_MESSAGE>` blocks
   * and made-up user turns are stripped.
   */
  finish(mode: 'end' | 'abort' | 'replay'): string {
    if (mode === 'abort') {
      let text = ''
      switch (this.stage) {
        case 'idle':
        case 'in_block':
        case 'preamble_tail':
        case 'after_preamble':
        case 'open_tag_prefix':
          break
        case 'leading':
          if (!this.discardableLeading) text = this.hold
          break
        case 'user_prefix':
        case 'after_user':
        case 'preamble_prefix':
          text = this.hold
          break
        case 'turn_open':
        case 'turn_body':
          text = this.settleOpenTurn(mode)
          break
      }
      this.reset()
      return text
    }
    return this.flushBoundary()
  }
}

/**
 * Builds the per-turn warning notice when stripping leaked Antigravity blocks leaves nothing in
 * the turn or removes more than 4 KB of content; returns null for small strips beside real text.
 */
export function agyStrippedWarningNotice(input: {
  removedCount: number
  removedBytes: number
  hadVisibleReply: boolean
}): { title: string; description: string } | null {
  if (input.removedCount <= 0) return null
  const empty = !input.hadVisibleReply
  if (!empty && input.removedBytes <= AGY_STRIPPED_NOTICE_THRESHOLD_BYTES) return null
  return {
    title: t('antigravity.strippedOutput.title'),
    description: t(
      empty
        ? 'antigravity.strippedOutput.emptyDescription'
        : 'antigravity.strippedOutput.largeDescription',
    ),
  }
}

/**
 * Finalizes per-turn stripped statistics, logs removed blocks, and emits at most one thread
 * warning notice when stripping left nothing or exceeded 4 KB (never during replay).
 */
export function reportAgyStrippedTurn(
  stripper: AgySystemMessageStripper,
  mode: 'end' | 'abort' | 'replay',
  sessionId: string,
  target: SessionTarget | undefined,
  log: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void,
  options: { afterAgent?: boolean } = {},
): void {
  const { stats, notice } = stripper.settleTurn(mode, target?.context().replaying === true)
  if (stats.count > 0) {
    log('info', 'agy made-up user turns removed', {
      sessionId,
      count: stats.count,
      bytes: stats.bytes,
    })
  }
  if (notice) {
    applyAgyNotice(target, { severity: 'warning', ...notice }, options)
  }
}

/**
 * Strips leaked upstream Antigravity `<SYSTEM_MESSAGE>` blocks, made-up user turns, and
 * `<USER_SETTINGS_CHANGE>` blocks from a complete Markdown reply using the exact same fence- and
 * inline-code-aware state machine as streaming.
 */
export function stripAgySystemMessage(markdown: string): string {
  const markers = [PREAMBLE_PREFIX, REQUEST_OPEN, METADATA_OPEN, SETTINGS_OPEN]
  if (!markers.some((marker) => markdown.includes(marker))) return markdown
  const stripper = new AgySystemMessageStripper()
  const head = stripper.push(markdown)
  const tail = stripper.finish('end')
  return head + tail
}

// Maths in a reply beyond remark-math's `$$`: `\[...\]` on lines of their own, a single `$` by
// Pandoc's rule, and `\(...\)` or `\[...\]` within a line.

import { restoreTableMathPipeString, TABLE_MATH_PIPE_MASK } from '@shared/markdown-table-math'
import { BLOCKQUOTE_FENCE, closesFence, openingFence } from './code-fence'

/** A micromark character code: a character, a line ending (-5 to -3), a tab (-2, -1) or the end. */
type Code = number | null
type State = (code: Code) => State | undefined

interface Token {
  type: string
  end?: unknown
  contentType?: string
}

interface Effects {
  enter(type: string, fields?: Record<string, unknown>): Token
  exit(type: string): Token
  consume(code: Code): void
  attempt(
    construct: Construct | { tokenize: Construct['tokenize']; partial?: boolean },
    ok: State,
    nok: State,
  ): State
}

interface TokenizeContext {
  events: Array<[string, Token, { sliceSerialize(token: Token, expandTabs?: boolean): string }]>
  parser: {
    lazy: Record<number, boolean>
    constructs: { disable: { null: string[] } }
  }
  now(): { line: number; column: number }
}

interface Construct {
  name: string
  concrete?: boolean
  tokenize: (this: TokenizeContext, effects: Effects, ok: State, nok: State) => State
  resolve?: (events: TokenizeContext['events']) => TokenizeContext['events']
  previous?: (this: TokenizeContext, code: Code) => boolean
}

const DOLLAR = 36
const BACKSLASH = 92
// A formula never runs into a code span: `$5. Use \`$HOME\`` keeps its price and its code.
const BACKTICK = 96

function isLineEnding(code: Code): boolean {
  return code !== null && code < -2
}

function isHorizontalSpace(code: Code): boolean {
  return code === 32 || code === -2 || code === -1
}

function isSpace(code: Code): boolean {
  return isHorizontalSpace(code) || isLineEnding(code)
}

function isDigit(code: Code): boolean {
  return code !== null && code >= 48 && code <= 57
}

function isAsciiLetter(code: Code): boolean {
  return code !== null && ((code >= 65 && code <= 90) || (code >= 97 && code <= 122))
}

function isShellVarStart(code: Code): boolean {
  return isAsciiLetter(code) || code === 95 || code === 123
}

function isShellVarChar(code: Code): boolean {
  return isAsciiLetter(code) || isDigit(code) || code === 95
}

/** Separators that commonly stand between two shell variables without spaces (e.g. `$HOME、$PATH`, `$HOME/$USER`). */
function isShellVarSeparator(code: Code): boolean {
  return (
    code === 44 || // ,
    code === 59 || // ;
    code === 58 || // :
    code === 47 || // /
    code === 40 || // (
    code === 91 || // [
    code === 123 || // {
    code === 61 || // =
    code === 124 || // |
    code === 43 || // +
    code === 0x3001 || // 、
    code === 0xff0c || // ，
    code === 0xff1b || // ；
    code === 0xff1a || // ：
    code === 0xff08 || // （
    code === 0x3010 || // 【
    code === 0x300a // 《
  )
}

function consumeSpaces(effects: Effects, ok: State, type: string, max?: number): State {
  let size = 0
  const start: State = (code) => {
    if (isHorizontalSpace(code) && (max === undefined || size < max)) {
      effects.enter(type)
      return next(code)
    }
    return ok(code)
  }
  const next: State = (code) => {
    if (isHorizontalSpace(code) && (max === undefined || size < max)) {
      effects.consume(code)
      size++
      return next
    }
    effects.exit(type)
    return ok(code)
  }
  return start
}

/** Rewrites an empty matched `mathText` span into plain text tokens so its delimiters stay literal. */
function resolveEmptyMathAsText(events: TokenizeContext['events']): TokenizeContext['events'] {
  const out: TokenizeContext['events'] = []
  for (let i = 1; i < events.length - 1; i++) {
    const event = events[i]!
    const token = event[1]
    if (token.type !== 'lineEnding') token.type = 'data'
    out.push(event)
  }
  return out
}

// Per-parse cache of line spans known to contain no closing `$$` fence of at least `minSize`,
// keeping unclosed `$$` blocks strictly linear even on pathological repeated openers.
const unclosedFlowByParser = new WeakMap<object, { endLine: number; minSize: number }>()

const nonLazyContinuation: {
  tokenize: Construct['tokenize']
  partial: boolean
} = {
  partial: true,
  tokenize(effects, ok, nok) {
    const start: State = (code) => {
      if (code === null) return nok(code)
      effects.enter('lineEnding')
      effects.consume(code)
      effects.exit('lineEnding')
      return lineStart
    }
    const lineStart: State = (code) => (this.parser.lazy[this.now().line] ? nok(code) : ok(code))
    return start
  },
}

/**
 * Display `$$...$$` block math, replacing remark-math's `mathFlow`: requires an explicit closing
 * fence of at least the opening length and at least one non-whitespace body character. Unclosed
 * (including while streaming) and empty blocks fail cleanly so they render as raw source instead
 * of blank boxes or flashing formulas.
 */
const replyMathFlow: Construct = {
  name: 'replyMathFlow',
  concrete: true,
  tokenize(effects, ok, nok) {
    const tail = this.events[this.events.length - 1]
    const initialSize =
      tail && tail[1].type === 'linePrefix' ? tail[2].sliceSerialize(tail[1], true).length : 0
    const startLine = this.now().line
    let sizeOpen = 0
    let hasContent = false

    const failUnclosed: State = (code) => {
      const endLine = this.now().line
      const prev = unclosedFlowByParser.get(this.parser)
      if (
        !prev ||
        endLine > prev.endLine ||
        (endLine === prev.endLine && sizeOpen < prev.minSize)
      ) {
        unclosedFlowByParser.set(this.parser, { endLine, minSize: sizeOpen })
      }
      return nok(code)
    }

    const closingFence: { tokenize: Construct['tokenize']; partial: boolean } = {
      partial: true,
      tokenize: (closeEffects, closeOk, closeNok) => {
        let size = 0
        const beforeSequence: State = (code) => {
          closeEffects.enter('mathFlowFence')
          closeEffects.enter('mathFlowFenceSequence')
          return sequenceClose(code)
        }
        const sequenceClose: State = (code) => {
          if (code === DOLLAR) {
            size++
            closeEffects.consume(code)
            return sequenceClose
          }
          if (size < sizeOpen) return closeNok(code)
          closeEffects.exit('mathFlowFenceSequence')
          return consumeSpaces(closeEffects, afterSequenceClose, 'whitespace')(code)
        }
        const afterSequenceClose: State = (code) => {
          if (code === null || isLineEnding(code)) {
            closeEffects.exit('mathFlowFence')
            return closeOk(code)
          }
          return closeNok(code)
        }
        const maxIndent = this.parser.constructs.disable.null.includes('codeIndented')
          ? undefined
          : 3
        return consumeSpaces(closeEffects, beforeSequence, 'linePrefix', maxIndent)
      },
    }

    const start: State = (code) => {
      effects.enter('mathFlow')
      effects.enter('mathFlowFence')
      effects.enter('mathFlowFenceSequence')
      return sequenceOpen(code)
    }
    const sequenceOpen: State = (code) => {
      if (code === DOLLAR) {
        effects.consume(code)
        sizeOpen++
        return sequenceOpen
      }
      if (sizeOpen < 2) return nok(code)
      const cached = unclosedFlowByParser.get(this.parser)
      if (cached && startLine <= cached.endLine && sizeOpen >= cached.minSize) {
        return nok(code)
      }
      effects.exit('mathFlowFenceSequence')
      return consumeSpaces(effects, metaBefore, 'whitespace')(code)
    }
    const metaBefore: State = (code) => {
      if (code === null || isLineEnding(code)) return metaAfter(code)
      effects.enter('mathFlowFenceMeta')
      effects.enter('chunkString', { contentType: 'string' })
      return meta(code)
    }
    const meta: State = (code) => {
      if (code === null || isLineEnding(code)) {
        effects.exit('chunkString')
        effects.exit('mathFlowFenceMeta')
        return metaAfter(code)
      }
      if (code === DOLLAR) return nok(code)
      effects.consume(code)
      return meta
    }
    const metaAfter: State = (code) => {
      effects.exit('mathFlowFence')
      if (code === null) return failUnclosed(code)
      return effects.attempt(nonLazyContinuation, beforeNonLazyContinuation, failUnclosed)(code)
    }
    const beforeNonLazyContinuation: State = (code) =>
      effects.attempt(closingFence, afterClose, contentStart)(code)
    const afterClose: State = (code) => {
      if (!hasContent) return nok(code)
      effects.exit('mathFlow')
      return ok(code)
    }
    const contentStart: State = (code) =>
      initialSize > 0
        ? consumeSpaces(effects, beforeContentChunk, 'linePrefix', initialSize)(code)
        : beforeContentChunk(code)
    const beforeContentChunk: State = (code) => {
      if (code === null) return failUnclosed(code)
      if (isLineEnding(code)) {
        return effects.attempt(nonLazyContinuation, beforeNonLazyContinuation, failUnclosed)(code)
      }
      effects.enter('mathFlowValue')
      return contentChunk(code)
    }
    const contentChunk: State = (code) => {
      if (code === null || isLineEnding(code)) {
        effects.exit('mathFlowValue')
        return beforeContentChunk(code)
      }
      if (!isHorizontalSpace(code)) hasContent = true
      effects.consume(code)
      return contentChunk
    }
    return start
  },
}

/**
 * Inline `$$...$$` (or longer equal-length `$` runs), replacing remark-math's `mathText`.
 * Matches closed runs with non-whitespace content as formulas; closed whitespace-only pairs such
 * as `$$ $$` are consumed whole as plain text so they never render blank or pair their closing
 * `$$` with a later formula.
 */
const doubleDollar: Construct = {
  name: 'replyMathDoubleDollar',
  previous(code) {
    return code !== DOLLAR || this.events[this.events.length - 1]?.[1].type === 'characterEscape'
  },
  tokenize(effects, ok, nok) {
    let sizeOpen = 0
    let size = 0
    let token: Token
    const start: State = (code) => {
      effects.enter('mathText')
      effects.enter('mathTextSequence')
      return sequenceOpen(code)
    }
    const sequenceOpen: State = (code) => {
      if (code === DOLLAR) {
        effects.consume(code)
        sizeOpen++
        return sequenceOpen
      }
      if (sizeOpen < 2) return nok(code)
      effects.exit('mathTextSequence')
      return between(code)
    }
    const between: State = (code) => {
      if (code === null) return nok(code)
      if (code === DOLLAR) {
        token = effects.enter('mathTextSequence')
        size = 0
        return sequenceClose(code)
      }
      if (isHorizontalSpace(code)) {
        effects.enter('space')
        effects.consume(code)
        effects.exit('space')
        return between
      }
      if (isLineEnding(code)) {
        effects.enter('lineEnding')
        effects.consume(code)
        effects.exit('lineEnding')
        return between
      }
      effects.enter('mathTextData')
      return data(code)
    }
    const data: State = (code) => {
      if (code === null || code === DOLLAR || isSpace(code)) {
        effects.exit('mathTextData')
        return between(code)
      }
      effects.consume(code)
      return data
    }
    const sequenceClose: State = (code) => {
      if (code === DOLLAR) {
        effects.consume(code)
        size++
        return sequenceClose
      }
      if (size === sizeOpen) {
        effects.exit('mathTextSequence')
        effects.exit('mathText')
        return ok(code)
      }
      token.type = 'mathTextData'
      return data(code)
    }
    return start
  },
  resolve(events) {
    let hasData = false
    for (let i = 3; i < events.length - 3; i += 2) {
      if (events[i]![1].type === 'mathTextData') {
        hasData = true
        break
      }
    }
    if (!hasData) return resolveEmptyMathAsText(events)

    let tailExitIndex = events.length - 4
    let headEnterIndex = 3
    if (
      (events[headEnterIndex]![1].type === 'lineEnding' ||
        events[headEnterIndex]![1].type === 'space') &&
      (events[tailExitIndex]![1].type === 'lineEnding' ||
        events[tailExitIndex]![1].type === 'space')
    ) {
      events[tailExitIndex]![1].type = 'mathTextPadding'
      events[headEnterIndex]![1].type = 'mathTextPadding'
      headEnterIndex += 2
      tailExitIndex -= 2
    }

    let index = headEnterIndex - 1
    let enter: number | undefined
    tailExitIndex++
    while (++index <= tailExitIndex) {
      if (enter === undefined) {
        if (index !== tailExitIndex && events[index]![1].type !== 'lineEnding') enter = index
      } else if (index === tailExitIndex || events[index]![1].type === 'lineEnding') {
        events[enter]![1].type = 'mathTextData'
        if (index !== enter + 2) {
          events[enter]![1].end = events[index - 1]![1].end
          events.splice(enter + 2, index - enter - 2)
          tailExitIndex -= index - enter - 2
          index = enter + 2
        }
        enter = undefined
      }
    }
    return events
  },
}

/**
 * `$tex$` by Pandoc's rule, so prices stay text: the opening `$` is followed by a non-space, the
 * closing one follows a non-space and comes before no digit. remark-math's single `$` takes
 * `$5 to $10` as a formula, so it stays off and this construct reads the single `$` instead.
 * Its tokens are remark-math's, which builds the formula from them.
 */
const singleDollar: Construct = {
  name: 'mathTextSingleDollar',
  previous(code) {
    return code !== DOLLAR || this.events[this.events.length - 1]?.[1].type === 'characterEscape'
  },
  tokenize(effects, ok, nok) {
    let afterSpace = false
    let afterSeparator = false
    // Track whether the body so far is a bare shell identifier (`HOME`) or braced (`{HOME}`).
    let identState: 'init' | 'ident' | 'braceOpen' | 'braceIdent' | 'braceClosed' | 'other' = 'init'
    let identLen = 0
    const advanceIdent = (code: Code) => {
      if (identState === 'init') {
        if (code === 123) {
          identState = 'braceOpen'
        } else if (isAsciiLetter(code) || code === 95) {
          identState = 'ident'
          identLen = 1
        } else {
          identState = 'other'
        }
      } else if (identState === 'ident') {
        if (isShellVarChar(code)) identLen++
        else identState = 'other'
      } else if (identState === 'braceOpen') {
        if (isAsciiLetter(code) || code === 95) {
          identState = 'braceIdent'
          identLen = 1
        } else {
          identState = 'other'
        }
      } else if (identState === 'braceIdent') {
        if (code === 125) identState = 'braceClosed'
        else if (isShellVarChar(code)) identLen++
        else identState = 'other'
      } else {
        identState = 'other'
      }
    }
    const start: State = (code) => {
      effects.enter('mathText')
      effects.enter('mathTextSequence')
      effects.consume(code)
      effects.exit('mathTextSequence')
      return open
    }
    const open: State = (code) => {
      // `$$` is remark-math's.
      if (code === null || code === DOLLAR || code === BACKTICK || isSpace(code)) return nok(code)
      effects.enter('mathTextData')
      return data(code)
    }
    const data: State = (code) => {
      if (code === null || code === BACKTICK) return nok(code)
      if (code === DOLLAR) {
        if (afterSpace) return nok(code)
        effects.exit('mathTextData')
        effects.enter('mathTextSequence')
        effects.consume(code)
        effects.exit('mathTextSequence')
        effects.exit('mathText')
        return close
      }
      if (isLineEnding(code)) {
        effects.exit('mathTextData')
        effects.enter('lineEnding')
        effects.consume(code)
        effects.exit('lineEnding')
        afterSpace = true
        afterSeparator = false
        identState = 'other'
        return lineStart
      }
      afterSpace = isSpace(code)
      afterSeparator = isShellVarSeparator(code)
      advanceIdent(code)
      effects.consume(code)
      return code === BACKSLASH ? escaped : data
    }
    const escaped: State = (code) => {
      if (code === null || code === BACKTICK || isLineEnding(code)) return data(code)
      afterSpace = isSpace(code)
      afterSeparator = false
      identState = 'other'
      effects.consume(code)
      return data
    }
    const lineStart: State = (code) => {
      if (code === null || code === DOLLAR || code === BACKTICK) return nok(code)
      if (isLineEnding(code)) {
        effects.enter('lineEnding')
        effects.consume(code)
        effects.exit('lineEnding')
        return lineStart
      }
      effects.enter('mathTextData')
      return data(code)
    }
    const close: State = (code) => {
      if (isDigit(code)) return nok(code)
      const isShellBody = (identState === 'ident' && identLen >= 2) || identState === 'braceClosed'
      if (isShellVarStart(code) && (afterSeparator || isShellBody)) return nok(code)
      return ok(code)
    }
    return start
  },
}

/**
 * `\(tex\)` or `\[tex\]` within a line, read before `\(` would be an escaped parenthesis. A
 * `\[...\]` on lines of its own was made a `$$` block before parsing (fenceBracketMath). Closed
 * whitespace-only pairs such as `\( \)` stay literal raw text instead of rendering blank.
 */
const backslashPair: Construct = {
  name: 'mathTextBackslash',
  tokenize(effects, ok, nok) {
    let closer = 0
    let sequence: Token | null = null
    const start: State = (code) => {
      effects.enter('mathText')
      effects.enter('mathTextSequence')
      effects.consume(code)
      return opener
    }
    const opener: State = (code) => {
      if (code !== 40 && code !== 91) return nok(code)
      closer = code === 40 ? 41 : 93
      effects.consume(code)
      effects.exit('mathTextSequence')
      return between
    }
    const between: State = (code) => {
      if (code === null || code === BACKTICK) return nok(code)
      if (code === BACKSLASH) {
        sequence = effects.enter('mathTextSequence')
        effects.consume(code)
        return sequenceEnd
      }
      if (isHorizontalSpace(code)) {
        effects.enter('space')
        effects.consume(code)
        effects.exit('space')
        return between
      }
      if (isLineEnding(code)) {
        effects.enter('lineEnding')
        effects.consume(code)
        effects.exit('lineEnding')
        return between
      }
      effects.enter('mathTextData')
      return data(code)
    }
    const data: State = (code) => {
      if (code === null || code === BACKSLASH || code === BACKTICK || isSpace(code)) {
        effects.exit('mathTextData')
        return between(code)
      }
      effects.consume(code)
      return data
    }
    const sequenceEnd: State = (code) => {
      if (code === closer) {
        effects.consume(code)
        effects.exit('mathTextSequence')
        effects.exit('mathText')
        return ok
      }
      // Not the end: the backslash and what it escapes are part of the formula.
      sequence!.type = 'mathTextData'
      if (code === null || code === BACKTICK || isLineEnding(code)) {
        effects.exit('mathTextData')
        return between(code)
      }
      effects.consume(code)
      effects.exit('mathTextData')
      return between
    }
    return start
  },
  resolve(events) {
    let hasData = false
    for (let i = 3; i < events.length - 3; i += 2) {
      if (events[i]![1].type === 'mathTextData') {
        hasData = true
        break
      }
    }
    if (!hasData) return resolveEmptyMathAsText(events)
    for (let i = 3; i < events.length - 3; i += 2) {
      if (events[i]![1].type === 'space') events[i]![1].type = 'mathTextData'
    }
    return events
  },
}

/** The remark plugin: after remark-math, whose tokens these constructs make. */
export function replyMath(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: unknown[] }
  ;(data.micromarkExtensions ??= []).push({
    disable: { null: ['mathFlow', 'mathText'] },
    flow: { [DOLLAR]: replyMathFlow },
    text: { [DOLLAR]: [doubleDollar, singleDollar], [BACKSLASH]: backslashPair },
  })
}

interface MathPipeNode {
  type?: string
  value?: unknown
  children?: MathPipeNode[]
  data?: {
    hChildren?: Array<{ type?: string; value?: unknown }>
  }
}

/**
 * Remark plugin that restores `TABLE_MATH_PIPE_MASK` placeholders back to literal `|` after GFM
 * table splitting and math tokenization have finished. Updates both mdast `value` and
 * `data.hChildren` (which `remark-rehype` reads for `inlineMath` nodes).
 */
export function restoreTableMathPipes() {
  const visit = (node: MathPipeNode): void => {
    if (typeof node.value === 'string' && node.value.includes(TABLE_MATH_PIPE_MASK)) {
      node.value = restoreTableMathPipeString(node.value)
    }
    const hChildren = node.data?.hChildren
    if (Array.isArray(hChildren)) {
      for (const child of hChildren) {
        if (typeof child.value === 'string' && child.value.includes(TABLE_MATH_PIPE_MASK)) {
          child.value = restoreTableMathPipeString(child.value)
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child)
    }
  }
  return visit
}

// A `\[` that starts a line, after any quote markers and a list item's marker.
const OPEN = /^((?:[ \t]*>)*[ \t]*)((?:[-*+]|\d{1,9}[.)])[ \t]+)?\\\[/
const LIST_ITEM = /^(?:[ \t]*>)*[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/
const ONLY_PREFIX = /^(?:[ \t]*>)*[ \t]*$/
const CLOSE = '\\]'

function indentOf(line: string): number {
  let width = 0
  for (const char of line) {
    if (char === ' ') width += 1
    else if (char === '\t') width += 4 - (width % 4)
    else break
  }
  return width
}

/** Incremental scan state up to the last settled newline boundary. */
export interface BracketMathState {
  input: string
  live: boolean
  output: string
  /** True once `\[` has appeared and the scanner tracks fences/lists/blanks across chunks. */
  active: boolean
  settledInput: string
  settledOutput: string
  fence: string | null
  inList: boolean
  blankBefore: boolean
}

function scanBracketMath(
  tail: string,
  initialFence: string | null,
  initialInList: boolean,
  initialBlankBefore: boolean,
): {
  tailOut: string
  settledEnd: number
  settledTailOut: string
  settledFence: string | null
  settledInList: boolean
  settledBlankBefore: boolean
} {
  const lines = tail.split(/(?<=\n)/)
  let tailOut = ''
  let fence = initialFence
  let inList = initialInList
  let blankBefore = initialBlankBefore
  let consumed = 0
  let canSettle = true
  let settledEnd = 0
  let settledTailOut = ''
  let settledFence = initialFence
  let settledInList = initialInList
  let settledBlankBefore = initialBlankBefore

  const settle = () => {
    settledEnd = consumed
    settledTailOut = tailOut
    settledFence = fence
    settledInList = inList
    settledBlankBefore = blankBefore
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const body = line.replace(/\r?\n$/, '')
    if (fence !== null) {
      tailOut += line
      consumed += line.length
      if (closesFence(body, fence, BLOCKQUOTE_FENCE)) {
        fence = null
      }
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }
    const fenceOpen = openingFence(body, BLOCKQUOTE_FENCE)
    if (fenceOpen !== null) {
      fence = fenceOpen
      tailOut += line
      consumed += line.length
      blankBefore = false
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }
    const blank = body.trim() === ''
    if (!blank) {
      if (LIST_ITEM.test(body)) inList = true
      else if (indentOf(body) === 0 && blankBefore) inList = false
    }
    const open = OPEN.exec(body)
    const indentedCode = blankBefore && !inList && indentOf(body) >= 4
    blankBefore = blank
    if (!open || indentedCode) {
      tailOut += line
      consumed += line.length
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }
    const block = bracketBlock(lines, i, open)
    if (block === null) {
      tailOut += line
      consumed += line.length
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }
    if (!block.closed) {
      canSettle = false
      tailOut += line
      consumed += line.length
      continue
    }
    tailOut += block.text
    for (let j = i; j <= block.end; j++) consumed += lines[j]!.length
    const endLine = lines[block.end]!
    i = block.end
    blankBefore = false
    // Only settle a closed block once its closing line ends with `\n`, otherwise trailing non-space
    // characters appended on the next chunk could invalidate the block.
    if (canSettle && endLine.endsWith('\n')) settle()
  }

  return {
    tailOut,
    settledEnd,
    settledTailOut,
    settledFence,
    settledInList,
    settledBlankBefore,
  }
}

/**
 * Incremental version of `fenceBracketMath`: reuses the settled prefix from `previous` while
 * `markdown` only grows, scanning only the unsettled tail on each streaming frame.
 */
export function fenceBracketMathIncremental(
  markdown: string,
  live: boolean,
  previous?: BracketMathState,
  trustedAppend = false,
): BracketMathState {
  if (previous && previous.input === markdown && previous.live === live) return previous

  if (
    previous &&
    !previous.active &&
    markdown.length >= previous.input.length &&
    (trustedAppend || markdown.startsWith(previous.input))
  ) {
    // Rewind 1 char so `\[` split across chunk boundaries (`\` + `[`) is still caught.
    const probeStart = Math.max(0, previous.input.length - 1)
    if (markdown.indexOf('\\[', probeStart) === -1) {
      return {
        input: markdown,
        live,
        output: markdown,
        active: false,
        settledInput: '',
        settledOutput: '',
        fence: null,
        inList: false,
        blankBefore: true,
      }
    }
  }

  if (
    previous &&
    previous.active &&
    previous.settledInput.length > 0 &&
    markdown.length >= previous.settledInput.length &&
    (trustedAppend || markdown.startsWith(previous.settledInput))
  ) {
    const baseOffset = previous.settledInput.length
    const tail = markdown.slice(baseOffset)
    const { tailOut, settledEnd, settledTailOut, settledFence, settledInList, settledBlankBefore } =
      scanBracketMath(tail, previous.fence, previous.inList, previous.blankBefore)
    const output = previous.settledOutput + tailOut
    if (!live) {
      return {
        input: markdown,
        live,
        output,
        active: true,
        settledInput: '',
        settledOutput: '',
        fence: null,
        inList: false,
        blankBefore: true,
      }
    }
    const settledInput =
      settledEnd > 0 ? markdown.slice(0, baseOffset + settledEnd) : previous.settledInput
    const settledOutput =
      settledEnd > 0 ? previous.settledOutput + settledTailOut : previous.settledOutput
    return {
      input: markdown,
      live,
      output,
      active: true,
      settledInput,
      settledOutput,
      fence: settledEnd > 0 ? settledFence : previous.fence,
      inList: settledEnd > 0 ? settledInList : previous.inList,
      blankBefore: settledEnd > 0 ? settledBlankBefore : previous.blankBefore,
    }
  }

  if (!markdown.includes('\\[')) {
    return {
      input: markdown,
      live,
      output: markdown,
      active: false,
      settledInput: '',
      settledOutput: '',
      fence: null,
      inList: false,
      blankBefore: true,
    }
  }

  const { tailOut, settledEnd, settledTailOut, settledFence, settledInList, settledBlankBefore } =
    scanBracketMath(markdown, null, false, true)
  return {
    input: markdown,
    live,
    output: tailOut,
    active: true,
    settledInput: live && settledEnd > 0 ? markdown.slice(0, settledEnd) : '',
    settledOutput: live && settledEnd > 0 ? settledTailOut : '',
    fence: live && settledEnd > 0 ? settledFence : null,
    inList: live && settledEnd > 0 ? settledInList : false,
    blankBefore: live && settledEnd > 0 ? settledBlankBefore : true,
  }
}

/**
 * Writes each closed, non-empty `\[...\]` that starts a line and ends one as a `$$` block, the
 * form the renderer splits and parses as one formula: Markdown would take `\[` as an escaped
 * bracket and the lines between as text, and a line in it starting with `+` or `-` as a list.
 * Code blocks, indented code, empty pairs, and unclosed streaming `\[` blocks stay as written so
 * nothing renders blank or flashes mid-stream.
 */
export function fenceBracketMath(markdown: string, live: boolean): string {
  return fenceBracketMathIncremental(markdown, live).output
}

/** The `$$` block for the `\[` on `lines[start]`, or null when empty or its first `\]` ends no line. */
function bracketBlock(
  lines: string[],
  start: number,
  open: RegExpExecArray,
): { text: string; end: number; closed: boolean } | null {
  const [opener, quote, marker = ''] = open as unknown as [string, string, string | undefined]
  // Lines added to the block keep its quote markers and line up with the list item's text.
  const prefix = quote + ' '.repeat(marker.length)
  const first = lines[start]!
  const firstEnd = first.endsWith('\n') ? (first.endsWith('\r\n') ? '\r\n' : '\n') : ''
  let text = `${quote}${marker}$$\n`
  let rest = first.slice(opener.length, first.length - firstEnd.length)
  let eol = firstEnd
  let hasContent = false
  for (let j = start; j < lines.length; j++) {
    if (j > start) {
      const line = lines[j]!
      eol = line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : ''
      rest = line.slice(0, line.length - eol.length)
    }
    const at = rest.indexOf(CLOSE)
    if (at === -1) {
      if (!ONLY_PREFIX.test(rest)) hasContent = true
      if (j > start || rest.trim() !== '') text += `${j > start ? '' : prefix}${rest}${eol || ''}`
      if (!eol) text += '\n'
      continue
    }
    if (rest.slice(at + CLOSE.length).trim() !== '') return null
    const before = rest.slice(0, at)
    if (ONLY_PREFIX.test(before)) {
      if (!hasContent) return null
      text += j > start ? `${before}$$${eol}` : `${prefix}$$${eol}`
    } else {
      text += `${j > start ? '' : prefix}${before}\n${prefix}$$${eol}`
    }
    return { text, end: j, closed: true }
  }
  return { text, end: lines.length - 1, closed: false }
}

// Maths in a reply beyond remark-math's `$$`: `\[...\]` on lines of their own, a single `$` by
// Pandoc's rule, and `\(...\)` or `\[...\]` within a line.

import { restoreTableMathPipeString, TABLE_MATH_PIPE_MASK } from '@shared/markdown-table-math'
import { BLOCKQUOTE_FENCE, closesFence, openingFence } from './code-fence'

/** A micromark character code: a character, a line ending (-5 to -3), a tab (-2, -1) or the end. */
type Code = number | null
type State = (code: Code) => State | undefined

interface Effects {
  enter(type: string): { type: string }
  exit(type: string): unknown
  consume(code: Code): void
}

interface TokenizeContext {
  events: Array<[string, { type: string }, unknown]>
}

interface Construct {
  name: string
  tokenize: (this: TokenizeContext, effects: Effects, ok: State, nok: State) => State
  previous?: (this: TokenizeContext, code: Code) => boolean
}

const DOLLAR = 36
const BACKSLASH = 92
// A formula never runs into a code span: `$5. Use \`$HOME\`` keeps its price and its code.
const BACKTICK = 96

function isLineEnding(code: Code): boolean {
  return code !== null && code < -2
}

function isSpace(code: Code): boolean {
  return code === 32 || code === -2 || code === -1 || isLineEnding(code)
}

function isDigit(code: Code): boolean {
  return code !== null && code >= 48 && code <= 57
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
        return lineStart
      }
      afterSpace = isSpace(code)
      effects.consume(code)
      return code === BACKSLASH ? escaped : data
    }
    const escaped: State = (code) => {
      if (code === null || code === BACKTICK || isLineEnding(code)) return data(code)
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
    const close: State = (code) => (isDigit(code) ? nok(code) : ok(code))
    return start
  },
}

/**
 * `\(tex\)` or `\[tex\]` within a line, read before `\(` would be an escaped parenthesis. A
 * `\[...\]` on lines of its own was made a `$$` block before parsing (fenceBracketMath).
 */
const backslashPair: Construct = {
  name: 'mathTextBackslash',
  tokenize(effects, ok, nok) {
    let closer = 0
    let empty = true
    let sequence: { type: string } | null = null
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
      if (code === null || code === BACKSLASH || code === BACKTICK || isLineEnding(code)) {
        effects.exit('mathTextData')
        return between(code)
      }
      empty = false
      effects.consume(code)
      return data
    }
    const sequenceEnd: State = (code) => {
      if (code === closer) {
        if (empty) return nok(code)
        effects.consume(code)
        effects.exit('mathTextSequence')
        effects.exit('mathText')
        return ok
      }
      // Not the end: the backslash and what it escapes are part of the formula.
      sequence!.type = 'mathTextData'
      empty = false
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
}

/** The remark plugin: after remark-math, whose tokens these constructs make. */
export function replyMath(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: unknown[] }
  ;(data.micromarkExtensions ??= []).push({
    text: { [DOLLAR]: singleDollar, [BACKSLASH]: backslashPair },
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
  live: boolean,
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
      if (!live) {
        tailOut += line
        consumed += line.length
        continue
      }
      tailOut += block.text
      break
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
      scanBracketMath(tail, live, previous.fence, previous.inList, previous.blankBefore)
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
    scanBracketMath(markdown, live, null, false, true)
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
 * Writes each `\[...\]` that starts a line and ends one as a `$$` block, the form the renderer
 * splits and parses as one formula: Markdown would take `\[` as an escaped bracket and the lines
 * between as text, and a line in it starting with `+` or `-` as a list. Code blocks and lines
 * indented as code stay as written. While `live`, a `\[` that has not closed yet becomes an open
 * block, which shows its source until it does.
 */
export function fenceBracketMath(markdown: string, live: boolean): string {
  return fenceBracketMathIncremental(markdown, live).output
}

/** The `$$` block for the `\[` on `lines[start]`, or null when its first `\]` ends no line. */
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
  for (let j = start; j < lines.length; j++) {
    if (j > start) {
      const line = lines[j]!
      eol = line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : ''
      rest = line.slice(0, line.length - eol.length)
    }
    const at = rest.indexOf(CLOSE)
    if (at === -1) {
      if (j > start || rest.trim() !== '') text += `${j > start ? '' : prefix}${rest}${eol || ''}`
      if (!eol) text += '\n'
      continue
    }
    if (rest.slice(at + CLOSE.length).trim() !== '') return null
    const before = rest.slice(0, at)
    if (ONLY_PREFIX.test(before)) {
      text += j > start ? `${before}$$${eol}` : `${prefix}$$${eol}`
    } else {
      text += `${j > start ? '' : prefix}${before}\n${prefix}$$${eol}`
    }
    return { text, end: j, closed: true }
  }
  return { text, end: lines.length - 1, closed: false }
}

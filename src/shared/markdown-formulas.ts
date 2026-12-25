// Where a Markdown text holds closed formulas, by the rules replies are read with: `$...$` as
// Pandoc has it, `$$...$$`, `\(...\)`, `\[...\]` and a `math` code block (session/markdown/maths.ts
// and remark-math). Read once from left to right: what found no end is remembered, not looked for
// again, so no text makes it slow.

export interface Formula {
  from: number
  to: number
  /** A `math` code block, which Markdown shows as typed already. */
  code: boolean
  /** How many quote markers start each of its lines. */
  quotes: number
}

/** What a text without formulas mostly has none of. */
const FORMULA_SIGN = /\$|\\[([]|(?:```|~~~)[ \t]*math/

const PUNCTUATION = /[!-/:-@[-`{-~]/
const BLANK = /^[ \t]*$/
const HEADING = /^#{1,6}(?:[ \t]|$)/
const RULE = /^(?:[-*_=][ \t]*)+$/
// More list markers on one line than this are taken for text.
const MAX_MARKERS = 32
const MATH_INFO = /^[ \t]*math(?:[ \t]|$)/
const TAB = 4

const isSpace = (char: string | undefined) => char === ' ' || char === '\t'

/** The end of the run of `char` from `at` on. */
function runEnd(text: string, at: number, char: string): number {
  let end = at
  while (text[end] === char) end++
  return end
}

/** What stands before a line's own text: quote markers, list markers and the space around them. */
interface Prefix {
  /** Where the text starts. */
  start: number
  quotes: number
  /** The column it starts at, after its quote markers. */
  indent: number
  /** The columns the text of each list item opened on this line starts at. */
  items: number[]
  /** Its first list marker may start a list in the middle of a paragraph. */
  interrupts: boolean
}

function readPrefix(line: string, maxQuotes = Infinity, markers = true): Prefix {
  let at = 0
  let column = 0
  let quotes = 0
  let interrupts = false
  const items: number[] = []
  let ruleFrom = -1
  const space = () => {
    while (isSpace(line[at])) column += line[at++] === '\t' ? TAB - (column % TAB) : 1
  }
  for (;;) {
    space()
    if (line[at] === '>' && items.length === 0 && quotes < maxQuotes) {
      quotes++
      at++
      if (line[at] === ' ') at++
      column = 0
      continue
    }
    if (!markers || items.length === MAX_MARKERS) break
    let end = at
    if (/[-*+]/.test(line[at] ?? '')) end = at + 1
    else {
      while (end - at < 9 && line[end]! >= '0' && line[end]! <= '9') end++
      end = end > at && (line[end] === '.' || line[end] === ')') ? end + 1 : at
    }
    if (end === at || !(end === line.length || isSpace(line[end]))) break
    if (ruleFrom < 0) {
      ruleFrom = line.length
      while (ruleFrom > at && '-*_ \t'.includes(line[ruleFrom - 1]!)) ruleFrom--
    }
    if (at >= ruleFrom && line.length - at > 2) break
    if (items.length === 0) {
      interrupts =
        !BLANK.test(line.slice(end)) && (end - at === 1 || line.slice(at, end - 1) === '1')
    }
    column += end - at
    at = end
    const marker = column
    space()
    // Further from its marker than this, the text is code a space after it.
    items.push(at < line.length && column - marker > TAB ? marker + 1 : column)
  }
  return { start: at, quotes, indent: column, items, interrupts }
}

/** Where each run of `char` in a text starts, by its length; built when first asked for. */
class Runs {
  private byLength: Map<number, number[]> | null = null
  private readonly passed = new Map<number, number>()
  constructor(
    private readonly text: string,
    private readonly char: string,
  ) {}

  /** The start of the first run of just `length` at or after `at`, asked for from left to right. */
  next(length: number, at: number): number {
    if (!this.byLength) {
      this.byLength = new Map()
      for (let i = this.text.indexOf(this.char); i >= 0; i = this.text.indexOf(this.char, i)) {
        const end = runEnd(this.text, i, this.char)
        const starts = this.byLength.get(end - i)
        if (starts) starts.push(i)
        else this.byLength.set(end - i, [i])
        i = end
      }
    }
    const starts = this.byLength.get(length)
    if (!starts) return -1
    let index = this.passed.get(length) ?? 0
    while (index < starts.length && starts[index]! < at) index++
    this.passed.set(length, index)
    return starts[index] ?? -1
  }
}

const SHELL_VAR_SEPARATOR = /^[,;:/([{=|+、，；：（【《]$/
const SHELL_VAR_START = /^[A-Za-z_{]$/
const SHELL_VAR_BODY = /^(?:[A-Za-z_][A-Za-z0-9_]+|\{[A-Za-z_][A-Za-z0-9_]*\})$/

/** The end of the `$...$` that starts at `at`, or -1. */
function singleDollarEnd(text: string, at: number): number {
  const first = text[at + 1]
  if (first === undefined || /[$`\s]/.test(first)) return -1
  let afterSpace = false
  let afterSeparator = false
  for (let i = at + 1; i < text.length; i++) {
    const char = text[i]!
    if (char === '`') return -1
    if (char === '$') {
      const next = text[i + 1]
      if (afterSpace || (next !== undefined && next >= '0' && next <= '9')) return -1
      if (
        next !== undefined &&
        SHELL_VAR_START.test(next) &&
        (afterSeparator || SHELL_VAR_BODY.test(text.slice(at + 1, i)))
      ) {
        return -1
      }
      return i + 1
    }
    afterSpace = /\s/.test(char)
    afterSeparator = SHELL_VAR_SEPARATOR.test(char)
    if (char === '\\' && i + 1 < text.length && text[i + 1] !== '`' && text[i + 1] !== '\n') {
      i++
      afterSpace = /\s/.test(text[i]!)
      afterSeparator = false
    }
  }
  return -1
}

/** The formulas in the text of one paragraph, heading or table row. */
function inlineFormulas(text: string, add: (from: number, to: number) => void): void {
  const ticks = new Runs(text, '`')
  const dollars = new Runs(text, '$')
  // Up to where `\(` and `\[` are known to find no end.
  const unclosed: Record<string, number> = { ')': 0, ']': 0 }
  const backslashEnd = (at: number, closer: string): number => {
    if (at < unclosed[closer]!) return -1
    let empty = true
    let i = at + 2
    for (; i < text.length && text[i] !== '`'; i++) {
      const ch = text[i]!
      if (ch === '\\') {
        const next = text[i + 1]
        if (next === closer) return empty ? -1 : i + 2
        if (next !== undefined && next !== '`' && next !== '\n') i++
        empty = false
        continue
      }
      if (!/\s/.test(ch)) empty = false
    }
    unclosed[closer] = i
    return -1
  }
  let i = 0
  while (i < text.length) {
    const char = text[i]!
    if (char === '`') {
      const end = runEnd(text, i, '`')
      const close = ticks.next(end - i, end)
      i = close < 0 ? end : close + end - i
    } else if (char === '\\') {
      const next = text[i + 1] ?? ''
      const end = next === '(' ? backslashEnd(i, ')') : next === '[' ? backslashEnd(i, ']') : -1
      if (end > 0) add(i, end)
      i = end > 0 ? end : i + (PUNCTUATION.test(next) ? 2 : 1)
    } else if (char === '$') {
      const run = runEnd(text, i, '$')
      let end = -1
      let nonEmpty = true
      if (run - i === 1) end = singleDollarEnd(text, i)
      else {
        const close = dollars.next(run - i, run)
        if (close > 0) {
          end = close + run - i
          nonEmpty = text.slice(run, close).trim() !== ''
        }
      }
      if (end > 0 && nonEmpty) add(i, end)
      // A `$` right after another starts nothing, and empty `$$ $$` is consumed whole.
      i = end > 0 ? runEnd(text, end, '$') : run
    } else i++
  }
}

/** The closed formulas in `text`, in order. */
export function findFormulas(text: string): Formula[] {
  if (!FORMULA_SIGN.test(text)) return []
  const found: Formula[] = []
  const lines = text.split('\n')
  const starts: number[] = []
  for (let n = 0, at = 0; n < lines.length; n++) {
    starts.push(at)
    at += lines[n]!.length + 1
  }

  // The lines of the paragraph being read, without their prefixes.
  let paragraph: { at: number; text: string }[] = []
  let paragraphQuotes = 0
  let table = false
  const flush = () => {
    const parts = paragraph
    paragraph = []
    table = false
    if (!parts.some((part) => FORMULA_SIGN.test(part.text))) return
    const quotes = paragraphQuotes
    let part = 0
    let before = 0
    // Asked for from left to right, as formulas are found.
    const place = (at: number): number => {
      while (at > before + parts[part]!.text.length) before += parts[part++]!.text.length + 1
      return parts[part]!.at + at - before
    }
    inlineFormulas(parts.map((item) => item.text).join('\n'), (from, to) =>
      found.push({ from: place(from), to: place(to), code: false, quotes }),
    )
  }

  let items: number[] = []
  let blankBefore = true
  // The next `\]` of the text, which every `\[` before it shares.
  let bracket = -2
  // Up to which line a `$$` block of `size` or more dollars is known to find no end.
  let unclosed = { line: 0, size: Infinity }

  /** The line `end` takes for the end of the block opened on `opener`, or -1, and the last read. */
  const blockEnd = (
    opener: number,
    quotes: number,
    indent: number,
    end: (text: string) => boolean,
  ): { line: number; last: number } => {
    let n = opener + 1
    for (; n < lines.length; n++) {
      const prefix = readPrefix(lines[n]!, quotes, false)
      if (prefix.quotes < quotes) break
      const rest = lines[n]!.slice(prefix.start)
      if (rest !== '' && prefix.indent < indent) break
      if (prefix.indent < indent + TAB && end(rest)) return { line: n, last: n }
    }
    return { line: -1, last: n - 1 }
  }

  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!
    let prefix = readPrefix(line)
    if (paragraph.length > 0 && prefix.items.length > 0 && items.length === 0 && !prefix.interrupts)
      prefix = readPrefix(line, Infinity, false)
    const rest = line.slice(prefix.start)
    if (rest === '' && prefix.items.length === 0) {
      flush()
      blankBefore = true
      continue
    }
    const own = prefix.items.length > 0 ? readPrefix(line, Infinity, false).indent : prefix.indent
    if (blankBefore || prefix.items.length > 0) items = items.filter((column) => column <= own)
    const indent = items.at(-1) ?? 0
    if (prefix.quotes > paragraphQuotes) flush()
    // Indented this far, it is code, unless it goes on with a paragraph.
    if (paragraph.length === 0 && own >= indent + TAB) continue
    blankBefore = false
    if (prefix.items.length > 0) {
      flush()
      items.push(...prefix.items)
      if (prefix.indent >= items.at(-1)! + TAB) continue
    }
    const at = starts[n]! + prefix.start
    const sign = rest[0]
    // A block that starts left of a list item's text ends the item; a paragraph may go on there.
    const container = items.findLast((column) => column <= prefix.indent) ?? 0
    if (sign === '`' || sign === '~') {
      const size = runEnd(rest, 0, sign)
      const info = rest.slice(size)
      if (size >= 3 && !(sign === '`' && info.includes('`'))) {
        flush()
        const { line: last, last: read } = blockEnd(n, prefix.quotes, container, (body) => {
          const end = runEnd(body, 0, sign)
          return end >= size && BLANK.test(body.slice(end))
        })
        if (last > 0 && MATH_INFO.test(info)) {
          let hasBody = false
          for (let k = n + 1; k < last; k++) {
            const p = readPrefix(lines[k]!, prefix.quotes, false)
            if (lines[k]!.slice(p.start).trim() !== '') {
              hasBody = true
              break
            }
          }
          if (hasBody) {
            const to = starts[last]! + lines[last]!.length
            found.push({ from: at, to, code: true, quotes: prefix.quotes })
          }
        }
        n = read
        continue
      }
    }
    if (sign === '$') {
      const size = runEnd(rest, 0, '$')
      if (size >= 2 && !rest.includes('$', size) && !(n < unclosed.line && size >= unclosed.size)) {
        const { line: last, last: read } = blockEnd(n, prefix.quotes, container, (body) => {
          const end = runEnd(body, 0, '$')
          return end >= size && BLANK.test(body.slice(end))
        })
        if (last > 0) {
          let hasBody = false
          for (let k = n + 1; k < last; k++) {
            const p = readPrefix(lines[k]!, prefix.quotes, false)
            if (lines[k]!.slice(p.start).trim() !== '') {
              hasBody = true
              break
            }
          }
          flush()
          if (hasBody) {
            const to = starts[last]! + lines[last]!.trimEnd().length
            found.push({ from: at, to, code: false, quotes: prefix.quotes })
          }
          n = last
          continue
        }
        unclosed = { line: read + 1, size }
      }
    }
    if (sign === '\\' && rest[1] === '[') {
      if (bracket !== -1 && bracket < at + 2) bracket = text.indexOf('\\]', at + 2)
      if (bracket > 0) {
        let last = n
        while (starts[last + 1] !== undefined && starts[last + 1]! <= bracket) last++
        if (BLANK.test(text.slice(bracket + 2, starts[last]! + lines[last]!.length))) {
          const bodySlice = text.slice(at + 2, bracket)
          const hasBody = bodySlice
            .split('\n')
            .some((part) => part.replace(/^(?:[ \t]*>)*[ \t]*/, '').trim() !== '')
          if (hasBody) {
            flush()
            found.push({ from: at, to: bracket + 2, code: false, quotes: prefix.quotes })
            n = last
            continue
          }
        }
      }
    }

    if (RULE.test(rest) && !/^[-=]$/.test(rest) && !table) {
      flush()
      continue
    }
    if (HEADING.test(rest)) {
      flush()
      paragraphQuotes = prefix.quotes
      paragraph.push({ at, text: rest })
      flush()
      continue
    }
    if (paragraph.length > 0 && rest.includes('|') && /^[ \t|:-]+$/.test(rest)) {
      const header = paragraph.pop()!
      flush()
      paragraph.push(header)
      flush()
      table = true
      continue
    }
    if (paragraph.length === 0) paragraphQuotes = prefix.quotes
    paragraph.push({ at, text: rest })
    if (table) {
      flush()
      table = true
    }
  }
  flush()
  return found
}

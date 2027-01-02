import { QUOTE_LIMIT } from './quote-block'

export type UserMessageSegment =
  | { kind: 'text'; text: string; offset: number }
  | {
      kind: 'file'
      raw: string
      path: string
      line: number
      endLine: number
      excerpt: string | null
      offset: number
    }
  | {
      kind: 'code'
      language: string
      meta: string
      code: string
      raw: string
      offset: number
    }
  | {
      kind: 'quote'
      /** Quoted text with the leading `> ` / `>` line markers stripped. */
      text: string
      /** Raw blockquote slice from the original message. */
      raw: string
      offset: number
    }

interface LineSpan {
  /** Line content without its trailing line break. */
  content: string
  /** Start offset of the line in the original string. */
  start: number
  /** End offset of the line content (excluding `\r?\n`). */
  contentEnd: number
  /** End offset of the line including its trailing `\r?\n`. */
  end: number
}

interface CodeBlockSpan {
  startLine: number
  endLine: number
  language: string
  meta: string
}

type BlockSpan =
  | ({ kind: 'code' } & CodeBlockSpan)
  | { kind: 'quote'; startLine: number; endLine: number; text: string }

const OPENING_FENCE = /^([ ]{0,3})(`{3,}|~{3,})([^\r\n]*)$/
const BLANK_LINE = /^[ \t]*$/
const QUOTE_LINE = /^>(?: |$)/
// Matches a standalone inline-code file reference emitted by `fileQuote` immediately above a prose
// blockquote (such as `` `docs/guide.md#L12-15` ``).
const INLINE_CODE_LINE = /^(`+)[^`\r\n]+\1$/

// Only pair a location with the adjacent fence written by fileQuote. An ordinary path in a
// prompt, or a pasted fence without the matching startLine, must remain verbatim.
function fileSource(lines: LineSpan[], block: CodeBlockSpan, first: number) {
  if (!block.meta.startsWith('startLine=') || block.startLine <= first) return null
  let index = block.startLine - 1
  const summary = /^Summary \(\d+ lines · \d+ chars \(over \d+-char inline limit\)/.test(
    lines[index]!.content,
  )
  if (summary) index--
  if (index < first) return null
  const raw = lines[index]!.content
  const ticks = /^`+/.exec(raw)?.[0]
  if (!ticks || !raw.endsWith(ticks)) return null
  // inlineCode adds exactly one padding space on each side only for paths containing backticks.
  const body = raw.slice(ticks.length, -ticks.length)
  const target =
    body.includes('`') && body.startsWith(' ') && body.endsWith(' ') ? body.slice(1, -1) : body
  const match = /#L([1-9]\d*)(?:-L?([1-9]\d*))?$/.exec(target)
  if (!match?.index || block.meta !== `startLine=${match[1]}`) return null
  const start = Number(match[1])
  const end = Number(match[2] ?? match[1])
  if (!Number.isSafeInteger(end) || end < start) return null
  if (!summary && end - start + 1 !== block.endLine - block.startLine - 1) return null
  const path = target.slice(0, match.index)
  if (
    path.includes('\0') ||
    path.includes('\\') ||
    /^[a-z]:\//i.test(path) ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return null
  return { index, path, line: start, endLine: end, raw, summary }
}

function splitLineSpans(text: string): LineSpan[] {
  const lines: LineSpan[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\n' || ch === '\r') {
      const next = ch === '\r' && text[i + 1] === '\n' ? i + 2 : i + 1
      lines.push({ content: text.slice(start, i), start, contentEnd: i, end: next })
      start = next
      i = next - 1
    }
  }
  if (start < text.length || lines.length === 0) {
    lines.push({ content: text.slice(start), start, contentEnd: text.length, end: text.length })
  }
  return lines
}

function parseOpeningFence(
  line: string,
): { char: '`' | '~'; length: number; language: string; meta: string } | null {
  const match = OPENING_FENCE.exec(line)
  if (!match) return null
  const fence = match[2]!
  const char = fence[0] as '`' | '~'
  const info = match[3]!.trim()
  // CommonMark: backtick info strings cannot contain backticks (prevents matching inline ```` ```foo``` ````).
  if (char === '`' && info.includes('`')) return null
  const split = /\s/.exec(info)
  const language = split ? info.slice(0, split.index) : info
  const meta = split ? info.slice(split.index).trim() : ''
  return { char, length: fence.length, language, meta }
}

function isClosingFence(line: string, char: '`' | '~', minLength: number): boolean {
  let i = 0
  let spaces = 0
  while (i < line.length && line[i] === ' ' && spaces < 3) {
    i++
    spaces++
  }
  let count = 0
  while (i < line.length && line[i] === char) {
    i++
    count++
  }
  if (count < minLength) return false
  while (i < line.length) {
    if (line[i] !== ' ' && line[i] !== '\t') return false
    i++
  }
  return true
}

function collectQuoteBlocks(
  lines: readonly LineSpan[],
  rangeStart: number,
  rangeEnd: number,
  out: BlockSpan[],
): void {
  for (let i = rangeStart; i < rangeEnd; i++) {
    if (!QUOTE_LINE.test(lines[i]!.content)) continue

    let end = i
    while (end + 1 < rangeEnd && QUOTE_LINE.test(lines[end + 1]!.content)) {
      end++
    }

    const beforeOk =
      i === rangeStart ||
      BLANK_LINE.test(lines[i - 1]!.content) ||
      INLINE_CODE_LINE.test(lines[i - 1]!.content)
    const afterOk = end + 1 === rangeEnd || BLANK_LINE.test(lines[end + 1]!.content)

    if (beforeOk && afterOk) {
      const stripped: string[] = []
      for (let row = i; row <= end; row++) {
        const content = lines[row]!.content
        const body = content.length > 1 && content[1] === ' ' ? content.slice(2) : content.slice(1)
        stripped.push(BLANK_LINE.test(body) ? '' : body)
      }
      let bodyStart = 0
      let bodyEnd = stripped.length
      while (bodyStart < bodyEnd && stripped[bodyStart] === '') bodyStart++
      while (bodyEnd > bodyStart && stripped[bodyEnd - 1] === '') bodyEnd--
      if (bodyStart < bodyEnd) {
        out.push({
          kind: 'quote',
          startLine: i,
          endLine: end,
          text: stripped.slice(bodyStart, bodyEnd).join('\n'),
        })
      }
    }

    i = end
  }
}

/**
 * Splits a sent user message into verbatim text segments, explicit fenced code blocks, and
 * standalone `> ` quote blocks.
 *
 * Only properly opened and closed fences (3+ backticks or tildes on their own lines) become code
 * blocks, and only standalone column-0 `> ` runs (bounded by start/end, blank lines, code blocks,
 * or an inline-code file reference) become quote blocks. Unclosed fences, mid-line `>`, REPL or
 * error-frame lines, and all other Markdown-like syntax stay verbatim text so terminal pastes,
 * logs, and commands match what the user wrote in the composer.
 */
export function splitUserMessageSegments(text: string): UserMessageSegment[] {
  if (!text) return []
  const lines = splitLineSpans(text)

  const codeBlocks: CodeBlockSpan[] = []
  for (let i = 0; i < lines.length; i++) {
    const open = parseOpeningFence(lines[i]!.content)
    if (!open) continue

    let closeIndex = -1
    for (let j = i + 1; j < lines.length; j++) {
      if (isClosingFence(lines[j]!.content, open.char, open.length)) {
        closeIndex = j
        break
      }
    }
    if (closeIndex < 0) continue

    codeBlocks.push({
      startLine: i,
      endLine: closeIndex,
      language: open.language,
      meta: open.meta,
    })
    i = closeIndex
  }

  const blocks: BlockSpan[] = []
  let cursor = 0
  for (const code of codeBlocks) {
    collectQuoteBlocks(lines, cursor, code.startLine, blocks)
    blocks.push({ kind: 'code', ...code })
    cursor = code.endLine + 1
  }
  collectQuoteBlocks(lines, cursor, lines.length, blocks)

  if (blocks.length === 0) {
    return [{ kind: 'text', text, offset: 0 }]
  }

  const segments: UserMessageSegment[] = []
  const flushText = (
    fromLine: number,
    toLine: number,
    trimLeading: boolean,
    trimTrailing: boolean,
  ) => {
    let first = fromLine
    let last = toLine
    if (trimLeading) {
      while (first < last && BLANK_LINE.test(lines[first]!.content)) first++
    }
    if (trimTrailing) {
      while (last > first && BLANK_LINE.test(lines[last - 1]!.content)) last--
    }
    if (first >= last) return
    const sliceStart = lines[first]!.start
    const sliceEnd = trimTrailing ? lines[last - 1]!.contentEnd : lines[last - 1]!.end
    const slice = text.slice(sliceStart, sliceEnd)
    if (slice.length > 0) {
      segments.push({ kind: 'text', text: slice, offset: sliceStart })
    }
  }

  let textStartLine = 0
  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b]!
    if (block.kind === 'code') {
      const bodyStart =
        block.startLine + 1 < block.endLine
          ? lines[block.startLine + 1]!.start
          : lines[block.endLine]!.start
      const bodyEnd =
        block.startLine + 1 < block.endLine ? lines[block.endLine - 1]!.contentEnd : bodyStart
      const code = text.slice(bodyStart, bodyEnd)
      const source = fileSource(lines, block, textStartLine)
      flushText(textStartLine, source?.index ?? block.startLine, b > 0, true)
      if (source) {
        segments.push({
          kind: 'file',
          raw: source.raw,
          path: source.path,
          line: source.line,
          endLine: source.endLine,
          offset: lines[source.index]!.start,
          excerpt:
            source.summary || code.length > QUOTE_LIMIT ? null : code.replace(/\r\n?/g, '\n'),
        })
        if (source.summary) flushText(source.index + 1, block.startLine, false, true)
      }
      segments.push({
        kind: 'code',
        language: block.language,
        meta: block.meta,
        code,
        raw: text.slice(lines[block.startLine]!.start, lines[block.endLine]!.contentEnd),
        offset: lines[block.startLine]!.start,
      })
    } else {
      flushText(textStartLine, block.startLine, b > 0, true)
      segments.push({
        kind: 'quote',
        text: block.text,
        raw: text.slice(lines[block.startLine]!.start, lines[block.endLine]!.contentEnd),
        offset: lines[block.startLine]!.start,
      })
    }
    textStartLine = block.endLine + 1
  }

  flushText(textStartLine, lines.length, true, false)
  return segments
}

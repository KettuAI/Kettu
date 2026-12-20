// Conservative fallback for Mermaid v11 flowchart syntax errors caused by unescaped `@` or `"`
// tokens in node labels (e.g. `U[...<br/>@bot]` mis-lexed as `LINK_ID`/`SHAPE_DATA`, or
// `F[..."foo"...]` mis-lexed as `STR`).

const MERMAID_SYNTAX_ERROR_RE =
  /parse error|syntax error|lexical error|expecting\b|got\s+['"]?(?:LINK_ID|SHAPE_DATA|DIAMOND_START|STR|QUOTE)/i

const FLOWCHART_HEADER_RE = /^\s*(?:flowchart|flowchart-v2|flowchart-elk|graph)\b/i

// Statement lines that never define inline node labels.
const SKIP_STATEMENT_RE =
  /^\s*(?:style|linkStyle|classDef|class|click|direction|accTitle|accDescr|end)\b/i

const SUBGRAPH_LINE_RE = /^\s*subgraph\b/i

// Matches `@` in an unquoted node label that triggers Mermaid v11's `LINK_ID` (`[^\s"]+@`) or
// `SHAPE_DATA` (`@{`) lexer rules: `@` at the start of the label, `@` immediately after any
// non-whitespace character (such as `<br/>@bot` or `user@host`), or `@{` anywhere in the label.
const PROBLEMATIC_AT_IN_LABEL_RE = /(?:^|[^\s])@|@\{/

const NODE_ID_CHAR_RE = /[\p{L}\p{N}_]/u

interface ShapeOpener {
  open: string
  close: readonly string[]
  /** When true, matching the closing delimiter tracks balanced single-char inner delimiters. */
  balancedChar?: '(' | '{'
  /** Asymmetric `>...]` only starts immediately after a node ID, never after link punctuation. */
  asymmetric?: boolean
}

// Ordered longest-first so compound delimiters match before single-character ones.
const SHAPE_OPENERS: readonly ShapeOpener[] = [
  { open: '(((', close: [')))'] },
  { open: '((', close: ['))'] },
  { open: '([', close: ['])'] },
  { open: '[(', close: [')]'] },
  { open: '[[', close: [']]'] },
  { open: '{{', close: ['}}'] },
  { open: '[/', close: ['/]', '\\]'] },
  { open: '[\\', close: ['\\]', '/]'] },
  { open: '[', close: [']'] },
  { open: '(', close: [')'], balancedChar: '(' },
  { open: '{', close: ['}'], balancedChar: '{' },
  { open: '>', close: [']'], asymmetric: true },
]

/** Reports whether an error thrown by `mermaid.render()` looks like a syntax/parse failure. */
export function isMermaidSyntaxError(error: unknown): boolean {
  if (error instanceof SyntaxError) return true
  const message = error instanceof Error ? error.message : String(error)
  return MERMAID_SYNTAX_ERROR_RE.test(message)
}

interface LineEntry {
  text: string
  eol: string
}

function splitLinesPreservingEol(source: string): LineEntry[] {
  const entries: LineEntry[] = []
  let start = 0
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch === '\r') {
      if (source[i + 1] === '\n') {
        entries.push({ text: source.slice(start, i), eol: '\r\n' })
        i++
      } else {
        entries.push({ text: source.slice(start, i), eol: '\r' })
      }
      start = i + 1
    } else if (ch === '\n') {
      entries.push({ text: source.slice(start, i), eol: '\n' })
      start = i + 1
    }
  }
  entries.push({ text: source.slice(start), eol: '' })
  return entries
}

/**
 * Finds the line index of the Mermaid diagram declaration after skipping blank lines, optional
 * YAML frontmatter (`--- ... ---`), `%%` comments, and `%%{...}%%` directives.
 */
function findDiagramHeaderLine(lines: readonly LineEntry[]): number {
  let i = 0
  while (i < lines.length && lines[i]!.text.trim() === '') i++

  // Optional YAML frontmatter.
  if (i < lines.length && lines[i]!.text.trim() === '---') {
    let end = i + 1
    while (end < lines.length && lines[end]!.text.trim() !== '---') end++
    if (end < lines.length) {
      i = end + 1
    }
  }

  let inDirective = false
  for (; i < lines.length; i++) {
    const trimmed = lines[i]!.text.trim()
    if (inDirective) {
      if (trimmed.includes('%%')) inDirective = false
      continue
    }
    if (trimmed === '') continue
    if (trimmed.startsWith('%%{')) {
      if (!trimmed.slice(3).includes('%%')) inDirective = true
      continue
    }
    if (trimmed.startsWith('%%')) continue
    return i
  }
  return -1
}

function isNodeIdBefore(
  line: string,
  index: number,
  allowWhitespaceBeforeBracket: boolean,
): boolean {
  if (index <= 0) return false
  const prev = line[index - 1]!
  if (NODE_ID_CHAR_RE.test(prev)) return true
  if (prev === '-') {
    // Allow hyphenated node IDs like `my-node[label]`, but reject link arrows like `--`, `-.`.
    const beforeHyphen = index >= 2 ? line[index - 2]! : ''
    return NODE_ID_CHAR_RE.test(beforeHyphen)
  }
  if (allowWhitespaceBeforeBracket && /\s/.test(prev) && line[index] === '[') {
    return true
  }
  return false
}

function isHtmlTagBeforeAsymmetric(line: string, index: number): boolean {
  let cursor = index - 1
  while (cursor >= 0 && (NODE_ID_CHAR_RE.test(line[cursor]!) || line[cursor] === '-')) {
    cursor--
  }
  return cursor >= 0 && (line[cursor] === '<' || (line[cursor] === '/' && line[cursor - 1] === '<'))
}

function matchOpenerAt(
  line: string,
  index: number,
  allowWhitespaceBeforeBracket: boolean,
): ShapeOpener | null {
  if (!isNodeIdBefore(line, index, allowWhitespaceBeforeBracket)) return null
  for (const candidate of SHAPE_OPENERS) {
    if (!line.startsWith(candidate.open, index)) continue
    if (candidate.asymmetric) {
      // Asymmetric `id>label]` must sit right after a node ID, never after link characters or an
      // HTML tag name like `<b>` / `</b>`.
      const prev = line[index - 1]!
      if (!NODE_ID_CHAR_RE.test(prev) || isHtmlTagBeforeAsymmetric(line, index)) continue
    }
    return candidate
  }
  return null
}

interface MultilineCloseTarget {
  lineIndex: number
  afterCloseIndex: number
}

interface FlowchartScanState {
  inShapeData: boolean
  shapeDepth: number
  multilineQuoteClose: MultilineCloseTarget | null
}

/**
 * Checks whether an opening `"` at `contentStart` with no closing `"` on the current line starts
 * a valid multiline quoted Mermaid label whose next `"` is immediately followed by `opener.close`.
 */
function findMultilineQuotedLabelClose(
  lines: readonly LineEntry[],
  lineIndex: number,
  opener: ShapeOpener,
): MultilineCloseTarget | null {
  for (let nextIdx = lineIndex + 1; nextIdx < lines.length; nextIdx++) {
    const nextLine = lines[nextIdx]!.text
    const quotePos = nextLine.indexOf('"')
    if (quotePos < 0) continue
    let afterQuote = quotePos + 1
    while (
      afterQuote < nextLine.length &&
      (nextLine[afterQuote] === ' ' || nextLine[afterQuote] === '\t')
    ) {
      afterQuote++
    }
    for (const close of opener.close) {
      if (nextLine.startsWith(close, afterQuote)) {
        return { lineIndex: nextIdx, afterCloseIndex: afterQuote + close.length }
      }
    }
    return null
  }
  return null
}

function findMatchingClose(
  line: string,
  contentStart: number,
  opener: ShapeOpener,
): { contentEnd: number; close: string } | null {
  // Valid single-line double-quoted label (with optional horizontal padding): skip straight to
  // the matching closing quote so embedded delimiters like `a[0]` do not end the node early.
  // Mermaid v11 flowchart strings do not treat `\"` as an escape; the next `"` always closes STR.
  let pos = contentStart
  while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos++
  if (pos < line.length && line[pos] === '"') {
    const closeQuote = line.indexOf('"', pos + 1)
    if (closeQuote >= 0) {
      let afterQuote = closeQuote + 1
      while (afterQuote < line.length && (line[afterQuote] === ' ' || line[afterQuote] === '\t')) {
        afterQuote++
      }
      for (const close of opener.close) {
        if (line.startsWith(close, afterQuote)) {
          return { contentEnd: afterQuote, close }
        }
      }
    }
    // Otherwise this is either an unquoted label that starts with a quote (e.g. `A["foo" bar]`,
    // `A["unclosed]`) or a quoted label with unescaped interior quotes (e.g. `A["foo "bar" baz"]`);
    // fall through to scan for the shape's closing delimiter.
  }

  let depth = 1
  for (let i = contentStart; i < line.length; i++) {
    if (opener.balancedChar) {
      const openCh = opener.balancedChar
      const closeCh = opener.close[0]!
      if (line[i] === openCh) {
        depth++
        continue
      }
      if (line[i] === closeCh) {
        depth--
        if (depth === 0) {
          return { contentEnd: i, close: closeCh }
        }
        continue
      }
    } else {
      for (const close of opener.close) {
        if (line.startsWith(close, i)) {
          return { contentEnd: i, close }
        }
      }
    }
  }
  return null
}

function isValidQuotedLabel(inner: string): boolean {
  if (!inner.startsWith('"')) return false
  const trimmedEnd = inner.trimEnd()
  if (trimmedEnd.length < 2 || !trimmedEnd.endsWith('"')) return false
  return !trimmedEnd.slice(1, -1).includes('"')
}

function areOuterQuotesLiteral(body: string): boolean {
  if (body.startsWith('`') && body.endsWith('`')) return false
  const first = body.indexOf('"')
  const last = body.lastIndexOf('"')
  if (first < 0 || first === last) return false
  // When an unquoted label starts and ends with separate quoted phrases (e.g. `"foo" and "bar"`,
  // `"a", "b"`), the first interior quote closes the leading phrase and the last interior quote
  // opens the trailing phrase, so the outer quotes are part of the text rather than delimiters.
  const beforeFirst = first > 0 ? body[first - 1]! : ''
  const afterFirst = body[first + 1] ?? ''
  const beforeLast = body[last - 1] ?? ''
  const afterLast = last + 1 < body.length ? body[last + 1]! : ''
  const closesOpening =
    beforeFirst !== '' && !/[\s([{:=\-/,;+]/.test(beforeFirst) && /[\s,;/+&|)\]]/.test(afterFirst)
  const opensClosing =
    /[\s,;/+&|([]/.test(beforeLast) && afterLast !== '' && !/[\s)\]},;/+&|]/.test(afterLast)
  return closesOpening && opensClosing
}

function rewriteNodeLabel(inner: string): string | null {
  if (isValidQuotedLabel(inner)) return null

  const hasQuote = inner.includes('"')
  const hasProblematicAt = PROBLEMATIC_AT_IN_LABEL_RE.test(inner)
  if (!hasQuote && !hasProblematicAt) return null

  // Leading horizontal whitespace before a quoted label (e.g. `A[ "hello" ]`) or a quoted label
  // with stray unescaped interior quotes (e.g. `A["Click "Submit" button"]`, ``A["`say "hi"`"]``).
  const trimmed = inner.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const body = trimmed.slice(1, -1)
    if (!body.includes('"')) {
      return body.length > 0 ? trimmed : null
    }
    if (!areOuterQuotesLiteral(body)) {
      return `"${body.replace(/"/g, '#quot;')}"`
    }
  }

  return `"${inner.replace(/"/g, '#quot;')}"`
}

function transformFlowchartLine(
  lines: readonly LineEntry[],
  lineIndex: number,
  state: FlowchartScanState,
): string {
  const line = lines[lineIndex]!.text
  let out = ''
  let i = 0

  if (state.multilineQuoteClose) {
    if (lineIndex < state.multilineQuoteClose.lineIndex) {
      return line
    }
    const resumeAt = state.multilineQuoteClose.afterCloseIndex
    state.multilineQuoteClose = null
    out += line.slice(0, resumeAt)
    i = resumeAt
  }

  const isSubgraph = SUBGRAPH_LINE_RE.test(line)

  while (i < line.length) {
    if (state.inShapeData) {
      const ch = line[i]!
      if (ch === '"') {
        const start = i
        i++
        while (i < line.length) {
          if (line[i] === '\\' && i + 1 < line.length) {
            i += 2
            continue
          }
          if (line[i] === '"') {
            i++
            break
          }
          i++
        }
        out += line.slice(start, i)
        continue
      }
      if (ch === '{') state.shapeDepth++
      else if (ch === '}') {
        state.shapeDepth--
        if (state.shapeDepth <= 0) {
          state.inShapeData = false
          state.shapeDepth = 0
        }
      }
      out += ch
      i++
      continue
    }

    // Inline comment: copy the rest of the line verbatim.
    if (line[i] === '%' && line[i + 1] === '%') {
      out += line.slice(i)
      break
    }

    // Mermaid v11 node/edge metadata block `@{ ... }`: never modify.
    if (line[i] === '@' && line[i + 1] === '{') {
      state.inShapeData = true
      state.shapeDepth = 1
      out += '@{'
      i += 2
      continue
    }

    // Quoted string outside a node label (e.g. `subgraph "Title"`, `A -- "edge" --> B`): verbatim.
    if (line[i] === '"') {
      const closeQuote = line.indexOf('"', i + 1)
      const end = closeQuote >= 0 ? closeQuote + 1 : line.length
      out += line.slice(i, end)
      i = end
      continue
    }

    // Pipe-delimited edge label `|...|`: copy verbatim.
    if (line[i] === '|') {
      const end = line.indexOf('|', i + 1)
      if (end > i) {
        out += line.slice(i, end + 1)
        i = end + 1
        continue
      }
    }

    const opener = matchOpenerAt(line, i, isSubgraph)
    if (opener) {
      const contentStart = i + opener.open.length
      if (line[contentStart] === '"' && line.indexOf('"', contentStart + 1) < 0) {
        const multilineClose = findMultilineQuotedLabelClose(lines, lineIndex, opener)
        if (multilineClose) {
          state.multilineQuoteClose = multilineClose
          out += line.slice(i)
          break
        }
      }
      const matched = findMatchingClose(line, contentStart, opener)
      if (matched) {
        const inner = line.slice(contentStart, matched.contentEnd)
        const rewritten = rewriteNodeLabel(inner)
        if (rewritten !== null) {
          out += `${opener.open}${rewritten}${matched.close}`
        } else {
          out += line.slice(i, matched.contentEnd + matched.close.length)
        }
        i = matched.contentEnd + matched.close.length
        continue
      }
    }

    out += line[i]!
    i++
  }

  return out
}

/**
 * Conservatively quotes flowchart node labels containing problematic `@` tokens (such as
 * `<br/>@bot`, leading `@`, emails, or `@{...}` inside a label) or unescaped `"` characters
 * (escaping interior `"` to `#quot;`) so Mermaid v11 does not mis-lex them as `LINK_ID`,
 * `SHAPE_DATA`, or `STR`. Leaves valid already-quoted labels, `@{ ... }` node definitions,
 * comments, directives, edge labels, and non-flowchart diagrams completely unchanged.
 */
export function quoteProblematicFlowchartNodeLabels(code: string): string {
  if (!code.includes('@') && !code.includes('"')) return code

  const lines = splitLinesPreservingEol(code)
  const headerIndex = findDiagramHeaderLine(lines)
  if (headerIndex < 0 || !FLOWCHART_HEADER_RE.test(lines[headerIndex]!.text)) {
    return code
  }

  let changed = false
  let inDirective = false
  let inAccDescr = false
  const shapeState: FlowchartScanState = {
    inShapeData: false,
    shapeDepth: 0,
    multilineQuoteClose: null,
  }

  const outLines = lines.map((entry, idx) => {
    if (idx <= headerIndex) return entry.text + entry.eol

    const trimmed = entry.text.trim()
    if (inDirective) {
      if (trimmed.includes('%%')) inDirective = false
      return entry.text + entry.eol
    }
    if (inAccDescr) {
      if (trimmed.includes('}')) inAccDescr = false
      return entry.text + entry.eol
    }
    if (!shapeState.inShapeData && !shapeState.multilineQuoteClose) {
      if (trimmed.startsWith('%%{')) {
        if (!trimmed.slice(3).includes('%%')) inDirective = true
        return entry.text + entry.eol
      }
      if (trimmed.startsWith('%%')) {
        return entry.text + entry.eol
      }
      if (SKIP_STATEMENT_RE.test(trimmed)) {
        if (/^accDescr\s*\{/i.test(trimmed) && !trimmed.includes('}')) {
          inAccDescr = true
        }
        return entry.text + entry.eol
      }
    }

    const nextText = transformFlowchartLine(lines, idx, shapeState)
    if (nextText !== entry.text) changed = true
    return nextText + entry.eol
  })

  return changed ? outLines.join('') : code
}

/**
 * Runs a Mermaid render callback once with the original source; only if it throws a syntax/parse
 * error and `quoteProblematicFlowchartNodeLabels` produces a distinct fallback source does it
 * clean up the failed render's temporary nodes and retry once with the fallback source.
 */
export async function renderWithMermaidFallback<T>(options: {
  code: string
  allocateId: () => string
  render: (renderId: string, source: string) => Promise<T>
  cleanupTempNodes?: (renderId: string) => void
}): Promise<{ value: T; renderId: string }> {
  const firstId = options.allocateId()
  try {
    const value = await options.render(firstId, options.code)
    return { value, renderId: firstId }
  } catch (initialError: unknown) {
    const fallbackCode = isMermaidSyntaxError(initialError)
      ? quoteProblematicFlowchartNodeLabels(options.code)
      : options.code
    if (fallbackCode === options.code) {
      options.cleanupTempNodes?.(firstId)
      throw initialError
    }
    options.cleanupTempNodes?.(firstId)
    const retryId = options.allocateId()
    try {
      const value = await options.render(retryId, fallbackCode)
      return { value, renderId: retryId }
    } catch (retryError: unknown) {
      options.cleanupTempNodes?.(retryId)
      throw retryError
    }
  }
}

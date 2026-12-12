// Conservative fallback for Mermaid v11 flowchart syntax errors caused by unquoted node labels
// containing `@` tokens (e.g. `U[群聊<br/>@机器人]` being mis-lexed as `LINK_ID` or `SHAPE_DATA`).

const MERMAID_SYNTAX_ERROR_RE =
  /parse error|syntax error|lexical error|expecting\b|got\s+['"]?(?:LINK_ID|SHAPE_DATA|DIAMOND_START)/i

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

function matchOpenerAt(
  line: string,
  index: number,
  allowWhitespaceBeforeBracket: boolean,
): ShapeOpener | null {
  if (!isNodeIdBefore(line, index, allowWhitespaceBeforeBracket)) return null
  for (const candidate of SHAPE_OPENERS) {
    if (!line.startsWith(candidate.open, index)) continue
    if (candidate.asymmetric) {
      // Asymmetric `id>label]` must sit right after a node ID, never after link characters.
      const prev = line[index - 1]!
      if (!NODE_ID_CHAR_RE.test(prev)) continue
    }
    return candidate
  }
  return null
}

function findMatchingClose(
  line: string,
  contentStart: number,
  opener: ShapeOpener,
): { contentEnd: number; close: string } | null {
  // Already double-quoted label: skip over the quoted string first so embedded delimiters do not
  // prematurely end the node scan.
  let pos = contentStart
  while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos++
  if (pos < line.length && line[pos] === '"') {
    let q = pos + 1
    while (q < line.length) {
      if (line[q] === '\\' && q + 1 < line.length) {
        q += 2
        continue
      }
      if (line[q] === '"') {
        q++
        break
      }
      q++
    }
    while (q < line.length && (line[q] === ' ' || line[q] === '\t')) q++
    for (const close of opener.close) {
      if (line.startsWith(close, q)) {
        return { contentEnd: q, close }
      }
    }
    return null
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

function isAlreadyQuoted(inner: string): boolean {
  const trimmed = inner.trim()
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
}

function transformFlowchartLine(
  line: string,
  state: { inShapeData: boolean; shapeDepth: number },
): string {
  const isSubgraph = SUBGRAPH_LINE_RE.test(line)
  let out = ''
  let i = 0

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

    // Quoted string outside a node label: copy verbatim.
    if (line[i] === '"') {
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
      const matched = findMatchingClose(line, contentStart, opener)
      if (matched) {
        const inner = line.slice(contentStart, matched.contentEnd)
        if (!isAlreadyQuoted(inner) && PROBLEMATIC_AT_IN_LABEL_RE.test(inner)) {
          const escaped = inner.replace(/"/g, '#quot;')
          out += `${opener.open}"${escaped}"${matched.close}`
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
 * Conservatively quotes unquoted flowchart node labels that contain problematic `@` tokens
 * (such as `<br/>@机器人`, leading `@`, emails, or `@{...}` inside a label) so Mermaid v11 does
 * not mis-lex them as `LINK_ID` or `SHAPE_DATA`. Leaves already-quoted labels, valid `@{ ... }`
 * node definitions, comments, edge labels, and non-flowchart diagrams completely unchanged.
 */
export function quoteProblematicFlowchartNodeLabels(code: string): string {
  if (!code.includes('@')) return code

  const lines = splitLinesPreservingEol(code)
  const headerIndex = findDiagramHeaderLine(lines)
  if (headerIndex < 0 || !FLOWCHART_HEADER_RE.test(lines[headerIndex]!.text)) {
    return code
  }

  let changed = false
  let inDirective = false
  let inAccDescr = false
  const shapeState = { inShapeData: false, shapeDepth: 0 }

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
    if (!shapeState.inShapeData) {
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

    const nextText = transformFlowchartLine(entry.text, shapeState)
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

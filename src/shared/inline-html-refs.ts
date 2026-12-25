// Finds what a stylesheet or a module names, one reference after the other, in time that grows with
// the text alone: a pattern that looks for the end of a statement from every start of one takes
// minutes on a text of many starts and no end.

export interface Reference {
  index: number
  end: number
  /** What the text names: a path or an address. */
  target: string
  /** What stands before the target's opening quote, for a module's import. */
  prefix: string
  quote: string
  /** What follows the target: a media query of `@import`, the closing bracket of `import()`. */
  suffix: string
}

/** The next reference at or after `from`, which never goes back. */
export type NextReference = (from: number) => Reference | null

const IDENT_AT = /[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*/uy
const WS_AT = /\s+/y

const REGEX_BEFORE_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'yield',
  'await',
  'in',
  'instanceof',
  'of',
  'new',
  'else',
  'do',
])

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at
  return pattern.exec(text)
}

function readIdent(text: string, at: number): { value: string; end: number } | null {
  const match = matchAt(IDENT_AT, text, at)
  return match ? { value: match[0], end: IDENT_AT.lastIndex } : null
}

function readQuotedString(
  text: string,
  at: number,
): { end: number; quote: string; target: string } | null {
  const quote = text[at]
  if (quote !== "'" && quote !== '"') return null
  for (let i = at + 1; i < text.length;) {
    const ch = text[i]!
    if (ch === '\\') {
      i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : 2
      continue
    }
    if (ch === '\n' || ch === '\r') return null
    if (ch === quote) return { end: i + 1, quote, target: text.slice(at + 1, i) }
    i++
  }
  return null
}

function skipString(text: string, at: number): number {
  const quote = text[at]!
  for (let i = at + 1; i < text.length;) {
    const ch = text[i]!
    if (ch === '\\') {
      i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : 2
      continue
    }
    if (ch === quote) return i + 1
    if (ch === '\n' || ch === '\r') return i
    i++
  }
  return text.length
}

function skipWsAndComments(text: string, at: number): number {
  let i = at
  while (i < text.length) {
    const ws = matchAt(WS_AT, text, i)
    if (ws) {
      i = WS_AT.lastIndex
      continue
    }
    if (text[i] === '/' && text[i + 1] === '/') {
      i += 2
      while (i < text.length) {
        const ch = text[i]!
        if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') break
        i++
      }
      continue
    }
    if (text[i] === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2)
      if (close < 0) return text.length
      i = close + 2
      continue
    }
    break
  }
  return i
}

function scanTemplate(text: string, at: number): { end: number; expr: boolean } {
  for (let i = at; i < text.length;) {
    const ch = text[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') return { end: i + 1, expr: false }
    if (ch === '$' && text[i + 1] === '{') return { end: i + 2, expr: true }
    i++
  }
  return { end: text.length, expr: false }
}

function trySkipRegex(text: string, at: number): number {
  let inClass = false
  for (let i = at + 1; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '\\') {
      if (i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') {
        i++
        continue
      }
      return -1
    }
    if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') return -1
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) {
      let end = i + 1
      while (end < text.length && /[a-z]/i.test(text[end]!)) end++
      return end
    }
  }
  return -1
}

function skipNamedSpecifiers(text: string, openBrace: number): number {
  let i = skipWsAndComments(text, openBrace + 1)
  if (text[i] === '}') return i + 1
  while (i < text.length) {
    const first =
      text[i] === "'" || text[i] === '"' ? readQuotedString(text, i) : readIdent(text, i)
    if (!first) return -1
    i = skipWsAndComments(text, first.end)
    const maybeAs = readIdent(text, i)
    if (maybeAs?.value === 'as') {
      i = skipWsAndComments(text, maybeAs.end)
      const alias =
        text[i] === "'" || text[i] === '"' ? readQuotedString(text, i) : readIdent(text, i)
      if (!alias) return -1
      i = skipWsAndComments(text, alias.end)
    }
    if (text[i] === '}') return i + 1
    if (text[i] !== ',') return -1
    i = skipWsAndComments(text, i + 1)
    if (text[i] === '}') return i + 1
  }
  return -1
}

function parseFromClause(text: string, at: number, startIndex: number): Reference | null {
  const i = skipWsAndComments(text, at)
  const kw = readIdent(text, i)
  if (kw?.value !== 'from') return null
  const strAt = skipWsAndComments(text, kw.end)
  const spec = readQuotedString(text, strAt)
  if (!spec || spec.target.length === 0) return null
  return {
    index: startIndex,
    end: spec.end,
    target: spec.target,
    prefix: text.slice(startIndex, strAt),
    quote: spec.quote,
    suffix: '',
  }
}

function parseStaticDirective(
  text: string,
  keyword: 'import' | 'export',
  startIndex: number,
  afterKeyword: number,
): Reference | null {
  let i = skipWsAndComments(text, afterKeyword)
  if (i >= text.length) return null

  if (keyword === 'import') {
    if (text[i] === "'" || text[i] === '"') {
      const spec = readQuotedString(text, i)
      if (!spec || spec.target.length === 0) return null
      return {
        index: startIndex,
        end: spec.end,
        target: spec.target,
        prefix: text.slice(startIndex, i),
        quote: spec.quote,
        suffix: '',
      }
    }
    if (text[i] === '(' || text[i] === '.') return null

    if (text[i] === '*') {
      i = skipWsAndComments(text, i + 1)
      const asKw = readIdent(text, i)
      if (asKw?.value !== 'as') return null
      i = skipWsAndComments(text, asKw.end)
      const binding = readIdent(text, i)
      return binding ? parseFromClause(text, binding.end, startIndex) : null
    }

    if (text[i] === '{') {
      const afterBrace = skipNamedSpecifiers(text, i)
      return afterBrace < 0 ? null : parseFromClause(text, afterBrace, startIndex)
    }

    const def = readIdent(text, i)
    if (!def) return null
    i = skipWsAndComments(text, def.end)
    if (text[i] === ',') {
      i = skipWsAndComments(text, i + 1)
      if (text[i] === '*') {
        i = skipWsAndComments(text, i + 1)
        const asKw = readIdent(text, i)
        if (asKw?.value !== 'as') return null
        i = skipWsAndComments(text, asKw.end)
        const binding = readIdent(text, i)
        return binding ? parseFromClause(text, binding.end, startIndex) : null
      }
      if (text[i] === '{') {
        const afterBrace = skipNamedSpecifiers(text, i)
        return afterBrace < 0 ? null : parseFromClause(text, afterBrace, startIndex)
      }
      return null
    }
    return parseFromClause(text, def.end, startIndex)
  }

  if (text[i] === '*') {
    i = skipWsAndComments(text, i + 1)
    const next = readIdent(text, i)
    if (next?.value === 'as') {
      i = skipWsAndComments(text, next.end)
      const exported =
        text[i] === "'" || text[i] === '"' ? readQuotedString(text, i) : readIdent(text, i)
      return exported ? parseFromClause(text, exported.end, startIndex) : null
    }
    return parseFromClause(text, i, startIndex)
  }

  if (text[i] === '{') {
    const afterBrace = skipNamedSpecifiers(text, i)
    return afterBrace < 0 ? null : parseFromClause(text, afterBrace, startIndex)
  }

  return null
}

/** `import 'a'`, `import x from 'a'` and `export x from 'a'`, skipping strings, comments and templates. */
export function staticImports(text: string): NextReference {
  let cursor = 0
  let prevIsDot = false
  let regexAllowed = true
  let noRegexBefore = 0
  const templateDepths: number[] = []

  const reset = (): void => {
    cursor = 0
    prevIsDot = false
    regexAllowed = true
    noRegexBefore = 0
    templateDepths.length = 0
  }

  return (from) => {
    if (from < cursor) reset()

    while (cursor < text.length) {
      const skipped = skipWsAndComments(text, cursor)
      if (skipped !== cursor) {
        cursor = skipped
        continue
      }
      const ch = text[cursor]!

      if (ch === "'" || ch === '"') {
        cursor = skipString(text, cursor)
        prevIsDot = false
        regexAllowed = false
        continue
      }

      if (ch === '`') {
        const scanned = scanTemplate(text, cursor + 1)
        cursor = scanned.end
        prevIsDot = false
        if (scanned.expr) {
          templateDepths.push(0)
          regexAllowed = true
        } else {
          regexAllowed = false
        }
        continue
      }

      if (ch === '{') {
        if (templateDepths.length > 0) templateDepths[templateDepths.length - 1]!++
        cursor++
        prevIsDot = false
        regexAllowed = true
        continue
      }

      if (ch === '}') {
        if (templateDepths.length > 0) {
          if (templateDepths[templateDepths.length - 1] === 0) {
            templateDepths.pop()
            const scanned = scanTemplate(text, cursor + 1)
            cursor = scanned.end
            prevIsDot = false
            if (scanned.expr) {
              templateDepths.push(0)
              regexAllowed = true
            } else {
              regexAllowed = false
            }
            continue
          }
          templateDepths[templateDepths.length - 1]!--
        }
        cursor++
        prevIsDot = false
        regexAllowed = true
        continue
      }

      if (ch === '/' && regexAllowed && cursor >= noRegexBefore) {
        const end = trySkipRegex(text, cursor)
        if (end > 0) {
          cursor = end
          prevIsDot = false
          regexAllowed = false
          continue
        }
        const nl = text.indexOf('\n', cursor + 1)
        noRegexBefore = nl < 0 ? text.length : nl
      }

      const ident = readIdent(text, cursor)
      if (ident) {
        if (
          templateDepths.length === 0 &&
          !prevIsDot &&
          (ident.value === 'import' || ident.value === 'export')
        ) {
          const found = parseStaticDirective(text, ident.value, cursor, ident.end)
          if (found) {
            cursor = found.end
            prevIsDot = false
            regexAllowed = true
            if (found.index >= from) return found
            continue
          }
        }
        cursor = ident.end
        prevIsDot = false
        regexAllowed = REGEX_BEFORE_KEYWORDS.has(ident.value)
        continue
      }

      if (ch >= '0' && ch <= '9') {
        let end = cursor + 1
        while (end < text.length && /[0-9a-zA-Z._]/.test(text[end]!)) {
          if ((text[end] === 'e' || text[end] === 'E') && /[+-]/.test(text[end + 1] ?? '')) {
            end += 2
            continue
          }
          end++
        }
        cursor = end
        prevIsDot = false
        regexAllowed = false
        continue
      }

      if ((ch === '+' && text[cursor + 1] === '+') || (ch === '-' && text[cursor + 1] === '-')) {
        cursor += 2
        prevIsDot = false
        regexAllowed = false
        continue
      }

      cursor++
      prevIsDot = ch === '.'
      regexAllowed = ch !== ')' && ch !== ']'
    }

    return null
  }
}

/** `import('a')`. */
export function dynamicImports(text: string): NextReference {
  const pattern = /\b(import\s*\(\s*)(["'])([^"']+)\2(\s*\))/g
  return (from) => {
    const found = matchAt(pattern, text, from)
    if (!found) return null
    const [whole, prefix, quote, target, suffix] = found as unknown as string[]
    return {
      index: found.index,
      end: found.index + whole!.length,
      target: target!,
      prefix: prefix!,
      quote: quote!,
      suffix: suffix!,
    }
  }
}

/** `@import 'a' media;` and `@import url(a) media;`. */
export function cssImports(text: string): NextReference {
  const pattern =
    /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)|"([^"]+)"|'([^']+)')([^;]*);/gi
  // Nothing after the last semicolon ends, so no search has to go through it to find that out.
  const ended = text.slice(0, text.lastIndexOf(';') + 1)
  return (from) => {
    const found = matchAt(pattern, ended, from)
    if (!found) return null
    return {
      index: found.index,
      end: found.index + found[0].length,
      target: found[1] ?? found[2] ?? found[3] ?? found[4] ?? found[5] ?? '',
      prefix: '',
      quote: '',
      suffix: found[6]!,
    }
  }
}

/** `url(a)`, `url("a")` and `url('a')`. */
export function cssUrls(text: string): NextReference {
  const open = /url\(\s*/gi
  const quoted = /(?:"([^"]*)"|'([^']*)')\s*\)/y
  const bare = /[^)\s'"]+/y
  const close = /\s*\)/y
  /** Where a bare address without its bracket ends: one that starts in it has none either. */
  let unclosed = 0
  return (from) => {
    open.lastIndex = from
    for (let start = open.exec(text); start; start = open.exec(text)) {
      const after = open.lastIndex
      if (after < unclosed) continue
      const inQuotes = matchAt(quoted, text, after)
      let target = inQuotes?.[1] ?? inQuotes?.[2]
      let end = after + (inQuotes?.[0].length ?? 0)
      if (!inQuotes) {
        const address = matchAt(bare, text, after)
        if (!address) continue
        const addressEnd = after + address[0].length
        const closed = matchAt(close, text, addressEnd)
        if (!closed) {
          unclosed = addressEnd
          continue
        }
        target = address[0]
        end = addressEnd + closed[0].length
      }
      return { index: start.index, end, target: target!, prefix: '', quote: '', suffix: '' }
    }
    return null
  }
}

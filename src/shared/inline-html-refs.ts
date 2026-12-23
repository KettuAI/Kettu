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

const NAMED = /(["'])([^"']+)\1/y

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at
  return pattern.exec(text)
}

/** `import 'a'`, `import x from 'a'` and `export x from 'a'`. */
export function staticImports(text: string): NextReference {
  const keyword = /\b(?:import|export)\s+/g
  const clause = /\sfrom\s+(["'])([^"']+)\1/g
  const clauseHere = new RegExp(clause.source, 'y')
  let ahead: RegExpExecArray | null | undefined

  /** The first `from 'a'` at or after `at`, looked for once until the search has passed it. */
  const clauseFrom = (at: number): RegExpExecArray | null => {
    if (ahead === undefined || (ahead !== null && ahead.index < at)) {
      ahead = matchAt(clause, text, at)
    }
    return ahead
  }

  return (from) => {
    keyword.lastIndex = from
    for (let start = keyword.exec(text); start; start = keyword.exec(text)) {
      const after = keyword.lastIndex
      // Of two spaces the second may already belong to the clause.
      const twoSpaces = start[0].length > 'import '.length
      const found =
        clauseFrom(after) ??
        (twoSpaces ? matchAt(clauseHere, text, after - 1) : null) ??
        matchAt(NAMED, text, after)
      if (!found) continue
      const quote = found[1]!
      const target = found[2]!
      const end = found.index + found[0].length
      const prefix = text.slice(start.index, end - target.length - 2)
      return { index: start.index, end, target, prefix, quote, suffix: '' }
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

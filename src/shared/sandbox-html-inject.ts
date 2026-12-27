// Safe HTML head injection for sandboxed iframes and standalone HTML wrappers.
// Scans past leading whitespace, doctypes, and HTML comments without `String.prototype.replace`
// so `$` sequences in injected payloads are never expanded and commented tags are never matched.

function isHtmlSpace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d
}

function isAsciiLetter(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)
}

/** Advances past leading whitespace, HTML comments, and (optionally) `<!doctype ...>` declarations. */
function skipLeadingTrivia(html: string, from: number, allowDoctype: boolean): number {
  const n = html.length
  let i = from
  while (i < n) {
    while (i < n && isHtmlSpace(html.charCodeAt(i))) i++
    if (i >= n) return n
    if (html.startsWith('<!--', i)) {
      // HTML5 abruptly-closed comments terminate immediately at `>`.
      if (html.startsWith('<!-->', i)) {
        i += 5
        continue
      }
      if (html.startsWith('<!--->', i)) {
        i += 6
        continue
      }
      const close = html.indexOf('-->', i + 4)
      if (close < 0) return n
      i = close + 3
      continue
    }
    if (
      allowDoctype &&
      html.charCodeAt(i) === 0x3c &&
      html.charCodeAt(i + 1) === 0x21 &&
      html.slice(i + 2, i + 9).toLowerCase() === 'doctype'
    ) {
      const afterKeyword = html.charCodeAt(i + 9)
      if (isHtmlSpace(afterKeyword) || afterKeyword === 0x3e) {
        const close = html.indexOf('>', i + 9)
        if (close < 0) return n
        i = close + 1
        continue
      }
    }
    break
  }
  return i
}

/** Reads a complete HTML start tag at `from`, respecting quoted attribute values; null if malformed. */
function readStartTagAt(html: string, from: number): { name: string; end: number } | null {
  const n = html.length
  if (
    from + 2 >= n ||
    html.charCodeAt(from) !== 0x3c ||
    !isAsciiLetter(html.charCodeAt(from + 1))
  ) {
    return null
  }
  let nameEnd = from + 2
  while (nameEnd < n) {
    const c = html.charCodeAt(nameEnd)
    if (isHtmlSpace(c) || c === 0x2f || c === 0x3e) break
    nameEnd++
  }
  const name = html.slice(from + 1, nameEnd).toLowerCase()
  let i = nameEnd
  while (i < n) {
    const c = html.charCodeAt(i)
    if (c === 0x3e) return { name, end: i + 1 }
    if (isHtmlSpace(c) || c === 0x2f) {
      i++
      continue
    }
    // Attribute name.
    i++
    while (i < n) {
      const d = html.charCodeAt(i)
      if (isHtmlSpace(d) || d === 0x2f || d === 0x3e || d === 0x3d) break
      i++
    }
    while (i < n && isHtmlSpace(html.charCodeAt(i))) i++
    if (html.charCodeAt(i) !== 0x3d) continue
    i++
    while (i < n && isHtmlSpace(html.charCodeAt(i))) i++
    const quote = html.charCodeAt(i)
    if (quote === 0x22 || quote === 0x27) {
      const close = html.indexOf(html.charAt(i), i + 1)
      if (close < 0) return null
      i = close + 1
    } else {
      while (i < n && !isHtmlSpace(html.charCodeAt(i)) && html.charCodeAt(i) !== 0x3e) i++
    }
  }
  return null
}

/**
 * Locates the document's active leading `<head>` or `<html>` open tag outside leading whitespace,
 * HTML comments, and doctypes. Returns `null` for HTML fragments or documents whose first active
 * token is neither `<html>` nor `<head>` (including raw-text elements or leading text).
 */
export function findDocumentHeadTarget(
  html: string,
): { kind: 'head' | 'html'; end: number } | null {
  const start = html.charCodeAt(0) === 0xfeff ? 1 : 0
  const firstAt = skipLeadingTrivia(html, start, true)
  const first = readStartTagAt(html, firstAt)
  if (!first) return null
  if (first.name === 'head') {
    return { kind: 'head', end: first.end }
  }
  if (first.name === 'html') {
    const secondAt = skipLeadingTrivia(html, first.end, false)
    const second = readStartTagAt(html, secondAt)
    if (second?.name === 'head') {
      return { kind: 'head', end: second.end }
    }
    return { kind: 'html', end: first.end }
  }
  return null
}

/**
 * Serializes a value as inline `<script>` JSON that cannot close the enclosing script tag or open
 * HTML comment states, and escapes Unicode line separators.
 */
export function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

/**
 * Injects `headContent` into the active `<head>` of `html`, synthesizing `<head>` immediately
 * after `<html>` when absent, or wrapping raw fragments in a complete HTML document.
 *
 * Uses index slicing instead of `String.prototype.replace` so `$` metacharacters (`$$`, `$&`,
 * `$'`, `` $` ``, `$1`) in `headContent` are never expanded.
 */
export function injectSandboxedHtmlHead(
  html: string,
  headContent: string,
  options?: { fragmentHeadPrefix?: string },
): string {
  const target = findDocumentHeadTarget(html)
  if (target?.kind === 'head') {
    return `${html.slice(0, target.end)}${headContent}${html.slice(target.end)}`
  }
  if (target?.kind === 'html') {
    return `${html.slice(0, target.end)}<head>${headContent}</head>${html.slice(target.end)}`
  }
  const prefix = options?.fragmentHeadPrefix ?? ''
  return `<!doctype html><html><head>${prefix}${headContent}</head><body>${html}</body></html>`
}

function skipRawTextElement(html: string, from: number, tag: 'script' | 'style'): number {
  const lower = html.toLowerCase()
  const needle = `</${tag}`
  for (let pos = from; pos < html.length;) {
    const hit = lower.indexOf(needle, pos)
    if (hit < 0) return html.length
    const after = hit + needle.length
    const next = html.charCodeAt(after)
    if (after >= html.length || isHtmlSpace(next) || next === 0x2f || next === 0x3e) {
      const close = html.indexOf('>', after)
      return close < 0 ? html.length : close + 1
    }
    pos = after
  }
  return html.length
}

/**
 * Scans HTML start tags per HTML5 tokenization (handling `/` separators, newlines, unquoted
 * attributes containing quotes/apostrophes, and arbitrary attribute lengths) to detect
 * `<script src>`, `<iframe/frame/embed src>`, and `<object data>` blocked by `GENUI_SANDBOX_CSP`.
 */
export function findForbiddenSandboxedResourceTag(
  html: string,
): 'script' | 'frame_or_object' | null {
  const n = html.length
  for (let i = 0; i < n;) {
    const lt = html.indexOf('<', i)
    if (lt < 0 || lt + 1 >= n) return null
    if (html.startsWith('<!--', lt)) {
      if (html.startsWith('<!-->', lt)) i = lt + 5
      else if (html.startsWith('<!--->', lt)) i = lt + 6
      else {
        const close = html.indexOf('-->', lt + 4)
        if (close < 0) return null
        i = close + 3
      }
      continue
    }
    if (!isAsciiLetter(html.charCodeAt(lt + 1))) {
      i = lt + 1
      continue
    }
    let cursor = lt + 2
    while (cursor < n) {
      const c = html.charCodeAt(cursor)
      if (isHtmlSpace(c) || c === 0x2f || c === 0x3e || c === 0x3c) break
      cursor++
    }
    const tag = html.slice(lt + 1, cursor).toLowerCase()
    const forbiddenAttr =
      tag === 'script' || tag === 'iframe' || tag === 'frame' || tag === 'embed'
        ? 'src'
        : tag === 'object'
          ? 'data'
          : null
    let closed = false
    while (cursor < n) {
      const c = html.charCodeAt(cursor)
      if (c === 0x3e) {
        cursor++
        closed = true
        break
      }
      if (isHtmlSpace(c) || c === 0x2f) {
        cursor++
        continue
      }
      const attrStart = cursor++
      while (cursor < n) {
        const d = html.charCodeAt(cursor)
        if (isHtmlSpace(d) || d === 0x2f || d === 0x3e || d === 0x3d) break
        cursor++
      }
      const attrName = html.slice(attrStart, cursor).toLowerCase()
      while (cursor < n && isHtmlSpace(html.charCodeAt(cursor))) cursor++
      if (cursor < n && html.charCodeAt(cursor) === 0x3d) {
        cursor++
        while (cursor < n && isHtmlSpace(html.charCodeAt(cursor))) cursor++
        const quote = html.charCodeAt(cursor)
        if (quote === 0x22 || quote === 0x27) {
          const close = html.indexOf(html.charAt(cursor), cursor + 1)
          cursor = close < 0 ? n : close + 1
        } else {
          while (
            cursor < n &&
            !isHtmlSpace(html.charCodeAt(cursor)) &&
            html.charCodeAt(cursor) !== 0x3e
          )
            cursor++
        }
      }
      if (forbiddenAttr !== null && attrName === forbiddenAttr) {
        return tag === 'script' ? 'script' : 'frame_or_object'
      }
    }
    i =
      closed && (tag === 'script' || tag === 'style')
        ? skipRawTextElement(html, cursor, tag)
        : cursor
  }
  return null
}

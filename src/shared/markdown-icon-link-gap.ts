// Post-sanitize rehype plugin that marks inline `<a>` elements directly adjacent to CJK or ASCII
// alphanumeric text so CSS can add subtle visual breathing room around leading link icons without
// mutating DOM text nodes, clipboard text, underline bounds, or selection offsets.

export interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

/** Data attributes forwarded from `rehypeIconLinkGaps` to icon-prefixed inline link components. */
export interface IconGapProps {
  'data-icon-gap-start'?: ''
  'data-icon-gap-end'?: ''
}

// Strict positive whitelist: CJK letters/ideographic numbers (Han, Hiragana, Katakana, Hangul
// intersected with Unicode Letter/Number to exclude CJK radicals and symbols) or ASCII alnum.
const ADJACENT_TEXT_CHAR =
  /^(?:(?=[\p{L}\p{N}])[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[A-Za-z0-9])$/u

// Subtrees whose contents are never inline prose links.
const SKIP_TAGS = new Set(['pre', 'svg', 'math', 'script', 'style', 'textarea'])

// Block elements whose inline flow is inspected for `<a>` text boundaries.
const BLOCK_TAGS = new Set([
  'p',
  'li',
  'td',
  'th',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'dd',
  'dt',
  'figcaption',
  'summary',
  'caption',
  'div',
])

// Elements that break inline text adjacency (line breaks, replaced/void elements, nested blocks).
const BARRIER_TAGS = new Set([
  'br',
  'hr',
  'wbr',
  'img',
  'input',
  'svg',
  'math',
  'video',
  'audio',
  'canvas',
  'iframe',
  'object',
  'embed',
  'table',
  'ul',
  'ol',
  'dl',
  'pre',
  'details',
  'figure',
  'section',
  'article',
  'aside',
  'header',
  'footer',
  'nav',
  'main',
  'form',
  'fieldset',
  'address',
  ...BLOCK_TAGS,
])

type FlowItem =
  { kind: 'text'; value: string } | { kind: 'link'; node: HastNode } | { kind: 'barrier' }

/** Returns the first full Unicode code point of `text`, or `''` when empty. */
function firstCodePoint(text: string): string {
  const cp = text.codePointAt(0)
  return cp === undefined ? '' : String.fromCodePoint(cp)
}

/** Returns the last full Unicode code point of `text`, or `''` when empty. */
function lastCodePoint(text: string): string {
  if (text.length === 0) return ''
  const last = text.charCodeAt(text.length - 1)
  if (last >= 0xdc00 && last <= 0xdfff && text.length >= 2) {
    const prev = text.charCodeAt(text.length - 2)
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return text.slice(text.length - 2)
    }
  }
  return text.slice(text.length - 1)
}

/** Whether a single character should trigger an icon-link visual gap when directly adjacent. */
export function isIconGapAdjacentChar(char: string): boolean {
  return char !== '' && ADJACENT_TEXT_CHAR.test(char)
}

/** Last visible character inside an inline element before any trailing barrier, or `''`. */
function lastTextCharOf(node: HastNode): string {
  const children = node.children
  if (!children) return ''
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i]!
    if (child.type === 'text') {
      if (child.value && child.value.length > 0) return lastCodePoint(child.value)
      continue
    }
    if (child.type === 'element') {
      if (child.tagName && BARRIER_TAGS.has(child.tagName)) return ''
      const found = lastTextCharOf(child)
      if (found !== '') return found
    }
  }
  return ''
}

/** Linearizes a block's direct inline flow without descending into `<a>` or nested blocks. */
function collectInlineFlow(children: readonly HastNode[], out: FlowItem[]): void {
  for (const child of children) {
    if (child.type === 'text') {
      if (child.value && child.value.length > 0) {
        out.push({ kind: 'text', value: child.value })
      }
      continue
    }
    if (child.type !== 'element') continue
    const tag = child.tagName ?? ''
    if (tag === 'a') {
      out.push({ kind: 'link', node: child })
      continue
    }
    if (BARRIER_TAGS.has(tag)) {
      out.push({ kind: 'barrier' })
      continue
    }
    if (child.children) {
      collectInlineFlow(child.children, out)
    }
  }
}

function markBlockLinks(block: HastNode): void {
  if (!block.children || block.children.length === 0) return
  const flow: FlowItem[] = []
  collectInlineFlow(block.children, flow)
  for (let i = 0; i < flow.length; i++) {
    const item = flow[i]!
    if (item.kind !== 'link') continue

    const prev = flow[i - 1]
    const next = flow[i + 1]

    const prevChar =
      prev?.kind === 'text'
        ? lastCodePoint(prev.value)
        : prev?.kind === 'link'
          ? lastTextCharOf(prev.node)
          : ''
    // When another link immediately follows, that link owns the leading gap before its own icon.
    const nextChar = next?.kind === 'text' ? firstCodePoint(next.value) : ''

    const gapStart = isIconGapAdjacentChar(prevChar)
    const gapEnd = isIconGapAdjacentChar(nextChar)
    if (!gapStart && !gapEnd) continue

    const properties: Record<string, unknown> = { ...item.node.properties }
    if (gapStart) properties.dataIconGapStart = ''
    if (gapEnd) properties.dataIconGapEnd = ''
    item.node.properties = properties
  }
}

/**
 * Marks `<a>` elements inside block containers with `dataIconGapStart` / `dataIconGapEnd` when
 * directly adjacent to CJK characters or ASCII alphanumerics. Must run after `rehype-sanitize`,
 * which strips custom `data-*` attributes.
 */
export function rehypeIconLinkGaps() {
  const visit = (node: HastNode): void => {
    if (node.type === 'element') {
      const tag = node.tagName ?? ''
      if (SKIP_TAGS.has(tag) || tag === 'a') return
      if (BLOCK_TAGS.has(tag)) markBlockLinks(node)
    }
    node.children?.forEach(visit)
  }
  return visit
}

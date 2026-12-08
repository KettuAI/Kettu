// Safe HTML <img> extraction and DOM rendering for the read-only Files pane Markdown reader.
// Builds whitelisted DOM nodes without innerHTML and loads only local project images granted by
// the host through previewImagePath.

import type { JSONContent } from '@tiptap/core'
import type { MediaGrant } from '@shared/media'
import {
  imageSizeStyle,
  isLocalImage,
  parseImageDimension,
  type ImageDimension,
} from '@renderer/features/session/markdown/local-images'

export type HtmlAlign = 'left' | 'center' | 'right'

/** One `<img>` element found in an HTML fragment, with safe layout and link context. */
export interface ParsedHtmlImage {
  start: number
  end: number
  src: string
  alt: string
  title: string
  width: ImageDimension | null
  height: ImageDimension | null
  align: HtmlAlign | null
  href: string | null
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
}

// Containers whose contents are never rendered as visible HTML images.
const SKIP_CONTAINERS = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'noscript',
  'template',
  'iframe',
  'svg',
  'math',
  'pre',
  'code',
])

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

const ALIGN_TAGS = new Set(['div', 'p', 'figure', 'td', 'th', 'center'])
const STANDALONE_TAGS = new Set([
  'img',
  'a',
  'br',
  'div',
  'p',
  'span',
  'center',
  'picture',
  'source',
  'figure',
])
const NON_IMAGE_RAW_KINDS = new Set(['CommentBlock', 'ProcessingInstructionBlock', 'LinkReference'])

type ParsedTag =
  | { kind: 'comment'; end: number }
  | { kind: 'other'; end: number }
  | { kind: 'close'; tagName: string; end: number }
  | {
      kind: 'open'
      tagName: string
      attrs: Record<string, string>
      selfClosing: boolean
      start: number
      end: number
    }

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] !== '#') return NAMED_ENTITIES[name.toLowerCase()] ?? entity
    const code =
      name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : '\uFFFD'
  })
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d
}

function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c
}

function parseAlign(tagName: string, raw: string | undefined): HtmlAlign | null {
  if (tagName === 'center') return 'center'
  if (!raw || !ALIGN_TAGS.has(tagName)) return null
  const value = raw.trim().toLowerCase()
  return value === 'left' || value === 'center' || value === 'right' ? value : null
}

function safeWebHref(raw: string | undefined): string | null {
  if (!raw) return null
  const parsed = URL.parse(raw.trim())
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
  return parsed.href
}

/** Parses one HTML tag starting at `start` (`source[start] === '<'`), or returns null. */
function parseTag(source: string, start: number): ParsedTag | null {
  const len = source.length
  if (start + 1 >= len) return null
  if (source.startsWith('<!--', start)) {
    const close = source.indexOf('-->', start + 4)
    return { kind: 'comment', end: close < 0 ? len : close + 3 }
  }
  const next = source[start + 1]!
  if (next === '!' || next === '?') {
    const close = source.indexOf('>', start + 2)
    return close < 0 ? null : { kind: 'other', end: close + 1 }
  }
  if (next === '/') {
    let i = start + 2
    if (i >= len || !isAsciiLetter(source.charCodeAt(i))) return null
    const nameStart = i
    while (i < len && isTagNameChar(source.charCodeAt(i))) i++
    const tagName = source.slice(nameStart, i).toLowerCase()
    while (i < len && isSpace(source.charCodeAt(i))) i++
    if (i >= len || source[i] !== '>') return null
    return { kind: 'close', tagName, end: i + 1 }
  }
  if (!isAsciiLetter(source.charCodeAt(start + 1))) return null

  let i = start + 1
  const nameStart = i
  while (i < len && isTagNameChar(source.charCodeAt(i))) i++
  const tagName = source.slice(nameStart, i).toLowerCase()
  if (i >= len) return null
  const afterName = source.charCodeAt(i)
  if (!isSpace(afterName) && source[i] !== '>' && source[i] !== '/') return null

  const attrs: Record<string, string> = {}
  let selfClosing = false

  while (i < len) {
    while (i < len && isSpace(source.charCodeAt(i))) i++
    if (i >= len) return null
    const ch = source[i]!
    if (ch === '>') {
      return { kind: 'open', tagName, attrs, selfClosing, start, end: i + 1 }
    }
    if (ch === '/' && source[i + 1] === '>') {
      selfClosing = true
      return { kind: 'open', tagName, attrs, selfClosing, start, end: i + 2 }
    }
    if (ch === '<') return null

    const attrStart = i
    while (i < len) {
      const c = source[i]!
      if (isSpace(source.charCodeAt(i)) || c === '=' || c === '>' || c === '/' || c === '<') break
      i++
    }
    if (i === attrStart) {
      i++
      continue
    }
    const attrName = source.slice(attrStart, i).toLowerCase()
    while (i < len && isSpace(source.charCodeAt(i))) i++

    let value = ''
    if (i < len && source[i] === '=') {
      i++
      while (i < len && isSpace(source.charCodeAt(i))) i++
      if (i >= len) return null
      const quote = source[i]!
      if (quote === '"' || quote === "'") {
        i++
        const valStart = i
        const closeQuote = source.indexOf(quote, i)
        if (closeQuote < 0) return null
        value = decodeHtmlEntities(source.slice(valStart, closeQuote))
        i = closeQuote + 1
      } else {
        const valStart = i
        while (i < len) {
          const c = source[i]!
          if (isSpace(source.charCodeAt(i)) || c === '>' || c === '<') break
          if (c === '/' && source[i + 1] === '>') break
          i++
        }
        value = decodeHtmlEntities(source.slice(valStart, i))
      }
    }
    if (!(attrName in attrs)) attrs[attrName] = value
  }
  return null
}

/** Finds the position right after a matching `</tagName>` closing tag, case-insensitively. */
function skipContainer(source: string, from: number, tagName: string): number {
  const lower = source.toLowerCase()
  const needle = `</${tagName}`
  let pos = from
  while (pos < source.length) {
    const idx = lower.indexOf(needle, pos)
    if (idx < 0) return source.length
    let end = idx + needle.length
    while (end < source.length && isSpace(source.charCodeAt(end))) end++
    if (source[end] === '>') return end + 1
    pos = idx + 2
  }
  return source.length
}

/** Replaces matched backtick code spans with spaces so code examples are not parsed as HTML. */
function maskCodeSpans(text: string): string {
  const runs = [...text.matchAll(/`+/g)]
  if (runs.length < 2) return text
  let out = ''
  let done = 0
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]!
    const j = runs.findIndex((run, k) => k > i && run[0].length === open[0].length)
    if (j === -1) continue
    const end = runs[j]!.index + runs[j]![0].length
    out += text.slice(done, open.index) + ' '.repeat(end - open.index)
    done = end
    i = j
  }
  return out + text.slice(done)
}

/** Extracts `<img>` elements from an HTML fragment while skipping comments and raw/unsafe tags. */
export function parseHtmlImages(source: string): ParsedHtmlImage[] {
  const images: ParsedHtmlImage[] = []
  const stack: { tagName: string; align: HtmlAlign | null; href: string | null }[] = []
  let i = 0

  while (i < source.length) {
    const lt = source.indexOf('<', i)
    if (lt < 0) break
    const tag = parseTag(source, lt)
    if (!tag) {
      i = lt + 1
      continue
    }
    i = tag.end
    if (tag.kind === 'comment' || tag.kind === 'other') continue
    if (tag.kind === 'close') {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k]!.tagName === tag.tagName) {
          stack.length = k
          break
        }
      }
      continue
    }
    if (SKIP_CONTAINERS.has(tag.tagName)) {
      if (!tag.selfClosing) i = skipContainer(source, i, tag.tagName)
      continue
    }
    if (tag.tagName === 'img') {
      const src = (tag.attrs.src ?? '').trim()
      if (!src) continue
      let align: HtmlAlign | null = null
      let href: string | null = null
      for (let k = stack.length - 1; k >= 0; k--) {
        if (align === null && stack[k]!.align !== null) align = stack[k]!.align
        if (href === null && stack[k]!.href !== null) href = stack[k]!.href
      }
      const height = parseImageDimension(tag.attrs.height)
      images.push({
        start: tag.start,
        end: tag.end,
        src,
        alt: tag.attrs.alt ?? '',
        title: tag.attrs.title ?? '',
        width: parseImageDimension(tag.attrs.width),
        height: height?.unit === 'px' ? height : null,
        align,
        href,
      })
      continue
    }
    if (!tag.selfClosing && !VOID_TAGS.has(tag.tagName)) {
      stack.push({
        tagName: tag.tagName,
        align: parseAlign(tag.tagName, tag.attrs.align),
        href: tag.tagName === 'a' ? safeWebHref(tag.attrs.href) : null,
      })
    }
  }
  return images
}

/**
 * Whether `source` consists exclusively of HTML image tags (optionally wrapped in alignment/link
 * container tags) and whitespace, with no surrounding prose text.
 */
export function isStandaloneHtmlImages(source: string): boolean {
  let hasImage = false
  let i = 0
  while (i < source.length) {
    const lt = source.indexOf('<', i)
    if (lt < 0) {
      if (source.slice(i).trim() !== '') return false
      break
    }
    if (source.slice(i, lt).trim() !== '') return false
    const tag = parseTag(source, lt)
    if (!tag) return false
    i = tag.end
    if (tag.kind === 'comment') continue
    if (tag.kind === 'other') return false
    if (!STANDALONE_TAGS.has(tag.tagName)) return false
    if (tag.kind === 'open' && tag.tagName === 'img') hasImage = true
  }
  return hasImage
}

/** 判断块文本中（排除反引号代码后）是否包含 HTML `<img>` 标签，便于只读预览交由 rawBlock 渲染本地图片。 */
export function hasHtmlImages(source: string): boolean {
  return isStandaloneHtmlImages(source) || parseHtmlImages(maskCodeSpans(source)).length > 0
}

/**
 * Collects every image source referenced by `content`, including both standard Markdown `image`
 * nodes and local HTML `<img>` elements held in `rawBlock` nodes.
 */
export function collectReaderImages(content: JSONContent, out: string[] = []): string[] {
  if (content.type === 'image' && typeof content.attrs?.src === 'string') {
    out.push(content.attrs.src)
  } else if (content.type === 'rawBlock' && typeof content.attrs?.source === 'string') {
    const kind = String(content.attrs.kind ?? '')
    if (!NON_IMAGE_RAW_KINDS.has(kind)) {
      const text = kind === 'HTMLBlock' ? content.attrs.source : maskCodeSpans(content.attrs.source)
      for (const img of parseHtmlImages(text)) {
        if (isLocalImage(img.src)) out.push(img.src)
      }
    }
  }
  for (const child of content.content ?? []) collectReaderImages(child, out)
  return out
}

function applyImageDimensions(
  img: HTMLImageElement,
  width: ImageDimension | null,
  height: ImageDimension | null,
  grant: MediaGrant | undefined,
): void {
  const style = imageSizeStyle(width, height, grant?.width, grant?.height)
  img.style.width = style?.width ?? ''
  img.style.maxHeight = style?.maxHeight ?? ''
  img.style.objectFit = style?.objectFit ?? ''
}

function applyGrantedHtmlImage(img: HTMLImageElement, grant: MediaGrant | undefined): void {
  const width = parseImageDimension(img.dataset.imgWidth)
  const rawHeight = parseImageDimension(img.dataset.imgHeight)
  const height = rawHeight?.unit === 'px' ? rawHeight : null
  if (!grant) {
    img.removeAttribute('src')
    applyImageDimensions(img, width, height, undefined)
    return
  }
  if (img.dataset.failedSrc === grant.url) return
  if (grant.width) img.width = grant.width
  if (grant.height) img.height = grant.height
  applyImageDimensions(img, width, height, grant)
  if (img.getAttribute('src') !== grant.url) {
    img.src = grant.url
  }
}

function createLocalHtmlImage(
  parsed: ParsedHtmlImage,
  granted: ReadonlyMap<string, MediaGrant>,
  inline: boolean,
): HTMLImageElement {
  const img = document.createElement('img')
  img.dataset.localSrc = parsed.src
  if (parsed.width) img.dataset.imgWidth = parsed.width.css
  if (parsed.height) img.dataset.imgHeight = parsed.height.css
  if (inline) img.dataset.inlineHtmlImage = ''
  img.alt = parsed.alt
  if (parsed.title) img.title = parsed.title
  img.decoding = 'async'
  img.loading = 'lazy'
  img.addEventListener('error', () => {
    const failed = img.getAttribute('src')
    if (failed) img.dataset.failedSrc = failed
    img.removeAttribute('src')
  })
  applyGrantedHtmlImage(img, granted.get(parsed.src))
  return img
}

/**
 * Builds a safe DOM container for local HTML `<img>` elements found in `source`, or returns null
 * when `source` contains no local `<img>` elements.
 */
export function buildHtmlImageBlock(
  source: string,
  granted: ReadonlyMap<string, MediaGrant>,
): HTMLElement | null {
  const localImages = parseHtmlImages(source).filter((img) => isLocalImage(img.src))
  if (localImages.length === 0) return null
  const container = document.createElement('div')
  container.dataset.htmlImages = ''
  container.dataset.align = localImages[0]!.align ?? 'center'
  for (const parsed of localImages) {
    const img = createLocalHtmlImage(parsed, granted, false)
    if (parsed.href) {
      const link = document.createElement('a')
      link.href = parsed.href
      link.target = '_self'
      link.rel = 'noreferrer'
      link.append(img)
      container.append(link)
    } else {
      container.append(img)
    }
  }
  return container
}

/**
 * Replaces literal `<img ...>` tags inside text nodes of `root` (skipping `<code>` and `<pre>`)
 * with safe local `<img>` elements or plain alt text.
 */
export function replaceInlineHtmlImages(
  root: HTMLElement,
  granted: ReadonlyMap<string, MediaGrant>,
): void {
  const textNodes: Text[] = []
  const collect = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.nodeValue && /<img[\s/>]/i.test(node.nodeValue)) {
        textNodes.push(node as Text)
      }
      return
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const tag = (node as HTMLElement).tagName
      if (tag === 'CODE' || tag === 'PRE') return
    }
    for (let child = node.firstChild; child; child = child.nextSibling) collect(child)
  }
  collect(root)

  for (const textNode of textNodes) {
    const text = textNode.nodeValue ?? ''
    const images = parseHtmlImages(text)
    if (images.length === 0) continue
    const fragment = document.createDocumentFragment()
    let cursor = 0
    for (const parsed of images) {
      if (parsed.start > cursor) {
        fragment.append(document.createTextNode(text.slice(cursor, parsed.start)))
      }
      if (isLocalImage(parsed.src)) {
        fragment.append(createLocalHtmlImage(parsed, granted, true))
      } else if (parsed.alt) {
        fragment.append(document.createTextNode(parsed.alt))
      }
      cursor = parsed.end
    }
    if (cursor < text.length) {
      fragment.append(document.createTextNode(text.slice(cursor)))
    }
    textNode.parentNode?.replaceChild(fragment, textNode)
  }
}

/** Applies newly resolved local image grants to every rendered HTML `<img>` inside `root`. */
export function syncGrantedHtmlImages(
  root: ParentNode,
  granted: ReadonlyMap<string, MediaGrant>,
): void {
  for (const img of root.querySelectorAll<HTMLImageElement>('img[data-local-src]')) {
    const written = img.dataset.localSrc ?? ''
    applyGrantedHtmlImage(img, granted.get(written))
  }
}

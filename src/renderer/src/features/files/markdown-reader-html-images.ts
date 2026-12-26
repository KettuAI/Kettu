// Safe HTML <img> extraction and DOM rendering for the read-only Files pane Markdown reader.
// Builds whitelisted DOM nodes without innerHTML and loads only local project images granted by
// the host through previewImagePath.

import type { JSONContent } from '@tiptap/core'
import { inlineImage } from '@shared/inline-image'
import type { MediaGrant } from '@shared/media'
import {
  imageSizeStyle,
  isLocalImage,
  parseImageDimension,
  type ImageDimension,
} from '@renderer/features/session/markdown/local-images'

export type HtmlAlign = 'left' | 'center' | 'right'
export type HtmlTheme = 'light' | 'dark'

/** 经过白名单校验后的单个本地 `srcset` 候选项。 */
export interface LocalSrcsetCandidate {
  src: string
  descriptor: string | null
}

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
  middot: '·',
  bull: '•',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  divide: '÷',
  plusmn: '±',
  laquo: '«',
  raquo: '»',
  lsaquo: '‹',
  rsaquo: '›',
  larr: '←',
  rarr: '→',
  uarr: '↑',
  darr: '↓',
  harr: '↔',
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
  shy: '\u00ad',
  sect: '§',
  deg: '°',
  check: '✓',
}

const SRCSET_DESCRIPTOR_RE = /^(?:\d+(?:\.\d+)?x|\d+w)$/i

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
  'object',
  'applet',
  'form',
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

export type ParsedTag =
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

/** 解码常见命名实体与合法数字字符引用（拦截 NUL 与代理项码点）。 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] !== '#') return NAMED_ENTITIES[name.toLowerCase()] ?? entity
    const code =
      name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
    if (
      !Number.isFinite(code) ||
      code <= 0 ||
      code > 0x10ffff ||
      (code >= 0xd800 && code <= 0xdfff)
    ) {
      return '\uFFFD'
    }
    return String.fromCodePoint(code)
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

/** 判断字符串中是否包含 ASCII 控制字符（0x00–0x1F 或 0x7F）。 */
export function hasAsciiControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** 仅放行显式 `http:` / `https:` 安全外链，拒绝控制字符与危险协议。 */
export function safeWebHref(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || hasAsciiControlChar(trimmed) || !/^https?:/i.test(trimmed)) return null
  const parsed = URL.parse(trimmed)
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
  return parsed.href
}

/** 解析单个以 `<` 开头的 HTML 标签（含注释与声明），非法片段返回 null。 */
export function parseHtmlTag(source: string, start: number): ParsedTag | null {
  const len = source.length
  if (start + 1 >= len) return null
  if (source.startsWith('<!--', start)) {
    const close = source.indexOf('-->', start + 4)
    return { kind: 'comment', end: close < 0 ? len : close + 3 }
  }
  if (source.startsWith('<![CDATA[', start)) {
    const close = source.indexOf(']]>', start + 9)
    return { kind: 'other', end: close < 0 ? len : close + 3 }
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

/** 查找匹配的 `</tagName>` 结束标签之后的位置（大小写不敏感），用于跳过 raw-text 危险容器。 */
export function skipHtmlContainer(source: string, from: number, tagName: string): number {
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

/** 按嵌套深度跳过同名危险容器子树（如 `<form>`、`<object>`、`<svg>`、`<math>`）。 */
export function skipNestedHtmlContainer(source: string, from: number, tagName: string): number {
  let depth = 1
  let i = from
  while (i < source.length && depth > 0) {
    const lt = source.indexOf('<', i)
    if (lt < 0) return source.length
    const tag = parseHtmlTag(source, lt)
    if (!tag) {
      i = lt + 1
      continue
    }
    i = tag.end
    if (tag.kind === 'comment' || tag.kind === 'other') continue
    if (tag.kind === 'open' && tag.tagName === tagName && !tag.selfClosing) {
      depth++
    } else if (tag.kind === 'close' && tag.tagName === tagName) {
      depth--
    }
  }
  return i
}

/**
 * 解析 `<source srcset="...">` 中的本地图片候选列表。
 * 仅保留通过 `isLocalImage` 校验的本地路径与合法像素密度/宽度描述符，其余候选一律忽略。
 */
export function parseLocalSrcset(raw: string | undefined): LocalSrcsetCandidate[] {
  if (!raw) return []
  const candidates: LocalSrcsetCandidate[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const tokens = trimmed.split(/\s+/)
    let descriptor: string | null = null
    let url = trimmed
    if (tokens.length >= 2 && SRCSET_DESCRIPTOR_RE.test(tokens[tokens.length - 1]!)) {
      descriptor = tokens[tokens.length - 1]!.toLowerCase()
      url = trimmed.slice(0, trimmed.length - tokens[tokens.length - 1]!.length).trim()
    } else if (tokens.length > 1) {
      // 既可能是含空格的本地路径，也可能是非法描述符；若末段形如无效描述符且无扩展名则仍由后续校验兜底。
      url = trimmed
    }
    if (!url || !isLocalImage(url)) continue
    candidates.push({ src: url, descriptor })
  }
  return candidates
}

/** 将本地 `srcset` 候选序列化存入 `data-local-srcset`，供 grant 异步就绪与主题切换时还原。 */
export function serializeLocalSrcset(candidates: readonly LocalSrcsetCandidate[]): string {
  return JSON.stringify(candidates)
}

/** 从 `data-local-srcset` 还原本地 `srcset` 候选列表。 */
export function deserializeLocalSrcset(raw: string | undefined): LocalSrcsetCandidate[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: LocalSrcsetCandidate[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const src = (item as { src?: unknown }).src
      const descriptor = (item as { descriptor?: unknown }).descriptor
      if (typeof src !== 'string' || !isLocalImage(src)) continue
      if (descriptor !== null && descriptor !== undefined && typeof descriptor !== 'string')
        continue
      if (typeof descriptor === 'string' && !SRCSET_DESCRIPTOR_RE.test(descriptor)) continue
      out.push({ src, descriptor: descriptor ?? null })
    }
    return out
  } catch {
    return []
  }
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
    const tag = parseHtmlTag(source, lt)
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
      if (!tag.selfClosing) i = skipHtmlContainer(source, i, tag.tagName)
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
    const tag = parseHtmlTag(source, lt)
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

/** 提取 HTML 片段中 `<picture>` 内部 `<source srcset="...">` 引用的本地图片路径。 */
export function parseHtmlPictureSources(source: string): string[] {
  const paths: string[] = []
  let pictureDepth = 0
  let i = 0
  while (i < source.length) {
    const lt = source.indexOf('<', i)
    if (lt < 0) break
    const tag = parseHtmlTag(source, lt)
    if (!tag) {
      i = lt + 1
      continue
    }
    i = tag.end
    if (tag.kind === 'comment' || tag.kind === 'other') continue
    if (tag.kind === 'close') {
      if (tag.tagName === 'picture' && pictureDepth > 0) pictureDepth--
      continue
    }
    if (SKIP_CONTAINERS.has(tag.tagName)) {
      if (!tag.selfClosing) i = skipHtmlContainer(source, i, tag.tagName)
      continue
    }
    if (tag.tagName === 'picture' && !tag.selfClosing) {
      pictureDepth++
      continue
    }
    if (tag.tagName === 'source' && pictureDepth > 0) {
      for (const candidate of parseLocalSrcset(tag.attrs.srcset)) {
        paths.push(candidate.src)
      }
    }
  }
  return paths
}

export interface CollectReaderImagesOptions {
  /** Optional parser for non-HTML `rawBlock` Markdown sources so embedded Markdown images are also collected. */
  parseRawNodes?: (source: string) => readonly JSONContent[]
}

function collectMarkdownNodeImages(nodes: readonly JSONContent[], out: string[]): void {
  for (const node of nodes) {
    if (node.type === 'image' && typeof node.attrs?.src === 'string') {
      out.push(node.attrs.src)
    }
    if (node.content) collectMarkdownNodeImages(node.content, out)
  }
}

/**
 * Collects every image source referenced by `content`, including standard Markdown `image` nodes,
 * local HTML `<img>` tags, `<picture><source srcset>` candidates, and Markdown images inside
 * non-HTML `rawBlock` fallbacks.
 */
export function collectReaderImages(
  content: JSONContent,
  out: string[] = [],
  options?: CollectReaderImagesOptions,
): string[] {
  if (content.type === 'image' && typeof content.attrs?.src === 'string') {
    out.push(content.attrs.src)
  } else if (content.type === 'rawBlock' && typeof content.attrs?.source === 'string') {
    const kind = String(content.attrs.kind ?? '')
    if (!NON_IMAGE_RAW_KINDS.has(kind)) {
      const text = kind === 'HTMLBlock' ? content.attrs.source : maskCodeSpans(content.attrs.source)
      for (const src of parseHtmlPictureSources(text)) {
        out.push(src)
      }
      for (const img of parseHtmlImages(text)) {
        if (isLocalImage(img.src)) out.push(img.src)
      }
      if (kind !== 'HTMLBlock' && options?.parseRawNodes) {
        try {
          collectMarkdownNodeImages(options.parseRawNodes(content.attrs.source), out)
        } catch {
          // Ignore malformed blocks that cannot be parsed into ProseMirror nodes.
        }
      }
    }
  }
  for (const child of content.content ?? []) collectReaderImages(child, out, options)
  return out
}

const INLINE_IMAGE_PARENTS = new Set(['paragraph', 'heading', 'footnoteDefinition'])

/** What stands in for a picture written into the file that is not drawn. */
export interface InlineImageFallback {
  /** Said of one past the size limit. */
  tooLarge?: string
  /** The URLs of those that turned out not to be pictures, which show their alt text. */
  failed?: ReadonlySet<string>
}

/** The words for an inline picture past the size limit. */
export function tooLargeText(alt: string, tooLarge: string | undefined): string {
  return [alt, tooLarge].filter(Boolean).join(' · ')
}

/**
 * Replaces each Markdown `image` node's `src` with the granted media URL for its raw source, its
 * own data for a picture written into the file, or `null` for any other URL, so an image never
 * loads beside the page or directly from the network.
 */
export function withGrantedReaderImages(
  content: JSONContent,
  granted: ReadonlyMap<string, MediaGrant>,
  fallback: InlineImageFallback = {},
  inInlineParent = false,
): JSONContent {
  if (content.type === 'image') {
    const src = typeof content.attrs?.src === 'string' ? content.attrs.src : ''
    const inline = inlineImage(src)
    const alt = typeof content.attrs?.alt === 'string' ? content.attrs.alt : ''
    const text =
      inline === 'too-large'
        ? tooLargeText(alt, fallback.tooLarge)
        : inline && fallback.failed?.has(inline.url)
          ? alt
          : ''
    if (text) {
      return inInlineParent
        ? { type: 'text', text }
        : { type: 'paragraph', content: [{ type: 'text', text }] }
    }
    const own =
      inline && inline !== 'too-large' && !fallback.failed?.has(inline.url) ? inline.url : null
    return { ...content, attrs: { ...content.attrs, src: granted.get(src)?.url ?? own } }
  }
  if (!content.content) return content
  const childInline = INLINE_IMAGE_PARENTS.has(content.type ?? '')
  return {
    ...content,
    content: content.content.map((child) =>
      withGrantedReaderImages(child, granted, fallback, childInline),
    ),
  }
}

/** Raw Markdown image descriptor captured before serializing a `rawBlock` to DOM. */
export interface RawMarkdownImage {
  src: string
  alt: string
  title: string
}

/**
 * Strips raw `src` values from `image` nodes inside `nodes` before `DOMSerializer` runs so the
 * browser never fetches relative paths against `kettu-app://` or ungranted remote URLs, returning
 * the ordered raw image descriptors to hydrate onto the serialized `<img>` elements.
 */
export function prepareRawMarkdownNodes(nodes: readonly JSONContent[]): {
  nodes: JSONContent[]
  images: RawMarkdownImage[]
} {
  const images: RawMarkdownImage[] = []
  const walk = (node: JSONContent): JSONContent => {
    if (node.type === 'image') {
      images.push({
        src: typeof node.attrs?.src === 'string' ? node.attrs.src : '',
        alt: typeof node.attrs?.alt === 'string' ? node.attrs.alt : '',
        title: typeof node.attrs?.title === 'string' ? node.attrs.title : '',
      })
      return { ...node, attrs: { ...node.attrs, src: null } }
    }
    if (!node.content) return node
    return { ...node, content: node.content.map(walk) }
  }
  return { nodes: nodes.map(walk), images }
}

/**
 * Hydrates `<img>` elements produced by `DOMSerializer` for a `rawBlock` using the descriptors
 * collected by `prepareRawMarkdownNodes`: local images switch to `data-local-src` and granted
 * `kettu-media://` URLs, inline `data:` images follow `inlineImage()`, and other URLs stay unrequested.
 */
export function hydrateRawMarkdownImages(
  root: HTMLElement,
  images: readonly RawMarkdownImage[],
  granted: ReadonlyMap<string, MediaGrant>,
  tooLarge?: string,
  doc: Document = document,
): void {
  if (images.length === 0) return
  const elements = Array.from(root.querySelectorAll<HTMLImageElement>('img'))
  const count = Math.min(elements.length, images.length)
  for (let i = 0; i < count; i++) {
    const img = elements[i]!
    const info = images[i]!
    const inline = createInlineHtmlImage(
      { src: info.src, alt: info.alt, title: info.title, width: null, height: null },
      tooLarge,
      true,
      doc,
    )
    if (inline) {
      img.replaceWith(inline)
      continue
    }
    if (isLocalImage(info.src)) {
      img.dataset.localSrc = info.src
      img.dataset.rawMarkdownImage = ''
      img.decoding = 'async'
      img.loading = 'lazy'
      img.addEventListener('error', () => {
        const failed = img.getAttribute('src')
        if (failed) img.dataset.failedSrc = failed
        img.removeAttribute('src')
      })
      applyGrantedHtmlImage(img, granted.get(info.src))
      continue
    }
    img.removeAttribute('src')
  }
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

export function applyGrantedHtmlImage(img: HTMLImageElement, grant: MediaGrant | undefined): void {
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

/** 根据已解析的 grant 与目标文档实例构造本地安全 `<img>` 元素（不直接暴露未授权路径）。 */
export function createLocalHtmlImage(
  parsed: Pick<ParsedHtmlImage, 'src' | 'alt' | 'title' | 'width' | 'height'>,
  granted: ReadonlyMap<string, MediaGrant>,
  inline: boolean,
  doc: Document = document,
): HTMLImageElement {
  const img = doc.createElement('img')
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
 * The node for an HTML `<img>` whose picture is written into the file: the image, which gives way
 * to its alt text when it cannot be drawn, or words for one past the size limit. Null for any
 * other image.
 */
export function createInlineHtmlImage(
  parsed: Pick<ParsedHtmlImage, 'src' | 'alt' | 'title' | 'width' | 'height'>,
  tooLarge: string | undefined,
  inline: boolean,
  doc: Document = document,
): HTMLImageElement | Text | null {
  const picture = inlineImage(parsed.src)
  if (picture === null) return null
  if (picture === 'too-large') return doc.createTextNode(tooLargeText(parsed.alt, tooLarge))
  const img = doc.createElement('img')
  if (inline) img.dataset.inlineHtmlImage = ''
  img.alt = parsed.alt
  if (parsed.title) img.title = parsed.title
  img.decoding = 'async'
  applyImageDimensions(img, parsed.width, parsed.height, undefined)
  img.addEventListener('error', () => img.replaceWith(doc.createTextNode(parsed.alt)))
  img.src = picture.url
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
 * with safe local or inline `<img>` elements or plain alt text.
 */
export function replaceInlineHtmlImages(
  root: HTMLElement,
  granted: ReadonlyMap<string, MediaGrant>,
  tooLarge?: string,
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
      const picture = createInlineHtmlImage(parsed, tooLarge, true)
      if (picture) {
        fragment.append(picture)
      } else if (isLocalImage(parsed.src)) {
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

/** 读取当前文档主题（用于 `<picture><source media="(prefers-color-scheme: ...)">` 同步）。 */
function currentHtmlTheme(): HtmlTheme {
  return typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark'
    ? 'dark'
    : 'light'
}

/** 同步单个 `<picture>` 内的所有本地 `<source>` 与兜底 `<img>`，按应用主题精确切换已授权源。 */
export function syncGrantedPicture(
  picture: HTMLElement,
  granted: ReadonlyMap<string, MediaGrant>,
  activeTheme: HtmlTheme = currentHtmlTheme(),
): void {
  let matchedSchemeGrant: MediaGrant | undefined
  let fallbackSourceGrant: MediaGrant | undefined

  for (const source of picture.querySelectorAll<HTMLSourceElement>('source[data-local-srcset]')) {
    const candidates = deserializeLocalSrcset(source.dataset.localSrcset)
    const grantedParts: string[] = []
    let firstGrant: MediaGrant | undefined
    for (const candidate of candidates) {
      const grant = granted.get(candidate.src)
      if (!grant) continue
      if (!firstGrant) firstGrant = grant
      grantedParts.push(candidate.descriptor ? `${grant.url} ${candidate.descriptor}` : grant.url)
    }

    const scheme = source.dataset.colorScheme
    if (scheme === 'dark' || scheme === 'light') {
      if (scheme === activeTheme && grantedParts.length > 0) {
        source.setAttribute('media', 'all')
        source.setAttribute('srcset', grantedParts.join(', '))
        if (!matchedSchemeGrant) matchedSchemeGrant = firstGrant
      } else {
        source.setAttribute('media', 'not all')
        source.removeAttribute('srcset')
      }
      continue
    }

    const originalMedia = source.dataset.sourceMedia
    if (originalMedia) {
      source.setAttribute('media', originalMedia)
    } else {
      source.removeAttribute('media')
    }
    if (grantedParts.length > 0) {
      source.setAttribute('srcset', grantedParts.join(', '))
      if (!fallbackSourceGrant) fallbackSourceGrant = firstGrant
    } else {
      source.removeAttribute('srcset')
    }
  }

  for (const img of picture.querySelectorAll<HTMLImageElement>('img[data-local-src]')) {
    const written = img.dataset.localSrc ?? ''
    const ownGrant = granted.get(written)
    // 当主题命中的 <source> 已授权时优先同步其 grant，避免 <img src> 缺失触发 :not([src]) 隐藏或错用非当前主题尺寸。
    applyGrantedHtmlImage(img, matchedSchemeGrant ?? ownGrant ?? fallbackSourceGrant)
  }
}

/** 将最新解析完成的本地图片 grant 与应用主题同步应用到 `root` 内的全部 HTML 图片与 `<picture>` 源。 */
export function syncGrantedHtmlImages(
  root: ParentNode,
  granted: ReadonlyMap<string, MediaGrant>,
  activeTheme: HtmlTheme = currentHtmlTheme(),
): void {
  const handledImgs = new Set<HTMLImageElement>()
  for (const picture of root.querySelectorAll<HTMLElement>('picture')) {
    syncGrantedPicture(picture, granted, activeTheme)
    for (const img of picture.querySelectorAll<HTMLImageElement>('img[data-local-src]')) {
      handledImgs.add(img)
    }
  }
  for (const img of root.querySelectorAll<HTMLImageElement>('img[data-local-src]')) {
    if (handledImgs.has(img)) continue
    const written = img.dataset.localSrc ?? ''
    applyGrantedHtmlImage(img, granted.get(written))
  }
}

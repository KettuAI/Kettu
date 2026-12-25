// 只读 Markdown 文件预览器的 HTMLBlock 安全白名单解析、净化与受控 DOM 渲染。
// 全程不依赖 innerHTML / DOMParser，仅允许展示型白名单标签与属性，
// 本地图片继续通过 data-local-src / data-local-srcset 接入宿主安全 grant 链路，
// 危险标签（script/iframe/object/embed/style/form 等）、on* 事件属性及危险协议一律严格拦截。

import { inlineImage } from '@shared/inline-image'
import type { MediaGrant } from '@shared/media'
import {
  imageSizeStyle,
  isLocalImage,
  parseImageDimension,
  type ImageDimension,
} from '@renderer/features/session/markdown/local-images'
import {
  createInlineHtmlImage,
  createLocalHtmlImage,
  decodeHtmlEntities,
  hasAsciiControlChar,
  parseHtmlTag,
  parseLocalSrcset,
  safeWebHref,
  serializeLocalSrcset,
  skipHtmlContainer,
  skipNestedHtmlContainer,
  syncGrantedPicture,
  type HtmlAlign,
  type HtmlTheme,
  type LocalSrcsetCandidate,
} from './markdown-reader-html-images'

export type SafeHtmlAlign = 'left' | 'center' | 'right' | 'justify'
export type SafeHtmlValign = 'top' | 'middle' | 'bottom' | 'baseline'
export type SafeHtmlDir = 'ltr' | 'rtl' | 'auto'

export type SafeHtmlContainerTag =
  | 'div'
  | 'p'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'span'
  | 'strong'
  | 'b'
  | 'em'
  | 'i'
  | 'code'
  | 'br'
  | 'hr'
  | 'a'
  | 'picture'
  | 'sub'
  | 'sup'
  | 'kbd'
  | 's'
  | 'del'
  | 'ins'
  | 'mark'
  | 'small'
  | 'abbr'
  | 'q'
  | 'wbr'
  | 'details'
  | 'summary'
  | 'table'
  | 'thead'
  | 'tbody'
  | 'tfoot'
  | 'tr'
  | 'th'
  | 'td'
  | 'caption'
  | 'ul'
  | 'ol'
  | 'li'
  | 'dl'
  | 'dt'
  | 'dd'
  | 'blockquote'
  | 'pre'
  | 'figure'
  | 'figcaption'

export interface SafeHtmlElementAttrs {
  align?: SafeHtmlAlign
  valign?: SafeHtmlValign
  dir?: SafeHtmlDir
  title?: string
  href?: string
  anchor?: string
  open?: boolean
  colspan?: number
  rowspan?: number
  scope?: 'row' | 'col' | 'rowgroup' | 'colgroup'
  width?: ImageDimension
  start?: number
  listType?: '1' | 'a' | 'A' | 'i' | 'I'
  reversed?: boolean
  value?: number
}

export interface SafeHtmlTextNode {
  kind: 'text'
  text: string
}

export interface SafeHtmlLocalImageNode {
  kind: 'local-img'
  src: string
  alt: string
  title: string
  width: ImageDimension | null
  height: ImageDimension | null
  align: HtmlAlign | null
}

/** A picture written into the file itself. */
export interface SafeHtmlInlineImageNode extends Omit<SafeHtmlLocalImageNode, 'kind'> {
  kind: 'inline-img'
}

export interface SafeHtmlRemoteImageNode {
  kind: 'remote-img'
  url: string
  alt: string
  title: string
}

export interface SafeHtmlSourceNode {
  kind: 'source'
  candidates: LocalSrcsetCandidate[]
  media: string | null
  colorScheme: HtmlTheme | null
  type: string | null
}

export interface SafeHtmlElementNode {
  kind: 'element'
  tag: SafeHtmlContainerTag
  attrs: SafeHtmlElementAttrs
  children: SafeHtmlNode[]
}

export type SafeHtmlNode =
  | SafeHtmlTextNode
  | SafeHtmlLocalImageNode
  | SafeHtmlInlineImageNode
  | SafeHtmlRemoteImageNode
  | SafeHtmlSourceNode
  | SafeHtmlElementNode

export interface BuildSafeHtmlOptions {
  /** 当前应用主题，用于匹配 `<picture><source media="(prefers-color-scheme: ...)">`。 */
  theme?: HtmlTheme
  /** Said of a picture written into the file that is past the size limit. */
  tooLarge?: string
  /** 可选文档工厂，便于在 Node 单元测试中无全局污染地验证真实 DOM 构建结果。 */
  doc?: Document
}

/** 防止极端深层恶意嵌套消耗过多栈/布局开销的最大嵌套深度。 */
const MAX_NESTING_DEPTH = 32
/** 防止恶意超大 colspan/rowspan 拖垮表格布局引擎的上限。 */
const MAX_TABLE_SPAN = 100

/** 允许白名单输出的展示型容器与行内标签（`<center>` 规范化为 `<div data-align="center">`）。 */
const SAFE_CONTAINER_TAGS = new Set<string>([
  'div',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'span',
  'strong',
  'b',
  'em',
  'i',
  'code',
  'br',
  'hr',
  'a',
  'picture',
  'sub',
  'sup',
  'kbd',
  's',
  'del',
  'ins',
  'mark',
  'small',
  'abbr',
  'q',
  'wbr',
  'details',
  'summary',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'blockquote',
  'pre',
  'figure',
  'figcaption',
])

/** 无闭合标签的 HTML void 标签集合。 */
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

/** 属于 raw-text 语义的危险标签：直接跳过至对应闭合标签，完整丢弃其内部脚本/样式文本。 */
const RAW_DROP_TAGS = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'noscript',
  'iframe',
  'noframes',
])

/** 需按嵌套深度整体剥离丢弃的危险或非展示型容器标签。 */
const NESTED_DROP_TAGS = new Set([
  'form',
  'object',
  'applet',
  'svg',
  'math',
  'template',
  'head',
  'select',
  'optgroup',
  'option',
  'button',
  'fieldset',
  'legend',
  'label',
  'datalist',
  'output',
  'audio',
  'video',
  'canvas',
  'dialog',
  'frameset',
  'map',
  'slot',
  'marquee',
  'blink',
  'portal',
])

/** 直接忽略的单体危险标签。 */
const VOID_DROP_TAGS = new Set([
  'embed',
  'input',
  'meta',
  'link',
  'base',
  'frame',
  'area',
  'param',
  'track',
  'col',
  'colgroup',
])

/** 支持安全 `align` 属性的白名单块/表格标签。 */
const ALIGNABLE_TAGS = new Set([
  'div',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'figure',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
])

const VALIGNABLE_TAGS = new Set(['thead', 'tbody', 'tfoot', 'tr', 'th', 'td'])

const TITLE_TAGS = new Set([
  'a',
  'abbr',
  'span',
  'div',
  'p',
  'td',
  'th',
  'details',
  'summary',
  'code',
  'kbd',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
])

/** 内部纯空白文本节点应过滤掉的结构型容器，保持 DOM 树整洁。 */
const STRIP_WHITESPACE_CONTAINERS = new Set([
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'ul',
  'ol',
  'dl',
  'picture',
])

/** 遇到这些块级标签时自动隐式闭合尚未闭合的 `<p>`。 */
const CLOSES_PARAGRAPH_TAGS = new Set([
  'div',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'dl',
  'table',
  'blockquote',
  'pre',
  'hr',
  'details',
  'figure',
  'center',
])

/** 安全图片 `<source type="...">` 白名单（排除 `image/svg+xml` 等含脚本能力的格式）。 */
const SAFE_SOURCE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/avif',
  'image/gif',
  'image/bmp',
])

const COLOR_SCHEME_MEDIA_RE =
  /^(?:(?:all|screen)\s+and\s+)?\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/i
const WIDTH_MEDIA_RE = /^\(\s*(min|max)-width\s*:\s*(\d+(?:\.\d+)?)(px|em|rem)\s*\)$/i
const SAFE_ANCHOR_ID_RE = /^[^\s<>'"`]{1,128}$/
const INTEGER_RE = /^-?\d+$/
const POSITIVE_INT_RE = /^\d+$/

function parseSafeAlign(raw: string | undefined): SafeHtmlAlign | undefined {
  if (!raw) return undefined
  const value = raw.trim().toLowerCase()
  return value === 'left' || value === 'center' || value === 'right' || value === 'justify'
    ? value
    : undefined
}

function parseSafeImageAlign(raw: string | undefined): HtmlAlign | null {
  if (!raw) return null
  const value = raw.trim().toLowerCase()
  return value === 'left' || value === 'center' || value === 'right' ? value : null
}

function parseSafeValign(raw: string | undefined): SafeHtmlValign | undefined {
  if (!raw) return undefined
  const value = raw.trim().toLowerCase()
  return value === 'top' || value === 'middle' || value === 'bottom' || value === 'baseline'
    ? value
    : undefined
}

function parseSafeDir(raw: string | undefined): SafeHtmlDir | undefined {
  if (!raw) return undefined
  const value = raw.trim().toLowerCase()
  return value === 'ltr' || value === 'rtl' || value === 'auto' ? value : undefined
}

/** 仅允许安全 `http:` / `https:` 外链与页内 `#anchor`，彻底拒绝 `javascript:`/`vbscript:`/`data:` 等协议。 */
export function safeAnchorHref(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || hasAsciiControlChar(trimmed)) return null
  if (trimmed.startsWith('#')) {
    return trimmed.length > 1 && trimmed.slice(1).trim() !== '' ? trimmed : null
  }
  return safeWebHref(trimmed)
}

function parseSafeAnchorTarget(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || hasAsciiControlChar(trimmed) || !SAFE_ANCHOR_ID_RE.test(trimmed)) return undefined
  return trimmed
}

function parsePositiveSpan(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!POSITIVE_INT_RE.test(trimmed)) return undefined
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < 1) return undefined
  return Math.min(value, MAX_TABLE_SPAN)
}

function parseSafeMedia(raw: string | undefined): {
  valid: boolean
  media: string | null
  colorScheme: HtmlTheme | null
} {
  if (raw === undefined || raw.trim() === '') {
    return { valid: true, media: null, colorScheme: null }
  }
  const trimmed = raw.trim()
  if (hasAsciiControlChar(trimmed)) {
    return { valid: false, media: null, colorScheme: null }
  }
  const schemeMatch = COLOR_SCHEME_MEDIA_RE.exec(trimmed)
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase() as HtmlTheme
    return { valid: true, media: `(prefers-color-scheme: ${scheme})`, colorScheme: scheme }
  }
  const widthMatch = WIDTH_MEDIA_RE.exec(trimmed)
  if (widthMatch) {
    const bound = widthMatch[1]!.toLowerCase()
    const num = widthMatch[2]!
    const unit = widthMatch[3]!.toLowerCase()
    return { valid: true, media: `(${bound}-width: ${num}${unit})`, colorScheme: null }
  }
  return { valid: false, media: null, colorScheme: null }
}

function parseSafeSourceType(raw: string | undefined): string | null {
  if (!raw) return null
  const value = raw.trim().toLowerCase()
  return SAFE_SOURCE_TYPES.has(value) ? value : null
}

function sanitizeImageNode(
  attrs: Record<string, string>,
): SafeHtmlLocalImageNode | SafeHtmlInlineImageNode | SafeHtmlRemoteImageNode | null {
  const src = (attrs.src ?? '').trim()
  const inline = inlineImage(src) !== null
  if (!src || (!inline && hasAsciiControlChar(src))) return null
  const alt = attrs.alt ?? ''
  const title = attrs.title ?? ''

  if (inline || isLocalImage(src)) {
    const rawHeight = parseImageDimension(attrs.height)
    return {
      kind: inline ? 'inline-img' : 'local-img',
      src,
      alt,
      title,
      width: parseImageDimension(attrs.width),
      height: rawHeight?.unit === 'px' ? rawHeight : null,
      align: parseSafeImageAlign(attrs.align),
    }
  }

  // 远程 http(s) 图片（如 shields.io 徽章）按降级徽章保留文本与外层链接，绝不直接发起远程 img 请求。
  const remoteUrl = safeWebHref(src)
  if (remoteUrl) {
    return { kind: 'remote-img', url: remoteUrl, alt, title }
  }

  // javascript: / vbscript: / 其余 data: / //evil.com 等非白名单协议一律直接拦截丢弃。
  return null
}

function sanitizeElementAttrs(
  rawTagName: string,
  outTag: SafeHtmlContainerTag,
  attrs: Record<string, string>,
): SafeHtmlElementAttrs {
  const safe: SafeHtmlElementAttrs = {}

  if (rawTagName === 'center') {
    safe.align = 'center'
  } else if (ALIGNABLE_TAGS.has(outTag)) {
    const align = parseSafeAlign(attrs.align)
    if (align) safe.align = align
  }

  if (VALIGNABLE_TAGS.has(outTag)) {
    const valign = parseSafeValign(attrs.valign)
    if (valign) safe.valign = valign
  }

  if (outTag !== 'br' && outTag !== 'hr' && outTag !== 'wbr') {
    const dir = parseSafeDir(attrs.dir)
    if (dir) safe.dir = dir
  }

  if (TITLE_TAGS.has(outTag) && attrs.title) {
    safe.title = attrs.title
  }

  // 将安全的 id（或 <a> 的 name）仅映射为 data-html-anchor，杜绝 DOM Clobbering。
  const anchor = parseSafeAnchorTarget(attrs.id ?? (rawTagName === 'a' ? attrs.name : undefined))
  if (anchor) safe.anchor = anchor

  if (outTag === 'a') {
    const href = safeAnchorHref(attrs.href)
    if (href) safe.href = href
  }

  if (outTag === 'details' && 'open' in attrs && attrs.open.trim().toLowerCase() !== 'false') {
    safe.open = true
  }

  if (outTag === 'td' || outTag === 'th') {
    const colspan = parsePositiveSpan(attrs.colspan)
    if (colspan && colspan > 1) safe.colspan = colspan
    const rowspan = parsePositiveSpan(attrs.rowspan)
    if (rowspan && rowspan > 1) safe.rowspan = rowspan
    const width = parseImageDimension(attrs.width)
    if (width) safe.width = width
    if (outTag === 'th' && attrs.scope) {
      const scope = attrs.scope.trim().toLowerCase()
      if (scope === 'row' || scope === 'col' || scope === 'rowgroup' || scope === 'colgroup') {
        safe.scope = scope
      }
    }
  }

  if (outTag === 'ol') {
    if (attrs.start && INTEGER_RE.test(attrs.start.trim())) {
      const start = Number(attrs.start.trim())
      if (Number.isSafeInteger(start)) safe.start = start
    }
    if (attrs.type) {
      const listType = attrs.type.trim()
      if (
        listType === '1' ||
        listType === 'a' ||
        listType === 'A' ||
        listType === 'i' ||
        listType === 'I'
      ) {
        safe.listType = listType
      }
    }
    if ('reversed' in attrs && attrs.reversed.trim().toLowerCase() !== 'false') {
      safe.reversed = true
    }
  }

  if (outTag === 'li' && attrs.value && INTEGER_RE.test(attrs.value.trim())) {
    const value = Number(attrs.value.trim())
    if (Number.isSafeInteger(value)) safe.value = value
  }

  return safe
}

interface StackFrame {
  /** 源 HTML 中的小写标签名（用于匹配对应的闭合标签）。 */
  rawTagName: string
  /** 若该标签在白名单内，则指向实际输出 AST 元素；若被安全解包（unwrap）则为 null。 */
  element: SafeHtmlElementNode | null
}

/**
 * 将原始 `HTMLBlock` 源码解析并净化为严格白名单 AST。
 * 保证无任何危险标签、事件属性或危险协议进入产物；未知良性包装标签安全解包保留内部文本。
 */
export function parseSafeHtmlBlock(source: string): SafeHtmlNode[] {
  const rootChildren: SafeHtmlNode[] = []
  const stack: StackFrame[] = []

  const currentContainer = (): SafeHtmlElementNode | null => {
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k]!.element !== null) return stack[k]!.element
    }
    return null
  }

  const hasOpenTag = (tag: string, stopAt?: ReadonlySet<string>): boolean => {
    for (let k = stack.length - 1; k >= 0; k--) {
      const name = stack[k]!.element?.tag ?? stack[k]!.rawTagName
      if (name === tag) return true
      if (stopAt?.has(name)) return false
    }
    return false
  }

  const closeTagInScope = (targets: ReadonlySet<string>, stopAt?: ReadonlySet<string>): void => {
    for (let k = stack.length - 1; k >= 0; k--) {
      const name = stack[k]!.element?.tag ?? stack[k]!.rawTagName
      if (targets.has(name)) {
        stack.length = k
        return
      }
      if (stopAt?.has(name)) return
    }
  }

  const inPre = (): boolean => hasOpenTag('pre')

  const appendNode = (node: SafeHtmlNode): void => {
    const parent = currentContainer()
    if (node.kind === 'text') {
      if (!node.text) return
      if (parent && STRIP_WHITESPACE_CONTAINERS.has(parent.tag) && node.text.trim() === '') return
      if (!parent && node.text.trim() === '') return
      const target = parent ? parent.children : rootChildren
      const prev = target[target.length - 1]
      if (prev && prev.kind === 'text') {
        prev.text += node.text
      } else {
        target.push(node)
      }
      return
    }
    const target = parent ? parent.children : rootChildren
    target.push(node)
  }

  const pushRawText = (raw: string): void => {
    if (!raw) return
    const decoded = decodeHtmlEntities(raw)
    if (inPre()) {
      appendNode({ kind: 'text', text: decoded })
      return
    }
    const collapsed = decoded.replace(/[ \t\r\n\f]+/g, ' ')
    appendNode({ kind: 'text', text: collapsed })
  }

  let i = 0
  while (i < source.length) {
    const lt = source.indexOf('<', i)
    if (lt < 0) {
      pushRawText(source.slice(i))
      break
    }
    if (lt > i) {
      pushRawText(source.slice(i, lt))
    }

    const tag = parseHtmlTag(source, lt)
    if (!tag) {
      appendNode({ kind: 'text', text: '<' })
      i = lt + 1
      continue
    }
    i = tag.end

    if (tag.kind === 'comment' || tag.kind === 'other') continue

    if (tag.kind === 'close') {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k]!.rawTagName === tag.tagName) {
          stack.length = k
          break
        }
      }
      continue
    }

    const rawTag = tag.tagName

    // 1. 严格拦截危险标签与危险容器，完整丢弃其整个子树。
    if (RAW_DROP_TAGS.has(rawTag)) {
      if (!tag.selfClosing) i = skipHtmlContainer(source, i, rawTag)
      continue
    }
    if (NESTED_DROP_TAGS.has(rawTag)) {
      if (!tag.selfClosing) i = skipNestedHtmlContainer(source, i, rawTag)
      continue
    }
    if (VOID_DROP_TAGS.has(rawTag)) {
      continue
    }

    // 2. 处理 <img>：本地图走安全 grant，内嵌位图直接展示，远程 http(s) 图走降级徽章，危险协议直接拦截丢弃。
    if (rawTag === 'img') {
      const imgNode = sanitizeImageNode(tag.attrs)
      if (imgNode) appendNode(imgNode)
      continue
    }

    // 3. 处理 <source>：仅在 <picture> 内且具备安全 media 与本地 srcset 候选时保留。
    if (rawTag === 'source') {
      const parent = currentContainer()
      if (parent?.tag !== 'picture') continue
      const media = parseSafeMedia(tag.attrs.media)
      if (!media.valid) continue
      const candidates = parseLocalSrcset(tag.attrs.srcset)
      if (candidates.length === 0) continue
      appendNode({
        kind: 'source',
        candidates,
        media: media.media,
        colorScheme: media.colorScheme,
        type: parseSafeSourceType(tag.attrs.type),
      })
      continue
    }

    // 4. 白名单容器与行内展示标签（含 <center> 规范化为 <div data-align="center">）。
    const isCenter = rawTag === 'center'
    const normalizedTag = isCenter ? 'div' : rawTag
    if (SAFE_CONTAINER_TAGS.has(normalizedTag)) {
      // 处理 HTML 常见隐式闭合规则，兼容手写 README 中省略闭合标签的段落/列表/表格。
      if (CLOSES_PARAGRAPH_TAGS.has(rawTag)) {
        closeTagInScope(new Set(['p']), new Set(['div', 'details', 'blockquote', 'td', 'th', 'li']))
      }
      if (normalizedTag === 'li') {
        closeTagInScope(new Set(['li']), new Set(['ul', 'ol']))
      } else if (normalizedTag === 'td' || normalizedTag === 'th') {
        closeTagInScope(new Set(['td', 'th']), new Set(['tr', 'table']))
      } else if (normalizedTag === 'tr') {
        closeTagInScope(new Set(['tr', 'td', 'th']), new Set(['table', 'thead', 'tbody', 'tfoot']))
      } else if (
        normalizedTag === 'thead' ||
        normalizedTag === 'tbody' ||
        normalizedTag === 'tfoot'
      ) {
        closeTagInScope(new Set(['thead', 'tbody', 'tfoot', 'tr', 'td', 'th']), new Set(['table']))
      } else if (normalizedTag === 'summary') {
        closeTagInScope(new Set(['summary']), new Set(['details']))
      }

      let outTag = normalizedTag as SafeHtmlContainerTag
      const attrs = sanitizeElementAttrs(rawTag, outTag, tag.attrs)

      // 无合法 href 或处于已有 <a> 内部的链接统一降级为 <span>，彻底杜绝危险 href 与嵌套 <a>。
      if (outTag === 'a' && (!attrs.href || hasOpenTag('a'))) {
        outTag = 'span'
        delete attrs.href
      }

      const isVoid = VOID_TAGS.has(outTag) || tag.selfClosing
      if (!isVoid && stack.length >= MAX_NESTING_DEPTH) {
        // 超过最大嵌套深度时直接平铺其子节点，避免极端深层结构拖垮渲染。
        continue
      }

      const element: SafeHtmlElementNode = {
        kind: 'element',
        tag: outTag,
        attrs,
        children: [],
      }
      appendNode(element)
      if (!isVoid) {
        stack.push({ rawTagName: rawTag, element })
      }
      continue
    }

    // 5. 其余非危险未知包装标签（如 <section>/<font>/<article>）：剥离标签与属性，保留内部安全内容。
    if (!tag.selfClosing && !VOID_TAGS.has(rawTag) && stack.length < MAX_NESTING_DEPTH) {
      stack.push({ rawTagName: rawTag, element: null })
    }
  }

  return rootChildren
}

/** 判断净化后的 AST 树是否包含实质可见内容（纯空标签或纯空白块返回 false）。 */
export function hasVisibleSafeHtml(nodes: readonly SafeHtmlNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === 'text') {
      if (node.text.trim() !== '') return true
      continue
    }
    if (node.kind === 'local-img' || node.kind === 'inline-img' || node.kind === 'remote-img') {
      return true
    }
    if (node.kind === 'source') continue
    if (node.tag === 'hr') return true
    if (hasVisibleSafeHtml(node.children)) return true
  }
  return false
}

/** 判断净化后的 AST 是否仅包含本地图片（无文字、无远程徽章、无分割线），供纯图块空态隐藏判断。 */
function isLocalImagesOnly(nodes: readonly SafeHtmlNode[]): boolean {
  let sawLocalImage = false
  const walk = (list: readonly SafeHtmlNode[]): boolean => {
    for (const node of list) {
      if (node.kind === 'text') {
        if (node.text.trim() !== '') return false
        continue
      }
      if (node.kind === 'local-img') {
        sawLocalImage = true
        continue
      }
      if (node.kind === 'remote-img' || node.kind === 'inline-img') return false
      if (node.kind === 'source') continue
      if (node.tag === 'hr') return false
      if (!walk(node.children)) return false
    }
    return true
  }
  return walk(nodes) && sawLocalImage
}

function remoteBadgeLabel(node: SafeHtmlRemoteImageNode): string {
  const alt = node.alt.trim()
  if (alt) return alt
  const title = node.title.trim()
  if (title) return title
  return URL.parse(node.url)?.host ?? node.url
}

function renderSafeNode(
  node: SafeHtmlNode,
  granted: ReadonlyMap<string, MediaGrant>,
  activeTheme: HtmlTheme,
  doc: Document,
  tooLarge: string | undefined,
  inTable = false,
): Node | null {
  if (node.kind === 'text') {
    return doc.createTextNode(node.text)
  }

  if (node.kind === 'local-img') {
    const img = createLocalHtmlImage(node, granted, false, doc)
    if (node.align) img.dataset.align = node.align
    return img
  }

  if (node.kind === 'inline-img') {
    const picture = createInlineHtmlImage(node, tooLarge, false, doc)
    if (node.align && picture && 'dataset' in picture) picture.dataset.align = node.align
    return picture
  }

  if (node.kind === 'remote-img') {
    const badge = doc.createElement('span')
    badge.dataset.remoteImage = ''
    badge.title = node.title.trim() || node.url
    badge.textContent = remoteBadgeLabel(node)
    return badge
  }

  if (node.kind === 'source') {
    const source = doc.createElement('source')
    source.dataset.localSrcset = serializeLocalSrcset(node.candidates)
    if (node.colorScheme) source.dataset.colorScheme = node.colorScheme
    if (node.media) source.dataset.sourceMedia = node.media
    if (node.type) source.setAttribute('type', node.type)
    return source
  }

  // 当 <picture> 内部没有任何本地 <source> 或本地 <img>（例如全为外链徽章图）时，直接透出其子降级节点。
  if (node.tag === 'picture') {
    const hasLocalMedia = node.children.some(
      (child) => child.kind === 'source' || child.kind === 'local-img',
    )
    if (!hasLocalMedia) {
      const frag = doc.createDocumentFragment()
      for (const child of node.children) {
        const rendered = renderSafeNode(child, granted, activeTheme, doc, tooLarge, inTable)
        if (rendered) frag.append(rendered)
      }
      return frag.childNodes.length > 0 ? frag : null
    }
  }

  const el = doc.createElement(node.tag)
  const { attrs } = node

  if (attrs.align) el.dataset.align = attrs.align
  if (attrs.valign) el.dataset.valign = attrs.valign
  if (attrs.dir) el.setAttribute('dir', attrs.dir)
  if (attrs.title) el.setAttribute('title', attrs.title)
  if (attrs.anchor) el.dataset.htmlAnchor = attrs.anchor

  if (node.tag === 'a' && attrs.href) {
    el.setAttribute('href', attrs.href)
    if (!attrs.href.startsWith('#')) {
      el.setAttribute('target', '_self')
      el.setAttribute('rel', 'noreferrer')
    }
  }

  if (node.tag === 'details' && attrs.open) {
    el.setAttribute('open', '')
  }

  if (node.tag === 'td' || node.tag === 'th') {
    if (attrs.colspan) el.setAttribute('colspan', String(attrs.colspan))
    if (attrs.rowspan) el.setAttribute('rowspan', String(attrs.rowspan))
    if (attrs.scope) el.setAttribute('scope', attrs.scope)
    if (attrs.width) {
      const sized = imageSizeStyle(attrs.width, null)
      if (sized?.width) el.style.width = sized.width
    }
  }

  if (node.tag === 'ol') {
    if (attrs.start !== undefined) el.setAttribute('start', String(attrs.start))
    if (attrs.listType) el.setAttribute('type', attrs.listType)
    if (attrs.reversed) el.setAttribute('reversed', '')
  }

  if (node.tag === 'li' && attrs.value !== undefined) {
    el.setAttribute('value', String(attrs.value))
  }

  const childInTable = inTable || node.tag === 'table'
  for (const child of node.children) {
    const rendered = renderSafeNode(child, granted, activeTheme, doc, tooLarge, childInTable)
    if (rendered) el.append(rendered)
  }

  if (node.tag === 'picture') {
    syncGrantedPicture(el, granted, activeTheme)
  }

  if (node.tag === 'table' && !inTable) {
    const wrapper = doc.createElement('div')
    wrapper.setAttribute('class', 'tableWrapper')
    wrapper.append(el)
    return wrapper
  }

  return el
}

/**
 * 为只读 Markdown 预览器的 `HTMLBlock` 构建严格净化后的安全 DOM 容器；
 * 当源码经净化后无任何可见展示内容（如纯注释、孤立空标签或纯 `<script>` 攻击载荷）时返回 null。
 */
export function buildSafeHtmlBlock(
  source: string,
  granted: ReadonlyMap<string, MediaGrant>,
  options: BuildSafeHtmlOptions = {},
): HTMLElement | null {
  const nodes = parseSafeHtmlBlock(source)
  if (!hasVisibleSafeHtml(nodes)) return null

  const doc = options.doc ?? document
  const activeTheme: HtmlTheme =
    options.theme ??
    (typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark'
      ? 'dark'
      : 'light')

  const container = doc.createElement('div')
  container.dataset.htmlBlock = ''
  if (isLocalImagesOnly(nodes)) {
    container.dataset.htmlLocalImagesOnly = ''
  }

  for (const node of nodes) {
    const rendered = renderSafeNode(node, granted, activeTheme, doc, options.tooLarge)
    if (rendered) container.append(rendered)
  }

  return container.childNodes.length > 0 ? container : null
}

/** 按 GFM 规则将标题文本规范化为页内锚点 slug（兼容英文、数字、连字符与 CJK 字符）。 */
export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
}

/** 在只读文档容器内按安全规则定位 `#anchor` 目标元素（优先匹配 `data-html-anchor`，其次匹配标题 slug）。 */
export function resolveMarkdownAnchor(root: ParentNode, href: string): HTMLElement | null {
  if (!href.startsWith('#') || href.length <= 1) return null
  const raw = href.slice(1)
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    // 保留无法解码的原始片段。
  }
  const targetLower = decoded.trim().toLowerCase()
  if (!targetLower) return null

  for (const el of root.querySelectorAll<HTMLElement>('[data-html-anchor]')) {
    const anchor = el.dataset.htmlAnchor?.trim().toLowerCase()
    if (anchor === targetLower) return el
  }

  const targetSlug = slugifyHeading(decoded)
  for (const heading of root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')) {
    const slug = slugifyHeading(heading.textContent ?? '')
    if (slug && (slug === targetLower || slug === targetSlug)) return heading
  }

  return null
}

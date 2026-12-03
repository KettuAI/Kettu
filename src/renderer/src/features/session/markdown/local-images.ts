// Images that name local files: their spaces before parsing, their URLs after.

import { mediaKindOfName } from '@shared/media'

interface MdNode {
  type: string
  url?: string
  children?: MdNode[]
}

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

const SCHEME = /^[a-z][a-z\d+.-]*:/i
const DRIVE = /^[a-z]:[\\/]/i
const FILE_URI = /^file:/i
const PREFIX = '/#local-image:'
const PIXEL_DIMENSION = /^(\d+(?:\.\d+)?)(?:px)?$/i
const PERCENT_DIMENSION = /^(\d+(?:\.\d+)?)%$/

/** A validated HTML `width` or `height` attribute value. */
export interface ImageDimension {
  value: number
  unit: 'px' | '%'
  css: string
}

/** Inline CSS size hints derived from HTML `width`/`height` attributes. */
export interface ImageSizeStyle {
  width?: string
  maxHeight?: string
  objectFit?: 'contain'
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * `![alt](path)` as agents write paths such as `~/Library/Application Support/...`: an absolute or
 * `./` path, with no parenthesis, angle bracket or line break, that ends in a media file's
 * extension and is closed by `)`.
 */
const LOCAL_IMAGE =
  /!\[([^\]\n]*)\]\(((?:\/(?!\/)|~[\\/]|\.{1,2}[\\/]|[a-z]:[\\/])[^()<>\n]*\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg|mp3|wav|m4a|aac|ogg|oga|opus|flac|weba|mp4|m4v|webm|mov|mkv))\)/gi
const FENCE = /^ {0,3}(`{3,}|~{3,})/
const INDENTED = /^(?: {4}|\t)/
// Inside `<...>` a backslash before punctuation escapes it, which would eat a Windows separator.
const ESCAPABLE = /\\(?=[!-/:-@[-`{-~])/g

function wrapImages(prose: string): string {
  return prose.replace(LOCAL_IMAGE, (image, alt: string, path: string) =>
    /\s/.test(path) ? `![${alt}](<${path.replace(ESCAPABLE, '\\\\')}>)` : image,
  )
}

/** `wrapImages` on the text outside code spans, which pair backtick runs of the same length. */
function outsideCodeSpans(text: string): string {
  const runs = [...text.matchAll(/`+/g)]
  let out = ''
  let done = 0
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]!
    const j = runs.findIndex((run, k) => k > i && run[0].length === open[0].length)
    if (j === -1) continue
    const end = runs[j]!.index + runs[j]![0].length
    out += wrapImages(text.slice(done, open.index)) + text.slice(open.index, end)
    done = end
    i = j
  }
  return out + wrapImages(text.slice(done))
}

/**
 * Writes the destination of a local image whose path has a space as `<...>`, the form in which
 * CommonMark takes spaces, before the text is parsed. Code blocks, lines indented as code and
 * code spans stay as written.
 */
export function spacedImages(markdown: string): string {
  LOCAL_IMAGE.lastIndex = 0
  if (!LOCAL_IMAGE.test(markdown)) return markdown
  let out = ''
  let prose = ''
  let fence: string | null = null
  for (const line of markdown.split(/(?<=\n)/)) {
    if (fence !== null) {
      out += line
      const close = FENCE.exec(line)
      const closes =
        close !== null &&
        close[1]![0] === fence[0] &&
        close[1]!.length >= fence.length &&
        line.slice(close[0].length).trim() === ''
      if (closes) fence = null
      continue
    }
    const open = FENCE.exec(line)
    if (open || INDENTED.test(line)) {
      out += outsideCodeSpans(prose) + line
      prose = ''
      if (open) fence = open[1]!
      continue
    }
    prose += line
  }
  return out + outsideCodeSpans(prose)
}

/** Whether an image's URL names a local file, which `localImages` and `rehypeLocalImages` mark. */
export function isLocalImage(url: string): boolean {
  const trimmed = url.trim()
  if (trimmed === '' || hasControlChar(trimmed)) return false
  if (trimmed.startsWith('#') || trimmed.startsWith('//')) return false
  // Reject mixed-slash network-path forms such as `/\evil.com` or `\/evil.com`.
  if (/^[/\\]{2}/.test(trimmed) && !trimmed.startsWith('\\\\')) return false
  return !SCHEME.test(trimmed) || DRIVE.test(trimmed) || FILE_URI.test(trimmed)
}

function markLocalImage(url: string): string {
  return PREFIX + encodeURIComponent(url.trim())
}

/**
 * Image hardening blocks a local path that does not start with `/` and drops any attribute of our
 * own, so a local image carries its path in the fragment of a root-relative URL, the one form it
 * lets through unchanged. `localImageTarget` reads it back.
 */
export function localImages() {
  const visit = (node: MdNode): void => {
    if (node.type === 'image' && node.url !== undefined && isLocalImage(node.url)) {
      node.url = markLocalImage(node.url)
      return
    }
    node.children?.forEach(visit)
  }
  return visit
}

/**
 * Rewrites local `src` attributes on HAST `<img>` elements (such as raw HTML tags parsed by
 * `rehype-raw`) to the same fragment-encoded root-relative form as Remark `localImages`, before
 * sanitization and hardening run. Already-marked URLs and non-local schemes stay untouched so
 * external and unsafe URLs still pass through `rehype-sanitize` and `rehype-harden`.
 */
export function rehypeLocalImages() {
  const visit = (node: HastNode): void => {
    if (
      node.type === 'element' &&
      node.tagName === 'img' &&
      typeof node.properties?.src === 'string' &&
      !node.properties.src.startsWith(PREFIX) &&
      isLocalImage(node.properties.src)
    ) {
      node.properties.src = markLocalImage(node.properties.src)
    }
    node.children?.forEach(visit)
  }
  return visit
}

/** The local path of an image `localImages` or `rehypeLocalImages` rewrote, else null. */
export function localImageTarget(src: string): string | null {
  if (!src.startsWith(PREFIX)) return null
  try {
    const decoded = decodeURIComponent(src.slice(PREFIX.length))
    return isLocalImage(decoded) ? decoded : null
  } catch {
    return null
  }
}

/**
 * Parses a safe HTML `width` or `height` attribute (`840`, `840px`, `50%`) into a bounded CSS
 * length. Rejects zero, negative, non-finite, or arbitrary CSS expressions.
 */
export function parseImageDimension(raw: string | number | undefined): ImageDimension | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null
    return { value: raw, unit: 'px', css: `${raw}px` }
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const px = PIXEL_DIMENSION.exec(trimmed)
  if (px) {
    const value = Number(px[1])
    if (!Number.isFinite(value) || value <= 0) return null
    return { value, unit: 'px', css: `${value}px` }
  }
  const pct = PERCENT_DIMENSION.exec(trimmed)
  if (pct) {
    const value = Number(pct[1])
    if (!Number.isFinite(value) || value <= 0) return null
    const clamped = Math.min(value, 100)
    return { value: clamped, unit: '%', css: `${clamped}%` }
  }
  return null
}

/**
 * Computes safe inline CSS dimensions for a rendered local image, paired with
 * `max-width: 100%; height: auto` so wide images never overflow or distort.
 */
export function imageSizeStyle(
  width: ImageDimension | null | undefined,
  height: ImageDimension | null | undefined,
  naturalWidth?: number,
  naturalHeight?: number,
): ImageSizeStyle | undefined {
  const heightPx = height?.unit === 'px' ? height.value : null
  const hasNatural =
    typeof naturalWidth === 'number' &&
    naturalWidth > 0 &&
    typeof naturalHeight === 'number' &&
    naturalHeight > 0

  if (width && heightPx !== null) {
    if (width.unit === 'px' && hasNatural) {
      const bounded = Math.min(width.value, (heightPx * naturalWidth) / naturalHeight)
      return { width: `${bounded}px` }
    }
    return { width: width.css, maxHeight: `${heightPx}px`, objectFit: 'contain' }
  }
  if (width) {
    return { width: width.css }
  }
  if (heightPx !== null) {
    if (hasNatural) {
      return { width: `${(heightPx * naturalWidth) / naturalHeight}px` }
    }
    return { maxHeight: `${heightPx}px` }
  }
  return undefined
}

/**
 * The local pictures of a paragraph that holds nothing else, two or more of them and each once,
 * which show as one grid; null otherwise.
 */
export function pictureRun(paragraph: HastNode | undefined): string[] | null {
  const paths: string[] = []
  for (const child of paragraph?.children ?? []) {
    if (child.type === 'text' && !child.value?.trim()) continue
    if (child.type === 'element' && child.tagName === 'br') continue
    const src = child.type === 'element' && child.tagName === 'img' ? child.properties?.src : null
    const path = typeof src === 'string' ? localImageTarget(src) : null
    if (path === null || mediaKindOfName(path) !== 'image') return null
    if (!paths.includes(path)) paths.push(path)
  }
  return paths.length >= 2 ? paths : null
}

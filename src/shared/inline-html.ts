// Puts what an HTML file refers to beside it into the file itself: its stylesheets, scripts,
// modules, pictures and fonts, as data. It works on the text, without a document, so a host and a
// client alike can make a page that needs no address.

import { eachStartTag, type SourceAttribute } from './artifact-source'
import {
  cssImports,
  cssUrls,
  dynamicImports,
  staticImports,
  type NextReference,
  type Reference,
} from './inline-html-refs'

const SKIP_SCHEME = /^(?:https?:|\/\/|data:|blob:|mailto:|tel:|javascript:|about:|#)/i
/** What base64 makes of a text at the least, for each character. */
const BASE64_GROWTH = 4 / 3
/** How often over the characters of the largest page may be gone through to make one. */
const WORK_FACTOR = 16
/** What following one reference costs, in characters gone through. */
const REFERENCE_WORK = 256

/** The page would become larger than its limit, or take too much work to put together. */
export class InlineLimitError extends Error {}

/**
 * What one page may still grow by. It counts while the page is put together: a few small files that
 * name each other many times make a page that no computer can hold.
 */
class PageRoom {
  private held = 0
  private work = 0

  constructor(private readonly max: number) {}

  /** Characters that will be in the page; fewer than none for some that are counted elsewhere. */
  hold(chars: number): void {
    this.held += chars
    if (this.held > this.max) throw new InlineLimitError('The page is larger than its limit')
  }

  goThrough(chars: number): void {
    this.work += chars
    if (this.work > this.max * WORK_FACTOR) {
      throw new InlineLimitError('The page takes too much work to put together')
    }
  }
}

/** Returns the directory prefix of a path (empty at root, trailing '/' for subdirectories). */
export function dirOf(filePath: string): string {
  const slash = filePath.lastIndexOf('/')
  return slash < 0 ? '' : filePath.slice(0, slash + 1)
}

/**
 * Resolves a relative or root-relative reference against `baseDir` and verifies membership in
 * `files`. Returns null for path traversal, external schemes, or unknown files.
 */
export function resolveArtifactPath(
  baseDir: string,
  rawRef: string,
  files: ReadonlySet<string>,
): string | null {
  const trimmed = rawRef.trim()
  if (!trimmed || SKIP_SCHEME.test(trimmed)) return null
  const withoutFragment = trimmed.split('#')[0]!.split('?')[0]!
  if (!withoutFragment) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(withoutFragment)
  } catch {
    decoded = withoutFragment
  }
  const combined = decoded.startsWith('/') ? decoded.slice(1) : `${baseDir}${decoded}`
  const parts: string[] = []
  for (const segment of combined.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (parts.length === 0) return null
      parts.pop()
    } else {
      parts.push(segment)
    }
  }
  const resolved = parts.join('/')
  return files.has(resolved) ? resolved : null
}

/** Encodes bytes as a base64 `data:<mimeType>;base64,...` URL. */
export function toDataUrl(bytes: Uint8Array, mimeType: string): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return `data:${mimeType};base64,${btoa(binary)}`
}

function escapeInlineScript(code: string): string {
  return code.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--')
}

function escapeInlineStyle(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style')
}

function escapeAttrValue(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
}

/**
 * Replaces each reference in turn, or leaves it where `replacer` gives null. `growth` is how many
 * characters of the page one of this text becomes at the least.
 */
async function replaceReferences(
  text: string,
  next: NextReference,
  room: PageRoom,
  growth: number,
  replacer: (reference: Reference) => Promise<string | null>,
): Promise<string> {
  room.goThrough(text.length)
  room.hold(text.length * growth)
  let length = text.length
  let out = ''
  let last = 0
  for (let found = next(0); found; found = next(last)) {
    room.goThrough(REFERENCE_WORK)
    const replaced = await replacer(found)
    if (replaced !== null) {
      const grown = replaced.length - (found.end - found.index)
      room.hold(grown * growth)
      length += grown
    }
    out += text.slice(last, found.index) + (replaced ?? text.slice(found.index, found.end))
    last = found.end
  }
  // Whoever takes the text counts it from here.
  room.hold(-length * growth)
  return last === 0 ? text : out + text.slice(last)
}

/** What every step of one page shares. */
interface Inlining {
  files: ReadonlySet<string>
  readText: (path: string) => Promise<string | null>
  readDataUrl: (path: string) => Promise<string | null>
  room: PageRoom
}

/**
 * Recursively inlines local CSS `@import` rules and rewrites local `url(...)` assets to data URLs.
 * `open` has the stylesheets this one is being put into, which it cannot import again.
 */
async function rewriteCss(
  css: string,
  cssPath: string,
  page: Inlining,
  open = new Set<string>(),
): Promise<string> {
  const { files, readText, readDataUrl, room } = page
  const baseDir = dirOf(cssPath)
  const inlined = await replaceReferences(css, cssImports(css), room, 1, async (found) => {
    const target = resolveArtifactPath(baseDir, found.target, files)
    if (!target || open.has(target)) return null
    const imported = await readText(target)
    if (imported === null) return null
    open.add(target)
    const rewritten = await rewriteCss(imported, target, page, open)
    open.delete(target)
    const media = found.suffix.trim()
    return media ? `@media ${media} {\n${rewritten}\n}` : rewritten
  })
  return replaceReferences(inlined, cssUrls(inlined), room, 1, async (found) => {
    const target = resolveArtifactPath(baseDir, found.target, files)
    const url = target && (await readDataUrl(target))
    return url ? `url("${url}")` : null
  })
}

/**
 * Recursively rewrites relative ES module import, export, and dynamic import() specifiers to data
 * URLs. `open` has the modules this one is being put into, and `growth` what they make of it.
 */
async function rewriteModuleJs(
  code: string,
  jsPath: string,
  page: Inlining,
  compiled: Map<string, string>,
  open = new Set<string>(),
  growth = 1,
): Promise<string> {
  const { files, readText, room } = page
  const baseDir = dirOf(jsPath)
  const withUrl = async (found: Reference): Promise<string | null> => {
    const target = resolveArtifactPath(baseDir, found.target, files)
    if (!target || open.has(target)) return null
    let url = compiled.get(target)
    if (!url) {
      const text = await readText(target)
      if (text === null) return null
      open.add(target)
      const inside = growth * BASE64_GROWTH
      const rewritten = await rewriteModuleJs(text, target, page, compiled, open, inside)
      open.delete(target)
      url = toDataUrl(new TextEncoder().encode(rewritten), 'text/javascript;charset=utf-8')
      compiled.set(target, url)
    }
    return `${found.prefix}${found.quote}${url}${found.quote}${found.suffix}`
  }

  const withStatic = await replaceReferences(code, staticImports(code), room, growth, withUrl)
  return replaceReferences(withStatic, dynamicImports(withStatic), room, growth, withUrl)
}

async function rewriteSrcset(
  srcset: string,
  baseDir: string,
  { files, readDataUrl, room }: Inlining,
): Promise<string | null> {
  let changed = false
  let added = 0
  const parts = srcset.split(',')
  const out: string[] = []
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const space = trimmed.search(/\s/)
    const rawUrl = space < 0 ? trimmed : trimmed.slice(0, space)
    const descriptor = space < 0 ? '' : trimmed.slice(space)
    const target = resolveArtifactPath(baseDir, rawUrl, files)
    if (target) {
      const dataUrl = await readDataUrl(target)
      if (dataUrl) {
        changed = true
        added += dataUrl.length
        room.hold(dataUrl.length)
        out.push(`${dataUrl}${descriptor}`)
        continue
      }
    }
    out.push(trimmed)
  }
  room.hold(-added)
  return changed ? out.join(', ') : null
}

function findRawClose(
  html: string,
  tagName: string,
  from: number,
): { contentEnd: number; tagEnd: number } | null {
  const closeRe = new RegExp(`</${tagName}(?=[\\s/>])`, 'gi')
  closeRe.lastIndex = from
  const match = closeRe.exec(html)
  const end = match ? html.indexOf('>', closeRe.lastIndex) : -1
  return match && end >= 0 ? { contentEnd: match.index, tagEnd: end + 1 } : null
}

function attrOf(attrs: readonly SourceAttribute[], name: string): SourceAttribute | undefined {
  return attrs.find((a) => a.name === name)
}

function isStylesheetRel(rel: string | null): boolean {
  if (!rel) return false
  const tokens = rel.toLowerCase().split(/\s+/).filter(Boolean)
  return tokens.includes('stylesheet') && !tokens.includes('alternate')
}

function isClassicScriptType(type: string | null): boolean {
  if (type === null || type.trim() === '') return true
  const lower = type.trim().toLowerCase().split(';')[0]!.trim()
  return (
    lower === 'text/javascript' ||
    lower === 'application/javascript' ||
    lower === 'application/ecmascript' ||
    lower === 'text/ecmascript'
  )
}

function serializeAttr(attr: SourceAttribute, valueOverride?: string): string {
  const val = valueOverride ?? attr.value
  if (val === null) return attr.name
  return `${attr.name}="${escapeAttrValue(val)}"`
}

export interface InlineHtmlOptions {
  html: string
  /** Where the page lies among `files`, which its references are relative to. */
  path: string
  files: ReadonlySet<string>
  readText: (path: string) => Promise<string | null>
  /** The file as a `data:` URL, or null to leave the reference as it is. */
  readDataUrl: (path: string) => Promise<string | null>
  /**
   * The most characters the page may become, for files that nobody vouches for. Putting it together
   * stops with an `InlineLimitError` as soon as it is sure to become larger, or takes far more work
   * than a page of that size does. Without it there is no limit.
   */
  maxChars?: number
}

interface EditOp {
  start: number
  end: number
  replacement: string
}

/** The page with its local styles, scripts, modules and media in it. */
export async function inlineHtml({
  html,
  path,
  files,
  readText,
  readDataUrl,
  maxChars = Infinity,
}: InlineHtmlOptions): Promise<string> {
  const baseDir = dirOf(path)
  const room = new PageRoom(maxChars)
  const page: Inlining = { files, readText, readDataUrl, room }
  const edits: EditOp[] = []
  const edit = (start: number, end: number, replacement: string): void => {
    room.hold(replacement.length)
    edits.push({ start, end, replacement })
  }
  const deferredScripts: string[] = []
  const compiledModules = new Map<string, string>()

  const tags: Array<{
    start: number
    name: string
    nameEnd: number
    end: number
    attributes: SourceAttribute[]
  }> = []
  // Local `<script defer>` tags before </head> are moved right before the last </body>. Both are
  // looked for as tags: a script or a comment may hold their text.
  let headClose = -1
  let bodyClose = -1
  eachStartTag(
    html,
    (tag) => {
      tags.push(tag)
    },
    (name, start) => {
      if (name === 'head' && headClose < 0) headClose = start
      if (name === 'body') bodyClose = start
    },
  )

  for (const tag of tags) {
    // Inline local `<link rel="stylesheet">` tags and local icon links.
    if (tag.name === 'link') {
      const rel = attrOf(tag.attributes, 'rel')
      const href = attrOf(tag.attributes, 'href')
      if (isStylesheetRel(rel?.value ?? null) && href?.value) {
        const target = resolveArtifactPath(baseDir, href.value, files)
        if (target) {
          const cssText = await readText(target)
          if (cssText !== null) {
            const rewritten = await rewriteCss(cssText, target, page, new Set([target]))
            const kept = tag.attributes
              .filter(
                (a) =>
                  a.name !== 'rel' &&
                  a.name !== 'href' &&
                  a.name !== 'as' &&
                  a.name !== 'crossorigin',
              )
              .map((a) => serializeAttr(a))
              .join(' ')
            const attrs = kept ? ` ${kept}` : ''
            edit(tag.start, tag.end, `<style${attrs}>${escapeInlineStyle(rewritten)}</style>`)
            continue
          }
        }
      }
      // Inline local icon links (e.g. `<link rel="icon" href="...">`) as data URLs.
      if (href?.value) {
        const target = resolveArtifactPath(baseDir, href.value, files)
        if (target) {
          const dataUrl = await readDataUrl(target)
          if (dataUrl) {
            edit(href.start, href.end, serializeAttr(href, dataUrl))
          }
        }
      }
      continue
    }

    if (tag.name === 'style') {
      const close = findRawClose(html, 'style', tag.end)
      if (close) {
        const rawCss = html.slice(tag.end, close.contentEnd)
        if (rawCss.includes('url(') || /@import/i.test(rawCss)) {
          const rewritten = await rewriteCss(rawCss, path, page)
          if (rewritten !== rawCss) {
            edit(tag.end, close.contentEnd, escapeInlineStyle(rewritten))
          }
        }
      }
      continue
    }

    if (tag.name === 'script') {
      const close = findRawClose(html, 'script', tag.end)
      if (!close) continue
      const srcAttr = attrOf(tag.attributes, 'src')
      const typeAttr = attrOf(tag.attributes, 'type')
      const typeVal = typeAttr?.value ?? null
      const isModule = typeVal?.trim().toLowerCase() === 'module'

      if (srcAttr?.value) {
        const target = resolveArtifactPath(baseDir, srcAttr.value, files)
        if (target && (isModule || isClassicScriptType(typeVal))) {
          const jsText = await readText(target)
          if (jsText !== null) {
            const finalJs = isModule
              ? await rewriteModuleJs(jsText, target, page, compiledModules, new Set([target]))
              : jsText
            const hasDefer = !isModule && tag.attributes.some((a) => a.name === 'defer')
            const kept = tag.attributes
              .filter(
                (a) =>
                  a.name !== 'src' &&
                  a.name !== 'defer' &&
                  a.name !== 'async' &&
                  a.name !== 'integrity' &&
                  a.name !== 'crossorigin',
              )
              .map((a) => serializeAttr(a))
              .join(' ')
            const attrs = kept ? ` ${kept}` : ''
            const inlineTag = `<script${attrs}>${escapeInlineScript(finalJs)}</script>`
            if (hasDefer && headClose >= 0 && tag.start < headClose) {
              edit(tag.start, close.tagEnd, '')
              room.hold(inlineTag.length)
              deferredScripts.push(inlineTag)
            } else {
              edit(tag.start, close.tagEnd, inlineTag)
            }
            continue
          }
        }
      } else if (isModule) {
        const rawCode = html.slice(tag.end, close.contentEnd)
        if (/\b(?:import|export)\b/.test(rawCode)) {
          const rewritten = await rewriteModuleJs(rawCode, path, page, compiledModules)
          if (rewritten !== rawCode) {
            edit(tag.end, close.contentEnd, escapeInlineScript(rewritten))
          }
        }
      }
      continue
    }

    // Rewrite static media attributes and inline style="...url(...)...".
    for (const attr of tag.attributes) {
      if (attr.value === null) continue
      if (
        (attr.name === 'src' &&
          (tag.name === 'img' ||
            tag.name === 'source' ||
            tag.name === 'video' ||
            tag.name === 'audio' ||
            tag.name === 'input')) ||
        (attr.name === 'poster' && tag.name === 'video') ||
        ((attr.name === 'href' || attr.name === 'xlink:href') && tag.name === 'image')
      ) {
        const target = resolveArtifactPath(baseDir, attr.value, files)
        if (target) {
          const dataUrl = await readDataUrl(target)
          if (dataUrl) {
            edit(attr.start, attr.end, serializeAttr(attr, dataUrl))
          }
        }
      } else if (attr.name === 'srcset' && (tag.name === 'img' || tag.name === 'source')) {
        const rewritten = await rewriteSrcset(attr.value, baseDir, page)
        if (rewritten !== null) {
          edit(attr.start, attr.end, serializeAttr(attr, rewritten))
        }
      } else if (attr.name === 'style' && attr.value.includes('url(')) {
        const rewritten = await rewriteCss(attr.value, path, page)
        if (rewritten !== attr.value) {
          edit(attr.start, attr.end, serializeAttr(attr, rewritten))
        }
      }
    }
  }

  // Re-insert deferred local head scripts right before </body> in original declaration order.
  if (deferredScripts.length > 0) {
    const at = bodyClose >= 0 ? bodyClose : html.length
    edits.push({ start: at, end: at, replacement: deferredScripts.join('\n') })
  }

  // Apply non-overlapping replacements in source order.
  edits.sort((a, b) => a.start - b.start)
  let assembled = ''
  let cursor = 0
  for (const { start, end, replacement } of edits) {
    if (start < cursor) continue
    assembled += html.slice(cursor, start) + replacement
    cursor = end
  }
  return assembled + html.slice(cursor)
}

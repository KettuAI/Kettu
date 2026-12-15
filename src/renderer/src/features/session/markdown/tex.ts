import katex from 'katex'

/** Where a formula's source stops making sense, for the fallback to mark. */
export interface TexError {
  message: string
  start: number
  end: number
}

// Commands that reach outside the formula, such as `\href`, stay off, and no size or macro
// expansion can grow without bound, such as `\rule{9999em}{1em}`.
/** 对话区与文档预览共用的 KaTeX 安全渲染配置。 */
export const KATEX_OPTIONS = {
  throwOnError: true,
  trust: false,
  strict: 'ignore',
  output: 'htmlAndMathml',
  maxSize: 20,
  maxExpand: 1000,
} as const

function texError(tex: string, error: unknown): TexError {
  if (error instanceof katex.ParseError) {
    const start = Number.isInteger(error.position) ? error.position : tex.length
    const end = Math.min(tex.length, start + Math.max(1, error.length || 1))
    return { message: error.rawMessage || error.message, start, end }
  }
  return { message: String(error), start: 0, end: tex.length }
}

const MAX_TEX_CACHE = 512

type DrawCacheEntry = { ok: true; node: Node } | { ok: false; error: TexError }
const drawCache = new Map<string, DrawCacheEntry>()

function getCachedDraw(key: string): DrawCacheEntry | undefined {
  const entry = drawCache.get(key)
  if (entry !== undefined) {
    drawCache.delete(key)
    drawCache.set(key, entry)
  }
  return entry
}

function setCachedDraw(key: string, entry: DrawCacheEntry): void {
  if (drawCache.has(key)) {
    drawCache.delete(key)
  } else if (drawCache.size >= MAX_TEX_CACHE) {
    const oldest = drawCache.keys().next().value
    if (oldest !== undefined) drawCache.delete(oldest)
  }
  drawCache.set(key, entry)
}

/**
 * Draws `tex` into `element` with KaTeX's own DOM builder, which makes every node itself and
 * parses no HTML, or says where the source went wrong and empties the element unless `keep` asks
 * it to keep its last drawing.
 */
export function drawTex(
  tex: string,
  display: boolean,
  element: HTMLElement,
  keep = false,
): TexError | null {
  const key = `${display ? '1' : '0'}:${tex}`
  const cached = getCachedDraw(key)
  if (cached !== undefined) {
    if (cached.ok) {
      const clone =
        cached.node.ownerDocument === element.ownerDocument
          ? cached.node.cloneNode(true)
          : element.ownerDocument.importNode(cached.node, true)
      element.replaceChildren(clone)
      return null
    }
    if (!keep) element.textContent = ''
    return cached.error
  }
  try {
    katex.render(tex, element, { ...KATEX_OPTIONS, displayMode: display })
    const rendered = element.firstChild
    if (rendered && element.childNodes.length === 1) {
      setCachedDraw(key, { ok: true, node: rendered.cloneNode(true) })
    }
    return null
  } catch (error) {
    if (!keep) element.textContent = ''
    const parsed = texError(tex, error)
    // Skip caching transient parse errors while streaming so partial formulas do not evict settled ones.
    if (!keep) setCachedDraw(key, { ok: false, error: parsed })
    return parsed
  }
}

export type FormulaView = 'drawing' | 'source' | 'marked'

/**
 * What a formula shows: KaTeX's drawing, or the source with the part it cannot read marked. While
 * the message is still being written a formula is often half typed, so it keeps its last drawing,
 * or shows its plain source, instead of flashing an error on every chunk.
 */
export function formulaView(failed: boolean, live: boolean, drawn: boolean): FormulaView {
  if (!failed) return 'drawing'
  if (!live) return 'marked'
  return drawn ? 'drawing' : 'source'
}

/** KaTeX's markup for `tex`, or where it goes wrong: what drawTex would draw, as text. */
export function renderTex(
  tex: string,
  display: boolean,
): { ok: true; html: string } | ({ ok: false } & TexError) {
  try {
    return { ok: true, html: katex.renderToString(tex, { ...KATEX_OPTIONS, displayMode: display }) }
  } catch (error) {
    return { ok: false, ...texError(tex, error) }
  }
}

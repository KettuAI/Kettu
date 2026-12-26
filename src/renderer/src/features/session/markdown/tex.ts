import katex from 'katex'
import {
  KATEX_OPTIONS,
  renderTex,
  texError,
  validateDisplayTex,
  type TexError,
} from './tex-validate'

export { KATEX_OPTIONS, renderTex, validateDisplayTex, type TexError }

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
  if (tex.trim() === '') {
    if (!keep) element.textContent = ''
    return { message: 'Empty formula', start: 0, end: tex.length }
  }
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

import katex from 'katex'

/** Where a formula's source stops making sense, for the fallback to mark. */
export interface TexError {
  message: string
  start: number
  end: number
}

// Commands that reach outside the formula, such as `\href`, stay off, and no size or macro
// expansion can grow without bound, such as `\rule{9999em}{1em}`.
/** Shared KaTeX safety options for session replies and document previews. */
export const KATEX_OPTIONS = {
  throwOnError: true,
  trust: false,
  strict: 'ignore',
  output: 'htmlAndMathml',
  maxSize: 20,
  maxExpand: 1000,
} as const

export function texError(tex: string, error: unknown): TexError {
  if (error instanceof katex.ParseError) {
    const rawStart = Number.isInteger(error.position) ? error.position : tex.length
    if (rawStart >= tex.length) {
      return { message: error.rawMessage || error.message, start: 0, end: tex.length }
    }
    const start = Math.max(0, rawStart)
    const end = Math.min(tex.length, start + Math.max(1, error.length || 1))
    return { message: error.rawMessage || error.message, start, end }
  }
  return { message: String(error), start: 0, end: tex.length }
}

/** KaTeX's markup for `tex`, or where it goes wrong: what drawTex would draw, as text. */
export function renderTex(
  tex: string,
  display: boolean,
): { ok: true; html: string } | ({ ok: false } & TexError) {
  if (tex.trim() === '') {
    return { ok: false, message: 'Empty formula', start: 0, end: tex.length }
  }
  try {
    return { ok: true, html: katex.renderToString(tex, { ...KATEX_OPTIONS, displayMode: display }) }
  } catch (error) {
    return { ok: false, ...texError(tex, error) }
  }
}

const MAX_VALIDATION_CACHE = 256
const validationCache = new Map<string, boolean>()

/**
 * Checks whether KaTeX renders `tex` cleanly in display mode under `KATEX_OPTIONS` without
 * throwing or emitting an error span. Results are memoized in a bounded LRU cache.
 */
export function validateDisplayTex(tex: string): boolean {
  const cached = validationCache.get(tex)
  if (cached !== undefined) {
    validationCache.delete(tex)
    validationCache.set(tex, cached)
    return cached
  }
  let valid: boolean
  try {
    const html = katex.renderToString(tex, { ...KATEX_OPTIONS, displayMode: true })
    valid = !html.includes('katex-error')
  } catch {
    valid = false
  }
  if (validationCache.size >= MAX_VALIDATION_CACHE) {
    const oldest = validationCache.keys().next().value
    if (oldest !== undefined) validationCache.delete(oldest)
  }
  validationCache.set(tex, valid)
  return valid
}

// Reading the token forces a style recalc, and its callers run per frame and per dot loop, so the
// value is kept until a theme stylesheet or an attribute on <html> changes.
let revision = 0
let cached: { revision: number; attributes: string; value: boolean } | null = null

function rootAttributes(root: HTMLElement): string {
  let out = ''
  for (const attribute of root.attributes) out += `${attribute.name}=${attribute.value}\n`
  return out
}

/** Marks the cached token stale; theme-style calls it whenever it rewrites a theme stylesheet. */
export function invalidateThemeNoMotion(): void {
  revision += 1
}

/** Whether the active theme sets the --motion-none token on <html>. */
export function themeNoMotion(): boolean {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return false
  const root = document.documentElement
  const attributes = rootAttributes(root)
  if (cached?.revision === revision && cached.attributes === attributes) return cached.value
  const value = getComputedStyle(root).getPropertyValue('--motion-none').trim() === 'on'
  cached = { revision, attributes, value }
  return value
}

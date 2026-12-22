// What attribute values may hold once a template is drawn: data can end up in any of them, so they
// are checked then too, not only when the template is read.
const DECLARATION = /((?:[^;"'()]|"[^"]*"|'[^']*'|\((?:[^()]|\([^()]*\))*\))+)(?:;|$)/g
/** What could reach out of the page, however it is written. */
const REACHES_OUT = /url\s*\(|src\s*\(|image\s*\(|image-set|expression|element\s*\(|\\|@|</i

/** A `style` attribute as React takes it, without what could load something. */
export function styleOf(source: string): Record<string, string> {
  const style: Record<string, string> = {}
  for (const [, declaration] of source.matchAll(DECLARATION)) {
    const colon = declaration!.indexOf(':')
    if (colon < 0) continue
    const name = declaration!.slice(0, colon).trim()
    const value = declaration!.slice(colon + 1).trim()
    if (!value || REACHES_OUT.test(value) || !/^-{0,2}[A-Za-z][\w-]*$/.test(name)) continue
    if (name.startsWith('--')) style[name] = value
    else {
      const parts = name.replace(/^-/, '').split('-')
      const camel = parts
        .map((part, at) =>
          at === 0 && !name.startsWith('-') ? part : part.charAt(0).toUpperCase() + part.slice(1),
        )
        .join('')
      style[camel] = value
    }
  }
  return style
}

const POINTER = /^url\(\s*(['"]?)#([\w-]+)\1\s*\)$/
const COLOR = /^(?:var|rgba?|hsla?|oklch|oklab|lab|lch|color|color-mix)\([^\\]*\)$/

/**
 * A `fill`, `stroke`, `clip-path` or `mask`: a color, or a shape of the same template, whose ids
 * start with `prefix`. Null for anything else, such as an address.
 */
export function paintOf(value: string, prefix: string): string | null {
  if (!/[(\\]/.test(value)) return value
  const pointer = POINTER.exec(value)
  if (pointer) return `url(#${prefix}${pointer[2]})`
  return COLOR.test(value) && !REACHES_OUT.test(value) ? value : null
}

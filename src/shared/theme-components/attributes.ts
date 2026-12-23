// What attribute values may hold once a template is drawn: data can end up in any of them, so they
// are checked then too, not only when the template is read.
/** What could reach out of the page, however it is written. */
const REACHES_OUT = /url\s*\(|src\s*\(|image\s*\(|image-set|expression|element\s*\(|\\|@|</i

/**
 * The declarations of a style, parted by the `;` outside parentheses, quotes and comments. One with
 * a parenthesis or a quote that has no partner is left out, and the next `;` starts anew. A single
 * pass without recursion, since data can make a style long or deep.
 */
function declarationsOf(source: string): string[] {
  /** Every `;` that is not inside a closed pair, and the `(` still open, in order. */
  const ends: number[] = []
  const open: number[] = []
  const stray: number[] = []
  const missing = new Set<string>()
  /** Where the next `mark` stands that is not escaped, or -1; looks for a missing one only once. */
  const closing = (mark: string, from: number): number => {
    if (missing.has(mark)) return -1
    for (let at = from; at < source.length; at++) {
      if (source[at] === '\\') at++
      else if (source[at] === mark) return at
    }
    missing.add(mark)
    return -1
  }
  for (let at = 0; at < source.length; at++) {
    const char = source[at]!
    if (char === '\\') at++
    else if (char === ';') ends.push(at)
    else if (char === '"' || char === "'") {
      const end = closing(char, at + 1)
      if (end < 0) stray.push(at)
      else at = end
    } else if (char === '/' && source[at + 1] === '*' && !missing.has('*/')) {
      const end = source.indexOf('*/', at + 2)
      if (end < 0) missing.add('*/')
      else at = end + 1
    } else if (char === '(') {
      // An address without quotes runs to the first `)`: quotes and comments mean nothing in it.
      const end = isBareUrl(source, at) ? closing(')', at + 1) : -1
      if (end < 0) open.push(at)
      else at = end
    } else if (char === ')') {
      const start = open.pop()
      if (start === undefined) stray.push(at)
      else while (ends.length > 0 && ends.at(-1)! > start) ends.pop()
    }
  }
  const broken = [...stray, ...open].sort((a, b) => a - b)
  const found: string[] = []
  let from = 0
  let next = 0
  for (const end of [...ends, source.length]) {
    if (next < broken.length && broken[next]! < end) {
      while (next < broken.length && broken[next]! < end) next++
    } else found.push(source.slice(from, end))
    from = end + 1
  }
  return found
}

/** Whether the `(` at `at` opens a `url(` whose address has no quotes. */
function isBareUrl(source: string, at: number): boolean {
  if (!/^(?:|[^\w\-\u0080-\uffff])url$/i.test(source.slice(Math.max(0, at - 4), at))) return false
  let first = at + 1
  while (/\s/.test(source.charAt(first))) first++
  return source[first] !== '"' && source[first] !== "'"
}

/** A `style` attribute as React takes it, without what could load something. */
export function styleOf(source: string): Record<string, string> {
  const style: Record<string, string> = {}
  for (const declaration of declarationsOf(source)) {
    const colon = declaration.indexOf(':')
    if (colon < 0) continue
    const name = declaration.slice(0, colon).trim()
    const value = declaration.slice(colon + 1).trim()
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

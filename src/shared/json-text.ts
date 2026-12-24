import type { Sliced } from './time-slices'

/** Values written between two chances to stop. */
const STEP = 400
/** A string counts as one more value for each this many characters. */
const STRING_STEP = 2_000

/**
 * The text `JSON.stringify(value, null, 2)` gives, written in slices. The value is plain JSON, as
 * a host's answer is. `standIn` may give the text to write in place of an object.
 */
export function* jsonText(
  value: unknown,
  standIn?: (value: object) => string | null,
): Sliced<string> {
  const chunks: string[] = []
  let parts: string[] = []
  let work = 0

  function* write(v: unknown, indent: string): Sliced<void> {
    const stood = standIn && v !== null && typeof v === 'object' ? standIn(v) : null
    if (stood !== null || v === null || typeof v !== 'object') {
      const text = JSON.stringify(stood ?? v) ?? 'null'
      parts.push(text)
      work += 1 + text.length / STRING_STEP
      if (work >= STEP) {
        work = 0
        chunks.push(parts.join(''))
        parts = []
        yield
      }
      return
    }
    const inner = `${indent}  `
    let first = true
    if (Array.isArray(v)) {
      for (const item of v) {
        parts.push(first ? `[\n${inner}` : `,\n${inner}`)
        first = false
        yield* write(item, inner)
      }
      parts.push(first ? '[]' : `\n${indent}]`)
      return
    }
    for (const key of Object.keys(v)) {
      const item = (v as Record<string, unknown>)[key]
      if (item === undefined) continue
      parts.push(first ? `{\n${inner}` : `,\n${inner}`, JSON.stringify(key), ': ')
      first = false
      yield* write(item, inner)
    }
    parts.push(first ? '{}' : `\n${indent}}`)
  }

  yield* write(value, '')
  chunks.push(parts.join(''))
  return chunks.join('')
}

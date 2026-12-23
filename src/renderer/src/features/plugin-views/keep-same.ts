/**
 * `next`, with every part that says the same as in `last` being that part itself. What is drawn
 * from a part that did not change is then not drawn again, however often the whole is read.
 */
export function keepSame<T>(last: unknown, next: T): T {
  if (Object.is(last, next)) return next
  if (typeof last !== 'object' || typeof next !== 'object' || last === null || next === null) {
    return next
  }
  if (Array.isArray(last) !== Array.isArray(next)) return next
  if (Array.isArray(next)) {
    const was = last as unknown[]
    const out = next.map((item, i) => keepSame(was[i], item))
    return was.length === out.length && out.every((item, i) => item === was[i])
      ? (last as T)
      : (out as T)
  }
  const was = last as Record<string, unknown>
  const now = next as Record<string, unknown>
  const keys = Object.keys(now)
  const out = Object.fromEntries(keys.map((key) => [key, keepSame(was[key], now[key])]))
  const same =
    Object.keys(was).length === keys.length &&
    keys.every((key) => key in was && out[key] === was[key])
  return (same ? last : out) as T
}

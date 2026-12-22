/**
 * Adds inline references to a draft's stored ones and, past `limit`, drops the oldest whose token
 * is no longer in `text`; the rest of those stay so undo can restore a deleted chip. References in
 * use and the ones being added, whose tokens are not in `text` yet, are always kept.
 */
export function addStoredRefs<T extends { id: string }>(
  stored: readonly T[],
  added: readonly T[],
  text: string,
  tokenPattern: RegExp,
  limit: number,
): T[] {
  const inUse = new Set(Array.from(text.matchAll(tokenPattern), (match) => match[1]!))
  let excess = stored.length + added.length - limit
  return [...stored.filter((item) => inUse.has(item.id) || excess-- <= 0), ...added]
}

// How many things each of the page's larger caches holds, for the log's record of what the page
// holds. A cache names itself where it is, so that record loads none that is not in use.

const sizes = new Map<string, () => number>()

/** `size` runs only for that record, and does no more than count. */
export function countCache(name: string, size: () => number): void {
  sizes.set(name, size)
}

export function cacheSizes(): Record<string, number> {
  return Object.fromEntries([...sizes].map(([name, size]) => [name, size()]))
}

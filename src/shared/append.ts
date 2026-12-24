/**
 * Adds `items` to the end of `into`. `into.push(...items)` passes each one as an argument, which
 * throws a RangeError from about 120,000 on: use this where nothing limits how many there are.
 */
export function append<T>(into: T[], items: Iterable<T>): void {
  for (const item of items) into.push(item)
}

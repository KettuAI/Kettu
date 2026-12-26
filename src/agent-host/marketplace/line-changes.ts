// How many lines a new version of a file adds and removes.

/** A text's lines, without the empty one after its last line break. */
export function lineList(text: string): string[] {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** Lines added and removed between two texts, counting a line moved as neither. */
export function lineChanges(before: string, after: string): { added: number; removed: number } {
  const left = new Map<string, number>()
  for (const line of lineList(before)) left.set(line, (left.get(line) ?? 0) + 1)
  let added = 0
  for (const line of lineList(after)) {
    const count = left.get(line) ?? 0
    if (count > 0) left.set(line, count - 1)
    else added++
  }
  let removed = 0
  for (const count of left.values()) removed += count
  return { added, removed }
}

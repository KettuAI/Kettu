// The order of the paths in the lists of files.

export function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function sortedUnique(paths: string[]): string[] {
  paths.sort(byCodeUnit)
  return paths.filter((value, index) => index === 0 || value !== paths[index - 1])
}

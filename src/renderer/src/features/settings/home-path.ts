/** `filePath` with the user's folder as `~`; `fallback`, else the path, when it lies elsewhere. */
export function compactHomePath(filePath: string, fallback = filePath): string {
  const match = /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)([\\/].+)$/.exec(
    filePath,
  )
  return match ? `~${match[1]!.replace(/\\/g, '/')}` : fallback
}

import { WATCHED_REFERENCES } from '@shared/git'

/**
 * The references one `git.watchReferences` asks for, each list sorted so a change of order alone
 * asks nothing new. A request carries at most WATCHED_REFERENCES, the board's first, so a window
 * that shows more still watches what its boards show instead of being refused whole.
 */
export function watchedReferences(shown: ReadonlyMap<string, { board: number }> | undefined): {
  urls: string[]
  boardUrls: string[]
} {
  if (!shown) return { urls: [], boardUrls: [] }
  const boardUrls = [...shown]
    .filter(([, counts]) => counts.board > 0)
    .map(([url]) => url)
    .sort()
    .slice(0, WATCHED_REFERENCES)
  const onBoard = new Set(boardUrls)
  const rest = [...shown.keys()]
    .filter((url) => !onBoard.has(url))
    .sort()
    .slice(0, WATCHED_REFERENCES - boardUrls.length)
  return { urls: [...boardUrls, ...rest].sort(), boardUrls }
}

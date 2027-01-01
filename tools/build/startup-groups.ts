// Puts what the main window reads as it opens in a few files. Left to itself the bundler makes a
// file of every set of modules that the same later parts of the app share, which came to over 300,
// and each is one more request that a start waits for.

import { normalizePath, type Rolldown } from 'vite'

type ChunkingContext = Parameters<
  Extract<Rolldown.CodeSplittingGroup['name'], (...args: never[]) => unknown>
>[1]

interface Graph {
  /** What each page reads as it opens, and what it reads then or ever, by page. */
  opens: Map<string, Set<string>>
  uses: Map<string, Set<string>>
}

function readGraph(pages: Readonly<Record<string, string>>, context: ChunkingContext): Graph {
  const reach = (page: string, dynamic: boolean): Set<string> => {
    // The bundler names modules with forward slashes on Windows too.
    const entry = normalizePath(page)
    // Without its page nothing is grouped, which only a slow start would tell.
    if (!context.getModuleInfo(entry)) throw new Error(`No page ${entry} to group a start by`)
    const seen = new Set([entry])
    // A set walks what is added to it on the way.
    for (const id of seen) {
      const info = context.getModuleInfo(id)
      for (const next of info?.importedIds ?? []) seen.add(next)
      if (dynamic) for (const next of info?.dynamicallyImportedIds ?? []) seen.add(next)
    }
    return seen
  }
  const each = (dynamic: boolean): Map<string, Set<string>> =>
    new Map(Object.entries(pages).map(([page, id]) => [page, reach(id, dynamic)]))
  return { opens: each(false), uses: each(true) }
}

/**
 * The group for `codeSplitting` that takes what `page` reads as it opens and no group above takes.
 * What other pages read too, then or ever, gets files apart, so that no page ever loads, and runs,
 * another one's start. A module is used by all that use what imports it, so no two of the files
 * import each other.
 */
export function startupGroup(
  page: string,
  pages: Readonly<Record<string, string>>,
  priority: number,
): Rolldown.CodeSplittingGroup {
  let graph: Graph | null = null
  return {
    priority,
    tags: ['$initial'],
    includeDependenciesRecursively: false,
    name: (id, context) => {
      const { opens, uses } = (graph ??= readGraph(pages, context))
      if (!opens.get(page)?.has(id)) return null
      const using = [...uses].filter(([, ids]) => ids.has(id)).map(([name]) => name)
      const opening = using.filter((name) => opens.get(name)?.has(id))
      if (using.length === 1) return `startup-${page}`
      const lazily = using.filter((name) => !opening.includes(name))
      return ['startup', ...opening, ...(lazily.length > 0 ? ['for', ...lazily] : [])].join('-')
    },
  }
}

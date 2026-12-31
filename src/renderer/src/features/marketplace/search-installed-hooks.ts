// What a search finds among the things that are here already, for the head of its results.

import { useMemo } from 'react'
import type { DiscoverKind } from './discover-model'
import { useHereThings, type HereThing } from './installed-things'
import { matchesText } from './model'
import { useInstalledListings } from './use-item-text'

export interface InstalledSearchMatches {
  items: HereThing[]
  counts: Record<DiscoverKind, number>
  total: number
}

export function useInstalledSearchMatches(query: string): InstalledSearchMatches {
  const q = query.trim()
  useInstalledListings(q !== '')
  const things = useHereThings({ builtIn: true })
  return useMemo(() => {
    const items = q
      ? things.filter(({ name, line, maker, words }) =>
          matchesText([name, line, maker.name, ...words], q),
        )
      : []
    const counts: Record<DiscoverKind, number> = {
      all: items.length,
      plugins: 0,
      skills: 0,
      mcp: 0,
      workflow: 0,
      templates: 0,
      themes: 0,
    }
    for (const { kind } of items) counts[kind] += 1
    return { items, counts, total: items.length }
  }, [things, q])
}

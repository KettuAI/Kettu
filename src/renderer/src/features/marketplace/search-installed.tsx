// What a search finds of the things that are here already, as the rows they have on Installed.

import { HereRow, RowList } from './installed-rows'
import type { HereThing } from './installed-things'
import { useInstalledWork } from './installed-work'

export function SearchInstalledRows({
  items,
  query,
}: {
  items: readonly HereThing[]
  query: string
}) {
  const work = useInstalledWork(items)
  return (
    <>
      <RowList>
        {items.map((thing) => (
          <HereRow key={thing.key} thing={thing} work={work} query={query} />
        ))}
      </RowList>
      {work.dialogs}
    </>
  )
}

import { useEffect } from 'react'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { TopBar } from '@renderer/features/shell/top-bar'
import { readWholeInbox } from '@renderer/stores/agent-inbox'

/**
 * Overview and Inbox while a launch still reads what they list, which they need whole: they pick a
 * message by themselves, mark it read and count the rest.
 */
export function OverviewLoading() {
  useEffect(readWholeInbox, [])
  return (
    <div aria-busy className="flex h-full min-h-0 flex-col" data-kettu-region="overview">
      <TopBar>{null}</TopBar>
      <div aria-hidden className="mx-auto w-full max-w-240 space-y-1 px-5 pt-3.5">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-10 rounded-lg" />
        ))}
      </div>
    </div>
  )
}

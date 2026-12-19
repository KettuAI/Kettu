import { cn } from '@renderer/lib/utils'

/**
 * The line from a parent down along its sub-sessions, with a tick to each; on the last it turns
 * with a short curve and stops. Rendered on the list item container so vertical continuation runs
 * past expanded Swarm members and nested child sessions down to the next sibling.
 */
export function TreeLine({ last, left }: { last: boolean; left: number | string }) {
  return (
    <span
      aria-hidden
      data-last={last ? '' : undefined}
      style={{ left }}
      className={cn(
        'kettu-tree-line pointer-events-none absolute w-[9px] border-l border-(--line-strong)',
        last
          ? 'rounded-bl-[4px] border-b'
          : 'before:absolute before:-left-px before:w-[9px] before:border-t before:border-(--line-strong)',
      )}
    />
  )
}

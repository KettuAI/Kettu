import type { Patch, ThreadEntry, ThreadState } from '@shared/thread'
import { markRewriteFrom } from './stored-entries'
import type { Live } from './live'

/**
 * Takes entries out of a thread wherever they are: it is cut at the first of them, and what stays
 * after it is added again, so every client follows without an operation of its own for this.
 */
export function retractPatches(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryIds: Iterable<string>,
): Patch[] {
  const gone = new Set(entryIds)
  const at = thread.order.findIndex((id) => gone.has(id))
  if (at < 0) return []
  const kept = thread.order
    .slice(at + 1)
    .map((id) => (gone.has(id) ? undefined : thread.byId[id]))
    .filter((entry): entry is ThreadEntry => entry !== undefined)
  return [
    { op: 'thread.truncate', id: thread.order[at]! },
    ...kept.map((entry) => ({ op: 'entry.add' as const, entry })),
  ]
}

/** Takes entries the agent gave up off a live thread and its stored copy; the turn goes on. */
export function retractEntries(
  live: Live,
  entryIds: readonly string[],
  emit: (live: Live, patches: readonly Patch[]) => unknown,
): void {
  const patches = retractPatches(live.thread, entryIds)
  const cut = patches[0]
  if (cut?.op !== 'thread.truncate') return
  const cutPos = live.positions.get(cut.id)
  const { turn } = live
  const hadOutput = turn?.hadOutput
  for (const id of entryIds) live.scope.thoughts.delete(id)
  emit(live, patches)
  if (cutPos !== undefined) markRewriteFrom(live, cutPos)
  // Adding what stays again is no new output, nor a new start of the turn.
  if (turn && hadOutput !== undefined) turn.hadOutput = hadOutput
}

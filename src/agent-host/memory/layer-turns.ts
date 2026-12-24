// A change to a memory layer reads its entries and writes the entry, the index and the deletions
// from them, so the changes to one layer's folder take turns, whichever service or driver makes them.

import { AsyncLocalStorage } from 'node:async_hooks'
import { PathQueue } from '../../main/atomic-write'

const queue = new PathQueue()
/** The turn the running code is part of; `over` once it ended, for what still runs after it. */
const turn = new AsyncLocalStorage<{ dir: string; over: boolean }>()

/**
 * Runs `change` once no other change to the layer runs; one made within it is part of the same
 * turn. A change to one layer must not start one to another, or two could wait for each other.
 */
export function inLayerTurn<T>(layer: { dir: string }, change: () => Promise<T>): Promise<T> {
  const current = turn.getStore()
  if (current && !current.over && current.dir === layer.dir) return change()
  return queue.run(layer.dir, async () => {
    const own = { dir: layer.dir, over: false }
    try {
      return await turn.run(own, change)
    } finally {
      own.over = true
    }
  })
}

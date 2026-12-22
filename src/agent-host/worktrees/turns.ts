// Changes to one repository's worktrees run one after another. `git worktree add` reads the
// records of all the others and gives up on one another change is still writing.

import { AsyncLocalStorage } from 'node:async_hooks'

interface Turn {
  repos: ReadonlySet<string>
  keys: ReadonlySet<string>
  open: boolean
}

/** The last change waiting or running per repository. In memory only, so no exit leaves a lock. */
const last = new Map<string, Promise<void>>()
const current = new AsyncLocalStorage<Turn>()

export type WorktreeTurns = <T>(repos: readonly string[], run: () => Promise<T>) => Promise<T>

/**
 * Runs changes to worktrees in the order they were asked for, one at a time per key of `keyOf`.
 * A change of several repositories takes its place in all their lines at once, so two of them
 * never wait for each other. A change made within a turn that holds its repository runs in that
 * turn. How a change ends does not matter to the next.
 */
export function worktreeTurns(keyOf: (repo: string) => Promise<string>): WorktreeTurns {
  return async (repos, run) => {
    const store = current.getStore()
    const outer = store?.open ? store : undefined
    if (outer && repos.every((repo) => outer.repos.has(repo))) return run()
    const keys = new Set(await Promise.all(repos.map(keyOf)))
    if (outer) {
      if ([...keys].every((key) => outer.keys.has(key))) return run()
      // Waiting here could wait for a turn that waits for this one.
      throw new Error('A worktree change cannot take in another repository once it has started')
    }

    const turn: Turn = { repos: new Set(repos), keys, open: true }
    const done = Promise.all([...keys].map((key) => last.get(key)))
      .then(() => current.run(turn, run))
      .finally(() => {
        turn.open = false
      })
    const settled = done.then(
      () => {},
      () => {},
    )
    for (const key of keys) last.set(key, settled)
    try {
      return await done
    } finally {
      for (const key of keys) if (last.get(key) === settled) last.delete(key)
    }
  }
}

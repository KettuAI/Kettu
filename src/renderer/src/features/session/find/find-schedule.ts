/** How long a typed query rests before the host is asked. */
const REST_MS = 120
/** How long after an answer a thread that changed since is asked about again. */
const REFRESH_MS = 1_000

export interface FindSchedule {
  /** The thread changed, so the answer may be out of date. */
  changed: () => void
  stop: () => void
}

/**
 * When the host is asked for one query: once as soon as the query rests, and then, while the thread
 * keeps changing, again a fixed time after each answer. A change never delays or drops an ask, so
 * a reply being written cannot hold the matches back, and asks never overlap.
 */
export function scheduleFind(
  ask: (isLive: () => boolean, refresh: boolean) => Promise<void>,
): FindSchedule {
  let live = true
  let stale = false
  // The first ask is planned below, so nothing else is until it settles.
  let busy = true
  let timer: ReturnType<typeof setTimeout>

  const run = (refresh: boolean): void => {
    stale = false
    void ask(() => live, refresh).finally(() => {
      busy = false
      if (stale) plan()
    })
  }
  const plan = (): void => {
    if (!live || busy) return
    busy = true
    timer = setTimeout(() => run(true), REFRESH_MS)
  }
  timer = setTimeout(() => run(false), REST_MS)

  return {
    changed: () => {
      stale = true
      plan()
    },
    stop: () => {
      live = false
      clearTimeout(timer)
    },
  }
}

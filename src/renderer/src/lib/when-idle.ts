/** Runs `task` once the page has nothing more urgent to do, `timeout` ms from now at the latest. */
export function whenIdle(task: () => void, timeout = 2000): void {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(task, { timeout })
  else setTimeout(task, Math.min(timeout, 200))
}

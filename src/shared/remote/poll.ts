/**
 * Runs `read` now and again `everyMs` after each run settles, so a slow read never has a second
 * one beside it. Returns what stops it; a run under way then is the last.
 */
export function pollInTurn(read: () => Promise<void>, everyMs: number): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = async (): Promise<void> => {
    try {
      await read()
    } catch {
      // The next run tries again.
    }
    if (!stopped) timer = setTimeout(() => void run(), everyMs)
  }
  void run()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

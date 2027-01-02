// What nobody waits for begins once the launch has drawn what it came to show: the first messages of
// a session, New session, or another page. Before that it would only slow it down.

/** For a launch that never gets there, such as one with a session that fails to load. */
const LIMIT_MS = 15_000

/** What runs then; null in a page that does not launch, or has. */
let waiting: Set<() => void> | null = null

/** The page starts. From here on `afterLaunch` holds back what it is given. */
export function launchBegins(): void {
  waiting = new Set()
  setTimeout(launchShown, LIMIT_MS)
}

/** What the launch came to show is drawn, or nobody sees it. */
export function launchShown(): void {
  const runs = waiting
  waiting = null
  for (const run of runs ?? []) run()
}

/** Runs it once the launch is over, at once when it is. Returns what calls it off. */
export function afterLaunch(run: () => void): () => void {
  const held = waiting
  if (!held) {
    run()
    return () => {}
  }
  const entry = () => run()
  held.add(entry)
  return () => void held.delete(entry)
}

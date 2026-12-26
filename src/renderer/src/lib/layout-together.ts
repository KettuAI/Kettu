const waiting: Generator<void, void>[] = []

function run(): void {
  let works = waiting.splice(0)
  while (works.length) works = works.filter((work) => !work.next().done)
}

/**
 * Runs a part's layout work in step with that of every other part mounted in the same commit,
 * before the next paint. The work starts by reading the layout and yields wherever it changes
 * between reading and writing, so all of them read, then all write, and the browser lays the page
 * out once for a step instead of once for every part.
 */
export function layoutTogether(work: Generator<void, void>): void {
  if (waiting.push(work) === 1) queueMicrotask(run)
}

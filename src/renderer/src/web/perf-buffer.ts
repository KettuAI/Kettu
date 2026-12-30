// Bounded in-memory performance log ring for the Web client.
// Strictly local to the browser tab; never uploaded automatically, and only attached to a
// manually prepared problem report when the user opens "Report a problem".

import type { RendererPerfRecord } from '@shared/perf'

const MAX_RECORDS = 500

interface StoredWebPerf {
  at: number
  line: string
}

const ring: StoredWebPerf[] = []

/** Appends renderer perf records into the bounded in-memory ring. */
export function pushWebPerfRecords(records: readonly RendererPerfRecord[]): void {
  const mono =
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? Math.round(performance.now())
      : 0
  for (const record of records) {
    const { cat, at, ...rest } = record
    const line = JSON.stringify({
      time: new Date(at).toISOString(),
      mono,
      process: 'web',
      cat,
      ...rest,
    })
    ring.push({ at, line })
  }
  if (ring.length > MAX_RECORDS) {
    ring.splice(0, ring.length - MAX_RECORDS)
  }
}

/** Returns JSONL lines within `[from, to]` for attaching to a manually prepared report bundle. */
export function webPerfLinesInRange(from: number, to: number): string[] {
  const out: string[] = []
  for (const item of ring) {
    if (item.at >= from && item.at <= to) out.push(item.line)
  }
  return out
}

/** Clears the web perf buffer (for tests). */
export function clearWebPerfRecords(): void {
  ring.length = 0
}

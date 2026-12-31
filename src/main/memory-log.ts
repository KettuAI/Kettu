// The memory of Kettu's processes as main sees it, for the lines of the log that tell how it grew:
// the size of each process, and the agent host's heap, which comes with each sign of life.

import { app, type WebContents } from 'electron'
import type { HostMemory } from '@shared/host-control'
import { lastPageLoad } from './page-load'

// The host gives a sign of life every 10 seconds; one that hangs gives none.
const STALE_MS = 60_000

let host: (HostMemory & { at: number }) | null = null

export function noteHostMemory({ heapMb, rssMb }: HostMemory): void {
  host = { heapMb, rssMb, at: Date.now() }
}

/** What the agent host last told of its process, unless that is too long ago. */
export function hostMemory(): { hostHeapMb: number; hostRssMb: number } | undefined {
  if (!host || Date.now() - host.at > STALE_MS) return undefined
  return { hostHeapMb: host.heapMb, hostRssMb: host.rssMb }
}

/** The size in MB of the process the page runs in, and of all of the app's, by their kind. */
export function processSizes(contents: WebContents): {
  processMb?: number
  processesMb?: Record<string, number>
} {
  try {
    const pid = contents.getOSProcessId()
    const processesMb: Record<string, number> = {}
    let processMb = 0
    for (const metric of app.getAppMetrics()) {
      const mb = Math.round(metric.memory.workingSetSize / 1024)
      // Only the helpers have a name, which is Chromium's or ours.
      const kind = metric.name ?? metric.type
      processesMb[kind] = (processesMb[kind] ?? 0) + mb
      if (metric.pid === pid) processMb = mb
    }
    return { processMb, processesMb }
  } catch {
    // The page may be gone already.
    return {}
  }
}

/** The size of the page's process now and what the page last told it held: numbers and kinds. */
export function heldByPage(contents: WebContents): object {
  return { processMb: processSizes(contents).processMb, ...lastPageLoad(contents) }
}

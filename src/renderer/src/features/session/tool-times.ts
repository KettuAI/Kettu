import type { ThreadState, ToolEntry } from '@shared/thread'
import { useThreadsStore } from '@renderer/stores/threads'

// When this window saw each tool call start and finish, for the time its card shows. The thread
// carries no times for tool calls, so a call already running or done when its session first
// loaded has none, and its card shows no time rather than a guess.

interface Seen {
  running: boolean
  start?: number
  end?: number
}

const bySession = new Map<string, { state: ThreadState; tools: Map<string, Seen> }>()

// Statuses change near the thread's end, so a patch is read no further back.
const LOOKBACK = 64

// A call waiting for the user's permission has not started yet, and one whose picture is still
// being made goes on past its own end.
const isRunning = (entry: ToolEntry) =>
  (entry.status === 'pending' ||
    entry.status === 'in_progress' ||
    entry.drawing?.state === 'drawing') &&
  !entry.permission

function observe(sessionId: string, state: ThreadState): void {
  const known = bySession.get(sessionId)
  if (known?.state === state) return
  const tools = known?.tools ?? new Map<string, Seen>()
  const { order, byId } = state
  const from = known ? Math.max(0, order.length - LOOKBACK) : 0
  const now = Date.now()
  for (let i = from; i < order.length; i++) {
    const entry = byId[order[i]!]
    if (entry?.kind !== 'tool') continue
    const seen = tools.get(entry.id)
    const running = isRunning(entry)
    if (!known) {
      tools.set(entry.id, { running })
      continue
    }
    if (!seen) {
      tools.set(entry.id, running ? { running, start: now } : { running })
      continue
    }
    if (seen.running === running) continue
    if (running && seen.start === undefined) seen.start = now
    seen.end = !running && seen.start !== undefined ? now : undefined
    seen.running = running
  }
  bySession.set(sessionId, { state, tools })
}

useThreadsStore.subscribe((s) => {
  for (const [sessionId, replica] of Object.entries(s.replicas)) {
    if (replica.state) observe(sessionId, replica.state)
  }
  // A session no longer watched starts over when it comes back, as if loaded for the first time.
  for (const sessionId of bySession.keys()) {
    if (!s.replicas[sessionId]?.state) bySession.delete(sessionId)
  }
})

/** The time that calls took which may have run side by side, each moment counted once. */
export function coveredMs(spans: readonly { startedAt: number; durationMs: number }[]): number {
  let total = 0
  let until = -Infinity
  for (const { startedAt, durationMs } of spans.toSorted((a, b) => a.startedAt - b.startedAt)) {
    const end = startedAt + durationMs
    total += Math.max(0, end - Math.max(startedAt, until))
    until = Math.max(until, end)
  }
  return total
}

/** When a tool call started and how long it took, as far as this window saw it. */
export function toolTime(
  sessionId: string,
  entryId: string,
): { startedAt?: number; durationMs?: number } {
  const seen = bySession.get(sessionId)?.tools.get(entryId)
  if (seen?.start === undefined) return {}
  return seen.end === undefined
    ? { startedAt: seen.start }
    : { startedAt: seen.start, durationMs: seen.end - seen.start }
}

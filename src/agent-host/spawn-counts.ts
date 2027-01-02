// Counts the git, gh and agent processes the host starts, by what they were started for. The log
// names only the slow ones by themselves, and many quick ones in a row weigh as much.

import { AsyncLocalStorage } from 'node:async_hooks'
import { writePerfRecord } from '@shared/log/process-log'
import type { WorkCause } from '@shared/perf'

const HOUR_MS = 60 * 60_000
// A timer or a file watcher that began in the course of some work belongs to it only for so long.
const CAUSE_HOLDS_MS = 60_000

export type SpawnKind = 'git' | 'gh' | 'agent'

const causes = new AsyncLocalStorage<{ cause: WorkCause; at: number }>()
const counts = new Map<SpawnKind, Record<string, number>>()
let countedSince = Date.now()

/** Runs `run` so that what it starts, also after awaits, counts as started for `cause`. */
export function because<T>(cause: WorkCause, run: () => T): T {
  return causes.run({ cause, at: Date.now() }, run)
}

/** What the present work is for, as of `agoMs` ago. */
export function presentCause(agoMs = 0): WorkCause {
  const work = causes.getStore()
  return work && Date.now() - agoMs - work.at < CAUSE_HOLDS_MS ? work.cause : 'other'
}

/** Counts a process that was asked for `agoMs` ago, in the course of the present work. */
export function countSpawn(kind: SpawnKind, agoMs = 0): void {
  const cause = presentCause(agoMs)
  const byCause = counts.get(kind) ?? {}
  byCause[cause] = (byCause[cause] ?? 0) + 1
  counts.set(kind, byCause)
}

/** Writes the counts since the last time; nothing when no process started. */
export function flushSpawnCounts(): void {
  const minutes = Math.round((Date.now() - countedSince) / 60_000)
  countedSince = Date.now()
  if (counts.size === 0) return
  writePerfRecord('agent-host', 'spawns', { minutes, ...Object.fromEntries(counts) })
  counts.clear()
}

/** Writes them every hour, and what is left at the end. */
export function startSpawnCounts(): () => void {
  const timer = setInterval(flushSpawnCounts, HOUR_MS)
  timer.unref()
  return () => {
    clearInterval(timer)
    flushSpawnCounts()
  }
}

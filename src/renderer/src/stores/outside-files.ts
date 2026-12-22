// Which paths that replies name outside the project exist, as their host tells. A reply decides
// what is asked, so the checks are few at a time, wait for the text to settle, and are remembered.

import { create } from 'zustand'
import type { OutsidePathStat } from '@shared/files'
import { errorCode, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'

// Two, since a lookup on a disk that does not answer holds one of the host's few file threads.
const MAX_CHECKS_AT_ONCE = 2
const MAX_WAITING = 200
const MAX_REMEMBERED = 1_000
const RECHECK_AFTER_MS = 30_000
// A path still being written changes with every token; only the one it ends as is asked about.
const SETTLE_MS = 400

interface OutsideFilesStore {
  /** By `outsideFileKey`; null for a path that names nothing. */
  found: Record<string, OutsidePathStat | null>
}

export const useOutsideFilesStore = create<OutsideFilesStore>()(() => ({ found: {} }))

interface Check {
  key: string
  hostId: string | null
  projectPath: string
  path: string
}

const checkedAt = new Map<string, number>()
const waiting = new Map<string, Check>()
const running = new Set<string>()
const unsupportedHosts = new Set<string | null>()

export function outsideFileKey(hostId: string | null, path: string): string {
  return `${hostId ?? ''}\0${path}`
}

function remember(key: string, stat: OutsidePathStat | null): void {
  // Set again, a key counts as the newest.
  checkedAt.delete(key)
  checkedAt.set(key, Date.now())
  const dropped: string[] = []
  for (const oldest of checkedAt.keys()) {
    if (checkedAt.size <= MAX_REMEMBERED) break
    checkedAt.delete(oldest)
    dropped.push(oldest)
  }
  useOutsideFilesStore.setState((s) => {
    const before = s.found[key]
    const same = before === stat || (before?.path === stat?.path && before?.kind === stat?.kind)
    if (same && key in s.found && dropped.length === 0) return s
    const found = { ...s.found, [key]: stat }
    for (const old of dropped) delete found[old]
    return { found }
  })
}

async function run({ key, hostId, projectPath, path }: Check): Promise<void> {
  try {
    remember(key, await host('files.statOutside', { projectPath, path }))
  } catch (error) {
    // A host from before the check: its paths stay plain text.
    if (errorCode(error) === 'unknown_method') unsupportedHosts.add(hostId)
    else remember(key, null)
  }
}

function pump(): void {
  for (const [key, check] of waiting) {
    if (running.size >= MAX_CHECKS_AT_ONCE) return
    waiting.delete(key)
    if (unsupportedHosts.has(check.hostId)) continue
    running.add(key)
    void run(check).finally(() => {
      running.delete(key)
      pump()
    })
  }
}

/**
 * Asks the project's host whether `path` exists, once the reference has stayed as it is for a
 * moment and unless that was asked lately. Returns the call that withdraws a question not yet asked.
 */
export function ensureOutsideFile(projectPath: string, path: string): () => void {
  const hostId = hostOfPath(projectPath)
  const key = outsideFileKey(hostId, path)
  const timer = setTimeout(() => {
    if (unsupportedHosts.has(hostId) || waiting.has(key) || running.has(key)) return
    if (Date.now() - (checkedAt.get(key) ?? -Infinity) < RECHECK_AFTER_MS) return
    if (waiting.size >= MAX_WAITING) return
    waiting.set(key, { key, hostId, projectPath, path })
    pump()
  }, SETTLE_MS)
  return () => clearTimeout(timer)
}

/** Asks a host again after it restarts or reconnects, as it may be a newer version by then. */
export function forgetOutsideFiles(hostId: string | null): void {
  unsupportedHosts.delete(hostId)
  const prefix = outsideFileKey(hostId, '')
  for (const key of checkedAt.keys()) if (key.startsWith(prefix)) checkedAt.set(key, -Infinity)
}

// Resource-bounded, debounced filesystem watcher for local CLI usage log directories.
// Notices external CLI writes promptly without waiting for the 10-minute fallback poll, and
// degrades silently on OS watcher limits or unsupported filesystems.

import { readdirSync, statSync, type FSWatcher } from 'node:fs'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { watchUntilGone } from '../watch-until-gone'

/** Upper bound on concurrent OS directory watchers so Linux inotify limits are never exhausted. */
const MAX_WATCHERS = 48
/** On Linux (non-recursive watch), watch up to this many recent subdirs per log root. */
const MAX_NON_RECURSIVE_SUBDIRS = 8
const MAX_NON_RECURSIVE_DEPTH = 3
/** Steady changes defer a batch by at most this many debounce windows. */
const MAX_WAIT_DEBOUNCES = 5

interface WatchSlot {
  watcher: FSWatcher
  recursive: boolean
  agents: Set<AgentId>
}

export interface UsageLogWatcherOptions {
  home: string
  platform: Platform
  debounceMs: number
  onAgentsChanged(agentIds: AgentId[]): void
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function keyOf(target: string, platform: Platform): string {
  return platform === 'win32' || platform === 'darwin' ? target.toLowerCase() : target
}

function statKind(target: string): 'dir' | 'file' | null {
  try {
    const info = statSync(target)
    if (info.isDirectory()) return 'dir'
    if (info.isFile()) return 'file'
    return null
  } catch {
    return null
  }
}

/** Collects a small set of most-recently-modified subdirectories for non-recursive Linux watches. */
function collectRecentSubdirs(root: string, p: path.PlatformPath): string[] {
  const collected: string[] = []
  const visit = (dir: string, depth: number): void => {
    if (depth >= MAX_NON_RECURSIVE_DEPTH || collected.length >= MAX_NON_RECURSIVE_SUBDIRS) return
    let entries: { full: string; mtimeMs: number }[] = []
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        const full = p.join(dir, entry.name)
        try {
          entries.push({ full, mtimeMs: statSync(full).mtimeMs })
        } catch {
          // Skip unreadable entries.
        }
      }
    } catch {
      return
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const branchBudget = Math.max(1, MAX_NON_RECURSIVE_SUBDIRS - collected.length)
    entries = entries.slice(0, branchBudget)
    for (const item of entries) {
      if (collected.length >= MAX_NON_RECURSIVE_SUBDIRS) break
      collected.push(item.full)
      visit(item.full, depth + 1)
    }
  }
  visit(root, 0)
  return collected
}

export class UsageLogWatcher {
  private readonly slots = new Map<string, WatchSlot>()
  private readonly pending = new Set<AgentId>()
  private timer: ReturnType<typeof setTimeout> | null = null
  /** When the pending batch got its first change; bounds how long steady writes defer it. */
  private dirtySince: number | null = null
  private closed = false

  constructor(private readonly options: UsageLogWatcherOptions) {}

  /** Reconciles active OS watchers against the current agent -> log location map. */
  update(targets: ReadonlyMap<AgentId, readonly string[]>): void {
    if (this.closed) return
    const { home, platform } = this.options
    const p = pathApi(platform)
    const homeKey = keyOf(p.resolve(home), platform)
    const recursiveSupported = platform === 'darwin' || platform === 'win32'

    // Map canonical watch dir -> { dir, recursive, agents }.
    const desired = new Map<string, { dir: string; recursive: boolean; agents: Set<AgentId> }>()
    const addDir = (dir: string, recursive: boolean, agentId: AgentId): void => {
      const resolved = p.resolve(home, dir)
      const k = keyOf(resolved, platform)
      // Never watch the user's home directory or filesystem root directly.
      if (k === homeKey || p.dirname(resolved) === resolved) return
      const existing = desired.get(k)
      if (existing) {
        existing.agents.add(agentId)
        if (recursive) existing.recursive = true
      } else {
        desired.set(k, { dir: resolved, recursive, agents: new Set([agentId]) })
      }
    }

    for (const [agentId, locations] of targets) {
      for (const loc of locations) {
        if (!loc || !loc.trim()) continue
        const resolved = p.resolve(home, loc)
        const kind = statKind(resolved)
        if (kind === 'dir') {
          addDir(resolved, recursiveSupported, agentId)
          if (!recursiveSupported) {
            for (const sub of collectRecentSubdirs(resolved, p)) {
              addDir(sub, false, agentId)
            }
          }
        } else if (kind === 'file') {
          // Watch the database/log file's parent directory non-recursively.
          addDir(p.dirname(resolved), false, agentId)
        } else {
          // Watch an existing immediate parent (e.g. ~/.claude) non-recursively so newly created
          // projects/ or sessions/ folders are picked up on first CLI run.
          const parent = p.dirname(resolved)
          if (statKind(parent) === 'dir') {
            addDir(parent, false, agentId)
          }
        }
      }
    }

    // Close watchers that are no longer needed or whose recursive mode changed.
    for (const [key, slot] of [...this.slots]) {
      const next = desired.get(key)
      if (!next || next.recursive !== slot.recursive) {
        try {
          slot.watcher.close()
        } catch {
          // Ignore close errors.
        }
        this.slots.delete(key)
      } else {
        slot.agents = next.agents
      }
    }

    // Open new watchers up to the safety cap.
    for (const [key, entry] of desired) {
      if (this.slots.has(key)) continue
      if (this.slots.size >= MAX_WATCHERS) break
      const slot: WatchSlot = {
        watcher: null as unknown as FSWatcher,
        recursive: entry.recursive,
        agents: entry.agents,
      }
      try {
        const watcher = watchUntilGone(
          entry.dir,
          { persistent: false, ...(entry.recursive ? { recursive: true } : {}) },
          () => {
            this.markDirty(slot.agents)
          },
        )
        watcher.on('error', () => {
          try {
            watcher.close()
          } catch {
            // Ignore close errors.
          }
          if (this.slots.get(key) === slot) this.slots.delete(key)
        })
        slot.watcher = watcher
        this.slots.set(key, slot)
      } catch {
        // Silently degrade to periodic polling when OS watching is unavailable.
      }
    }
  }

  private markDirty(agents: ReadonlySet<AgentId>): void {
    if (this.closed || agents.size === 0) return
    for (const id of agents) this.pending.add(id)
    const now = Date.now()
    this.dirtySince ??= now
    // An agent streaming into its log writes every few hundred milliseconds; past the longest
    // wait the batch goes anyway, or the page would stay stale for the whole turn.
    const maxWaitMs = this.options.debounceMs * MAX_WAIT_DEBOUNCES
    if (this.timer && now - this.dirtySince >= maxWaitMs) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(
      () => {
        this.timer = null
        this.dirtySince = null
        if (this.closed || this.pending.size === 0) return
        const batch = [...this.pending]
        this.pending.clear()
        this.options.onAgentsChanged(batch)
      },
      Math.max(0, Math.min(this.options.debounceMs, this.dirtySince + maxWaitMs - now)),
    )
    this.timer.unref?.()
  }

  close(): void {
    this.closed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.dirtySince = null
    this.pending.clear()
    for (const slot of this.slots.values()) {
      try {
        slot.watcher.close()
      } catch {
        // Ignore close errors.
      }
    }
    this.slots.clear()
  }
}

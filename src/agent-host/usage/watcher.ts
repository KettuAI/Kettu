// Resource-bounded, debounced filesystem watcher for local CLI usage log directories.
// Notices external CLI writes promptly without waiting for the 10-minute fallback poll, and
// degrades silently on OS watcher limits or unsupported filesystems.

import { readdirSync, statSync, type FSWatcher } from 'node:fs'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { watchUntilGone } from '../watch-until-gone'
import type { LogChanges } from './protocol'

/** Upper bound on concurrent OS directory watchers so Linux inotify limits are never exhausted. */
const MAX_WATCHERS = 48
/** On Linux (non-recursive watch), watch up to this many recent subdirs per log root. */
const MAX_NON_RECURSIVE_SUBDIRS = 8
const MAX_NON_RECURSIVE_DEPTH = 3
/** Steady changes defer a batch by at most this many debounce windows. */
const MAX_WAIT_DEBOUNCES = 5
/** With more names than this between two scans, walking the folders is no more work. */
const MAX_NAMES = 1_000

interface WatchSlot {
  watcher: FSWatcher
  recursive: boolean
  /** Which folder is watched: a link in its path may come to lead to another. */
  id: string | null
  agents: Set<AgentId>
}

/** What the watchers of an agent's folders noticed since its last scan. */
interface Noticed {
  slots: readonly WatchSlot[]
  names: Set<string>
  /** Something may have happened that no name tells of. */
  missed: boolean
  /** Whether these watchers report anything; on a network drive they may not. */
  heard: boolean
  /** Whether they cover all of its folders, with everything below them. */
  followed: boolean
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

function look(target: string): { kind: 'dir' | 'file'; id: string } | null {
  try {
    const info = statSync(target)
    const id = `${info.dev}:${info.ino}`
    if (info.isDirectory()) return { kind: 'dir', id }
    if (info.isFile()) return { kind: 'file', id }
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
  private readonly noticed = new Map<AgentId, Noticed>()
  /** The agents with a change no scan has asked for yet. */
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

    // Map canonical watch dir -> { dir, recursive, id, agents }.
    const desired = new Map<
      string,
      { dir: string; recursive: boolean; id: string | null; agents: Set<AgentId> }
    >()
    const folders = new Map<AgentId, string[]>()
    const addDir = (
      dir: string,
      recursive: boolean,
      agentId: AgentId,
      id: string | null = null,
    ): void => {
      const resolved = p.resolve(home, dir)
      const k = keyOf(resolved, platform)
      // Never watch the user's home directory or filesystem root directly.
      if (k === homeKey || p.dirname(resolved) === resolved) return
      const existing = desired.get(k)
      if (existing) {
        existing.agents.add(agentId)
        existing.id ??= id
        if (recursive) existing.recursive = true
      } else {
        desired.set(k, { dir: resolved, recursive, id, agents: new Set([agentId]) })
      }
    }

    for (const [agentId, locations] of targets) {
      const found: string[] = []
      folders.set(agentId, found)
      for (const loc of locations) {
        if (!loc || !loc.trim()) continue
        const resolved = p.resolve(home, loc)
        const seen = look(resolved)
        if (seen?.kind === 'dir') {
          found.push(keyOf(resolved, platform))
          addDir(resolved, recursiveSupported, agentId, seen.id)
          if (!recursiveSupported) {
            for (const sub of collectRecentSubdirs(resolved, p)) {
              addDir(sub, false, agentId)
            }
          }
        } else if (seen) {
          // Watch the database/log file's parent directory non-recursively.
          addDir(p.dirname(resolved), false, agentId)
        } else {
          // Watch an existing immediate parent (e.g. ~/.claude) non-recursively so newly created
          // projects/ or sessions/ folders are picked up on first CLI run.
          const parent = p.dirname(resolved)
          const above = look(parent)
          if (above?.kind === 'dir') {
            addDir(parent, false, agentId, above.id)
          }
        }
      }
    }

    // Close watchers that are no longer needed or whose recursive mode or folder changed.
    for (const [key, slot] of [...this.slots]) {
      const next = desired.get(key)
      const moved = next && next.id !== null && slot.id !== null && next.id !== slot.id
      if (!next || next.recursive !== slot.recursive || moved) {
        try {
          slot.watcher.close()
        } catch {
          // Ignore close errors.
        }
        this.slots.delete(key)
      } else {
        slot.agents = next.agents
        slot.id ??= next.id
      }
    }

    // Open new watchers up to the safety cap.
    for (const [key, entry] of desired) {
      if (this.slots.has(key)) continue
      if (this.slots.size >= MAX_WATCHERS) break
      const slot: WatchSlot = {
        watcher: null as unknown as FSWatcher,
        recursive: entry.recursive,
        id: entry.id,
        agents: entry.agents,
      }
      try {
        const watcher = watchUntilGone(
          entry.dir,
          { persistent: false, ...(entry.recursive ? { recursive: true } : {}) },
          (_event, name) => {
            this.notice(slot.agents, name ? p.join(entry.dir, name) : null)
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
          this.notice(slot.agents, null)
        })
        slot.watcher = watcher
        this.slots.set(key, slot)
      } catch {
        // Silently degrade to periodic polling when OS watching is unavailable.
      }
    }

    for (const agentId of this.noticed.keys()) {
      if (!targets.has(agentId)) this.noticed.delete(agentId)
    }
    for (const [agentId, found] of folders) {
      const slots = [...this.slots.values()].filter((slot) => slot.agents.has(agentId))
      const followed = found.every((key) => this.slots.get(key)?.recursive)
      const known = this.noticed.get(agentId)
      if (
        known?.slots.length === slots.length &&
        slots.every((slot, i) => slot === known.slots[i])
      ) {
        known.followed = followed
      } else {
        const fresh = { slots, names: new Set<string>(), missed: true, heard: false, followed }
        this.noticed.set(agentId, fresh)
      }
    }
  }

  /** `name` is the path that changed, or null where the system does not say. */
  private notice(agents: ReadonlySet<AgentId>, name: string | null): void {
    for (const agentId of agents) {
      const noticed = this.noticed.get(agentId)
      if (!noticed) continue
      noticed.heard = true
      if (name === null || noticed.names.size >= MAX_NAMES) noticed.missed = true
      else noticed.names.add(name)
    }
  }

  /** Whether nothing is added, moved or removed in an agent's folders without being named. */
  follows(agentId: AgentId): boolean {
    return this.noticed.get(agentId)?.followed ?? false
  }

  /** What was noticed for an agent since the last call, for its scan; null when it needs a walk. */
  take(agentId: AgentId): LogChanges | null {
    const noticed = this.noticed.get(agentId)
    if (!noticed) return null
    const { names, missed, heard, followed } = noticed
    noticed.names = new Set()
    noticed.missed = false
    this.pending.delete(agentId)
    return missed || !heard ? null : { paths: [...names], followed }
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
    this.noticed.clear()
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

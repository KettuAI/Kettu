// What a plugin did, as its calls report it: facts for the user to read on the plugin's page, never
// the contents of a file, a request or a message, and never a secret. The gate in `client.ts` hands
// each call a `record` that goes here, so a call says what it reached once it knows.
//
// It is kept in a file of the plugin's own folder on the host, so it outlives a restart and goes
// when the plugin does. No call gives it to a plugin, and only the user clears it.

import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  isPluginActivityKind,
  PLUGIN_ACTIVITY_OTHERS,
  PLUGIN_ACTIVITY_TARGET_CHARS,
  type PluginActivityEntry,
  type PluginActivityFact,
  type PluginActivityKind,
} from '@shared/plugin-activity'
import { notifyStorageWrite, renameWithRetry, type LogFn } from '../storage'

export {
  PLUGIN_ACTIVITY_KINDS,
  PLUGIN_ACTIVITY_TARGET_CHARS,
  type PluginActivityEntry,
  type PluginActivityFact,
  type PluginActivityKind,
} from '@shared/plugin-activity'

export interface PluginActivitySink {
  record(pluginId: string, fact: PluginActivityFact): void
}

/** The targets of a kind kept apart; what is reached past them is counted together. */
export const PLUGIN_ACTIVITY_TARGETS = 2_000

const HOST = /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/
/** More of a target than is kept, so a secret at the cut is masked whole. */
const CLEANED_CHARS = 4 * PLUGIN_ACTIVITY_TARGET_CHARS

const TOTALS = ['sent', 'received', 'tokens'] as const

/** One plugin's counts: one entry for each kind and target, however often it is reached. */
class Counts {
  private readonly entries = new Map<string, PluginActivityEntry>()
  private readonly targets = new Map<PluginActivityKind, number>()

  get size(): number {
    return this.entries.size
  }

  add(entry: PluginActivityEntry): void {
    let { target } = entry
    let key = `${entry.kind}\n${target}`
    let kept = this.entries.get(key)
    if (!kept && target !== PLUGIN_ACTIVITY_OTHERS) {
      const targets = this.targets.get(entry.kind) ?? 0
      if (targets < PLUGIN_ACTIVITY_TARGETS) {
        this.targets.set(entry.kind, targets + 1)
      } else {
        target = PLUGIN_ACTIVITY_OTHERS
        key = `${entry.kind}\n${target}`
        kept = this.entries.get(key)
      }
    }
    const next: PluginActivityEntry = {
      kind: entry.kind,
      target,
      count: (kept?.count ?? 0) + entry.count,
      firstAt: Math.min(kept?.firstAt ?? entry.firstAt, entry.firstAt),
      lastAt: Math.max(kept?.lastAt ?? entry.lastAt, entry.lastAt),
    }
    for (const total of TOTALS) {
      const more = entry[total]
      if (more !== undefined || kept?.[total] !== undefined) {
        next[total] = (kept?.[total] ?? 0) + (more ?? 0)
      }
    }
    this.entries.set(key, next)
  }

  /** The latest first. */
  list(): PluginActivityEntry[] {
    return [...this.entries.values()].sort((a, b) => b.lastAt - a.lastAt)
  }

  clear(): void {
    this.entries.clear()
    this.targets.clear()
  }
}

function entryOf(fact: PluginActivityFact, at: number): PluginActivityEntry {
  const { kind, target, count = 1, sent, received, tokens } = fact
  return {
    kind,
    target: target.slice(0, PLUGIN_ACTIVITY_TARGET_CHARS),
    count,
    ...(sent !== undefined ? { sent } : {}),
    ...(received !== undefined ? { received } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    firstAt: at,
    lastAt: at,
  }
}

/** Counts what plugins did since the host started, for tests and hosts that keep nothing. */
export class PluginActivity implements PluginActivitySink {
  private readonly plugins = new Map<string, Counts>()

  constructor(private readonly now: () => number = Date.now) {}

  record(pluginId: string, fact: PluginActivityFact): void {
    const counts = this.plugins.get(pluginId) ?? new Counts()
    this.plugins.set(pluginId, counts)
    counts.add(entryOf(fact, this.now()))
  }

  /** What a plugin did, the latest first. */
  list(pluginId: string): PluginActivityEntry[] {
    return this.plugins.get(pluginId)?.list() ?? []
  }

  clear(pluginId: string): void {
    this.plugins.delete(pluginId)
  }
}

export const ACTIVITY_FILE = 'activity.json'
/** How long what a plugin did gathers before it is written, so a busy one costs one write. */
export const ACTIVITY_WRITE_MS = 5_000

export interface PluginActivityStoreOptions {
  /** A plugin's own folder, which exists while the plugin is installed. */
  folder(pluginId: string): string
  /** Masks what looks like a secret and the name of the user's folder in a target. */
  clean(target: string): string
  log: LogFn
  now?: () => number
}

interface Held {
  counts: Counts
  /** Adds what the file holds to the counts, once. */
  loaded: Promise<void>
  dirty: boolean
  timer: ReturnType<typeof setTimeout> | null
  writing: Promise<void>
}

/** What each plugin did, kept in its folder and written in batches. */
export class PluginActivityStore implements PluginActivitySink {
  private readonly held = new Map<string, Held>()
  private readonly now: () => number

  constructor(private readonly options: PluginActivityStoreOptions) {
    this.now = options.now ?? Date.now
  }

  /** Counts a fact in memory: a plugin's call never waits for the disk. */
  record(pluginId: string, fact: PluginActivityFact): void {
    const held = this.hold(pluginId)
    // A plain host name, which every message of a connection reports, has nothing to mask.
    const target = HOST.test(fact.target)
      ? fact.target
      : this.options.clean(fact.target.slice(0, CLEANED_CHARS))
    held.counts.add(entryOf({ ...fact, target }, this.now()))
    held.dirty = true
    if (held.timer) return
    held.timer = setTimeout(() => void this.write(pluginId, held), ACTIVITY_WRITE_MS)
    held.timer.unref?.()
  }

  /** What a plugin did since the user last cleared it, the latest first. */
  async list(pluginId: string): Promise<PluginActivityEntry[]> {
    const held = this.hold(pluginId)
    await held.loaded
    return held.counts.list()
  }

  async clear(pluginId: string): Promise<void> {
    const held = this.hold(pluginId)
    await held.loaded
    held.counts.clear()
    held.dirty = true
    await this.write(pluginId, held)
  }

  /** Writes what is not on the disk yet. */
  async flush(): Promise<void> {
    await Promise.all([...this.held].map(([pluginId, held]) => this.write(pluginId, held)))
  }

  /** Writes and lets go of what is held for a plugin that is being removed. */
  async close(pluginId: string): Promise<void> {
    const held = this.held.get(pluginId)
    if (!held) return
    await this.write(pluginId, held)
    this.held.delete(pluginId)
  }

  private hold(pluginId: string): Held {
    let held = this.held.get(pluginId)
    if (!held) {
      const counts = new Counts()
      held = {
        counts,
        loaded: this.read(pluginId).then((entries) => {
          for (const entry of entries) counts.add(entry)
        }),
        dirty: false,
        timer: null,
        writing: Promise.resolve(),
      }
      this.held.set(pluginId, held)
    }
    return held
  }

  private file(pluginId: string): string {
    return path.join(this.options.folder(pluginId), ACTIVITY_FILE)
  }

  private async read(pluginId: string): Promise<PluginActivityEntry[]> {
    let text: string
    try {
      text = await readFile(this.file(pluginId), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.options.log('warn', `Could not read what ${pluginId} did: ${(error as Error).message}`)
      }
      return []
    }
    const entries = parseActivity(text)
    if (entries) return entries
    this.options.log('warn', `The activity of ${pluginId} does not read; it starts empty`)
    return []
  }

  private write(pluginId: string, held: Held): Promise<void> {
    if (held.timer) clearTimeout(held.timer)
    held.timer = null
    held.writing = held.writing.then(async () => {
      await held.loaded
      if (!held.dirty) return
      held.dirty = false
      const file = this.file(pluginId)
      const tmp = `${file}.tmp`
      // The folder is the plugin's own: a write after it was removed fails instead of making it.
      try {
        await writeFile(tmp, JSON.stringify({ version: 1, entries: held.counts.list() }))
        await renameWithRetry(tmp, file)
        notifyStorageWrite(file, true)
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {})
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        held.dirty = true
        notifyStorageWrite(file, false, error)
        this.options.log('warn', `Could not keep what ${pluginId} did: ${(error as Error).message}`)
      }
    })
    return held.writing
  }
}

const amount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/** The entries of an activity file, the ones that do not read left out; null for another file. */
function parseActivity(text: string): PluginActivityEntry[] | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  const entries = (raw as { entries?: unknown } | null)?.entries
  if (!Array.isArray(entries)) return null
  return entries.flatMap((item: unknown): PluginActivityEntry[] => {
    if (typeof item !== 'object' || item === null) return []
    const { kind, target, count, sent, received, tokens, firstAt, lastAt } = item as Record<
      string,
      unknown
    >
    if (!isPluginActivityKind(kind) || typeof target !== 'string') return []
    if (!amount(count) || !amount(firstAt) || !amount(lastAt)) return []
    return [
      {
        kind,
        target: target.slice(0, PLUGIN_ACTIVITY_TARGET_CHARS),
        count,
        ...(amount(sent) ? { sent } : {}),
        ...(amount(received) ? { received } : {}),
        ...(amount(tokens) ? { tokens } : {}),
        firstAt,
        lastAt,
      },
    ]
  })
}

// Built-in local Markdown driver for Kettu's memory: stores one Markdown file per entry under
// `<memoryRoot>/{global,projects/<dir>,bots/<botId>}` with a generated `MEMORY.md` index per layer.

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, utimes } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { SYNC_TOMBSTONE_TTL_MS } from '@shared/config-sync'
import {
  MEMORY_ENTRIES_PER_LAYER,
  type MemoryDraft,
  type MemoryEntry,
  type MemorySource,
} from '@shared/memory'
import type { Platform } from '@shared/platform'
import {
  BUILTIN_MEMORY_BACKEND_ID,
  BUILTIN_MEMORY_CAPABILITIES,
  type PluginMemoryStatusResult,
} from '@shared/plugin-memory'
import { pathKey } from '../paths'
import { writeFileAtomic, writeFileAtomicExclusive, type LogFn } from '../storage'
import {
  matchesMemoryWords,
  splitMemoryQueryWords,
  type MemoryBackendDriver,
  type MemoryDriverScope,
  type MemoryListOptions,
  type MemoryListPage,
  type MemorySessionContext,
} from './driver'
import {
  formatEntry,
  isMemoryIndexFile,
  isValidBuiltinMemoryId,
  MEMORY_INDEX_FILE,
  MEMORY_INDEX_NOTE,
  newId,
  oneLine,
  parseEntry,
  RESERVED_MEMORY_IDS,
} from './entry-file'
import { MemoryError } from './errors'
import { inLayerTurn } from './layer-turns'

const MAX_CREATE_ATTEMPTS = 64
const PARALLEL_READS = 16
const PLATFORM = process.platform as Platform

/** A local Markdown layer's folder and index heading. */
export interface BuiltinLayer {
  dir: string
  heading: string
  /** The project as Kettu lists it; null for global or bot memory. */
  project: { path: string; name: string } | null
  /** Owning Bot ID when this entry belongs to Layer 3 Bot memory. */
  botId?: string | null
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function contentKey(entry: { title: string; body: string }): string {
  return `${entry.title}\u0000${entry.body}`
}

export function titleKey(title: string): string {
  return oneLine(title).toLowerCase()
}

/**
 * Finds a sibling entry holding `nextTitle` when adding an entry or renaming an existing entry.
 * Keeps pre-existing duplicate titles (e.g. from moveToGlobal, import, or hand edits) editable
 * by id as long as the entry's normalized title does not change.
 */
export function findTitleConflict(
  entries: readonly MemoryEntry[],
  id: string | null,
  currentTitle: string | null,
  nextTitle: string,
): MemoryEntry | null {
  const nextKey = titleKey(nextTitle)
  if (currentTitle !== null && titleKey(currentTitle) === nextKey) return null
  return entries.find((entry) => entry.id !== id && titleKey(entry.title) === nextKey) ?? null
}

export async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function newestFirst(a: MemoryEntry, b: MemoryEntry): number {
  return b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
}

/** Whether `botId` is a safe single-segment directory name for Layer 3 Bot memory. */
export function isValidBotMemoryId(botId: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(botId)
}

/** `<basename>-<12 hex of the path's SHA-256>`, readable and unique per project. */
export function projectDirName(project: string): string {
  const key = pathKey(project, PLATFORM)
  const base = path
    .basename(project)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .slice(0, 40)
  return `${base || 'project'}-${sha256(key).slice(0, 12)}`
}

export interface BuiltinMarkdownDriverDeps {
  root: string
  log: LogFn
  projects(): { path: string; name: string }[]
  now(): number
  /** Overrides `rm(file, { force: true })` for tests that inject entry unlink failures. */
  removeFile?(file: string): Promise<void>
  /** Overrides `writeFileAtomicExclusive` for tests that inject concurrent create collisions. */
  writeNewFile?(file: string, contents: string): Promise<void>
}

/** In each layer's folder, so it goes wherever the folder goes. */
export const DELETIONS_FILE = 'deleted.json'

export type Deletions = Record<string, { at: number; content: string }>

/** The deleted entries a layer's file lists; none when it is damaged. */
export function parseDeletions(text: string): Deletions {
  try {
    const { deleted } = JSON.parse(text) as { deleted?: Record<string, unknown> }
    return Object.fromEntries(
      Object.entries(deleted ?? {}).filter((item): item is [string, Deletions[string]] => {
        const { at, content } = (item[1] ?? {}) as Partial<Deletions[string]>
        return (
          isValidBuiltinMemoryId(item[0]) && typeof at === 'number' && typeof content === 'string'
        )
      }),
    )
  } catch {
    return {}
  }
}

export const deletionsText = (deleted: Deletions): string =>
  `${JSON.stringify({ version: 1, deleted }, null, 2)}\n`

/** An entry deleted here, with a checksum of its title and text. */
export interface DeletedEntry {
  id: string
  content: string
}

export class BuiltinMarkdownDriver implements MemoryBackendDriver {
  readonly id = BUILTIN_MEMORY_BACKEND_ID
  readonly isBuiltin = true
  readonly capabilities = BUILTIN_MEMORY_CAPABILITIES
  /** Files already logged as unreadable, so a read of the layer logs each once. */
  private readonly warned = new Set<string>()

  constructor(private readonly deps: BuiltinMarkdownDriverDeps) {}

  globalLayer(): BuiltinLayer {
    return { dir: path.join(this.deps.root, 'global'), heading: 'Global memory', project: null }
  }

  projectLayer(known: { path: string; name: string }): BuiltinLayer {
    return {
      dir: path.join(this.deps.root, 'projects', projectDirName(known.path)),
      heading: `Project memory: ${oneLine(known.name)}`,
      project: known,
    }
  }

  botLayer(botId: string): BuiltinLayer {
    if (!isValidBotMemoryId(botId)) {
      throw new MemoryError('invalid', `Invalid botId ${botId}.`)
    }
    return {
      dir: path.join(this.deps.root, 'bots', botId),
      heading: `Bot memory: ${oneLine(botId)}`,
      project: null,
      botId,
    }
  }

  layerFor(scope: MemoryDriverScope): BuiltinLayer {
    if (scope.layer === 'global') return this.globalLayer()
    if (scope.layer === 'bot') {
      if (!scope.bot) throw new MemoryError('invalid', 'Missing bot scope.')
      return this.botLayer(scope.bot.id)
    }
    if (!scope.project) throw new MemoryError('invalid', 'Missing project scope.')
    return this.projectLayer({ path: scope.project.path, name: scope.project.name })
  }

  /** The ids of the layer's entry files, without reading them. */
  async ids(layer: BuiltinLayer): Promise<string[]> {
    let names: string[]
    try {
      names = await readdir(layer.dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const ids: string[] = []
    for (const name of names) {
      if (isMemoryIndexFile(name) || !name.endsWith('.md')) continue
      const id = name.slice(0, -3)
      if (isValidBuiltinMemoryId(id)) ids.push(id)
      else this.warnOnce(path.join(layer.dir, name), 'its name is no memory id')
    }
    return ids
  }

  /**
   * Every entry id that cannot be allocated for a new file in `layer`: the index basename plus
   * every existing `.md` file, directory, or symlink on disk (case-folded so case-insensitive
   * filesystems never collide with `Ideas.md`, `ideas.MD`, or `MEMORY.md`), regardless of whether
   * its contents are currently readable.
   */
  async occupiedIds(layer: BuiltinLayer): Promise<Set<string>> {
    const taken = new Set<string>(RESERVED_MEMORY_IDS)
    let names: string[]
    try {
      names = await readdir(layer.dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return taken
      throw error
    }
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.md')) continue
      const stem = name.slice(0, -3)
      taken.add(stem)
      taken.add(stem.toLowerCase())
    }
    return taken
  }

  private warnOnce(file: string, reason: string): void {
    if (this.warned.has(file)) return
    this.warned.add(file)
    this.deps.log('warn', `Memory passes over ${file}: ${reason}`)
  }

  private async readEntryWithRaw(
    layer: BuiltinLayer,
    id: string,
  ): Promise<{ entry: MemoryEntry; raw: string } | null> {
    if (!isValidBuiltinMemoryId(id)) return null
    const file = path.join(layer.dir, `${id}.md`)
    const text = await readText(file)
    if (text === null) return null
    const parsed = parseEntry(id, text)
    let { created, updated } = parsed
    if (created === null || updated === null) {
      const modified = (await stat(file)).mtimeMs
      created ??= modified
      updated ??= modified
    }
    return { entry: { ...parsed.entry, createdAt: created, updatedAt: updated }, raw: text }
  }

  async readEntry(layer: BuiltinLayer, id: string): Promise<MemoryEntry | null> {
    return (await this.readEntryWithRaw(layer, id))?.entry ?? null
  }

  /** The layer's entries, newest updated first; a file that cannot be read is logged and left out. */
  async readLayer(layer: BuiltinLayer): Promise<MemoryEntry[]> {
    const entries: MemoryEntry[] = []
    const ids = (await this.ids(layer)).values()
    // One file after the other takes seconds for many projects where opening a file is slow.
    const readNext = async (): Promise<void> => {
      for (const id of ids) {
        try {
          const entry = await this.readEntry(layer, id)
          if (entry) entries.push(entry)
        } catch (error) {
          this.warnOnce(path.join(layer.dir, `${id}.md`), (error as Error).message)
        }
      }
    }
    await Promise.all(Array.from({ length: PARALLEL_READS }, readNext))
    return entries.sort(newestFirst)
  }

  /** Within the layer's turn, like the reading of `entries`. */
  async writeIndex(layer: BuiltinLayer, entries: MemoryEntry[]): Promise<void> {
    const lines = [
      `# ${layer.heading}`,
      '',
      MEMORY_INDEX_NOTE,
      '',
      ...[...entries].sort(newestFirst).map((entry) => {
        const text = entry.description === '' ? entry.title : `${entry.title}: ${entry.description}`
        return `- [${oneLine(text)}](${entry.id}.md)`
      }),
    ]
    await writeFileAtomic(path.join(layer.dir, MEMORY_INDEX_FILE), `${lines.join('\n')}\n`)
    await this.noteDeletions(layer, (noted) => {
      for (const { id } of entries) delete noted[id]
    })
  }

  /**
   * The entries that were deleted here through Kettu. One that is missing for any other reason,
   * such as a folder that is gone or a file that was moved, is not among them.
   */
  async deletions(layer: BuiltinLayer): Promise<DeletedEntry[]> {
    const present = new Set(await this.ids(layer))
    return Object.entries(await this.readDeletions(layer)).flatMap(([id, { content }]) =>
      present.has(id) ? [] : [{ id, content }],
    )
  }

  private async readDeletions(layer: BuiltinLayer): Promise<Deletions> {
    const text = await readText(path.join(layer.dir, DELETIONS_FILE))
    return text === null ? {} : parseDeletions(text)
  }

  /** Changes the list of deleted entries. Failing only means that other computers keep them. */
  private async noteDeletions(
    layer: BuiltinLayer,
    change: (noted: Deletions) => void,
  ): Promise<void> {
    try {
      const before = await this.readDeletions(layer)
      const since = this.deps.now() - SYNC_TOMBSTONE_TTL_MS
      const noted = Object.fromEntries(Object.entries(before).filter(([, { at }]) => at > since))
      change(noted)
      if (isDeepStrictEqual(noted, before)) return
      await writeFileAtomic(path.join(layer.dir, DELETIONS_FILE), deletionsText(noted))
    } catch (error) {
      this.deps.log('warn', `Could not note deleted memories: ${(error as Error).message}`)
    }
  }

  async prepare(layer: BuiltinLayer): Promise<void> {
    await mkdir(layer.dir, { recursive: true })
    if (!layer.project) return
    const file = path.join(layer.dir, 'project.json')
    if ((await readText(file)) !== null) return
    const record = { version: 1, path: layer.project.path }
    try {
      await writeFileAtomicExclusive(file, `${JSON.stringify(record, null, 2)}\n`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
      throw error
    }
  }

  private writeNewEntry(file: string, contents: string): Promise<void> {
    return this.deps.writeNewFile
      ? this.deps.writeNewFile(file, contents)
      : writeFileAtomicExclusive(file, contents)
  }

  /**
   * Allocates a non-colliding entry id and writes `<id>.md` exclusively so creating a new entry
   * never replaces an existing file, directory, or symlink on disk (even if unreadable or created
   * concurrently after `readdir`).
   */
  async createEntryFile(
    layer: BuiltinLayer,
    draft: MemoryDraft,
    source: MemorySource,
    taken: Set<string>,
    options?: {
      preferredId?: string
      createdAt?: number
      updatedAt?: number
      prepared?: boolean
    },
  ): Promise<{ entry: MemoryEntry; text: string }> {
    const occupied = new Set<string>(RESERVED_MEMORY_IDS)
    for (const id of taken) occupied.add(id.toLowerCase())
    const now = this.deps.now()
    const createdAt = options?.createdAt ?? now
    const updatedAt = options?.updatedAt ?? now
    if (!options?.prepared) {
      await this.prepare(layer)
    }
    const preferred = options?.preferredId
    let tryPreferred = Boolean(
      preferred && isValidBuiltinMemoryId(preferred) && !occupied.has(preferred.toLowerCase()),
    )
    for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++) {
      const id = tryPreferred ? preferred! : newId(draft.title, occupied)
      tryPreferred = false
      const entry: MemoryEntry = {
        id,
        ...draft,
        createdAt,
        updatedAt,
        source: { agentId: source.agentId, sessionId: source.sessionId },
      }
      const text = formatEntry(entry)
      const file = path.join(layer.dir, `${entry.id}.md`)
      try {
        await this.writeNewEntry(file, text)
        taken.add(entry.id)
        occupied.add(entry.id.toLowerCase())
        return { entry, text }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EEXIST' || code === 'EISDIR') {
          taken.add(entry.id)
          occupied.add(entry.id.toLowerCase())
          continue
        }
        throw error
      }
    }
    throw new MemoryError(
      'conflict',
      `Could not allocate a free memory filename for "${draft.title}".`,
    )
  }

  /** Checks layer capacity, target existence, and duplicate title constraint. */
  async checkWrite(
    layer: BuiltinLayer,
    id: string | null,
    draft: MemoryDraft,
  ): Promise<{ entries: MemoryEntry[]; existing: MemoryEntry | null; before: string | null }> {
    const entries = await this.readLayer(layer)
    let existing: MemoryEntry | null = null
    let before: string | null = null
    if (id === null) {
      if (entries.length >= MEMORY_ENTRIES_PER_LAYER) {
        throw new MemoryError(
          'full',
          `This memory holds ${MEMORY_ENTRIES_PER_LAYER} entries, its limit. Update or forget an entry instead.`,
        )
      }
    } else {
      const found = await this.readEntryWithRaw(layer, id)
      if (!found) throw new MemoryError('not_found', `No memory entry has the id ${id}.`)
      existing = found.entry
      before = found.raw
    }
    const twin = findTitleConflict(entries, id, existing?.title ?? null, draft.title)
    if (twin) {
      throw new MemoryError('conflict', {
        key: 'memory.sameTitle',
        params: { id: twin.id },
      })
    }
    return { entries, existing, before }
  }

  /** Saves a new or existing entry and returns the raw before/after Markdown text for v1 undo. */
  saveWithRaw(
    layer: BuiltinLayer,
    id: string | null,
    draft: MemoryDraft,
    source: MemorySource,
    at?: number,
  ): Promise<{ entry: MemoryEntry; existing: boolean; before: string | null; after: string }> {
    return inLayerTurn(layer, async () => {
      const { entries, existing, before } = await this.checkWrite(layer, id, draft)
      if (existing !== null && before !== null) {
        const now = this.deps.now()
        const entry: MemoryEntry = {
          id: existing.id,
          ...draft,
          createdAt: existing.createdAt,
          updatedAt: now,
          source: { agentId: source.agentId, sessionId: source.sessionId },
        }
        const file = path.join(layer.dir, `${entry.id}.md`)
        const text = formatEntry(entry)
        await this.prepare(layer)
        await writeFileAtomic(file, text)
        try {
          await this.writeIndex(layer, [...entries.filter((other) => other.id !== entry.id), entry])
        } catch (error) {
          try {
            await writeFileAtomic(file, before)
            // Without a creation date, readEntryWithRaw uses the file's mtime.
            if (parseEntry(entry.id, before).created === null) {
              await utimes(file, new Date(), existing.createdAt / 1000)
            }
          } catch (rollback) {
            this.deps.log('warn', `Could not restore ${file}: ${(rollback as Error).message}`)
          }
          throw error
        }
        return { entry, existing: true, before, after: text }
      }
      const taken = await this.occupiedIds(layer)
      for (const other of entries) taken.add(other.id)
      // Past this range there is no such date to write.
      const dated = at !== undefined && Math.abs(at) <= 8.64e15
      const dates = dated ? { createdAt: at, updatedAt: at } : undefined
      const { entry, text } = await this.createEntryFile(layer, draft, source, taken, dates)
      await this.indexNewEntry(layer, entries, entry)
      return { entry, existing: false, before: null, after: text }
    })
  }

  private async indexNewEntry(
    layer: BuiltinLayer,
    entries: readonly MemoryEntry[],
    entry: MemoryEntry,
  ): Promise<void> {
    try {
      await this.writeIndex(layer, [...entries, entry])
    } catch (error) {
      // readLayer lists files directly, so a retry would duplicate even an unindexed entry.
      const file = path.join(layer.dir, `${entry.id}.md`)
      await this.unlinkEntry(file).catch((left: unknown) => {
        this.deps.log('warn', `Could not remove ${file}: ${(left as Error).message}`)
      })
      throw error
    }
  }

  private unlinkEntry(file: string): Promise<void> {
    return this.deps.removeFile ? this.deps.removeFile(file) : rm(file, { force: true })
  }

  /**
   * Removes an entry file after updating `MEMORY.md` so an index write failure leaves the entry
   * file intact. If unlinking fails afterwards, restores `MEMORY.md` to include the entry again.
   */
  removeEntry(layer: BuiltinLayer, target: string | MemoryEntry): Promise<void> {
    return inLayerTurn(layer, async () => {
      const id = typeof target === 'string' ? target : target.id
      if (!isValidBuiltinMemoryId(id)) {
        throw new MemoryError('not_found', `No memory entry has the id ${id}.`)
      }
      const file = path.join(layer.dir, `${id}.md`)
      const entries = await this.readLayer(layer)
      // The scan skips unreadable files. Keep the pre-delete entry for sync and index rollback.
      const scanned = entries.find((entry) => entry.id === id)
      const gone =
        scanned ?? (typeof target === 'string' ? await this.readEntry(layer, id) : target)
      if (!gone) return
      if (!scanned) entries.push(gone)
      const remaining = entries.filter((other) => other.id !== id)
      await this.writeIndex(layer, remaining)
      try {
        await this.unlinkEntry(file)
      } catch (error) {
        await this.writeIndex(layer, entries).catch((rollbackErr: unknown) => {
          this.deps.log(
            'warn',
            `Failed to roll back memory index after delete error for ${id}: ${(rollbackErr as Error).message}`,
          )
        })
        throw error
      }
      await this.noteDeletions(layer, (noted) => {
        noted[id] = { at: this.deps.now(), content: sha256(contentKey(gone)) }
      })
    })
  }

  /** Removes an entry and returns its raw pre-delete Markdown text for v1 undo. */
  removeWithRaw(layer: BuiltinLayer, id: string): Promise<{ title: string; before: string }> {
    return inLayerTurn(layer, async () => {
      const found = await this.readEntryWithRaw(layer, id)
      if (!found) {
        throw new MemoryError('not_found', `No memory entry has the id ${id}.`)
      }
      await this.removeEntry(layer, found.entry)
      return { title: found.entry.title, before: found.raw }
    })
  }

  createPreservingId(
    layer: BuiltinLayer,
    draft: MemoryDraft,
    source: MemorySource,
    preferredId?: string,
    timestamps?: { createdAt: number; updatedAt: number },
  ): Promise<MemoryEntry> {
    return inLayerTurn(layer, async () => {
      const entries = await this.readLayer(layer)
      if (entries.length >= MEMORY_ENTRIES_PER_LAYER) {
        throw new MemoryError(
          'full',
          `${layer.heading} holds ${MEMORY_ENTRIES_PER_LAYER} entries, its limit. Remove one first.`,
        )
      }
      const taken = await this.occupiedIds(layer)
      for (const other of entries) taken.add(other.id)
      const { entry } = await this.createEntryFile(layer, draft, source, taken, {
        preferredId,
        createdAt: timestamps?.createdAt,
        updatedAt: timestamps?.updatedAt,
      })
      await this.indexNewEntry(layer, entries, entry)
      return entry
    })
  }

  // `MemoryBackendDriver` implementation.

  async list(scope: MemoryDriverScope, options?: MemoryListOptions): Promise<MemoryListPage> {
    const all = await this.readLayer(this.layerFor(scope))
    const words = splitMemoryQueryWords(options?.query)
    const filtered = words ? all.filter((entry) => matchesMemoryWords(entry, words)) : all
    const offset = options?.offset ?? 0
    const limit = options?.limit
    if (limit === undefined) {
      const items = offset > 0 ? filtered.slice(offset) : filtered
      return { items, hasMore: false, total: filtered.length, mode: 'keyword' }
    }
    const items = filtered.slice(offset, offset + limit)
    return {
      items,
      hasMore: offset + items.length < filtered.length,
      total: filtered.length,
      mode: 'keyword',
    }
  }

  async get(scope: MemoryDriverScope, id: string): Promise<MemoryEntry | null> {
    return this.readEntry(this.layerFor(scope), id)
  }

  async create(
    scope: MemoryDriverScope,
    draft: MemoryDraft,
    source: MemorySource,
  ): Promise<MemoryEntry> {
    return (await this.saveWithRaw(this.layerFor(scope), null, draft, source)).entry
  }

  async update(
    scope: MemoryDriverScope,
    id: string,
    draft: MemoryDraft,
    source: MemorySource,
  ): Promise<MemoryEntry> {
    return (await this.saveWithRaw(this.layerFor(scope), id, draft, source)).entry
  }

  async delete(scope: MemoryDriverScope, id: string): Promise<boolean> {
    const layer = this.layerFor(scope)
    return inLayerTurn(layer, async () => {
      const entry = await this.readEntry(layer, id)
      if (!entry) return false
      await this.removeEntry(layer, entry)
      return true
    })
  }

  async getSessionContext(scope: MemoryDriverScope): Promise<MemorySessionContext> {
    const entries = await this.readLayer(this.layerFor(scope))
    return {
      kind: 'entries',
      entries: entries.map(({ id, title, description, updatedAt }) => ({
        id,
        title,
        description,
        updatedAt,
      })),
      total: entries.length,
    }
  }

  async getStatus(): Promise<PluginMemoryStatusResult> {
    const globalCount = (await this.ids(this.globalLayer())).length
    const projectCounts = await Promise.all(
      this.deps.projects().map((project) => this.ids(this.projectLayer(project))),
    )
    const projectTotal = projectCounts.reduce((sum, list) => sum + list.length, 0)
    const botsDir = path.join(this.deps.root, 'bots')
    let botTotal = 0
    const botNames = await readdir(botsDir).catch(() => [] as string[])
    for (const botId of botNames) {
      if (!isValidBotMemoryId(botId)) continue
      botTotal += (await this.ids(this.botLayer(botId))).length
    }
    return {
      healthy: true,
      counts: { global: globalCount, project: projectTotal, bot: botTotal },
    }
  }
}

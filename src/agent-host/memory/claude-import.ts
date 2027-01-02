// Claude Code's own per-project auto memory, read for import into Kettu's: one Markdown file per
// entry with `name`, `description` and a type, and a MEMORY.md that links them with their titles.
// The files are only read, never changed.

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_TITLE_CHARS,
  type MemoryDraft,
} from '@shared/memory'
import type { LogFn } from '../storage'
import { cut, humanize, normalizeBody, oneLine, splitFrontmatter } from './entry-file'
import { secretKind } from '@shared/secret-shapes'

/** A file larger than this is no memory entry Claude Code wrote, and is passed over. */
const MAX_FILE_BYTES = 256 * 1024
/** Max concurrent stat/read operations inside one Claude memory directory. */
const READ_CONCURRENCY = 8

interface CachedIndex {
  name: string
  mtimeMs: number
  ctimeMs: number
  size: number
  ino: number
  titles: Map<string, string>
}

interface CachedFile {
  mtimeMs: number
  ctimeMs: number
  size: number
  ino: number
  linkedTitle: string | null
  /** Parsed entry, or null when skipped (empty, oversized, or holding a secret). */
  memory: ClaudeMemory | null
}

interface CachedDir {
  index: CachedIndex | null
  files: Map<string, CachedFile>
  readErrors: Map<string, string>
  dirError: string | null
}

/**
 * Per-directory / per-file stat cache for Claude Code's external memory folders.
 * Avoids re-reading and re-scanning unchanged `.md` files and prevents duplicate skip warnings.
 */
export class ClaudeMemoryCache {
  readonly dirs = new Map<string, CachedDir>()
  readonly inFlight = new Map<string, Promise<ClaudeMemory[]>>()

  getOrCreateDir(dir: string): CachedDir {
    let state = this.dirs.get(dir)
    if (!state) {
      state = { index: null, files: new Map(), readErrors: new Map(), dirError: null }
      this.dirs.set(dir, state)
    }
    return state
  }

  delete(dir: string): void {
    this.dirs.delete(dir)
  }

  clear(): void {
    this.dirs.clear()
  }
}

/** Runs `fn` over `items` with at most `concurrency` in-flight promises, preserving order. */
export async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Math.min(Math.max(1, concurrency), items.length)
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (true) {
        const index = next++
        if (index >= items.length) return
        results[index] = await fn(items[index]!, index)
      }
    }),
  )
  return results
}

/** An entry of Claude Code's memory, shaped to fit Kettu's limits. */
export interface ClaudeMemory {
  /** Its file's name in the memory folder. */
  file: string
  draft: MemoryDraft
  /** Filed as being about the user. */
  aboutUser: boolean
  /** When its file last changed. */
  modifiedAt: number
}

/** The folder Claude Code keeps a project's auto memory in, under its config folder. */
export function claudeMemoryDir(configDir: string, project: string): string {
  return path.join(configDir, 'projects', project.replace(/[^A-Za-z0-9]/g, '-'), 'memory')
}

/** The titles MEMORY.md gives its links, by file name. */
function linkTitles(index: string): Map<string, string> {
  const titles = new Map<string, string>()
  for (const match of index.matchAll(/^\s*[-*]\s*\[([^\]]+)\]\(([^)\s]+)\)/gm)) {
    titles.set(path.basename(match[2]!), oneLine(match[1]!))
  }
  return titles
}

/** The value of `key` in the frontmatter's `metadata:` map, where newer files keep the type. */
function metadataValue(text: string, key: string): string | undefined {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const start = lines.findIndex((line, index) => index > 0 && /^metadata:\s*$/.test(line))
  if (start === -1) return undefined
  for (const line of lines.slice(start + 1)) {
    if (!/^\s/.test(line)) break
    const match = new RegExp(`^\\s+${key}:\\s*["']?([^"'\\s]*)["']?\\s*$`).exec(line)
    if (match) return match[1]
  }
  return undefined
}

function titleOf(file: string, name: string | undefined, titles: Map<string, string>): string {
  const linked = titles.get(file)
  if (linked) return linked
  const named = oneLine(name ?? '')
  // Claude Code names an entry by a slug; an older or hand-written file may use a title.
  if (named !== '') return /[\sA-Z]/.test(named) ? named : humanize(named)
  return humanize(file.replace(/\.md$/i, ''))
}

/** The body, cut to fit with a note that says where the whole text is. */
function fitted(body: string, source: string): string {
  if (Array.from(body).length <= MEMORY_BODY_CHARS) return body
  const note = `\n\n(Cut to fit Kettu's memory on import; the whole text is in ${source}.)`
  return `${cut(body, MEMORY_BODY_CHARS - Array.from(note).length)}${note}`
}

/** What the folder holds; a missing folder holds nothing, and an unreadable file is logged. */
export async function readClaudeMemory(
  dir: string,
  log: LogFn,
  cache?: ClaudeMemoryCache,
): Promise<ClaudeMemory[]> {
  if (cache) {
    const running = cache.inFlight.get(dir)
    if (running) return running
    const promise = scanClaudeMemoryDir(dir, log, cache).finally(() => {
      if (cache.inFlight.get(dir) === promise) cache.inFlight.delete(dir)
    })
    cache.inFlight.set(dir, promise)
    return promise
  }
  return scanClaudeMemoryDir(dir, log, undefined)
}

async function scanClaudeMemoryDir(
  dir: string,
  log: LogFn,
  cache: ClaudeMemoryCache | undefined,
): Promise<ClaudeMemory[]> {
  let names: { name: string; isFile(): boolean }[]
  try {
    names = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      cache?.delete(dir)
      return []
    }
    const message = (error as Error).message
    const dirState = cache?.getOrCreateDir(dir)
    if (!dirState || dirState.dirError !== message) {
      if (dirState) dirState.dirError = message
      log('warn', `Could not read Claude Code memory in ${dir}: ${message}`)
    }
    return []
  }
  const dirState = cache?.getOrCreateDir(dir)
  if (dirState) dirState.dirError = null

  const files = names
    .filter((entry) => entry.isFile() && /\.md$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort()
  const indexName = files.find((name) => name.toLowerCase() === 'memory.md')
  let titles = new Map<string, string>()
  if (indexName) {
    const indexFull = path.join(dir, indexName)
    try {
      const indexInfo = await stat(indexFull)
      const cachedIndex = dirState?.index
      if (
        cachedIndex &&
        cachedIndex.name === indexName &&
        cachedIndex.mtimeMs === indexInfo.mtimeMs &&
        cachedIndex.ctimeMs === indexInfo.ctimeMs &&
        cachedIndex.size === indexInfo.size &&
        cachedIndex.ino === indexInfo.ino
      ) {
        titles = cachedIndex.titles
      } else {
        titles = linkTitles(await readFile(indexFull, 'utf8').catch(() => ''))
        if (dirState) {
          dirState.index = {
            name: indexName,
            mtimeMs: indexInfo.mtimeMs,
            ctimeMs: indexInfo.ctimeMs,
            size: indexInfo.size,
            ino: indexInfo.ino,
            titles,
          }
        }
      }
    } catch {
      if (dirState) dirState.index = null
    }
  } else if (dirState) {
    dirState.index = null
  }

  const entryFiles = files.filter((file) => file !== indexName)
  if (dirState) {
    const present = new Set(entryFiles)
    for (const key of dirState.files.keys()) {
      if (!present.has(key)) dirState.files.delete(key)
    }
    for (const key of dirState.readErrors.keys()) {
      if (!present.has(key)) dirState.readErrors.delete(key)
    }
  }

  const scanned = await mapBounded(entryFiles, READ_CONCURRENCY, async (file) => {
    const full = path.join(dir, file)
    const linkedTitle = titles.get(file) ?? null
    try {
      const info = await stat(full)
      const cached = dirState?.files.get(file)
      if (
        cached &&
        cached.mtimeMs === info.mtimeMs &&
        cached.ctimeMs === info.ctimeMs &&
        cached.size === info.size &&
        cached.ino === info.ino &&
        cached.linkedTitle === linkedTitle
      ) {
        dirState?.readErrors.delete(file)
        return cached.memory
      }
      const remember = (memory: ClaudeMemory | null): ClaudeMemory | null => {
        if (dirState) {
          dirState.files.set(file, {
            mtimeMs: info.mtimeMs,
            ctimeMs: info.ctimeMs,
            size: info.size,
            ino: info.ino,
            linkedTitle,
            memory,
          })
          dirState.readErrors.delete(file)
        }
        return memory
      }
      if (info.size > MAX_FILE_BYTES) {
        log('warn', `Passed over ${full} for import: it is larger than a memory entry`)
        return remember(null)
      }
      const text = await readFile(full, 'utf8')
      const { fields, body } = splitFrontmatter(text)
      const draft: MemoryDraft = {
        title: cut(titleOf(file, fields.name, titles), MEMORY_TITLE_CHARS),
        description: cut(oneLine(fields.description ?? ''), MEMORY_DESCRIPTION_CHARS),
        body: fitted(normalizeBody(body), full),
      }
      if (draft.description === '' && draft.body === '') return remember(null)
      const secret = secretKind(`${draft.title}\n${draft.description}\n${draft.body}`)
      if (secret !== null) {
        log('warn', `Passed over ${full} for import: it seems to hold ${secret}`)
        return remember(null)
      }
      const type = fields.type ?? metadataValue(text, 'type')
      return remember({ file, draft, aboutUser: type === 'user', modifiedAt: info.mtimeMs })
    } catch (error) {
      const message = (error as Error).message
      if (!dirState || dirState.readErrors.get(file) !== message) {
        dirState?.readErrors.set(file, message)
        log('warn', `Could not read ${full} for import: ${message}`)
      }
      return null
    }
  })

  return scanned.filter((entry): entry is ClaudeMemory => entry !== null)
}

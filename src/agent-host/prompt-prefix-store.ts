// Content-addressed external store for frozen session prompt prefixes. Deduplicates identical
// static prompt prefix payloads by SHA-256 under `<stateDir>/prompt-prefixes/<hash>.json` so
// `sessions.json` keeps only a compact `{ acpSessionId, hash }` reference.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  isPromptPrefixHash,
  notifyStorageWrite,
  parsePromptPrefixPayload,
  renameWithRetry,
  type LogFn,
  type PromptPrefixPayload,
} from './storage'

const DEFAULT_MAX_CACHE_ENTRIES = 64

export interface PromptPrefixStoreOptions {
  log?: LogFn
  /** Maximum number of decoded payloads retained in the in-memory LRU cache. */
  maxCacheEntries?: number
  /** Overrides atomic disk writes in tests (for example, to inject ENOSPC). */
  writeFile?: (file: string, contents: string) => Promise<void>
}

export function clonePromptPrefixPayload(payload: PromptPrefixPayload): PromptPrefixPayload {
  return {
    memory: payload.memory ? { text: payload.memory.text } : null,
    botContext: payload.botContext,
    ...(payload.systemPromptAppend !== undefined
      ? { systemPromptAppend: payload.systemPromptAppend }
      : {}),
  }
}

/** Canonical compact JSON representation whose UTF-8 bytes define the payload SHA-256 hash. */
export function serializePromptPrefixPayload(payload: PromptPrefixPayload): string {
  return JSON.stringify(clonePromptPrefixPayload(payload))
}

export function hashPromptPrefixPayload(payload: PromptPrefixPayload): {
  hash: string
  serialized: string
} {
  const serialized = serializePromptPrefixPayload(payload)
  const hash = createHash('sha256').update(serialized, 'utf8').digest('hex')
  return { hash, serialized }
}

async function writePrefixFileAtomic(
  file: string,
  contents: string,
  activeTmpFiles: Set<string>,
): Promise<void> {
  const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`
  activeTmpFiles.add(tmp)
  try {
    await mkdir(path.dirname(file), { recursive: true })
    const handle = await open(tmp, 'w')
    try {
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await renameWithRetry(tmp, file)
    notifyStorageWrite(file, true)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    notifyStorageWrite(file, false, error)
    throw error
  } finally {
    activeTmpFiles.delete(tmp)
  }
}

export class PromptPrefixStore {
  private readonly log?: LogFn
  private readonly maxCacheEntries: number
  private readonly writeFile?: (file: string, contents: string) => Promise<void>
  private readonly cache = new Map<string, PromptPrefixPayload>()
  private readonly persistedHashes = new Set<string>()
  private readonly pendingPayloads = new Map<string, PromptPrefixPayload>()
  private readonly pendingWrites = new Map<string, Promise<boolean>>()
  private readonly pendingReads = new Map<string, Promise<PromptPrefixPayload | null>>()
  private readonly deletingHashes = new Map<string, Promise<void>>()
  private readonly activeTmpFiles = new Set<string>()
  private touchedDuringSweep: Set<string> | null = null
  private sweepQueue: Promise<void> = Promise.resolve()

  constructor(
    readonly dir: string,
    options?: PromptPrefixStoreOptions,
  ) {
    this.log = options?.log
    this.maxCacheEntries = Math.max(1, options?.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES)
    this.writeFile = options?.writeFile
  }

  /** Returns the disk path for a validated SHA-256 hash, or null when the hash is invalid. */
  filePath(hash: string): string | null {
    if (!isPromptPrefixHash(hash)) return null
    return path.join(this.dir, `${hash}.json`)
  }

  /**
   * Synchronously hashes and caches `payload`, enqueueing a deduplicated background write if this
   * hash is not yet known to exist on disk.
   */
  putQueued(payload: PromptPrefixPayload): string {
    const normalized = clonePromptPrefixPayload(payload)
    const serialized = JSON.stringify(normalized)
    const hash = createHash('sha256').update(serialized, 'utf8').digest('hex')
    if (this.touchedDuringSweep) this.touchedDuringSweep.add(hash)
    this.cacheSet(hash, normalized)
    if (this.persistedHashes.has(hash) && !this.deletingHashes.has(hash)) {
      return hash
    }
    if (this.pendingWrites.has(hash)) {
      return hash
    }
    this.pendingPayloads.set(hash, normalized)
    const write = this.persistHash(hash, serialized).finally(() => {
      if (this.pendingWrites.get(hash) === write) {
        this.pendingWrites.delete(hash)
        this.pendingPayloads.delete(hash)
      }
    })
    this.pendingWrites.set(hash, write)
    return hash
  }

  /** Stores `payload` on disk and resolves once the deduplicated write completes. */
  async put(payload: PromptPrefixPayload): Promise<{ hash: string; persisted: boolean }> {
    const hash = this.putQueued(payload)
    const pending = this.pendingWrites.get(hash)
    if (!pending) return { hash, persisted: true }
    const persisted = await pending
    return { hash, persisted }
  }

  /** Loads a stored prefix payload by SHA-256 hash, returning null when missing or corrupt. */
  async get(hash: string): Promise<PromptPrefixPayload | null> {
    if (!isPromptPrefixHash(hash)) return null
    const cached = this.cacheGet(hash)
    if (cached) return clonePromptPrefixPayload(cached)
    const pending = this.pendingPayloads.get(hash)
    if (pending) return clonePromptPrefixPayload(pending)
    const existingRead = this.pendingReads.get(hash)
    if (existingRead) {
      const resolved = await existingRead
      return resolved ? clonePromptPrefixPayload(resolved) : null
    }
    const reading = this.readFromDisk(hash).finally(() => {
      if (this.pendingReads.get(hash) === reading) {
        this.pendingReads.delete(hash)
      }
    })
    this.pendingReads.set(hash, reading)
    const resolved = await reading
    return resolved ? clonePromptPrefixPayload(resolved) : null
  }

  /** Waits for every queued prefix write and any active sweep to finish. */
  async flush(): Promise<void> {
    while (this.pendingWrites.size > 0) {
      await Promise.allSettled([...this.pendingWrites.values()])
    }
    await this.sweepQueue
  }

  /**
   * Removes on-disk hash files no longer referenced by any active or live session, plus orphaned
   * temporary files left by crashed writes. Never deletes hashes that are currently referenced,
   * queued for write, or touched concurrently while the sweep runs.
   */
  sweep(referenced: ReadonlySet<string> | (() => ReadonlySet<string>)): Promise<number> {
    const resolveReferenced = typeof referenced === 'function' ? referenced : () => referenced
    const run = async (): Promise<number> => {
      const touched = new Set<string>()
      this.touchedDuringSweep = touched
      let removed = 0
      try {
        let entries: string[]
        try {
          entries = await readdir(this.dir)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOENT') return 0
          this.log?.('warn', `Could not scan prompt prefix store: ${(error as Error).message}`)
          return 0
        }
        for (const name of entries) {
          if (name.endsWith('.tmp')) {
            const full = path.join(this.dir, name)
            if (this.activeTmpFiles.has(full)) continue
            await rm(full, { force: true }).catch(() => {})
            continue
          }
          if (!name.endsWith('.json')) continue
          const hash = name.slice(0, -'.json'.length)
          if (!isPromptPrefixHash(hash)) continue
          if (this.pendingWrites.has(hash) || touched.has(hash) || resolveReferenced().has(hash)) {
            continue
          }
          const file = path.join(this.dir, name)
          this.persistedHashes.delete(hash)
          this.cache.delete(hash)
          const del = rm(file, { force: true })
            .then(() => {
              removed++
            })
            .catch((error: unknown) => {
              this.log?.(
                'warn',
                `Could not remove unreferenced prompt prefix ${hash}: ${(error as Error).message}`,
              )
            })
            .finally(() => {
              if (this.deletingHashes.get(hash) === del) {
                this.deletingHashes.delete(hash)
              }
            })
          this.deletingHashes.set(hash, del)
          await del
        }
        return removed
      } finally {
        if (this.touchedDuringSweep === touched) {
          this.touchedDuringSweep = null
        }
      }
    }
    const next = this.sweepQueue.then(run, run)
    this.sweepQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async persistHash(hash: string, serialized: string): Promise<boolean> {
    const deleting = this.deletingHashes.get(hash)
    if (deleting) await deleting
    const file = path.join(this.dir, `${hash}.json`)
    const expectedBytes = Buffer.byteLength(serialized, 'utf8')
    try {
      const info = await stat(file)
      if (info.isFile() && info.size === expectedBytes) {
        this.persistedHashes.add(hash)
        return true
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Proceed to atomic write below.
      }
    }
    try {
      if (this.writeFile) {
        await this.writeFile(file, serialized)
      } else {
        await writePrefixFileAtomic(file, serialized, this.activeTmpFiles)
      }
      this.persistedHashes.add(hash)
      return true
    } catch (error) {
      this.log?.('warn', `Could not persist prompt prefix ${hash}: ${(error as Error).message}`)
      return false
    }
  }

  private async readFromDisk(hash: string): Promise<PromptPrefixPayload | null> {
    const file = path.join(this.dir, `${hash}.json`)
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log?.('warn', `Could not read prompt prefix ${hash}: ${(error as Error).message}`)
      }
      return null
    }
    const actualHash = createHash('sha256').update(text, 'utf8').digest('hex')
    if (actualHash !== hash) {
      this.log?.('warn', `Prompt prefix ${hash} failed integrity check and was ignored`)
      this.persistedHashes.delete(hash)
      await rm(file, { force: true }).catch(() => {})
      return null
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      this.log?.('warn', `Prompt prefix ${hash} is not valid JSON and was ignored`)
      this.persistedHashes.delete(hash)
      await rm(file, { force: true }).catch(() => {})
      return null
    }
    const payload = parsePromptPrefixPayload(raw)
    if (!payload) {
      this.log?.('warn', `Prompt prefix ${hash} has invalid shape and was ignored`)
      this.persistedHashes.delete(hash)
      await rm(file, { force: true }).catch(() => {})
      return null
    }
    if (!this.deletingHashes.has(hash)) {
      this.persistedHashes.add(hash)
      this.cacheSet(hash, payload)
    }
    return payload
  }

  private cacheGet(hash: string): PromptPrefixPayload | undefined {
    const value = this.cache.get(hash)
    if (!value) return undefined
    this.cache.delete(hash)
    this.cache.set(hash, value)
    return value
  }

  private cacheSet(hash: string, payload: PromptPrefixPayload): void {
    this.cache.delete(hash)
    this.cache.set(hash, payload)
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }
}

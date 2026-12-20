// Persists Kettu synthetic ZCode session IDs (`zcode-<uuid>`) to ZCode CLI remote session IDs
// so `--resume <remoteSessionId>` and model-API begun state survive reconnects, idle releases,
// and restarts.

import { createHash } from 'node:crypto'
import { mkdir, open, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { uniqueAtomicTempPath } from '../settings-file'
import { JsonFile, renameWithRetry, type LogFn } from '../storage'

const SESSION_MAP_VERSION = 1

export interface ZCodeSessionMapFile {
  version: 1
  sessions: Record<string, string>
}

function normalizePathKey(file: string, platform: Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  const resolved = p.resolve(file)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function emptySessionMap(): ZCodeSessionMapFile {
  return { version: SESSION_MAP_VERSION, sessions: Object.create(null) as Record<string, string> }
}

/**
 * Resolves Kettu's persisted ZCode session-mapping file path, sharded by ZCode data base dir so
 * isolated multi-account instances (`ZCODE_DATA_BASE_DIR`) never clobber each other.
 */
export function zcodeSessionMapFile(
  kettuDir: string,
  dataBaseDir: string,
  platform: Platform,
): string {
  const key = createHash('sha256')
    .update(normalizePathKey(dataBaseDir, platform), 'utf8')
    .digest('hex')
    .slice(0, 24)
  return path.join(kettuDir, 'sessions', `${key}.json`)
}

export function parseZCodeSessionMap(data: Record<string, unknown>): ZCodeSessionMapFile | string {
  const raw = data.sessions
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return 'sessions is not an object'
  }
  const sessions = Object.create(null) as Record<string, string>
  for (const [id, remoteId] of Object.entries(raw)) {
    const trimmedId = id.trim()
    if (!trimmedId || typeof remoteId !== 'string') continue
    const trimmedRemote = remoteId.trim()
    if (!trimmedRemote) continue
    sessions[trimmedId] = trimmedRemote
  }
  return { version: SESSION_MAP_VERSION, sessions }
}

async function writePrivateAtomic(file: string, contents: string): Promise<void> {
  const tmp = uniqueAtomicTempPath(file)
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    const handle = await open(tmp, 'w', 0o600)
    try {
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await renameWithRetry(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Tracks `sessionId -> remoteSessionId` mappings in memory and, when given a file path, persists
 * them atomically to disk. Never rejects callers on filesystem errors.
 */
export class ZCodeSessionStore {
  private readonly entries = new Map<string, string>()
  private readonly mutations = new Map<string, string | null>()
  private readonly file: JsonFile<ZCodeSessionMapFile> | null
  private loaded = false
  private loadPromise: Promise<void> | null = null
  private changeVersion = 0
  private persistedVersion = 0

  constructor(
    filePath: string | null,
    private readonly log: LogFn,
  ) {
    this.file = filePath
      ? new JsonFile({
          file: filePath,
          version: SESSION_MAP_VERSION,
          migrations: {},
          parse: parseZCodeSessionMap,
          empty: emptySessionMap,
          log,
          writeFile: writePrivateAtomic,
        })
      : null
  }

  get filePath(): string | null {
    return this.file?.file ?? null
  }

  /** Loads persisted mappings once; never rejects. */
  async load(): Promise<void> {
    if (this.loaded) return
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk()
    }
    await this.loadPromise
  }

  has(sessionId: string): boolean {
    const key = sessionId.trim()
    return key.length > 0 && this.entries.has(key)
  }

  async get(sessionId: string): Promise<string | null> {
    const key = sessionId.trim()
    if (!key) return null
    await this.load()
    return this.entries.get(key) ?? null
  }

  /** Updates the in-memory mapping immediately before an awaited `set()` flushes it to disk. */
  remember(sessionId: string, remoteSessionId: string): void {
    const key = sessionId.trim()
    const value = remoteSessionId.trim()
    if (!key || !value) return
    const prev = this.entries.get(key)
    if (prev !== value) {
      this.entries.set(key, value)
      this.changeVersion += 1
    }
    if (!this.loaded) {
      this.mutations.set(key, value)
    }
  }

  /** Records and durably persists `sessionId -> remoteSessionId` when changed or dirty. */
  async set(sessionId: string, remoteSessionId: string): Promise<void> {
    const key = sessionId.trim()
    const value = remoteSessionId.trim()
    if (!key || !value) return
    this.remember(key, value)
    await this.load()
    await this.persistIfDirty()
  }

  /** Removes `sessionId` from memory and disk when present. */
  async delete(sessionId: string): Promise<void> {
    const key = sessionId.trim()
    if (!key) return
    if (this.entries.delete(key)) {
      this.changeVersion += 1
    }
    if (!this.loaded) {
      this.mutations.set(key, null)
    }
    await this.load()
    await this.persistIfDirty()
  }

  private async loadFromDisk(): Promise<void> {
    if (this.file) {
      try {
        const data = await this.file.load()
        for (const [id, remoteId] of Object.entries(data.sessions)) {
          if (this.mutations.has(id)) {
            if (this.mutations.get(id) === null) {
              // The entry existed on disk and was deleted before load completed.
              this.changeVersion += 1
            }
            continue
          }
          this.entries.set(id, remoteId)
        }
      } catch (error) {
        // Keep an unreadable file intact instead of overwriting it with a partial map.
        this.file.readOnly = true
        this.log(
          'warn',
          `Could not read ZCode session map ${this.file.file}: ${(error as Error).message}`,
        )
      }
    }
    this.mutations.clear()
    this.loaded = true
  }

  private snapshot(): ZCodeSessionMapFile {
    const sessions = Object.create(null) as Record<string, string>
    for (const [id, remoteId] of this.entries) {
      sessions[id] = remoteId
    }
    return { version: SESSION_MAP_VERSION, sessions }
  }

  private async persistIfDirty(): Promise<void> {
    if (!this.file || this.file.readOnly) return
    if (this.changeVersion === this.persistedVersion) return
    const targetVersion = this.changeVersion
    this.file.save(this.snapshot())
    const ok = await this.file.flushWritten()
    if (ok && targetVersion > this.persistedVersion) {
      this.persistedVersion = targetVersion
    }
  }
}

// Files a plugin downloaded with `network.download`, held on the agent host so their bytes never
// cross the plugin's message channel. The plugin gets an opaque handle that only it can hand to
// Kettu, once, before the handle expires.

import { randomBytes } from 'node:crypto'

/** The largest file one download keeps, as large as a file a Bot channel message may bring. */
export const PLUGIN_FILE_MAX_BYTES = 10 * 1024 * 1024
export const PLUGIN_FILE_TTL_MS = 5 * 60_000
/** What one plugin may hold at once; room for a message's five largest files. */
export const PLUGIN_FILES_HELD_MAX = 10
export const PLUGIN_FILES_HELD_BYTES = 64 * 1024 * 1024

const HANDLE = /^pf_[A-Za-z0-9_-]{32}$/

export interface PluginFileRef {
  handle: string
  size: number
}

interface HeldFile {
  pluginId: string
  bytes: Uint8Array
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
}

export interface PluginFilesOptions {
  now?: () => number
  ttlMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class PluginFiles {
  private readonly held = new Map<string, HeldFile>()
  private readonly now: () => number
  private readonly ttlMs: number

  constructor(options: PluginFilesOptions = {}) {
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? PLUGIN_FILE_TTL_MS
  }

  /** Fails when the plugin already holds as many files as it may, before anything is fetched. */
  assertRoom(pluginId: string): void {
    if (this.heldBy(pluginId).count >= PLUGIN_FILES_HELD_MAX) {
      throw new Error(
        `A plugin may hold at most ${PLUGIN_FILES_HELD_MAX} downloaded files; hand them to Kettu ` +
          'or let them expire first',
      )
    }
  }

  /** Keeps a downloaded body for the plugin and names it by a handle only that plugin can use. */
  put(pluginId: string, bytes: Uint8Array): PluginFileRef {
    if (bytes.byteLength === 0 || bytes.byteLength > PLUGIN_FILE_MAX_BYTES) {
      throw new Error(
        `A downloaded file must be 1 byte to ${PLUGIN_FILE_MAX_BYTES / 1024 / 1024} MB`,
      )
    }
    this.assertRoom(pluginId)
    if (this.heldBy(pluginId).bytes + bytes.byteLength > PLUGIN_FILES_HELD_BYTES) {
      throw new Error(
        `A plugin may hold at most ${PLUGIN_FILES_HELD_BYTES / 1024 / 1024} MB of downloaded ` +
          'files; hand them to Kettu or let them expire first',
      )
    }
    const handle = `pf_${randomBytes(24).toString('base64url')}`
    const timer = setTimeout(() => this.held.delete(handle), this.ttlMs)
    timer.unref?.()
    this.held.set(handle, { pluginId, bytes, expiresAt: this.now() + this.ttlMs, timer })
    return { handle, size: bytes.byteLength }
  }

  /** Whether the plugin may still take this handle; another plugin's handle is never its own. */
  has(pluginId: string, handle: unknown): boolean {
    if (typeof handle !== 'string' || !HANDLE.test(handle)) return false
    const file = this.held.get(handle)
    return file !== undefined && file.pluginId === pluginId && file.expiresAt > this.now()
  }

  /** The bytes behind a handle, once; null for a handle not this plugin's or one that expired. */
  take(pluginId: string, handle: unknown): Uint8Array | null {
    if (!this.has(pluginId, handle)) return null
    const file = this.held.get(handle as string)!
    this.drop(handle as string, file)
    return file.bytes
  }

  /**
   * A `bots.inbound` message with each `{ name, handle }` file swapped for its bytes, others left
   * as they are. A handle that cannot be taken fails the call before any is taken.
   */
  claimFiles(pluginId: string, message: unknown): unknown {
    if (!isRecord(message) || !Array.isArray(message.files)) return message
    const items: unknown[] = message.files
    const seen = new Set<string>()
    for (const item of items) {
      if (!isRecord(item) || item.handle === undefined) continue
      if (
        typeof item.handle !== 'string' ||
        seen.has(item.handle) ||
        !this.has(pluginId, item.handle)
      ) {
        throw new Error('A file handle is unknown, already used or expired')
      }
      seen.add(item.handle)
    }
    const files = items.map((item) =>
      isRecord(item) && item.handle !== undefined
        ? { name: item.name, bytes: this.take(pluginId, item.handle) }
        : item,
    )
    return { ...message, files }
  }

  /** Lets go of every file a plugin holds, as when its script is unloaded. */
  clear(pluginId: string): void {
    for (const [handle, file] of this.held) {
      if (file.pluginId === pluginId) this.drop(handle, file)
    }
  }

  dispose(): void {
    for (const [handle, file] of this.held) this.drop(handle, file)
  }

  private heldBy(pluginId: string): { count: number; bytes: number } {
    const at = this.now()
    let count = 0
    let bytes = 0
    for (const [handle, file] of this.held) {
      if (file.expiresAt <= at) {
        this.drop(handle, file)
        continue
      }
      if (file.pluginId !== pluginId) continue
      count++
      bytes += file.bytes.byteLength
    }
    return { count, bytes }
  }

  private drop(handle: string, file: HeldFile): void {
    clearTimeout(file.timer)
    this.held.delete(handle)
  }
}

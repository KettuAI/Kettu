// A plugin's own storage: a small key-value file in the plugin's folder on the host, which goes
// when the plugin does. Each write replaces the file whole, so a crash leaves the file as it was.

import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PLUGIN_STORAGE_KEY_CHARS } from '@shared/plugins'
import { notifyStorageWrite, renameWithRetry, type LogFn } from '../storage'

type Entries = Record<string, unknown>

export const STORAGE_FILE = 'storage.json'

function isRecord(value: unknown): value is Entries {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class PluginStorage {
  private readonly loaded = new Map<string, Promise<Entries>>()
  private readonly queues = new Map<string, Promise<unknown>>()

  /** `folder` is where a plugin's own files live; it exists while the plugin is installed. */
  constructor(
    private readonly folder: (pluginId: string) => string,
    private readonly log: LogFn,
    private readonly name = STORAGE_FILE,
    private readonly readText: (file: string) => Promise<string> = (file) => readFile(file, 'utf8'),
  ) {}

  async get(pluginId: string, key: string): Promise<unknown> {
    const entries = await this.read(pluginId)
    return Object.hasOwn(entries, key) ? entries[key] : null
  }

  async keys(pluginId: string): Promise<string[]> {
    return Object.keys(await this.read(pluginId)).sort()
  }

  set(pluginId: string, key: string, value: unknown): Promise<null> {
    return this.write(pluginId, (entries) => {
      if (key.length === 0 || key.length > PLUGIN_STORAGE_KEY_CHARS) {
        throw new Error(`A storage key takes 1 to ${PLUGIN_STORAGE_KEY_CHARS} characters`)
      }
      return { ...entries, [key]: value ?? null }
    })
  }

  delete(pluginId: string, key: string): Promise<null> {
    return this.write(pluginId, (entries) => {
      return Object.fromEntries(Object.entries(entries).filter(([name]) => name !== key))
    })
  }

  /** Lets go of what is held in memory for a plugin that was removed. */
  forget(pluginId: string): void {
    this.loaded.delete(pluginId)
    this.queues.delete(pluginId)
  }

  private file(pluginId: string): string {
    return path.join(this.folder(pluginId), this.name)
  }

  private read(pluginId: string): Promise<Entries> {
    const cached = this.loaded.get(pluginId)
    if (cached) return cached
    const held = this.load(pluginId).catch((error: unknown) => {
      if (this.loaded.get(pluginId) === held) this.loaded.delete(pluginId)
      throw error
    })
    this.loaded.set(pluginId, held)
    return held
  }

  private async load(pluginId: string): Promise<Entries> {
    let text: string
    try {
      text = await this.readText(this.file(pluginId))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      const message = error instanceof Error ? error.message : String(error)
      this.log('warn', `Could not read ${this.name} of ${pluginId}: ${message}`)
      throw new Error(`Could not read storage "${this.name}" of ${pluginId}: ${message}`, {
        cause: error,
      })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log('warn', `The storage ${this.name} of ${pluginId} is not valid JSON: ${message}`)
      throw new Error(`Storage "${this.name}" of ${pluginId} is corrupt and cannot be read`, {
        cause: error,
      })
    }
    if (!isRecord(parsed)) {
      this.log('warn', `The storage ${this.name} of ${pluginId} is not a JSON object`)
      throw new Error(`Storage "${this.name}" of ${pluginId} is corrupt and cannot be read`)
    }
    return parsed
  }

  /** Changes run one at a time per plugin, so none is lost to another. */
  private write(pluginId: string, change: (entries: Entries) => Entries): Promise<null> {
    const run = async (): Promise<null> => {
      const next = change(await this.read(pluginId))
      const file = this.file(pluginId)
      const tmp = `${file}.tmp`
      // The folder is the plugin's own: a write after it was removed fails instead of making it.
      try {
        await writeFile(tmp, JSON.stringify(next), { mode: 0o600 })
        await renameWithRetry(tmp, file)
        notifyStorageWrite(file, true)
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {})
        notifyStorageWrite(file, false, error)
        throw error
      }
      this.loaded.set(pluginId, Promise.resolve(next))
      return null
    }
    const queued = (this.queues.get(pluginId) ?? Promise.resolve()).then(run, run)
    this.queues.set(
      pluginId,
      queued.catch(() => undefined),
    )
    return queued
  }
}

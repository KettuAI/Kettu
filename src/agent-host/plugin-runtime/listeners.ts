// The listeners plugins have open, each by the name its plugin gave it. A name keeps its port and
// its secret in the plugin's folder, so an address the user entered elsewhere is still good after
// a restart.

import { randomBytes } from 'node:crypto'
import { addLogSecret } from '@shared/log/process-log'
import type { PluginListenerInfo } from '@shared/plugins'
import type { PluginActivityFact } from './activity'
import type { PluginFiles } from './files'
import type { PluginLives } from './lives'
import { PluginListener, type ListenerRequest } from './listener'
import { PluginQueue } from './plugin-queue'
import { PluginStorage } from './storage'
import type { PluginStreams } from './streams'

export const LISTENERS_FILE = 'listeners.json'
const SECRET = /^[A-Za-z0-9_-]{32}$/
/** The same line about the same listener goes into the log once in this long. */
const NOTE_EVERY_MS = 60_000
const NOTES_MAX = 200

export interface ListenOptions {
  name: string
  /** The port the plugin asks for; null for the one the name had before, or any free one. */
  port: number | null
  origins: ReadonlySet<string>
  hosts: ReadonlySet<string>
}

export interface PluginListenersDeps {
  streams: PluginStreams
  lives: PluginLives
  files(): PluginFiles
  folder(pluginId: string): string
  /** Whether the user opened the plugin's listeners to the local network. */
  lan(pluginId: string): boolean
  ask(pluginId: string, request: ListenerRequest): Promise<unknown>
  /** A line for the plugin's own log. */
  note(pluginId: string, text: string): void
  record(pluginId: string, fact: PluginActivityFact): void
  /** What the plugin's page shows changed. */
  changed(): void
  log(level: 'info' | 'warn', message: string): void
}

interface Kept {
  port: number
  secret: string
}

interface Open {
  listener: PluginListener
  handle: string
}

export class PluginListeners {
  private readonly open = new Map<string, Map<string, Open>>()
  /** Opening and closing run one at a time for a plugin, so a name is never open twice. */
  private readonly queue = new PluginQueue()
  private readonly notes = new Map<string, number>()
  private readonly kept: PluginStorage

  constructor(private readonly deps: PluginListenersDeps) {
    this.kept = new PluginStorage(
      (pluginId) => deps.folder(pluginId),
      (level, message) => deps.log(level === 'warn' ? 'warn' : 'info', message),
      LISTENERS_FILE,
    )
  }

  /** What a plugin listens on now. */
  list(pluginId: string): PluginListenerInfo[] {
    return [...(this.open.get(pluginId) ?? [])].map(([name, { listener }]) => ({
      name,
      address: listener.url,
      lanAddress: listener.lanUrl,
    }))
  }

  /** Opens a listener, in place of the plugin's one of the same name. */
  listen(
    pluginId: string,
    options: ListenOptions,
  ): Promise<{ handle: string; name: string; url: string; port: number }> {
    const life = this.deps.lives.signal(pluginId)
    return this.queue.run(pluginId, async () => {
      life.throwIfAborted()
      const { name } = options
      const kept = await this.keptOf(pluginId, name)
      const secret = kept?.secret ?? randomBytes(24).toString('base64url')
      // Masked for good, not only while it is open: the name keeps it.
      addLogSecret(secret)
      const listener = new PluginListener({
        pluginId,
        name,
        secret,
        origins: options.origins,
        hosts: options.hosts,
        streams: this.deps.streams,
        files: this.deps.files(),
        ask: (request) => this.deps.ask(pluginId, request),
        note: (text) => this.note(pluginId, `${name}: ${text}`),
        record: (fact) => this.deps.record(pluginId, { kind: 'listen', target: name, ...fact }),
      })
      const before = this.open.get(pluginId)?.get(name)
      if (before) await this.drop(pluginId, name, before)
      await this.bind(pluginId, listener, options.port, kept?.port ?? 0)
      if (life.aborted) {
        await listener.close()
        life.throwIfAborted()
      }
      const { port, url } = listener
      const handle = this.deps.streams.hold(pluginId, {
        kind: 'listen',
        target: name,
        close: () => this.queue.run(pluginId, () => this.closed(pluginId, name, listener)),
      })
      const own = this.open.get(pluginId) ?? new Map<string, Open>()
      this.open.set(pluginId, own.set(name, { listener, handle }))
      this.deps.changed()
      if (kept?.port !== port || kept.secret !== secret) {
        await this.kept.set(pluginId, name, { port, secret } satisfies Kept)
      }
      return { handle, name, url, port }
    })
  }

  /** Moves a plugin's listeners onto the local network, or back to this computer alone. */
  reopen(pluginId: string): Promise<void> {
    return this.queue.run(pluginId, async () => {
      const lan = this.deps.lan(pluginId)
      const own = this.open.get(pluginId)
      if (!own) return
      for (const [name, open] of [...own]) {
        try {
          await open.listener.listen(open.listener.port, lan)
        } catch (error) {
          this.note(pluginId, `${name}: could not listen again: ${(error as Error).message}`)
          await this.drop(pluginId, name, open)
        }
      }
      this.deps.changed()
    })
  }

  /** The plugin's script stopped: its handles are closed already, which closed its listeners. */
  end(pluginId: string): void {
    this.kept.forget(pluginId)
  }

  private async bind(
    pluginId: string,
    listener: PluginListener,
    asked: number | null,
    before: number,
  ): Promise<void> {
    const lan = this.deps.lan(pluginId)
    try {
      await listener.listen(asked ?? before, lan)
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException
      if (asked !== null) {
        throw new Error(
          code === 'EADDRINUSE'
            ? `Port ${asked} is in use on this computer. Ask for another, or leave "port" out to get a free one`
            : `Could not listen on port ${asked}: ${message}`,
          { cause: error },
        )
      }
      if (before === 0) throw error
      this.deps.log('warn', `Port ${before} of ${pluginId} is taken; it gets another`)
      await listener.listen(0, lan)
    }
  }

  private async drop(pluginId: string, name: string, open: Open): Promise<void> {
    this.deps.streams.forget(open.handle)
    await this.closed(pluginId, name, open.listener)
  }

  private async closed(pluginId: string, name: string, listener: PluginListener): Promise<void> {
    const own = this.open.get(pluginId)
    if (own?.get(name)?.listener === listener) {
      own.delete(name)
      if (own.size === 0) this.open.delete(pluginId)
      this.deps.changed()
    }
    await listener.close()
  }

  private async keptOf(pluginId: string, name: string): Promise<Kept | null> {
    const value = (await this.kept.get(pluginId, name)) as Partial<Kept> | null
    if (typeof value !== 'object' || value === null) return null
    const { port, secret } = value
    if (typeof secret !== 'string' || !SECRET.test(secret)) return null
    const usable = Number.isInteger(port) && port! >= 1024 && port! <= 65_535
    return { port: usable ? port! : 0, secret }
  }

  private note(pluginId: string, text: string): void {
    const key = `${pluginId}\n${text}`
    const now = Date.now()
    if (now - (this.notes.get(key) ?? 0) < NOTE_EVERY_MS) return
    if (this.notes.size >= NOTES_MAX) this.notes.clear()
    this.notes.set(key, now)
    this.deps.note(pluginId, text)
  }
}

// Runs plugins without anyone opening them: keeps the ones that start with Kettu loaded, and
// wakes the others at the times they asked for. What a plugin asked for is kept in its folder, so
// it outlives a restart. Times are the clock's: a computer that slept through several wakes of
// one schedule gives it a single late one, and the next a whole interval after that.

import {
  MIN_WAKE_MS,
  PLUGIN_SCHEDULE_NAME,
  type PluginBackgroundDecl,
  type PluginBackgroundInfo,
} from '@shared/plugin-background'

/** How often the clock is looked at while a schedule waits: a timer stands still in sleep. */
const LOOK_MS = 30_000
/** How long after its script stopped a plugin that stays loaded is loaded again. */
const RELOAD_MS = 2_000
const MAX_RELOAD_MS = 5 * 60_000

interface Schedule {
  /** In milliseconds; null for one that wakes it once. */
  every: number | null
  nextAt: number
  /** Set by the script, which goes before the manifest's of the same name. */
  own: boolean
}

interface Kept {
  lastWokeAt: number | null
  schedules: Map<string, Schedule>
  /** The manifest's schedules the script cancelled. */
  cancelled: Set<string>
}

export interface BackgroundPlugin {
  id: string
  on: boolean
  /** What its manifest asks for; null for one that only sets schedules while it runs. */
  declared: PluginBackgroundDecl | null
}

export interface WakePayload {
  name: string
  /** When the wake was due. */
  due: number
  /** How many wakes of this schedule before it were missed. */
  missed: number
}

export interface BackgroundDeps {
  /** The installed plugins that may run in the background. */
  plugins(): readonly BackgroundPlugin[]
  read(pluginId: string): Promise<unknown>
  write(pluginId: string, kept: unknown): Promise<unknown>
  /** Lets go of what was read for a plugin that is off or gone. */
  forget(pluginId: string): void
  state(pluginId: string): 'active' | 'disabled' | 'idle'
  /** Loads a plugin's script, and tells it of the wake there is. */
  wake(pluginId: string, wake: WakePayload | null): Promise<void>
  /** What a plugin's page shows changed. */
  changed(): void
  log(message: string): void
  now?(): number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function keptOf(value: unknown): Kept {
  const kept: Kept = { lastWokeAt: null, schedules: new Map(), cancelled: new Set() }
  if (!isRecord(value)) return kept
  if (Number.isFinite(value.lastWokeAt)) kept.lastWokeAt = value.lastWokeAt as number
  for (const [name, item] of Object.entries(isRecord(value.schedules) ? value.schedules : {})) {
    if (!PLUGIN_SCHEDULE_NAME.test(name) || !isRecord(item)) continue
    const { every, nextAt } = item
    if (!Number.isFinite(nextAt)) continue
    if (every !== null && !(Number.isFinite(every) && (every as number) >= MIN_WAKE_MS)) continue
    kept.schedules.set(name, {
      every: every as number | null,
      nextAt: nextAt as number,
      own: item.own === true,
    })
  }
  if (Array.isArray(value.cancelled)) {
    for (const name of value.cancelled) if (typeof name === 'string') kept.cancelled.add(name)
  }
  return kept
}

export class BackgroundPlugins {
  private readonly kept = new Map<string, Kept>()
  /** The plugins waiting to be loaded, or loading, null once they are. */
  private readonly loading = new Map<string, ReturnType<typeof setTimeout> | null>()
  /** How often in a row a plugin that stays loaded did not load. */
  private readonly failures = new Map<string, number>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private begun = false
  private ended = false
  private queue: Promise<unknown> = Promise.resolve()
  private readonly now: () => number

  constructor(private readonly deps: BackgroundDeps) {
    this.now = deps.now ?? Date.now
  }

  /** Kettu's own start-up work is done, so plugins may run by themselves from here on. */
  begin(): Promise<void> {
    this.begun = true
    return this.settle()
  }

  /** Follows what is installed and on now: its schedules, and the plugins that stay loaded. */
  settle(): Promise<void> {
    return this.queued(async () => {
      if (!this.begun || this.ended) return
      const plugins = this.deps.plugins()
      const on = new Set(plugins.filter((plugin) => plugin.on).map((plugin) => plugin.id))
      for (const id of [...this.kept.keys()]) {
        if (on.has(id)) continue
        this.kept.delete(id)
        this.failures.delete(id)
        this.deps.forget(id)
      }
      for (const plugin of plugins) if (plugin.on) await this.follow(plugin)
      this.look()
    })
  }

  /** A plugin's script is not loaded any more; one that stays loaded is loaded again. */
  stopped(pluginId: string): void {
    if (this.begun && !this.ended) this.keepLoaded(pluginId, RELOAD_MS)
  }

  schedule(
    pluginId: string,
    name: string,
    when: { every: number } | { at: number },
  ): Promise<Schedule> {
    return this.queued(async () => {
      const kept = await this.changeable(pluginId)
      const schedule: Schedule =
        'every' in when
          ? { every: when.every, nextAt: this.now() + when.every, own: true }
          : { every: null, nextAt: when.at, own: true }
      kept.schedules.set(name, schedule)
      kept.cancelled.delete(name)
      await this.save(pluginId, kept)
      this.look()
      return schedule
    })
  }

  /** Ends a schedule; false when the plugin has none of that name. */
  cancel(pluginId: string, name: string): Promise<boolean> {
    return this.queued(async () => {
      const kept = await this.changeable(pluginId)
      if (!kept.schedules.delete(name)) return false
      if (this.declared(pluginId)?.schedules.some((item) => item.name === name)) {
        kept.cancelled.add(name)
      }
      await this.save(pluginId, kept)
      return true
    })
  }

  async list(pluginId: string): Promise<PluginBackgroundInfo> {
    const kept = await this.queued(async () => {
      if (this.on(pluginId)) return this.keptBy(pluginId)
      // Only looked at: what is kept in memory is woken.
      const read = keptOf(await this.deps.read(pluginId))
      if (!this.on(pluginId)) this.deps.forget(pluginId)
      return read
    })
    return this.shown(pluginId, kept) ?? { start: false, lastWokeAt: null, schedules: [] }
  }

  /** What the plugin's page shows; null for one that never runs by itself. */
  info(pluginId: string): PluginBackgroundInfo | null {
    return this.shown(pluginId, this.kept.get(pluginId))
  }

  private shown(pluginId: string, kept: Kept | undefined): PluginBackgroundInfo | null {
    const declared = this.declared(pluginId)
    if (!declared && !kept?.schedules.size) return null
    return {
      start: declared?.start === true,
      lastWokeAt: kept?.lastWokeAt ?? null,
      schedules: [...(kept?.schedules ?? [])]
        .map(([name, { every, nextAt }]) => ({ name, every, nextAt }))
        .sort((a, b) => a.nextAt - b.nextAt),
    }
  }

  dispose(): void {
    this.ended = true
    if (this.timer) clearTimeout(this.timer)
    for (const timer of this.loading.values()) if (timer) clearTimeout(timer)
    this.loading.clear()
  }

  private declared(pluginId: string): PluginBackgroundDecl | null {
    return this.deps.plugins().find((plugin) => plugin.id === pluginId)?.declared ?? null
  }

  /** False for one that is off or being uninstalled, before `settle` has let go of it too. */
  private on(pluginId: string): boolean {
    return this.deps.plugins().find((plugin) => plugin.id === pluginId)?.on === true
  }

  /** The schedules of a plugin whose script changes them. */
  private async changeable(pluginId: string): Promise<Kept> {
    const kept = this.on(pluginId) ? await this.keptBy(pluginId) : null
    if (!kept || !this.on(pluginId)) throw new Error('The plugin was stopped')
    return kept
  }

  private async keptBy(pluginId: string): Promise<Kept> {
    let kept = this.kept.get(pluginId)
    if (!kept) {
      kept = keptOf(await this.deps.read(pluginId))
      this.kept.set(pluginId, kept)
    }
    return kept
  }

  private async follow(plugin: BackgroundPlugin): Promise<void> {
    const kept = await this.keptBy(plugin.id)
    const declared = plugin.declared?.schedules ?? []
    let changed = false
    for (const { name, every } of declared) {
      const now = kept.schedules.get(name)
      if (kept.cancelled.has(name) || now?.own || now?.every === every) continue
      kept.schedules.set(name, { every, nextAt: this.now() + every, own: false })
      changed = true
    }
    for (const [name, { own }] of kept.schedules) {
      if (own || declared.some((item) => item.name === name)) continue
      kept.schedules.delete(name)
      changed = true
    }
    if (changed) await this.save(plugin.id, kept)
    if (plugin.declared?.start) this.keepLoaded(plugin.id, 0)
  }

  /** Loads a plugin that starts with Kettu unless it is loaded, or crashed too often. */
  private keepLoaded(pluginId: string, wait: number): void {
    if (this.loading.has(pluginId) || !this.wants(pluginId)) return
    const failed = this.failures.get(pluginId) ?? 0
    const timer = setTimeout(
      () => void this.load(pluginId),
      failed === 0 ? wait : Math.min(RELOAD_MS * 2 ** failed, MAX_RELOAD_MS),
    )
    timer.unref?.()
    this.loading.set(pluginId, timer)
  }

  private wants(pluginId: string): boolean {
    const plugin = this.deps.plugins().find((item) => item.id === pluginId)
    return (
      !this.ended &&
      plugin?.on === true &&
      plugin.declared?.start === true &&
      this.deps.state(pluginId) === 'idle'
    )
  }

  private async load(pluginId: string): Promise<void> {
    if (!this.wants(pluginId)) {
      this.loading.delete(pluginId)
      return
    }
    this.loading.set(pluginId, null)
    try {
      await this.deps.wake(pluginId, null)
      this.loading.delete(pluginId)
      this.failures.delete(pluginId)
      await this.queued(() => this.woke(pluginId))
    } catch (error) {
      this.loading.delete(pluginId)
      this.failures.set(pluginId, (this.failures.get(pluginId) ?? 0) + 1)
      this.deps.log(`Could not load ${pluginId}: ${(error as Error).message}`)
      this.keepLoaded(pluginId, RELOAD_MS)
    }
  }

  /** Waits for the next wake there is, looking at the clock meanwhile. */
  private look(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.ended || !this.begun) return
    const next = Math.min(
      ...[...this.kept].flatMap(([pluginId, kept]) =>
        this.on(pluginId) ? [...kept.schedules.values()].map((schedule) => schedule.nextAt) : [],
      ),
    )
    if (next === Infinity) return
    const wait = Math.max(0, Math.min(next - this.now(), LOOK_MS))
    this.timer = setTimeout(() => void this.queued(() => this.wakeDue()), wait)
    this.timer.unref?.()
  }

  private async wakeDue(): Promise<void> {
    const now = this.now()
    for (const [pluginId, kept] of this.kept) {
      for (const [name, schedule] of kept.schedules) {
        const { every, nextAt } = schedule
        // Left as it is, so that one that is off hears what it missed once it is on again.
        if (nextAt > now || !this.on(pluginId)) continue
        if (every === null) kept.schedules.delete(name)
        else schedule.nextAt = now + every
        const missed = every === null ? 0 : Math.floor((now - nextAt) / every)
        this.deps.wake(pluginId, { name, due: nextAt, missed }).catch((error: unknown) => {
          this.deps.log(`Could not wake ${pluginId} for ${name}: ${(error as Error).message}`)
        })
        await this.woke(pluginId)
      }
    }
    this.look()
  }

  private async woke(pluginId: string): Promise<void> {
    const kept = this.kept.get(pluginId)
    if (!kept || !this.on(pluginId)) return
    kept.lastWokeAt = this.now()
    // Not announced: a wake each minute would have every client read every plugin each minute.
    await this.write(pluginId, kept)
  }

  /** Keeps a plugin's schedules after one was added, changed or ended, and tells its page. */
  private async save(pluginId: string, kept: Kept): Promise<void> {
    await this.write(pluginId, kept)
    this.deps.changed()
  }

  private async write(pluginId: string, kept: Kept): Promise<void> {
    if (!this.on(pluginId)) return
    try {
      await this.deps.write(pluginId, {
        lastWokeAt: kept.lastWokeAt,
        schedules: Object.fromEntries(kept.schedules),
        cancelled: [...kept.cancelled],
      })
    } catch (error) {
      this.deps.log(`Could not keep the schedules of ${pluginId}: ${(error as Error).message}`)
    }
  }

  private queued<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => undefined)
    return next
  }
}

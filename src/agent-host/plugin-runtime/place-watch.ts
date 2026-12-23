// Tells a plugin when files it watches change on disk, whoever changed them: several changes in a
// short time come as one event, and what Git ignores stays out as it does in the Files pane.

import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { Platform } from '@shared/platform'
import type { FilesService } from '../files'
import { FilesWatches, type FilesWatchesOptions } from '../files-watch'
import { FileError, ownRoot, shownPath, type PlacePaths } from './place-paths'
import type { Place, PlaceName, Spot } from './places'

/** The most paths one event names; `more` says that others changed too. */
export const CHANGED_PATHS_MAX = 200
/** The file the host writes beside another before it takes its place. */
const TEMP_NAME = /(?:^|\/)\.kettu-[0-9a-f]{16}\.kettu-tmp$/

export interface FilesChanged {
  watch: string
  project?: string
  session?: string
  setting?: string
  paths: string[]
  more: boolean
}

interface Watch {
  pluginId: string
  /** The folder watched. */
  root: string
  /** The one entry of it that counts, for a file. */
  only: string | null
  own: string | null
  name: PlaceName | null
  /** The real path of what the user chose, for a watch in one of the plugin's settings. */
  chosen: string | null
  /** A path below `root` as the plugin names it. */
  shown(relative: string): string
}

export interface PlaceWatchesDeps {
  platform: Platform
  files(): Pick<FilesService, 'list'>
  tell(pluginId: string, payload: FilesChanged): void
  log(level: 'warn', message: string): void
  /** The watcher's own settings, for tests. */
  watch?: Partial<Pick<FilesWatchesOptions, 'recursive' | 'debounceMs' | 'intervalMs' | 'watch'>>
}

export class PlaceWatches {
  private readonly watches = new Map<string, Watch>()
  private readonly folders: FilesWatches
  private readonly listing = new Map<string, Promise<void>>()

  constructor(
    private readonly paths: PlacePaths,
    private readonly deps: PlaceWatchesDeps,
  ) {
    this.folders = new FilesWatches({
      platform: deps.platform,
      changed: (id, _named, names) => void this.changed(id, names),
      log: deps.log,
      ...deps.watch,
    })
  }

  /**
   * Starts watching the file or folder at `spot` for the plugin, and gives the watch's id;
   * `still` throws once the plugin was stopped.
   */
  async add(pluginId: string, spot: Spot, still: () => void): Promise<string> {
    const real = await this.paths.existing(spot)
    const info = await stat(real).catch(() => null)
    if (!info) throw new FileError(`There is nothing at ${shownPath(spot.shown)}`)
    still()
    const file = !info.isDirectory()
    const root = file ? this.paths.p.dirname(real) : real
    const id = randomUUID()
    this.watches.set(id, {
      pluginId,
      root,
      only: file ? this.paths.p.basename(real) : null,
      own: ownRoot(spot),
      name: spot.place?.name ?? null,
      chosen: spot.place && 'setting' in spot.place.name ? spot.folders[0]! : null,
      shown: (relative) => (file ? spot.shown : this.paths.below(spot, relative)),
    })
    this.folders.add(root, id, id)
    if (!file) this.list(root)
    return id
  }

  /** Ends one of the plugin's watches; false when it has none by this id. */
  remove(pluginId: string, id: string): boolean {
    const watch = this.watches.get(id)
    if (watch?.pluginId !== pluginId) return false
    this.watches.delete(id)
    this.folders.remove(watch.root, id)
    return true
  }

  /** Ends the watches of the plugin in a setting that no longer holds what they are in. */
  async recheck(pluginId: string, now: (key: string) => Promise<Place>): Promise<void> {
    for (const [id, { name, chosen, ...watch }] of [...this.watches]) {
      if (watch.pluginId !== pluginId || !name || !('setting' in name)) continue
      const place = await now(name.setting).catch(() => null)
      if (place?.folders[0] !== chosen) this.remove(pluginId, id)
    }
  }

  stopped(pluginId: string): void {
    for (const [id, watch] of [...this.watches]) {
      if (watch.pluginId === pluginId) this.remove(pluginId, id)
    }
  }

  stop(): void {
    this.watches.clear()
    this.folders.stop()
  }

  /** Reads which folders Git ignores and, where each folder needs a watcher, which there are. */
  private list(root: string): void {
    if (this.listing.has(root)) return
    const done = this.deps
      .files()
      .list(root)
      .then((list) => this.folders.listed(root, list))
      .catch(() => {})
      .finally(() => this.listing.delete(root))
    this.listing.set(root, done)
  }

  private async changed(id: string, names: readonly string[] | null): Promise<void> {
    const watch = this.watches.get(id)
    if (!watch) return
    if (watch.only === null && (await this.newFolder(watch.root, names))) this.list(watch.root)
    const named = names?.filter(
      (name) =>
        (watch.only === null || name === watch.only) &&
        !TEMP_NAME.test(name) &&
        !name.split('/').some((part) => part.toLowerCase() === '.git'),
    )
    const look = await this.paths.closed.look()
    const closed = await Promise.all(
      (named ?? []).map((name) =>
        look.closesName(this.paths.p.join(watch.root, ...name.split('/')), watch.own),
      ),
    )
    // Read once more: the plugin may have ended the watch, or have been stopped, meanwhile.
    if (!this.watches.has(id)) return
    const seen = named?.filter((_, index) => !closed[index])
    if (seen?.length === 0) return
    this.deps.tell(watch.pluginId, {
      watch: id,
      ...watch.name,
      paths: (seen ?? []).sort().slice(0, CHANGED_PATHS_MAX).map(watch.shown),
      more: seen === undefined || seen.length > CHANGED_PATHS_MAX,
    })
  }

  /** Whether a folder may have come, which needs a watcher of its own on Linux. */
  private async newFolder(root: string, names: readonly string[] | null): Promise<boolean> {
    if (names === null) return true
    if (this.deps.platform !== 'linux' && this.deps.watch?.recursive !== false) return false
    const infos = await Promise.all(
      names.map((name) => stat(this.paths.p.join(root, ...name.split('/'))).catch(() => null)),
    )
    return infos.some((info) => info?.isDirectory())
  }
}

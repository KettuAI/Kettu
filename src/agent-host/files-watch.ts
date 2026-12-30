// Watches a project's folder while a window or device shows its files, and tells it when what the
// Files pane lists or shows may have changed on disk: inside git or outside it, after an agent's
// edit or another program's.

import type { FSWatcher } from 'node:fs'
import path from 'node:path'
import type { FileList } from '@shared/files'
import type { Platform } from '@shared/platform'
import type { WatchFn } from './git/watch'
import { pathKey } from './paths'
import { WatchedFolderGoneError, watchUntilGone, whenBack } from './watch-until-gone'

export interface FilesWatchesOptions {
  platform: Platform
  /**
   * Tells a port that the project it named `projectPath` changed on disk; `names` are the entries
   * that did, by their paths from the project's root, or null when not all of them are known.
   */
  changed(portId: string, projectPath: string, names: readonly string[] | null): void
  log(level: 'warn', message: string): void
  /** One recursive watcher for the whole folder, else one per listed folder; by platform. */
  recursive?: boolean
  /** Quiet time before a change is reported. */
  debounceMs?: number
  /** A project's changes are reported at most once in this long, however steadily they come. */
  intervalMs?: number
  /** Folders watched one by one, where each needs a watcher of its own. */
  folderLimit?: number
  /** Fires immediately when a watched folder becomes dirty, before debounce or on unwatch/stop. */
  onDirty?(root: string): void
  watch?: WatchFn
}

const DEBOUNCE_MS = 150
const INTERVAL_MS = 1000
// Shallow first, well inside Linux's default inotify watch limit.
const FOLDER_LIMIT = 2000
// A change of more entries than this, as a checkout of another branch makes, names none.
const CHANGED_NAMES = 1000

interface Watched {
  root: string
  /** The path each port named the project by. */
  ports: Map<string, string>
  watch: FolderWatch
}

/** The projects ports watch, each with one watch of its folder shared by every port. */
export class FilesWatches {
  private readonly projects = new Map<string, Watched>()
  private onDirtyListener: ((root: string) => void) | null

  constructor(private readonly options: FilesWatchesOptions) {
    this.onDirtyListener = options.onDirty ?? null
  }

  /** Replaces the immediate dirty callback, used by host caches wired after construction. */
  setOnDirty(listener: ((root: string) => void) | null): void {
    this.onDirtyListener = listener
  }

  /** True while `root` has a live watcher covering its entire listed tree. */
  isWatching(root: string): boolean {
    return this.projects.get(pathKey(root, this.options.platform))?.watch.coversTree ?? false
  }

  /** Starts telling the port about `root`, a canonical project path, which it named `named`. */
  add(root: string, portId: string, named: string): void {
    const key = pathKey(root, this.options.platform)
    let project = this.projects.get(key)
    if (!project) {
      project = { root, ports: new Map(), watch: this.start(key, root) }
      this.projects.set(key, project)
    } else if (!project.watch.alive) {
      project.watch.close()
      project.watch = this.start(key, root, project.watch)
    }
    project.ports.set(portId, named)
  }

  remove(root: string, portId: string): void {
    const key = pathKey(root, this.options.platform)
    const project = this.projects.get(key)
    if (!project?.ports.delete(portId) || project.ports.size > 0) return
    project.watch.close()
    this.projects.delete(key)
    this.onDirtyListener?.(project.root)
  }

  dropPort(portId: string): void {
    for (const project of [...this.projects.values()]) this.remove(project.root, portId)
  }

  /** What `files.list` gave for `root`, which tells the folders the tree shows. */
  listed(root: string, list: FileList): void {
    this.projects.get(pathKey(root, this.options.platform))?.watch.listed(list)
  }

  /** A folder read on its own, as an ignored one opened in the tree or one a file was read from. */
  read(root: string, folder: string): void {
    this.projects.get(pathKey(root, this.options.platform))?.watch.read(folder)
  }

  /** A file read for its tab, whose folder then counts wherever it is in the tree. */
  opened(root: string, file: string): void {
    this.read(root, file.split(/[\\/]/).filter(Boolean).slice(0, -1).join('/'))
  }

  /** Immediately notifies ports watching `root` after the host itself modified files on disk. */
  notify(root: string): void {
    this.onDirtyListener?.(root)
    const project = this.projects.get(pathKey(root, this.options.platform))
    if (!project) return
    for (const [portId, named] of project.ports) this.options.changed(portId, named, null)
  }

  stop(): void {
    for (const project of this.projects.values()) {
      project.watch.close()
      this.onDirtyListener?.(project.root)
    }
    this.projects.clear()
  }

  private start(key: string, root: string, before?: FolderWatch): FolderWatch {
    const { platform } = this.options
    const watch = new FolderWatch({
      root,
      recursive: this.options.recursive ?? (platform === 'darwin' || platform === 'win32'),
      debounceMs: this.options.debounceMs ?? DEBOUNCE_MS,
      intervalMs: this.options.intervalMs ?? INTERVAL_MS,
      folderLimit: this.options.folderLimit ?? FOLDER_LIMIT,
      watch: this.options.watch ?? watchUntilGone,
      onDirty: () => this.onDirtyListener?.(root),
      onChange: (names) => {
        const project = this.projects.get(key)
        if (!project) return
        for (const [portId, named] of project.ports) this.options.changed(portId, named, names)
      },
      onError: (error) =>
        this.options.log('warn', `Watching the files of ${root} failed: ${error.message}`),
      onBack: () => {
        const project = this.projects.get(key)
        if (project?.watch !== watch) return
        watch.close()
        project.watch = this.start(key, root, watch)
        this.notify(root)
      },
    })
    if (before) watch.takeFrom(before)
    return watch
  }
}

interface FolderWatchOptions {
  root: string
  recursive: boolean
  debounceMs: number
  intervalMs: number
  folderLimit: number
  watch: WatchFn
  onDirty(): void
  onChange(names: readonly string[] | null): void
  onError(error: Error): void
  /** The folder was deleted while it was watched, and exists again. */
  onBack(): void
}

/** One project folder's watchers and the rules for which of their changes count. */
class FolderWatch {
  private readonly watchers = new Map<string, FSWatcher>()
  private recursive: boolean
  private closed = false
  private dead = false
  private watchBudgetExceeded = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private burstStart = 0
  private lastFired = 0
  /** Folders the last list leaves unread, as a whole: ignored ones. */
  private ignored = new Set<string>()
  /** Folders left completely unread in `partialFolders`, ignored until opened on demand. */
  private unreadPartial = new Set<string>()
  /** Folders the last list names or holds files in; null until a list arrives. */
  private listedFolders: Set<string> | null = null
  /** Folders read on their own, whose direct entries count wherever they are (LRU order). */
  private readonly readFolders = new Set<string>()
  /** Subset of `readFolders` currently watched on non-recursive platforms (LRU order). */
  private readonly watchedReads = new Set<string>()
  /** Non-root folders currently watched only via `listedFolders`, shallowest first. */
  private listedOnlyWatchOrder: string[] = []
  private readonly readFolderLimit: number
  /** What changed since the last report; null once an entry is not known or there are too many. */
  private names: Set<string> | null = new Set()

  constructor(private readonly options: FolderWatchOptions) {
    this.recursive = options.recursive
    this.readFolderLimit = Math.max(1, options.folderLimit)
    if (this.recursive) {
      try {
        this.add('', true)
        return
      } catch {
        // Recursive watching is not available here; each folder gets its own watcher.
        this.recursive = false
      }
    }
    this.reconcile()
  }

  get alive(): boolean {
    return !this.dead && !this.closed
  }

  /** True when this watcher is alive and covers every non-ignored folder in the tree. */
  get coversTree(): boolean {
    return this.alive && (this.recursive || !this.watchBudgetExceeded)
  }

  /** Takes over what a watch that failed knew of the folder. */
  takeFrom(before: FolderWatch): void {
    this.ignored = before.ignored
    this.unreadPartial = before.unreadPartial
    this.listedFolders = before.listedFolders
    this.readFolders.clear()
    for (const folder of before.readFolders) this.touchReadFolder(folder)
    if (!this.recursive) this.reconcile()
  }

  listed(list: FileList): void {
    this.ignored = new Set(list.ignoredFolders ?? [])
    const folders = new Set<string>()
    const addParents = (entry: string): void => {
      for (
        let slash = entry.lastIndexOf('/');
        slash > 0;
        slash = entry.lastIndexOf('/', slash - 1)
      ) {
        const folder = entry.slice(0, slash)
        if (folders.has(folder)) return
        folders.add(folder)
      }
    }
    for (const file of list.paths) addParents(file)
    for (const file of list.ignored ?? []) addParents(file)
    for (const folder of list.ignoredFolders ?? []) addParents(folder)
    for (const folder of list.partialFolders ?? []) addParents(folder)
    for (const folder of list.folders) {
      folders.add(folder)
      addParents(folder)
    }
    this.unreadPartial = new Set(
      (list.partialFolders ?? []).filter((folder) => !folders.has(folder)),
    )
    this.listedFolders = folders
    if (!this.recursive) this.reconcile()
  }

  read(folder: string): void {
    const normal = folder.split(/[\\/]/).filter(Boolean).join('/')
    if (normal === '' || normal.split('/').includes('.git')) return
    const evicted = this.touchReadFolder(normal)
    if (this.recursive || this.closed || this.dead) return
    this.watchReadIncremental(normal, evicted)
  }

  close(): void {
    this.closed = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
    this.watchedReads.clear()
    this.listedOnlyWatchOrder = []
  }

  /** Marks `normal` as most recently read and returns any folder evicted by `readFolderLimit`. */
  private touchReadFolder(normal: string): string | null {
    if (this.readFolders.has(normal)) {
      this.readFolders.delete(normal)
      this.readFolders.add(normal)
      if (this.watchedReads.has(normal)) {
        this.watchedReads.delete(normal)
        this.watchedReads.add(normal)
      }
      return null
    }
    this.readFolders.add(normal)
    if (this.readFolders.size <= this.readFolderLimit) return null
    const oldest = this.readFolders.values().next().value ?? null
    if (oldest !== null) this.readFolders.delete(oldest)
    return oldest
  }

  /** Incrementally watches a newly read folder without re-sorting every known folder. */
  private watchReadIncremental(normal: string, evicted: string | null): void {
    if (evicted !== null) {
      this.watchedReads.delete(evicted)
      if (this.watchers.has(evicted)) {
        if (this.listedFolders?.has(evicted) && this.shows(evicted.split('/'))) {
          this.listedOnlyWatchOrder.push(evicted)
        } else {
          this.dropWatcher(evicted)
        }
      }
    }
    if (this.watchers.has(normal)) {
      this.watchedReads.delete(normal)
      this.watchedReads.add(normal)
      return
    }
    if (this.options.folderLimit <= 1) return
    while (this.watchers.size >= this.options.folderLimit) {
      if (!this.evictOneWatcher(normal)) return
    }
    try {
      this.add(normal, false)
      this.watchedReads.delete(normal)
      this.watchedReads.add(normal)
    } catch {
      // Non-root folder missing or unwatchable; the next list will reflect disk state.
    }
  }

  /** Frees one non-root watcher slot, preferring the deepest listed-only folder, then LRU reads. */
  private evictOneWatcher(keep: string): boolean {
    while (this.listedOnlyWatchOrder.length > 0) {
      const candidate = this.listedOnlyWatchOrder.pop()!
      if (candidate === '' || candidate === keep || this.readFolders.has(candidate)) continue
      if (!this.watchers.has(candidate)) continue
      this.dropWatcher(candidate)
      return true
    }
    while (this.watchedReads.size > 0) {
      const candidate = this.watchedReads.values().next().value!
      this.watchedReads.delete(candidate)
      if (candidate === '' || candidate === keep || !this.watchers.has(candidate)) continue
      this.dropWatcher(candidate)
      return true
    }
    for (const candidate of this.watchers.keys()) {
      if (candidate === '' || candidate === keep) continue
      this.dropWatcher(candidate)
      return true
    }
    return false
  }

  private dropWatcher(folder: string): void {
    const watcher = this.watchers.get(folder)
    if (watcher) {
      watcher.close()
      this.watchers.delete(folder)
    }
    this.watchedReads.delete(folder)
  }

  /** Whether a change to the entry at `relative` can change what the tree lists or shows. */
  private counts(relative: string): boolean {
    const segments = relative.split(/[\\/]/).filter((s) => s !== '' && s !== '.')
    return segments.length === 0 || this.shows(segments.slice(0, -1))
  }

  /** Whether the tree shows what is directly in the folder of these segments. */
  private shows(folder: string[]): boolean {
    if (folder.includes('.git')) return false
    if (this.readFolders.has(folder.join('/'))) return true
    if (folder.includes('node_modules')) return false
    let prefix = ''
    for (const segment of folder) {
      prefix = prefix === '' ? segment : `${prefix}/${segment}`
      if (this.ignored.has(prefix) || this.unreadPartial.has(prefix)) return false
    }
    return true
  }

  private reconcile(): void {
    if (this.closed || this.dead) return
    const limit = Math.max(0, this.options.folderLimit)
    const wanted = new Set<string>()
    const recentReads: string[] = []
    if (limit > 0) wanted.add('')
    if (limit > 1 && this.readFolders.size > 0) {
      const reads = [...this.readFolders].filter(
        (folder) => folder !== '' && this.shows(folder.split('/')),
      )
      for (const folder of reads.slice(-(limit - 1))) {
        wanted.add(folder)
        recentReads.push(folder)
      }
    }
    const remaining = limit - wanted.size
    const listedOnly: string[] = []
    let truncatedWatches = false
    if (this.listedFolders) {
      const candidates: string[] = []
      for (const folder of this.listedFolders) {
        if (folder === '' || wanted.has(folder)) continue
        if (this.shows(folder.split('/'))) candidates.push(folder)
      }
      if (candidates.length > Math.max(0, remaining)) truncatedWatches = true
      if (remaining > 0) {
        const depth = (folder: string) => folder.split('/').length
        candidates.sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0))
        for (const folder of candidates.slice(0, remaining)) {
          wanted.add(folder)
          listedOnly.push(folder)
        }
      }
    }
    for (const [folder, watcher] of this.watchers) {
      if (wanted.has(folder)) continue
      watcher.close()
      this.watchers.delete(folder)
    }
    for (const folder of wanted) {
      if (this.watchers.has(folder)) continue
      try {
        this.add(folder, false)
      } catch (error) {
        // Only the project's own folder must be watchable; one gone shows in the next list.
        if (folder === '') this.fail(error)
      }
    }
    this.watchBudgetExceeded = truncatedWatches || this.watchers.size < wanted.size
    this.listedOnlyWatchOrder = listedOnly.filter((folder) => this.watchers.has(folder))
    this.watchedReads.clear()
    for (const folder of recentReads) {
      if (this.watchers.has(folder)) this.watchedReads.add(folder)
    }
  }

  private add(folder: string, recursive: boolean): void {
    const at = folder === '' ? this.options.root : path.join(this.options.root, folder)
    const watcher = this.options.watch(at, { recursive, persistent: false }, (_event, name) => {
      const entry = name === null ? null : name.toString()
      if (entry === null || entry === '') return this.trigger()
      const changed = folder === '' ? entry : `${folder}/${entry}`
      if (this.counts(changed)) this.trigger(changed)
    })
    watcher.on('error', (error: Error) => {
      watcher.close()
      if (this.watchers.get(folder) === watcher) {
        this.watchers.delete(folder)
        this.watchedReads.delete(folder)
      }
      if (folder !== '') return this.trigger()
      this.fail(error)
      if (error instanceof WatchedFolderGoneError) {
        whenBack(this.options.root, () => !this.closed, this.options.onBack)
      }
    })
    this.watchers.set(folder, watcher)
  }

  private fail(error: unknown): void {
    this.dead = true
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
    this.watchedReads.clear()
    this.listedOnlyWatchOrder = []
    this.options.onError(error instanceof Error ? error : new Error(String(error)))
    // What the folder holds now is read once more, so the pane shows it, or why it cannot.
    this.trigger()
  }

  private trigger(changed?: string): void {
    if (this.closed) return
    this.options.onDirty()
    if (changed === undefined) this.names = null
    else this.names?.add(path.sep === '\\' ? changed.replaceAll('\\', '/') : changed)
    if (this.names && this.names.size > CHANGED_NAMES) this.names = null
    const now = Date.now()
    if (this.timer === null) this.burstStart = now
    else clearTimeout(this.timer)
    const { debounceMs, intervalMs } = this.options
    const due = Math.max(
      Math.min(now + debounceMs, this.burstStart + intervalMs),
      this.lastFired + intervalMs,
    )
    this.timer = setTimeout(() => this.fire(), Math.max(0, due - now))
    this.timer.unref()
  }

  private fire(): void {
    this.timer = null
    if (this.closed) return
    this.lastFired = Date.now()
    const { names } = this
    this.names = new Set()
    this.options.onChange(names && [...names])
  }
}

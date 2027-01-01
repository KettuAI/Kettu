// Recent project folders, kept in state/projects.json.

import { randomUUID } from 'node:crypto'
import { realpath as fsRealpath } from 'node:fs/promises'
import path from 'node:path'
import {
  MAX_PINNED_BOT_ORDER,
  MAX_PINNED_PROJECT_ORDER,
  MAX_SESSION_ORDER,
  PINNED_NO_PROJECT_KEY,
  type HostPinScope,
  type NoProject,
  type PinnedProjectSortMode,
  type PinnedSessionSortMode,
  type Project,
  type ProjectAddRepositoryResult,
  type ProjectDeepScanProgress,
  type ProjectDeepScanResult,
  type ProjectRepository,
  type SessionSortMode,
  type SuggestedFolder,
} from '@shared/agent-host'
import {
  isValidProjectGroupId,
  MAX_PROJECT_GROUP_NAME,
  MAX_PROJECT_GROUPS,
  normalizeProjectGroupNameKey,
  normalizeReorderedGroups,
  parseProjectGroups,
  projectGroupCollapseKey,
  validateProjectGroupName,
  type ProjectGroup,
} from '@shared/project-groups'
import {
  stripProjectIconDataUrl,
  validateProjectIcon,
  type DetectedProjectIcon,
  type ProjectIcon,
} from '@shared/project-icon'
import { validateProjectScripts, type ProjectScript } from '@shared/project-scripts'
import {
  DEFAULT_SETUP_MINUTES,
  DEFAULT_WORKTREE_SETTINGS,
  type ProjectWorktreeSettings,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import type { LinkFolderAdd } from '@shared/files'
import { invalidParams, notFound } from './errors'
import type { Exec } from './git/exec'
import { t } from './i18n'
import {
  canonicalizePath,
  folderName,
  isAbsolutePath,
  isDirectory,
  isInside,
  mappedDrivePath,
  pathKey,
  samePath,
} from './paths'
import {
  DEEP_DISCOVERY_MAX_DEPTH,
  DEEP_DISCOVERY_MAX_DIRS,
  deepDiscoverRepositories,
  gitEntry,
  isInRepository,
  MAX_IGNORED_REPOSITORIES,
  MAX_REMEMBERED_REPOSITORIES,
  normalizeRepositoryPath,
  ProjectRepositoryIndex,
  type ProjectScan,
  type ScanRequest,
  type WatchFolder,
} from './project-repositories'
import { detectProjectIcons, prepareProjectIconImage, ProjectIconCache } from './project-icons'
import { MISSING_FOLDER_STAT_TIMEOUT_MS, MissingFolderRefresher } from './projects-missing'
import { moveClientPath } from '@shared/client-moves'
import { KeyedTurns, mergeDuplicateProjects, tidyRecord } from './project-duplicates'
import { FolderIdentity } from './project-identity'
import { folderGone } from './project-move/gone'
import { newMoves, type ProjectFolderMove } from '@shared/project-move'
import type { JsonFile, ProjectRecord, ProjectsFile } from './storage'

export const PROJECT_NAME_MAX = 200
export const MAX_PROJECT_FOLDERS = 50

export interface ProjectsDeps {
  file: JsonFile<ProjectsFile>
  /** Directory for cached project icon images; defaults to `<state>/project-icons`. */
  iconsDir?: string
  platform: Platform
  now?: () => number
  realpath?: (value: string) => Promise<string>
  isDirectory?: (value: string) => Promise<boolean>
  /** Per-folder stat timeout (ms) for missing-folder probes; defaults to 2000 ms. */
  missingCheckTimeoutMs?: number
  /** Whether a folder that is not there is gone, not only out of reach. */
  folderGone?: (value: string) => Promise<boolean>
  /** Runs git, to leave out the found repositories a project's own repository ignores. */
  exec?: Exec
  /** Replaces the folder watching that keeps the found repositories current, for tests. */
  watchFolder?: WatchFolder
  rescanDebounceMs?: number
  /** The changes of a project's folder made here, for the clients that keep something by it. */
  moves?: readonly ProjectFolderMove[]
  /** Optional guard run before registering a new project or adding a new project folder. */
  checkFolder?: (canonical: string) => void
}

export interface ProjectUpdate {
  name?: string | null
  folders?: string[]
  icon?: ProjectIcon | null
  ignoreRepositories?: string[]
  scripts?: ProjectScript[]
  groupId?: string | null
  /** Checks the canonical path of each folder `folders` adds, and throws to refuse it. */
  checkNewFolder?: (canonical: string) => Promise<void>
}

/** Most recent real activity timestamp (ms) per normalized project key and for scratch sessions. */
export interface ProjectActivitySnapshot {
  byProject: ReadonlyMap<string, number>
  noProject: number
}

/** How long a list waits for the projects' first scans before it goes without them. */
const SCAN_WAIT_MS = 500

type OpenOptions = { name?: string; own?: boolean; asNew?: boolean; within?: string }

export class Projects {
  private records: ProjectRecord[] = []
  private groups: ProjectGroup[] = []
  private noProjectPinnedAt: number | undefined
  private noProjectPinScope: 'sidebar' | undefined
  private noProjectSessionSort: SessionSortMode | undefined
  private noProjectSessionOrder: string[] | undefined
  private pinnedSessionSort: PinnedSessionSortMode | undefined
  private pinnedSessionOrder: string[] | undefined
  private pinnedProjectSort: PinnedProjectSortMode | undefined
  private pinnedProjectOrder: string[] | undefined
  private pinnedBotOrder: string[] | undefined
  private followedMoves: string[] = []
  /** Whether sessions may still name the spellings merged at load, which the file keeps till then. */
  private spellingsToFollow = false
  /** Whether the Bots' own folders listed by mistake were looked for. */
  botWorkspacesSorted = false
  private missing = new Map<string, boolean>()
  private readonly identity: FolderIdentity
  private listeners = new Set<
    (projects: Project[], noProject: NoProject, projectGroups: ProjectGroup[]) => void
  >()
  private readonly now: () => number
  private readonly realpath: (value: string) => Promise<string>
  private readonly isDirectory: (value: string) => Promise<boolean>
  private readonly missingRefresher: MissingFolderRefresher<ProjectRecord>
  private readonly repositories: ProjectRepositoryIndex
  private readonly iconCache: ProjectIconCache | null
  private readonly iconDataUrls = new Map<string, string>()
  private readonly inFlightResolve = new Map<string, Promise<string>>()
  private readonly adding = new KeyedTurns()
  private readonly activeDeepScans = new Map<
    string,
    { scanId: string; controller: AbortController }
  >()
  private activityLookup: (() => ProjectActivitySnapshot) | null = null
  private lastEmittedActivity = new Map<string, number>()
  private lastEmittedNoProjectActivity = 0

  /** Connects the host's session and task activity lookup for sidebar recency timestamps. */
  setActivityLookup(lookup: () => ProjectActivitySnapshot): void {
    this.activityLookup = lookup
  }

  /**
   * Broadcasts updated project snapshots when a project's or No project's activity timestamp
   * changed since the last emission (e.g. after archiving a freshly finished session), without
   * writing `projects.json`.
   */
  refreshActivity(): void {
    if (!this.activityLookup) return
    const snapshot = this.activityLookup()
    let changed = snapshot.noProject !== this.lastEmittedNoProjectActivity
    if (!changed) {
      for (const record of this.records) {
        const key = this.key(record.path)
        const next = snapshot.byProject.get(key) ?? 0
        if (next !== (this.lastEmittedActivity.get(key) ?? 0)) {
          changed = true
          break
        }
      }
    }
    if (changed) this.notify(snapshot)
  }

  constructor(private readonly deps: ProjectsDeps) {
    this.now = deps.now ?? Date.now
    this.realpath = deps.realpath ?? ((value) => fsRealpath(value))
    this.isDirectory = deps.isDirectory ?? isDirectory
    const timeoutMs = deps.missingCheckTimeoutMs ?? MISSING_FOLDER_STAT_TIMEOUT_MS
    this.identity = new FolderIdentity({
      platform: deps.platform,
      realpath: this.realpath,
      timeoutMs,
    })
    this.missingRefresher = new MissingFolderRefresher<ProjectRecord>({
      entries: () =>
        this.records.flatMap((record) =>
          this.foldersOf(record).map((folder) => ({ record, folder, key: this.key(folder) })),
        ),
      isMissing: (key) => this.missing.get(key) ?? false,
      setMissing: (key, missing) => this.missing.set(key, missing),
      isDirectory: this.isDirectory,
      timeoutMs,
      onChanged: () => this.notify(),
      onRecovered: (records) => {
        void this.identity.learn(records.flatMap((record) => this.foldersOf(record)))
        for (const record of records) {
          void this.repositories
            .rescan(record.path, this.scanRequest(record))
            .then((updated) => {
              if (updated) this.notify()
            })
            .catch(() => {})
        }
      },
    })
    this.repositories = new ProjectRepositoryIndex({
      platform: deps.platform,
      exec: deps.exec,
      watch: deps.watchFolder,
      debounceMs: deps.rescanDebounceMs,
      realpath: this.realpath,
      isDirectory: this.isDirectory,
      onChange: () => this.notify(),
    })
    const iconsDir =
      deps.iconsDir ??
      (typeof deps.file.file === 'string' && deps.file.file.length > 0
        ? path.join(path.dirname(deps.file.file), 'project-icons')
        : null)
    this.iconCache = iconsDir
      ? new ProjectIconCache(iconsDir, {
          platform: process.platform,
          realpath: this.realpath,
        })
      : null
  }

  async load(): Promise<void> {
    const file = await this.deps.file.load()
    this.groups = parseProjectGroups(file.projectGroups)
    const validGroupIds = new Set(this.groups.map((group) => group.id))
    // Before anything is matched, so a folder stored under two spellings is one project.
    await this.identity.read(file.projects.flatMap((r) => [r.path, ...(r.folders ?? [])]))
    const folder = (value: string): string => this.folderKey(value)
    const single = mergeDuplicateProjects(file.projects, folder)
    const merge = single.length < file.projects.length && (await this.deps.file.keepCopy('merge'))
    this.identity.noteMerged(file.projects, merge ? single : [], file.mergedSpellings)
    this.spellingsToFollow = this.identity.mergedSpellings().size > 0
    const tidy = { platform: this.deps.platform, folder, validGroupIds }
    this.records = (merge ? single : file.projects).map((record) => tidyRecord(record, tidy))
    this.noProjectPinnedAt = file.noProjectPinnedAt
    this.noProjectPinScope =
      file.noProjectPinnedAt !== undefined && file.noProjectPinScope === 'sidebar'
        ? 'sidebar'
        : undefined
    this.noProjectSessionSort = file.noProjectSessionSort
    this.noProjectSessionOrder = file.noProjectSessionOrder
      ? [...file.noProjectSessionOrder]
      : undefined
    this.pinnedSessionSort = file.pinnedSessionSort
    this.pinnedSessionOrder = file.pinnedSessionOrder ? [...file.pinnedSessionOrder] : undefined
    this.pinnedProjectSort = file.pinnedProjectSort
    const loadedPinnedOrder = this.normalizePinnedProjectOrder(file.pinnedProjectOrder ?? [])
    this.pinnedProjectOrder = loadedPinnedOrder.length > 0 ? loadedPinnedOrder : undefined
    const loadedBotOrder = normalizeBoundedOrder(file.pinnedBotOrder ?? [], MAX_PINNED_BOT_ORDER)
    this.pinnedBotOrder = loadedBotOrder.length > 0 ? loadedBotOrder : undefined
    this.followedMoves = [...(file.followedMoves ?? [])]
    this.botWorkspacesSorted = file.botWorkspacesSorted === true
    if (merge) this.save()
    this.iconDataUrls.clear()
    await Promise.all([this.hydrateIcons(), this.refreshMissing(false)])
  }

  private async hydrateIcons(): Promise<void> {
    if (!this.iconCache) return
    const cache = this.iconCache
    const files = new Set<string>()
    for (const record of this.records) {
      if (record.icon?.kind === 'image') files.add(record.icon.value)
    }
    await Promise.all(
      [...files].map(async (fileName) => {
        const dataUrl = await cache.readDataUrl(fileName)
        if (dataUrl) this.iconDataUrls.set(fileName, dataUrl)
      }),
    )
  }

  private referencedIconFiles(): Set<string> {
    const files = new Set<string>()
    for (const record of this.records) {
      if (record.icon?.kind === 'image') files.add(record.icon.value)
    }
    return files
  }

  private async cleanupUnusedIcon(fileName: string): Promise<void> {
    const referenced = this.referencedIconFiles()
    if (referenced.has(fileName)) return
    this.iconDataUrls.delete(fileName)
    await this.iconCache?.deleteIfUnused(fileName, referenced)
  }

  private key(value: string): string {
    return pathKey(value, this.deps.platform)
  }

  /** A key equal for every spelling of one folder that was read, and the path's own otherwise. */
  private folderKey(value: string): string {
    return this.identity.of(value)
  }

  /**
   * The spelling the project stores the folder `value` under: in the project whose own folder is
   * `owner`, or in the one that has it. Undefined when no project has that folder.
   */
  spellingOf(value: string, owner?: string): string | undefined {
    const record = owner === undefined ? this.find(value) : this.findPrimary(owner)
    const id = this.folderKey(value)
    return record && this.foldersOf(record).find((folder) => this.folderKey(folder) === id)
  }

  /** For each project merged into another at load, its folder's key and the spelling kept. */
  mergedSpellings(): ReadonlyMap<string, string> {
    return this.identity.mergedSpellings()
  }

  /** The sessions that named merged spellings follow the kept ones on disk: the file forgets them. */
  spellingsFollowed(): void {
    if (!this.spellingsToFollow) return
    this.spellingsToFollow = false
    this.save()
  }

  private toProject(record: ProjectRecord, snapshot?: ProjectActivitySnapshot): Project {
    const extra = record.folders ?? []
    const all = [record.path, ...extra]
    const missingFolders =
      extra.length > 0 ? all.filter((folder) => this.missing.get(this.key(folder)) ?? false) : []
    const ignored = record.ignoreRepositories ?? []
    let icon: ProjectIcon | undefined
    if (record.icon) {
      if (record.icon.kind === 'image') {
        const dataUrl = this.iconDataUrls.get(record.icon.value)
        icon = dataUrl
          ? { kind: 'image', value: record.icon.value, dataUrl }
          : { kind: 'image', value: record.icon.value }
      } else {
        icon = { ...record.icon }
      }
    }
    const effectiveSnapshot = snapshot ?? this.activityLookup?.()
    const key = this.key(record.path)
    const aliases = this.identity.aliasesOf(record.path)
    const lastActivityAt = effectiveSnapshot?.byProject.get(key) ?? 0
    if (effectiveSnapshot) this.lastEmittedActivity.set(key, lastActivityAt)
    return {
      path: record.path,
      name: record.name,
      ...(record.customName ? { customName: true as const } : {}),
      ...(icon ? { icon } : {}),
      ...(extra.length > 0 ? { folders: all } : {}),
      ...(missingFolders.length > 0 ? { missingFolders } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      missing: this.missing.get(key) ?? false,
      lastOpenedAt: record.lastOpenedAt,
      ...(lastActivityAt > 0 ? { lastActivityAt } : {}),
      pinnedAt: record.pinnedAt ?? null,
      ...(record.pinnedAt !== undefined && record.pinScope === 'sidebar'
        ? { pinScope: 'sidebar' as const }
        : {}),
      archivedAt: record.archivedAt ?? null,
      order: record.order ?? null,
      ...(record.groupId ? { groupId: record.groupId } : {}),
      sessionSort: record.sessionSort ?? 'activity',
      ...(record.sessionOrder && record.sessionOrder.length > 0
        ? { sessionOrder: [...record.sessionOrder] }
        : {}),
      ...(ignored.length > 0 ? { ignoreRepositories: [...ignored] } : {}),
      ...(record.scripts && record.scripts.length > 0
        ? { scripts: record.scripts.map((script) => ({ ...script })) }
        : {}),
      ...(record.worktree?.defaultWorkspace === 'local' ||
      record.worktree?.defaultWorkspace === 'worktree'
        ? { worktreeDefault: record.worktree.defaultWorkspace }
        : {}),
      ...(record.worktree?.repositories === 'all'
        ? { worktreeRepositories: 'all' as const }
        : Array.isArray(record.worktree?.repositories)
          ? { worktreeRepositories: [...record.worktree.repositories] }
          : {}),
      ...(record.worktree?.botsOnCurrentBranch === true
        ? { botsOnCurrentBranch: true as const }
        : {}),
      ...this.repositoryField(record),
    }
  }

  private scanRequest(record: ProjectRecord): ScanRequest {
    return {
      ignore: record.ignoreRepositories ?? [],
      folders: record.folders ?? [],
      remembered: record.rememberedRepositories ?? [],
    }
  }

  private repositoryField(record: ProjectRecord): {
    repositories?: ProjectRepository[]
    suggestedFolders?: SuggestedFolder[]
  } {
    const scan = this.repositories.peek(record.path, this.scanRequest(record))
    if (!scan) return {}
    const own = new Set(this.foldersOf(record).map((folder) => this.key(folder)))
    const suggested = scan.suggestedFolders.filter((item) => !own.has(this.key(item.path)))
    return {
      repositories: this.repositoryList(record, scan),
      ...(suggested.length > 0 ? { suggestedFolders: suggested } : {}),
    }
  }

  /** The project folder, the repositories found in it and the added folders, each once. */
  private repositoryList(record: ProjectRecord, scan: ProjectScan): ProjectRepository[] {
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const missing = (folder: string): { missing?: true } =>
      this.missing.get(this.key(folder)) ? { missing: true } : {}
    const seen = new Set<string>([this.key(record.path)])
    const list: ProjectRepository[] = [
      {
        path: record.path,
        name: folderName(record.path, this.deps.platform),
        source: 'root',
        git: scan.discovery.inRepository,
        ...missing(record.path),
      },
    ]
    for (const relative of [...scan.discovery.repositories, ...scan.remembered.inProject]) {
      const folder = api.join(record.path, ...relative.split('/'))
      const key = this.key(folder)
      if (seen.has(key)) continue
      seen.add(key)
      list.push({
        path: folder,
        name: relative.slice(relative.lastIndexOf('/') + 1),
        source: 'discovered',
        git: true,
      })
    }
    for (const folder of record.folders ?? []) {
      const key = this.key(folder)
      if (seen.has(key)) continue
      seen.add(key)
      list.push({
        path: folder,
        name: folderName(folder, this.deps.platform),
        source: 'added',
        git: scan.addedInRepository.get(key) ?? false,
        ...missing(folder),
      })
    }
    for (const folder of scan.remembered.inFolders) {
      const key = this.key(folder)
      if (seen.has(key)) continue
      seen.add(key)
      list.push({
        path: folder,
        name: folderName(folder, this.deps.platform),
        source: 'added',
        git: true,
      })
    }
    return list
  }

  /**
   * Scans the records not scanned yet, waiting at most `waitMs`; a scan that ends later is sent
   * to the listeners then.
   */
  async scan(records = this.records, waitMs = SCAN_WAIT_MS): Promise<void> {
    const pending = records.filter(
      (record) => !this.repositories.peek(record.path, this.scanRequest(record)),
    )
    if (pending.length === 0) return
    let late = false
    const all = Promise.all(
      pending.map((record) => this.repositories.get(record.path, this.scanRequest(record))),
    ).then(() => {
      if (late) this.notify()
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        late = true
        resolve()
      }, waitMs)
      timer.unref?.()
    })
    await Promise.race([all, waited])
    clearTimeout(timer)
  }

  list(snapshot?: ProjectActivitySnapshot): Project[] {
    const effectiveSnapshot = snapshot ?? this.activityLookup?.()
    return this.ordered().map((record) => this.toProject(record, effectiveSnapshot))
  }

  /** Every project's folder and name, archived ones included, without working out anything else. */
  named(): { path: string; name: string }[] {
    return this.records.map(({ path, name }) => ({ path, name }))
  }

  /** Unarchived projects' primary folders and names, for Live Activity snapshots. */
  activeNamed(): { path: string; name: string }[] {
    return this.records
      .filter((record) => record.archivedAt === undefined)
      .map(({ path, name }) => ({ path, name }))
  }

  /** The list with each project's repositories, scanning those not scanned yet as `scan` does. */
  async listScanned(waitMs?: number): Promise<Project[]> {
    await this.scan(this.records, waitMs)
    return this.list()
  }

  /** A project's folders as its repository list has them, scanning it when it was not yet. */
  async repositoriesOf(record: ProjectRecord): Promise<ProjectRepository[]> {
    const scan = await this.repositories.get(record.path, this.scanRequest(record))
    return this.repositoryList(record, scan)
  }

  /** Looks for a project's repositories again now; listeners hear of it when it changed. */
  async rescan(record: ProjectRecord): Promise<Project> {
    await this.refreshMissing(true, this.missingTargetKeys(record.path))
    if (await this.repositories.rescan(record.path, this.scanRequest(record))) this.notify()
    return this.toProject(record)
  }

  /**
   * Runs an on-demand bounded deep repository scan inside `record.path` (up to 6 levels / 500
   * directories by default), reports progress, and persists newly discovered deep repositories.
   */
  async deepScan(
    record: ProjectRecord,
    options?: {
      scanId?: string
      onProgress?: (progress: ProjectDeepScanProgress) => void
      maxDepth?: number
      maxDirs?: number
    },
  ): Promise<ProjectDeepScanResult> {
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const projectKey = this.key(record.path)
    const scanId = options?.scanId?.trim() || randomUUID()
    const maxDepth = options?.maxDepth ?? DEEP_DISCOVERY_MAX_DEPTH
    const maxDirs = options?.maxDirs ?? DEEP_DISCOVERY_MAX_DIRS

    // Abort any older in-flight deep scan for the same project before starting a fresh one.
    const previous = this.activeDeepScans.get(projectKey)
    if (previous) previous.controller.abort()
    const controller = new AbortController()
    this.activeDeepScans.set(projectKey, { scanId, controller })

    let lastProgress: ProjectDeepScanProgress = {
      path: record.path,
      scanId,
      scannedDirs: 0,
      maxDirs,
      foundCount: 0,
      currentDepth: 0,
      maxDepth,
    }
    const emit = (progress: ProjectDeepScanProgress): void => {
      lastProgress = progress
      options?.onProgress?.(progress)
    }

    try {
      const discovery = await deepDiscoverRepositories(record.path, {
        platform: this.deps.platform,
        exec: this.deps.exec,
        ignore: record.ignoreRepositories ?? [],
        maxDepth,
        maxDirs,
        signal: controller.signal,
        onProgress: (progress) =>
          emit({
            path: record.path,
            scanId,
            ...progress,
          }),
      })

      if (discovery.cancelled) {
        return {
          project: this.toProject(record),
          scannedDirs: discovery.scannedDirs,
          maxDirs: discovery.maxDirs,
          maxDepth: discovery.maxDepth,
          added: [],
          foundCount: 0,
          truncated: false,
          cancelled: true,
        }
      }

      const beforeScan = await this.repositories.get(record.path, this.scanRequest(record))
      const shallowKeys = new Set(
        beforeScan.discovery.repositories.map((rel) =>
          this.deps.platform === 'win32' ? rel.toLowerCase() : rel,
        ),
      )
      const knownKeys = new Set([
        ...shallowKeys,
        ...beforeScan.remembered.inProject.map((rel) =>
          this.deps.platform === 'win32' ? rel.toLowerCase() : rel,
        ),
      ])

      const nextRemembered = [...(record.rememberedRepositories ?? [])]
      const rememberedKeys = new Set(
        nextRemembered.map((entry) => {
          const normalized = normalizeRepositoryPath(entry)
          if (normalized !== null) {
            return `rel:${this.deps.platform === 'win32' ? normalized.toLowerCase() : normalized}`
          }
          return `abs:${this.key(entry)}`
        }),
      )

      const added: string[] = []
      let mutated = false
      let truncated = discovery.truncated

      for (const relative of discovery.repositories) {
        const relKey = this.deps.platform === 'win32' ? relative.toLowerCase() : relative
        const isDeepOrUnlisted = relative.split('/').length > 2 || !shallowKeys.has(relKey)
        if (isDeepOrUnlisted && !rememberedKeys.has(`rel:${relKey}`)) {
          if (nextRemembered.length >= MAX_REMEMBERED_REPOSITORIES) {
            truncated = true
            break
          }
          rememberedKeys.add(`rel:${relKey}`)
          nextRemembered.push(relative)
          mutated = true
        }
        if (!knownKeys.has(relKey)) {
          knownKeys.add(relKey)
          added.push(api.join(record.path, ...relative.split('/')))
        }
      }

      if (mutated) {
        record.rememberedRepositories = nextRemembered
        await this.repositories.rescan(record.path, this.scanRequest(record))
        this.changed()
      } else if (await this.repositories.rescan(record.path, this.scanRequest(record))) {
        this.notify()
      }

      return {
        project: this.toProject(record),
        scannedDirs: discovery.scannedDirs,
        maxDirs: discovery.maxDirs,
        maxDepth: discovery.maxDepth,
        added,
        foundCount: discovery.repositories.length,
        truncated,
        cancelled: false,
      }
    } finally {
      if (this.activeDeepScans.get(projectKey)?.scanId === scanId) {
        this.activeDeepScans.delete(projectKey)
      }
      options?.onProgress?.({ ...lastProgress, done: true })
    }
  }

  /** Cancels an active deep repository scan for `record`, optionally matching `scanId`. */
  cancelDeepScan(record: ProjectRecord, scanId?: string): { cancelled: boolean } {
    const projectKey = this.key(record.path)
    const active = this.activeDeepScans.get(projectKey)
    if (!active) return { cancelled: false }
    if (scanId && active.scanId !== scanId) return { cancelled: false }
    active.controller.abort()
    return { cancelled: true }
  }

  /**
   * Validates and persists a manually chosen Git repository located inside `record.path` or one
   * of its associated `record.folders`. Enforces realpath containment and Git root verification.
   */
  async addRepository(
    record: ProjectRecord,
    repositoryPath: string,
  ): Promise<ProjectAddRepositoryResult> {
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const canonicalRepo = await this.resolveDirectory(repositoryPath)
    const canonicalPrimary = await canonicalizePath(
      record.path,
      this.deps.platform,
      this.realpath,
    ).catch(() => api.resolve(record.path))

    if (samePath(canonicalRepo, canonicalPrimary, this.deps.platform)) {
      if (!(await isInRepository(canonicalRepo, this.deps.platform))) {
        throw invalidParams(t('project.repositoryNotGit', { path: repositoryPath }))
      }
      if (await this.repositories.rescan(record.path, this.scanRequest(record))) this.notify()
      return { project: this.toProject(record), repositoryPath: record.path, alreadyPresent: true }
    }

    if (isInside(canonicalRepo, canonicalPrimary, this.deps.platform)) {
      const kind = await gitEntry(canonicalRepo)
      if (kind === null) {
        throw invalidParams(t('project.repositoryNotGit', { path: repositoryPath }))
      }
      const relative = normalizeRepositoryPath(api.relative(canonicalPrimary, canonicalRepo))
      if (relative === null) {
        throw invalidParams(t('project.repositoryOutsideProject', { path: repositoryPath }))
      }
      const relKey = this.deps.platform === 'win32' ? relative.toLowerCase() : relative
      const displayPath = api.join(record.path, ...relative.split('/'))

      const beforeScan = await this.repositories.get(record.path, this.scanRequest(record))
      const alreadyPresent =
        beforeScan.discovery.repositories.some(
          (entry) => (this.deps.platform === 'win32' ? entry.toLowerCase() : entry) === relKey,
        ) ||
        beforeScan.remembered.inProject.some(
          (entry) => (this.deps.platform === 'win32' ? entry.toLowerCase() : entry) === relKey,
        )

      let mutated = false
      // Restoring a previously ignored repository ensures the user's explicit selection appears immediately.
      if (record.ignoreRepositories?.length) {
        const keptIgnore = record.ignoreRepositories.filter(
          (entry) => (this.deps.platform === 'win32' ? entry.toLowerCase() : entry) !== relKey,
        )
        if (keptIgnore.length !== record.ignoreRepositories.length) {
          if (keptIgnore.length > 0) record.ignoreRepositories = keptIgnore
          else delete record.ignoreRepositories
          mutated = true
        }
      }

      const coveredByShallow =
        relative.split('/').length <= 2 &&
        beforeScan.discovery.repositories.some(
          (entry) => (this.deps.platform === 'win32' ? entry.toLowerCase() : entry) === relKey,
        )

      const existingRemembered = record.rememberedRepositories ?? []
      const alreadyRemembered = existingRemembered.some((entry) => {
        const normalized = normalizeRepositoryPath(entry)
        return (
          normalized !== null &&
          (this.deps.platform === 'win32' ? normalized.toLowerCase() : normalized) === relKey
        )
      })

      if (!coveredByShallow && !alreadyRemembered) {
        if (existingRemembered.length >= MAX_REMEMBERED_REPOSITORIES) {
          throw invalidParams(
            t('project.tooManyRepositories', { max: MAX_REMEMBERED_REPOSITORIES }),
          )
        }
        record.rememberedRepositories = [...existingRemembered, relative]
        mutated = true
      }

      if (mutated) {
        await this.repositories.rescan(record.path, this.scanRequest(record))
        this.changed()
      } else if (await this.repositories.rescan(record.path, this.scanRequest(record))) {
        this.notify()
      }
      return {
        project: this.toProject(record),
        repositoryPath: displayPath,
        alreadyPresent,
      }
    }

    for (const folder of record.folders ?? []) {
      const canonicalFolder = await canonicalizePath(
        folder,
        this.deps.platform,
        this.realpath,
      ).catch(() => api.resolve(folder))
      if (samePath(canonicalRepo, canonicalFolder, this.deps.platform)) {
        if (!(await isInRepository(canonicalRepo, this.deps.platform))) {
          throw invalidParams(t('project.repositoryNotGit', { path: repositoryPath }))
        }
        if (await this.repositories.rescan(record.path, this.scanRequest(record))) this.notify()
        return { project: this.toProject(record), repositoryPath: folder, alreadyPresent: true }
      }
      if (!isInside(canonicalRepo, canonicalFolder, this.deps.platform)) continue
      const kind = await gitEntry(canonicalRepo)
      if (kind === null) {
        throw invalidParams(t('project.repositoryNotGit', { path: repositoryPath }))
      }
      const relInFolder = normalizeRepositoryPath(api.relative(canonicalFolder, canonicalRepo))
      if (relInFolder === null) continue
      const displayPath = api.join(folder, ...relInFolder.split('/'))
      const targetKey = this.key(displayPath)

      const beforeScan = await this.repositories.get(record.path, this.scanRequest(record))
      const alreadyPresent = beforeScan.remembered.inFolders.some(
        (entry) => this.key(entry) === targetKey,
      )
      const existingRemembered = record.rememberedRepositories ?? []
      const alreadyRemembered = existingRemembered.some(
        (entry) => isAbsolutePath(entry, this.deps.platform) && this.key(entry) === targetKey,
      )

      if (!alreadyRemembered) {
        if (existingRemembered.length >= MAX_REMEMBERED_REPOSITORIES) {
          throw invalidParams(
            t('project.tooManyRepositories', { max: MAX_REMEMBERED_REPOSITORIES }),
          )
        }
        record.rememberedRepositories = [...existingRemembered, displayPath]
        await this.repositories.rescan(record.path, this.scanRequest(record))
        this.changed()
      } else if (await this.repositories.rescan(record.path, this.scanRequest(record))) {
        this.notify()
      }

      return {
        project: this.toProject(record),
        repositoryPath: displayPath,
        alreadyPresent,
      }
    }

    throw invalidParams(t('project.repositoryOutsideProject', { path: repositoryPath }))
  }

  /**
   * The project a repository found inside its folder belongs to. Only a found or remembered
   * repository's own folder matches, never a subfolder inside it or a folder that is no repository.
   */
  async matchRepository(value: string): Promise<ProjectRecord | undefined> {
    if (!isAbsolutePath(value, this.deps.platform)) return undefined
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const key = this.key(value)
    for (const record of this.records) {
      const hasRemembered = (record.rememberedRepositories?.length ?? 0) > 0
      if (isInside(value, record.path, this.deps.platform)) {
        const depth = api.relative(record.path, value).split(/[\\/]/).length
        if (depth > 2 && !hasRemembered) continue
        const scan = await this.repositories.get(record.path, this.scanRequest(record))
        const found = [...scan.discovery.repositories, ...scan.remembered.inProject].some(
          (relative) => this.key(api.join(record.path, ...relative.split('/'))) === key,
        )
        if (found) return record
        continue
      }
      if (
        hasRemembered &&
        record.folders?.some((folder) => isInside(value, folder, this.deps.platform))
      ) {
        const scan = await this.repositories.get(record.path, this.scanRequest(record))
        if (scan.remembered.inFolders.some((folder) => this.key(folder) === key)) return record
      }
    }
    return undefined
  }

  /** 返回所有包含 `value` 作为已发现或已记住子仓库的已注册项目记录，用于检测多项目归属冲突。 */
  async matchRepositories(value: string): Promise<ProjectRecord[]> {
    if (!isAbsolutePath(value, this.deps.platform)) return []
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const key = this.key(value)
    const matched: ProjectRecord[] = []
    for (const record of this.records) {
      const hasRemembered = (record.rememberedRepositories?.length ?? 0) > 0
      if (isInside(value, record.path, this.deps.platform)) {
        const depth = api.relative(record.path, value).split(/[\\/]/).length
        if (depth > 2 && !hasRemembered) continue
        const scan = await this.repositories.get(record.path, this.scanRequest(record))
        const found = [...scan.discovery.repositories, ...scan.remembered.inProject].some(
          (relative) => this.key(api.join(record.path, ...relative.split('/'))) === key,
        )
        if (found) matched.push(record)
        continue
      }
      if (
        hasRemembered &&
        record.folders?.some((folder) => isInside(value, folder, this.deps.platform))
      ) {
        const scan = await this.repositories.get(record.path, this.scanRequest(record))
        if (scan.remembered.inFolders.some((folder) => this.key(folder) === key)) {
          matched.push(record)
        }
      }
    }
    return matched
  }

  /**
   * The project a canonical folder may be opened for: one of its own folders, or a repository
   * found inside its folder. Throws `not_found` for any other folder.
   */
  async matchOpen(value: string): Promise<ProjectRecord> {
    const record = this.find(value) ?? (await this.matchRepository(value))
    if (!record) throw notFound(t('project.noProject', { path: value }))
    return record
  }

  /** The user's order once they moved a project, the latest opened first until then. */
  private ordered(): ProjectRecord[] {
    if (!this.records.some((record) => record.order !== undefined)) {
      return [...this.records].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
    }
    // A record without a place, such as one an older version added, goes after the others.
    return [...this.records].sort(
      (a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.addedAt - b.addedAt,
    )
  }

  /** The No project group, which holds the sessions started without a project. */
  noProject(snapshot?: ProjectActivitySnapshot): NoProject {
    const effectiveSnapshot = snapshot ?? this.activityLookup?.()
    const lastActivityAt = effectiveSnapshot?.noProject ?? 0
    if (effectiveSnapshot) this.lastEmittedNoProjectActivity = lastActivityAt
    return {
      pinnedAt: this.noProjectPinnedAt ?? null,
      ...(this.noProjectPinnedAt !== undefined && this.noProjectPinScope === 'sidebar'
        ? { pinScope: 'sidebar' as const }
        : {}),
      sidebarPins: true as const,
      ...(lastActivityAt > 0 ? { lastActivityAt } : {}),
      sessionSort: this.noProjectSessionSort ?? 'activity',
      ...(this.noProjectSessionOrder && this.noProjectSessionOrder.length > 0
        ? { sessionOrder: [...this.noProjectSessionOrder] }
        : {}),
      pinnedSessionSort: this.pinnedSessionSort ?? 'pin',
      ...(this.pinnedSessionOrder && this.pinnedSessionOrder.length > 0
        ? { pinnedSessionOrder: [...this.pinnedSessionOrder] }
        : {}),
      pinnedProjectSort: this.pinnedProjectSort ?? 'custom',
      pinnedProjectOrder:
        this.pinnedProjectOrder && this.pinnedProjectOrder.length > 0
          ? [...this.pinnedProjectOrder]
          : null,
      ...(this.pinnedBotOrder && this.pinnedBotOrder.length > 0
        ? { pinnedBotOrder: [...this.pinnedBotOrder] }
        : {}),
      ...(this.deps.moves?.length ? { folderMoves: [...this.deps.moves] } : {}),
    }
  }

  /** All folders associated with a project record, primary folder first. */
  foldersOf(record: ProjectRecord): string[] {
    return record.folders && record.folders.length > 0
      ? [record.path, ...record.folders]
      : [record.path]
  }

  /** All folders across every registered project (primary + additional), deduplicated. */
  paths(): string[] {
    const out = new Map<string, string>()
    for (const record of this.records) {
      for (const folder of this.foldersOf(record)) {
        const key = this.key(folder)
        if (!out.has(key)) out.set(key, folder)
      }
    }
    return [...out.values()]
  }

  /**
   * All folders a terminal may open in directly: every registered project folder (primary and
   * added) plus every currently discovered nested repository root, deduplicated.
   */
  terminalPaths(): string[] {
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const out = new Map<string, string>()
    const add = (folder: string): void => {
      const key = this.key(folder)
      if (!out.has(key)) out.set(key, folder)
    }
    for (const record of this.records) {
      for (const folder of this.foldersOf(record)) add(folder)
      const scan = this.repositories.peek(record.path, this.scanRequest(record))
      if (!scan) continue
      for (const relative of [...scan.discovery.repositories, ...scan.remembered.inProject]) {
        add(api.join(record.path, ...relative.split('/')))
      }
      for (const folder of scan.remembered.inFolders) {
        add(folder)
      }
    }
    return [...out.values()]
  }

  /** Matches a project strictly by its primary path. */
  findPrimary(value: string): ProjectRecord | undefined {
    const key = this.folderKey(value)
    return this.records.find((record) => this.folderKey(record.path) === key)
  }

  /** Matches a project by its primary path, mapped drive path, or associated source folders. */
  find(value: string): ProjectRecord | undefined {
    const key = this.folderKey(value)
    return (
      this.records.find(
        (r) => this.folderKey(r.path) === key || (!!r.drivePath && this.key(r.drivePath) === key),
      ) ??
      this.records.find((record) => record.folders?.some((item) => this.folderKey(item) === key))
    )
  }

  /**
   * The canonical path of an existing folder, for any request that names one. Rejects
   * relative paths, missing paths and files with `invalid_params`. Coalesces identical
   * in-flight resolutions so bursts (such as `media.open`) do not flood libuv `realpath`/`stat`.
   */
  resolveDirectory(value: string): Promise<string> {
    if (!isAbsolutePath(value, this.deps.platform)) {
      return Promise.reject(invalidParams(t('project.notAbsolute')))
    }
    const existing = this.inFlightResolve.get(value)
    if (existing) return existing
    const pending = (async (): Promise<string> => {
      let canonical: string
      try {
        canonical = await canonicalizePath(value, this.deps.platform, this.realpath)
      } catch {
        throw invalidParams(t('project.notExist', { path: value }))
      }
      if (!(await this.isDirectory(canonical)))
        throw invalidParams(t('project.notFolder', { path: value }))
      await this.identity.recheck(value, canonical, this.records.flatMap(this.foldersOf, this))
      return canonical
    })().finally(() => {
      if (this.inFlightResolve.get(value) === pending) {
        this.inFlightResolve.delete(value)
      }
    })
    this.inFlightResolve.set(value, pending)
    return pending
  }

  /** The projects that have the folder as an extra one, when no project has it as its own. */
  private extraOwners(canonical: string): ProjectRecord[] {
    if (this.findPrimary(canonical)) return []
    const key = this.folderKey(canonical)
    return this.records.filter((record) =>
      record.folders?.some((item) => this.folderKey(item) === key),
    )
  }

  /**
   * The projects a canonical folder is an extra one of, the last opened first, when the own folder
   * of each of them is gone. Empty as soon as one still has its folder, or may only not reach it.
   */
  async lostOwners(canonical: string): Promise<ProjectRecord[]> {
    const owners = this.extraOwners(canonical)
    const gone = this.deps.folderGone ?? ((folder) => folderGone(folder, this.deps.platform))
    const lost = await Promise.all(owners.map((owner) => gone(owner.path)))
    if (lost.includes(false)) return []
    return owners.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
  }

  /** The project whose own folder is `own`, when it has the canonical folder too. */
  private projectWithin(own: string | undefined, canonical: string): ProjectRecord | undefined {
    const record = own === undefined ? undefined : this.findPrimary(own)
    const key = this.folderKey(canonical)
    return record && this.foldersOf(record).some((folder) => this.folderKey(folder) === key)
      ? record
      : undefined
  }

  /** The project a canonical folder opens; of several that share it, one that has its own folder. */
  private async projectToOpen(canonical: string): Promise<ProjectRecord | undefined> {
    const owners = this.extraOwners(canonical)
    if (owners.length > 1) {
      const there = await Promise.all(owners.map((owner) => this.isDirectory(owner.path)))
      const usable = owners[there.indexOf(true)]
      if (usable) return usable
    }
    return this.find(canonical)
  }

  /**
   * Adds a folder, or marks the project that has it (as its own or an extra folder) as opened now.
   * With `own`, as when someone opens the folder as a project, one that is only an extra folder of
   * others becomes a project too, and they keep it. Those that all lost their own folder still
   * open instead, unless `asNew`, since the folder may be where theirs went. `within` names the
   * project to open when several have the folder, by its own.
   */
  async add(value: string, options?: OpenOptions & { drivePath?: string }): Promise<Project> {
    let trimmedName: string | undefined
    if (options?.name !== undefined) {
      trimmedName = options.name.trim()
      if (trimmedName.length > PROJECT_NAME_MAX) {
        throw invalidParams(t('project.nameTooLong', { max: PROJECT_NAME_MAX }))
      }
    }
    const canonical = await this.resolveDirectory(value)
    // One at a time for a folder, so the next finds the project this one makes.
    const record = await this.adding.run(this.key(canonical), async () => {
      const project = await this.openOrCreate(canonical, trimmedName, options)
      const drive = mappedDrivePath(options?.drivePath ?? value, canonical, this.deps.platform)
      if (drive && this.key(project.path) === this.key(canonical)) project.drivePath = drive
      return project
    })
    this.missing.set(this.key(canonical), false)
    await this.scan([record])
    this.changed()
    return this.toProject(record)
  }

  private async openOrCreate(
    canonical: string,
    trimmedName: string | undefined,
    { own, asNew, within }: OpenOptions = {},
  ): Promise<ProjectRecord> {
    const alone = own && (asNew || (await this.lostOwners(canonical)).length === 0)
    const existing = alone
      ? this.findPrimary(canonical)
      : (this.projectWithin(within, canonical) ?? (await this.projectToOpen(canonical)))
    if (existing) {
      const wasArchived = existing.archivedAt !== undefined
      existing.lastOpenedAt = this.now()
      // Re-opening an archived project restores it to the sidebar while keeping its settings.
      delete existing.archivedAt
      if (wasArchived && trimmedName !== undefined && trimmedName !== '') {
        const fallback = folderName(existing.path, this.deps.platform)
        if (trimmedName === fallback) {
          existing.name = fallback
          delete existing.customName
        } else {
          existing.name = trimmedName
          existing.customName = true
        }
      }
      return existing
    }
    this.deps.checkFolder?.(canonical)
    const now = this.now()
    const places = this.records.flatMap((record) => record.order ?? [])
    const fallback = folderName(canonical, this.deps.platform)
    const useCustom = trimmedName !== undefined && trimmedName !== '' && trimmedName !== fallback
    const created: ProjectRecord = {
      path: canonical,
      name: useCustom ? trimmedName! : fallback,
      ...(useCustom ? { customName: true } : {}),
      addedAt: now,
      lastOpenedAt: now,
      // Once the user has an order, a new project goes to its end.
      ...(places.length > 0 ? { order: Math.max(...places) + 1 } : {}),
    }
    this.records.push(created)
    return created
  }

  /** The projects as they are stored, archived ones too. */
  known(): { path: string; name: string; folders?: string[] }[] {
    return this.records.map(({ path, name, folders }) => ({
      path,
      name,
      ...(folders ? { folders } : {}),
    }))
  }

  /** Throws when a folder may not be a project's, as adding it would. */
  assertAllowed(canonical: string): void {
    this.deps.checkFolder?.(canonical)
  }

  /** The stored project for a primary path that may no longer exist, matched without realpath. */
  matchPrimary(value: string): ProjectRecord {
    return this.match(value, true)
  }

  /** The stored project for a path (primary or additional) that may no longer exist. */
  match(value: string, primaryOnly = false): ProjectRecord {
    if (!isAbsolutePath(value, this.deps.platform)) {
      throw invalidParams('path must be an absolute path')
    }
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const resolved = api.resolve(value)
    const record = primaryOnly ? this.findPrimary(resolved) : this.find(resolved)
    if (!record) throw notFound(t('project.noProject', { path: value }))
    return record
  }

  /** Whether the canonical folder `target`, which a link in the folder `root` leads to, can join its project. */
  linkFolderAdd(root: string, target: string): LinkFolderAdd {
    const record = this.find(root)
    if (!record) return { state: 'no-project' }
    const { platform } = this.deps
    const within = this.foldersOf(record).find(
      (folder) => samePath(target, folder, platform) || isInside(target, folder, platform),
    )
    if (within !== undefined) return { state: 'added', within }
    try {
      this.deps.checkFolder?.(target)
    } catch {
      return { state: 'restricted' }
    }
    return { state: 'ok' }
  }

  /**
   * Updates a project's display name and/or associated source folders.
   * Clearing `name` (empty or null) restores the primary folder basename.
   * `folders` must retain the primary folder and reject duplicates and invalid paths. Other
   * projects may have the same extra folder, or have it as their own.
   */
  async update(record: ProjectRecord, changes: ProjectUpdate): Promise<Project> {
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const primaryKey = this.key(record.path)
    let nextFolders: string[] | undefined
    const nextMissing = new Map<string, boolean>()

    if (changes.folders !== undefined) {
      if (changes.folders.length === 0) {
        throw invalidParams(t('project.atLeastOneFolder'))
      }
      if (changes.folders.length > MAX_PROJECT_FOLDERS) {
        throw invalidParams(`folders holds more than ${MAX_PROJECT_FOLDERS}`)
      }
      const existingByKey = new Map<string, string>(
        this.foldersOf(record).map((folder) => [this.folderKey(folder), folder]),
      )
      const seen = new Set<string>()
      const resolvedList: string[] = []
      for (const raw of changes.folders) {
        if (!isAbsolutePath(raw, this.deps.platform)) {
          throw invalidParams(t('project.notAbsolute'))
        }
        const resolved = api.resolve(raw)
        const existing = existingByKey.get(this.folderKey(resolved))
        let canonical: string
        let isMissing = false
        try {
          canonical = await this.resolveDirectory(raw)
        } catch (error) {
          // Keep an already-associated folder that is currently unmounted/missing so renaming or
          // editing other folders still succeeds; newly added folders must exist on disk.
          if (existing !== undefined) {
            canonical = existing
            isMissing = true
          } else {
            throw error
          }
        }
        // A folder it has keeps the spelling stored, as through a link, which others name it by.
        if (existing && this.folderKey(canonical) === this.folderKey(existing)) canonical = existing
        const key = this.key(canonical)
        if (seen.has(key)) {
          throw invalidParams(t('project.duplicateFolder', { path: raw }))
        }
        if (existing === undefined) {
          this.deps.checkFolder?.(canonical)
          await changes.checkNewFolder?.(canonical)
        }
        seen.add(key)
        nextMissing.set(key, isMissing)
        resolvedList.push(canonical)
      }
      if (!seen.has(primaryKey)) {
        throw invalidParams(t('project.primaryFolderRequired'))
      }
      nextFolders = resolvedList.filter((folder) => this.key(folder) !== primaryKey)
    }

    let nextIgnore: string[] | undefined
    if (changes.ignoreRepositories !== undefined) {
      if (changes.ignoreRepositories.length > MAX_IGNORED_REPOSITORIES) {
        throw invalidParams(`ignoreRepositories holds more than ${MAX_IGNORED_REPOSITORIES}`)
      }
      const seen = new Set<string>()
      nextIgnore = []
      for (const raw of changes.ignoreRepositories) {
        const normalized = normalizeRepositoryPath(raw)
        if (normalized === null) {
          throw invalidParams(`ignoreRepositories holds an invalid path: ${raw.slice(0, 200)}`)
        }
        const key = this.deps.platform === 'win32' ? normalized.toLowerCase() : normalized
        if (seen.has(key)) continue
        seen.add(key)
        nextIgnore.push(normalized)
      }
    }

    let nextIcon: ProjectIcon | null | undefined
    let pendingImageDataUrl: string | null = null
    if (changes.icon !== undefined) {
      if (changes.icon === null) {
        nextIcon = null
      } else {
        const checked = validateProjectIcon(changes.icon)
        if (!checked.ok) throw invalidParams(checked.reason)
        if (checked.icon.kind === 'image') {
          if (checked.icon.dataUrl) {
            const prepared = prepareProjectIconImage(checked.icon.dataUrl)
            if (!prepared.ok) throw invalidParams(prepared.reason)
            pendingImageDataUrl = prepared.dataUrl
            nextIcon = { kind: 'image', value: prepared.fileName }
          } else {
            const sameAsCurrent =
              record.icon?.kind === 'image' && record.icon.value === checked.icon.value
            if (!this.iconDataUrls.has(checked.icon.value)) {
              const loaded = (await this.iconCache?.readDataUrl(checked.icon.value)) ?? null
              if (loaded) {
                this.iconDataUrls.set(checked.icon.value, loaded)
              } else if (!sameAsCurrent) {
                throw invalidParams('icon image file does not exist in cache')
              }
            }
            nextIcon = { kind: 'image', value: checked.icon.value }
          }
        } else {
          nextIcon = checked.icon
        }
      }
    }

    let nextScripts: ProjectScript[] | undefined
    if (changes.scripts !== undefined) {
      const checked = validateProjectScripts(changes.scripts)
      if (!checked.ok) throw invalidParams(checked.reason)
      nextScripts = checked.scripts
    }

    let nextGroupId: string | null | undefined
    if (changes.groupId !== undefined) {
      if (changes.groupId === null) {
        nextGroupId = null
      } else {
        if (!isValidProjectGroupId(changes.groupId)) {
          throw invalidParams('groupId is invalid')
        }
        if (!this.groups.some((group) => group.id === changes.groupId)) {
          throw notFound(t('project.noGroup'))
        }
        nextGroupId = changes.groupId
      }
    }

    let trimmedName: string | undefined
    if (changes.name !== undefined) {
      trimmedName = changes.name === null ? '' : changes.name.trim()
      if (trimmedName.length > PROJECT_NAME_MAX) {
        throw invalidParams(t('project.nameTooLong', { max: PROJECT_NAME_MAX }))
      }
    }

    if (pendingImageDataUrl !== null) {
      if (this.iconCache) {
        const saved = await this.iconCache.save(pendingImageDataUrl)
        if (!saved.ok) throw invalidParams(saved.reason)
        this.iconDataUrls.set(saved.fileName, saved.dataUrl)
        nextIcon = { kind: 'image', value: saved.fileName }
      } else if (nextIcon?.kind === 'image') {
        this.iconDataUrls.set(nextIcon.value, pendingImageDataUrl)
      }
    }

    if (trimmedName !== undefined) {
      const fallback = folderName(record.path, this.deps.platform)
      if (trimmedName === '' || trimmedName === fallback) {
        record.name = fallback
        delete record.customName
      } else {
        record.name = trimmedName
        record.customName = true
      }
    }

    const previousImageFile = record.icon?.kind === 'image' ? record.icon.value : null
    if (nextIcon !== undefined) {
      if (nextIcon === null) delete record.icon
      else record.icon = stripProjectIconDataUrl(nextIcon)
    }
    if (
      previousImageFile &&
      (record.icon?.kind !== 'image' || record.icon.value !== previousImageFile)
    ) {
      await this.cleanupUnusedIcon(previousImageFile)
    }

    if (nextFolders !== undefined) {
      for (const oldFolder of record.folders ?? []) {
        const oldKey = this.key(oldFolder)
        if (!nextMissing.has(oldKey)) this.missing.delete(oldKey)
      }
      for (const [key, isMissing] of nextMissing) {
        this.missing.set(key, isMissing)
      }
      if (nextFolders.length > 0) record.folders = nextFolders
      else delete record.folders
      // Drop remembered absolute repositories whose owning added folder was removed.
      if (record.rememberedRepositories?.length) {
        const keptRemembered = record.rememberedRepositories.filter((entry) => {
          if (normalizeRepositoryPath(entry) !== null) return true
          return (
            isAbsolutePath(entry, this.deps.platform) &&
            nextFolders.some((folder) => isInside(entry, folder, this.deps.platform))
          )
        })
        if (keptRemembered.length > 0) record.rememberedRepositories = keptRemembered
        else delete record.rememberedRepositories
      }
    }

    if (nextIgnore !== undefined) {
      if (nextIgnore.length > 0) record.ignoreRepositories = nextIgnore
      else delete record.ignoreRepositories
    }

    if (nextScripts !== undefined) {
      if (nextScripts.length > 0) record.scripts = nextScripts.map((script) => ({ ...script }))
      else delete record.scripts
    }

    if (nextGroupId !== undefined) {
      if (nextGroupId === null) delete record.groupId
      else record.groupId = nextGroupId
    }

    await this.scan([record])
    this.changed()
    return this.toProject(record)
  }

  /** How the project names and prepares its sessions' worktrees, with the defaults filled in. */
  worktreeSettings(value: string): ProjectWorktreeSettings {
    const stored = this.find(value)?.worktree ?? {}
    const { defaultWorkspace: storedDefault, ...rest } = stored
    return {
      ...DEFAULT_WORKTREE_SETTINGS,
      ...rest,
      copy: [...(stored.copy ?? [])],
      ...(stored.repositories === 'all'
        ? { repositories: 'all' as const }
        : Array.isArray(stored.repositories)
          ? { repositories: [...stored.repositories] }
          : {}),
      ...(storedDefault === 'local' || storedDefault === 'worktree'
        ? { defaultWorkspace: storedDefault }
        : {}),
      botsOnCurrentBranch: stored.botsOnCurrentBranch === true,
      setupMinutes: stored.setupMinutes ?? DEFAULT_SETUP_MINUTES,
    }
  }

  /** Stores only what differs from the defaults; a project that is not listed is refused. */
  setWorktreeSettings(value: string, settings: ProjectWorktreeSettings): void {
    const record = this.find(value)
    if (!record) throw notFound(t('project.noProject', { path: value }))
    const differs: Partial<ProjectWorktreeSettings> = {}
    for (const key of Object.keys(DEFAULT_WORKTREE_SETTINGS) as (keyof ProjectWorktreeSettings)[]) {
      if (JSON.stringify(settings[key]) !== JSON.stringify(DEFAULT_WORKTREE_SETTINGS[key])) {
        Object.assign(differs, { [key]: settings[key] })
      }
    }
    if (settings.repositories !== undefined) {
      differs.repositories = settings.repositories === 'all' ? 'all' : [...settings.repositories]
    }
    if (settings.defaultWorkspace === 'local' || settings.defaultWorkspace === 'worktree') {
      differs.defaultWorkspace = settings.defaultWorkspace
    }
    // A client that does not know these settings leaves them out, which must not change them.
    if (settings.botsOnCurrentBranch ?? record.worktree?.botsOnCurrentBranch) {
      differs.botsOnCurrentBranch = true
    }
    const minutes = settings.setupMinutes ?? record.worktree?.setupMinutes
    if (minutes !== undefined && minutes !== DEFAULT_SETUP_MINUTES) differs.setupMinutes = minutes
    if (Object.keys(differs).length > 0) record.worktree = differs
    else delete record.worktree
    this.changed()
  }

  /** Changes only the settings given, and gives them all as they are then. */
  updateWorktreeSettings(
    value: string,
    changes: Partial<ProjectWorktreeSettings>,
  ): ProjectWorktreeSettings {
    this.setWorktreeSettings(value, { ...this.worktreeSettings(value), ...changes })
    return this.worktreeSettings(value)
  }

  /** Scans common logo and favicon paths inside the project's primary folder. */
  detectIcons(record: ProjectRecord): Promise<DetectedProjectIcon[]> {
    return detectProjectIcons(record.path, this.deps.platform, { realpath: this.realpath })
  }

  remove(record: ProjectRecord): void {
    const previousImageFile = record.icon?.kind === 'image' ? record.icon.value : null
    this.cancelDeepScan(record)
    this.records = this.records.filter((item) => item !== record)
    this.removePinnedProjectOrderEntry(record.path)
    this.repositories.forget(record.path)
    for (const folder of this.foldersOf(record)) {
      this.missing.delete(this.key(folder))
    }
    if (previousImageFile) void this.cleanupUnusedIcon(previousImageFile)
    this.changed()
  }

  noteBotWorkspacesSorted(): void {
    this.botWorkspacesSorted = true
    this.changed()
  }

  /** Hides a project from the sidebar while keeping its record, settings and history. */
  archive(record: ProjectRecord): Project {
    if (record.archivedAt !== undefined) return this.toProject(record)
    delete record.pinnedAt
    delete record.pinScope
    this.removePinnedProjectOrderEntry(record.path)
    record.archivedAt = this.now()
    this.changed()
    return this.toProject(record)
  }

  /** Restores an archived project back to the sidebar. */
  unarchive(record: ProjectRecord): Project {
    if (record.archivedAt === undefined) return this.toProject(record)
    delete record.archivedAt
    record.lastOpenedAt = this.now()
    this.changed()
    return this.toProject(record)
  }

  touch(record: ProjectRecord): void {
    record.lastOpenedAt = this.now()
    this.changed()
  }

  pin(record: ProjectRecord, pinned: boolean, scope: HostPinScope = 'global'): void {
    if (pinned && record.archivedAt !== undefined) return
    if (!pinned) {
      if (record.pinnedAt === undefined && record.pinScope === undefined) return
      delete record.pinnedAt
      delete record.pinScope
      this.removePinnedProjectOrderEntry(record.path)
      this.changed()
      return
    }
    const nextScope: 'sidebar' | undefined = scope === 'sidebar' ? 'sidebar' : undefined
    if (record.pinnedAt !== undefined && record.pinScope === nextScope) return
    record.pinnedAt = this.now()
    if (nextScope === 'sidebar') record.pinScope = 'sidebar'
    else delete record.pinScope
    this.appendPinnedProjectOrderEntry(record.path)
    this.changed()
  }

  /**
   * Puts a project just before `before`, or last with null; every project then has a place.
   * When `groupId` is provided, atomically assigns (string) or clears (null) the project's group.
   */
  move(record: ProjectRecord, before: ProjectRecord | null, groupId?: string | null): void {
    if (before === record) throw invalidParams(t('project.moveBeforeItself'))
    if (groupId !== undefined && groupId !== null) {
      if (!isValidProjectGroupId(groupId)) throw invalidParams('groupId is invalid')
      if (!this.groups.some((group) => group.id === groupId)) {
        throw notFound(t('project.noGroup'))
      }
    }
    if (groupId === null) delete record.groupId
    else if (groupId !== undefined) record.groupId = groupId
    const ordered = this.ordered().filter((item) => item !== record)
    ordered.splice(before ? ordered.indexOf(before) : ordered.length, 0, record)
    for (const [index, item] of ordered.entries()) item.order = index
    this.changed()
  }

  /** Named sidebar project groups on this host, ordered by display position. */
  listGroups(): ProjectGroup[] {
    return this.groups.map((group) => ({ ...group }))
  }

  private validateGroupNameOrThrow(raw: string): string {
    const checked = validateProjectGroupName(raw)
    if (!checked.ok) {
      if (checked.reason === 'too_long') {
        throw invalidParams(t('project.groupNameTooLong', { max: MAX_PROJECT_GROUP_NAME }))
      }
      throw invalidParams(t('project.groupNameEmpty'))
    }
    return checked.name
  }

  /** Creates a new named project group appended at the end of the host's group list. */
  createGroup(rawName: string): ProjectGroup {
    const name = this.validateGroupNameOrThrow(rawName)
    if (this.groups.length >= MAX_PROJECT_GROUPS) {
      throw invalidParams(t('project.tooManyGroups', { max: MAX_PROJECT_GROUPS }))
    }
    const created: ProjectGroup = {
      id: randomUUID(),
      name,
      order: this.groups.length,
    }
    this.groups.push(created)
    this.changed()
    return { ...created }
  }

  /** Finds a group matching `rawName` (NFC, trimmed, case-insensitive) or creates it. */
  ensureGroupByName(rawName: string): ProjectGroup {
    const name = this.validateGroupNameOrThrow(rawName)
    const key = normalizeProjectGroupNameKey(name)
    const existing = this.groups.find((group) => normalizeProjectGroupNameKey(group.name) === key)
    if (existing) return { ...existing }
    return this.createGroup(name)
  }

  /** Renames an existing project group. */
  renameGroup(id: string, rawName: string): ProjectGroup {
    const target = this.groups.find((group) => group.id === id)
    if (!target) throw notFound(t('project.noGroup'))
    const name = this.validateGroupNameOrThrow(rawName)
    if (target.name !== name) {
      target.name = name
      this.changed()
    }
    return { ...target }
  }

  /**
   * Dissolves an existing project group without deleting or archiving any project inside it:
   * every member project returns cleanly to top-level (ungrouped).
   */
  deleteGroup(id: string): void {
    const exists = this.groups.some((group) => group.id === id)
    if (!exists) throw notFound(t('project.noGroup'))
    this.groups = this.groups
      .filter((group) => group.id !== id)
      .map((group, index) => ({ ...group, order: index }))
    for (const record of this.records) {
      if (record.groupId === id) delete record.groupId
    }
    this.removePinnedProjectOrderEntry(projectGroupCollapseKey(null, id))
    this.changed()
  }

  /** Pins or unpins a project group globally in the top Pinned section. */
  pinGroup(id: string, pinned: boolean, pinnedAt?: number): ProjectGroup {
    const target = this.groups.find((group) => group.id === id)
    if (!target) throw notFound(t('project.noGroup'))
    const key = projectGroupCollapseKey(null, id)
    if (pinned) {
      const next = pinnedAt ?? this.now()
      if (target.pinnedAt === undefined || (pinnedAt !== undefined && target.pinnedAt !== next)) {
        target.pinnedAt = next
        this.appendPinnedProjectOrderEntry(key)
        this.changed()
      }
    } else if (target.pinnedAt !== undefined) {
      delete target.pinnedAt
      this.removePinnedProjectOrderEntry(key)
      this.changed()
    }
    return { ...target }
  }

  /** Saves a new display order for the host's project groups. */
  reorderGroups(ids: readonly string[]): ProjectGroup[] {
    const next = normalizeReorderedGroups(this.groups, ids)
    const changed =
      next.length !== this.groups.length ||
      next.some((group, index) => group.id !== this.groups[index]?.id || group.order !== index)
    if (changed) {
      this.groups = next
      this.changed()
    }
    return this.listGroups()
  }

  pinNoProject(pinned: boolean, scope: HostPinScope = 'global'): void {
    if (!pinned) {
      if (this.noProjectPinnedAt === undefined && this.noProjectPinScope === undefined) return
      this.noProjectPinnedAt = undefined
      this.noProjectPinScope = undefined
      this.removePinnedProjectOrderEntry(PINNED_NO_PROJECT_KEY)
      this.changed()
      return
    }
    const nextScope: 'sidebar' | undefined = scope === 'sidebar' ? 'sidebar' : undefined
    if (this.noProjectPinnedAt !== undefined && this.noProjectPinScope === nextScope) return
    this.noProjectPinnedAt = this.now()
    this.noProjectPinScope = nextScope
    this.appendPinnedProjectOrderEntry(PINNED_NO_PROJECT_KEY)
    this.changed()
  }

  /** Saves the user's custom order for pinned projects and No project groups. */
  setPinnedProjectOrder(order: readonly string[]): void {
    const normalized = this.normalizePinnedProjectOrder(order)
    const nextOrder = normalized.length > 0 ? normalized : undefined
    if (sameOrder(this.pinnedProjectOrder, nextOrder)) return
    this.pinnedProjectOrder = nextOrder
    this.changed()
  }

  /** Updates how Pinned sorts pinned projects, optionally saving a custom folder order. */
  setPinnedProjectSort(sort: PinnedProjectSortMode, order?: readonly string[]): void {
    const nextSort = sort === 'custom' ? undefined : sort
    const nextOrder =
      order !== undefined
        ? (() => {
            const normalized = this.normalizePinnedProjectOrder(order)
            return normalized.length > 0 ? normalized : undefined
          })()
        : this.pinnedProjectOrder
    if (this.pinnedProjectSort === nextSort && sameOrder(this.pinnedProjectOrder, nextOrder)) {
      return
    }
    this.pinnedProjectSort = nextSort
    this.pinnedProjectOrder = nextOrder
    this.changed()
  }

  /** Saves the user's custom order for pinned Bots and Bot groups. */
  setPinnedBotOrder(order: readonly string[]): void {
    const normalized = normalizeBoundedOrder(order, MAX_PINNED_BOT_ORDER)
    const nextOrder = normalized.length > 0 ? normalized : undefined
    if (sameOrder(this.pinnedBotOrder, nextOrder)) return
    this.pinnedBotOrder = nextOrder
    this.changed()
  }

  /** Has the pinned projects of other hosts follow the moves made there, each once. */
  followMoves(moves: readonly ProjectFolderMove[]): void {
    const fresh = newMoves(moves, this.followedMoves)
    if (fresh.length === 0) return
    for (const move of fresh) {
      const next = this.pinnedProjectOrder?.map((entry) => moveClientPath(entry, move) ?? entry)
      this.pinnedProjectOrder = next && [...new Set(next)]
    }
    this.followedMoves = [...this.followedMoves, ...fresh.map(({ id }) => id)]
    this.changed()
  }

  private canonicalPinnedOrderEntry(entry: string): string {
    if (isSpecialPinnedKey(entry)) return entry
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const resolved = isAbsolutePath(entry, this.deps.platform) ? api.resolve(entry) : entry
    return this.findPrimary(resolved)?.path ?? resolved
  }

  private pinnedOrderKey(entry: string): string {
    return isSpecialPinnedKey(entry) ? entry : this.key(entry)
  }

  private normalizePinnedProjectOrder(order: readonly string[]): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const raw of order) {
      if (!raw) continue
      const entry = this.canonicalPinnedOrderEntry(raw)
      const dedupKey = this.pinnedOrderKey(entry)
      if (seen.has(dedupKey)) continue
      seen.add(dedupKey)
      out.push(entry)
      if (out.length >= MAX_PINNED_PROJECT_ORDER) break
    }
    return out
  }

  private appendPinnedProjectOrderEntry(entry: string): void {
    if (!this.pinnedProjectOrder || this.pinnedProjectOrder.length === 0) return
    const target = this.pinnedOrderKey(entry)
    const next = this.pinnedProjectOrder.filter((item) => this.pinnedOrderKey(item) !== target)
    next.push(entry)
    this.pinnedProjectOrder = next.slice(-MAX_PINNED_PROJECT_ORDER)
  }

  private removePinnedProjectOrderEntry(entry: string): void {
    if (!this.pinnedProjectOrder || this.pinnedProjectOrder.length === 0) return
    const target = this.pinnedOrderKey(entry)
    const next = this.pinnedProjectOrder.filter((item) => this.pinnedOrderKey(item) !== target)
    this.pinnedProjectOrder = next.length > 0 ? next : undefined
  }

  /** Updates how a project orders its sessions and tasks, optionally saving a custom row order. */
  setSessionSort(record: ProjectRecord, sort: SessionSortMode, order?: readonly string[]): void {
    const nextSort = sort === 'activity' ? undefined : sort
    const nextOrder = order !== undefined ? normalizeOrder(order) : record.sessionOrder
    if (record.sessionSort === nextSort && sameOrder(record.sessionOrder, nextOrder)) return
    if (nextSort === undefined) delete record.sessionSort
    else record.sessionSort = nextSort
    if (!nextOrder || nextOrder.length === 0) delete record.sessionOrder
    else record.sessionOrder = nextOrder
    this.changed()
  }

  /** Updates how the No project group orders its sessions, optionally saving a custom row order. */
  setNoProjectSessionSort(sort: SessionSortMode, order?: readonly string[]): void {
    const nextSort = sort === 'activity' ? undefined : sort
    const nextOrder = order !== undefined ? normalizeOrder(order) : this.noProjectSessionOrder
    if (
      this.noProjectSessionSort === nextSort &&
      sameOrder(this.noProjectSessionOrder, nextOrder)
    ) {
      return
    }
    this.noProjectSessionSort = nextSort
    this.noProjectSessionOrder = nextOrder && nextOrder.length > 0 ? nextOrder : undefined
    this.changed()
  }

  /** Updates how the Pinned group orders its sessions and tasks, optionally saving a custom row order. */
  setPinnedSessionSort(sort: PinnedSessionSortMode, order?: readonly string[]): void {
    const nextSort = sort === 'pin' ? undefined : sort
    const nextOrder = order !== undefined ? normalizeOrder(order) : this.pinnedSessionOrder
    if (this.pinnedSessionSort === nextSort && sameOrder(this.pinnedSessionOrder, nextOrder)) {
      return
    }
    this.pinnedSessionSort = nextSort
    this.pinnedSessionOrder = nextOrder && nextOrder.length > 0 ? nextOrder : undefined
    this.changed()
  }

  /** Whether any project (or the named project) currently has a missing folder. */
  hasMissing(projectPath?: string): boolean {
    return this.missingRefresher.hasMissing(this.missingTargetKeys(projectPath))
  }

  /** Marks projects whose folders are gone; they stay listed, so an unmounted drive loses nothing. */
  refreshMissing(notify = true, targetKeys: Set<string> | null = null): Promise<void> {
    return this.missingRefresher.run({ onlyMissing: false, targetKeys, notify })
  }

  /**
   * Re-probes only currently missing folders (all, or those of `projectPath`), returning the
   * latest project list without issuing any filesystem stat when nothing is missing.
   */
  async recheckMissing(projectPath?: string): Promise<Project[]> {
    await this.missingRefresher.run({
      onlyMissing: true,
      targetKeys: this.missingTargetKeys(projectPath),
      notify: true,
    })
    return this.listScanned()
  }

  private missingTargetKeys(projectPath?: string): Set<string> | null {
    if (!projectPath) return null
    const targetKey = this.key(projectPath)
    const record = this.records.find((r) =>
      this.foldersOf(r).some((folder) => this.key(folder) === targetKey),
    )
    return record ? new Set(this.foldersOf(record).map((f) => this.key(f))) : new Set<string>()
  }

  onChange(
    listener: (projects: Project[], noProject: NoProject, projectGroups: ProjectGroup[]) => void,
  ): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(): void {
    this.save()
    this.notify()
  }

  private save(): void {
    this.deps.file.save({
      version: 1,
      projects: this.records.map((record) => ({
        ...record,
        ...(record.icon ? { icon: stripProjectIconDataUrl(record.icon) } : {}),
        ...(record.folders ? { folders: [...record.folders] } : {}),
        ...(record.ignoreRepositories
          ? { ignoreRepositories: [...record.ignoreRepositories] }
          : {}),
        ...(record.rememberedRepositories
          ? { rememberedRepositories: [...record.rememberedRepositories] }
          : {}),
        ...(record.sessionOrder ? { sessionOrder: [...record.sessionOrder] } : {}),
        ...(record.scripts && record.scripts.length > 0
          ? { scripts: record.scripts.map((script) => ({ ...script })) }
          : {}),
      })),
      ...(this.groups.length > 0
        ? { projectGroups: this.groups.map((group) => ({ ...group })) }
        : {}),
      ...(this.noProjectPinnedAt === undefined
        ? {}
        : { noProjectPinnedAt: this.noProjectPinnedAt }),
      ...(this.noProjectPinnedAt !== undefined && this.noProjectPinScope === 'sidebar'
        ? { noProjectPinScope: 'sidebar' as const }
        : {}),
      ...(this.noProjectSessionSort === undefined
        ? {}
        : { noProjectSessionSort: this.noProjectSessionSort }),
      ...(this.noProjectSessionOrder && this.noProjectSessionOrder.length > 0
        ? { noProjectSessionOrder: [...this.noProjectSessionOrder] }
        : {}),
      ...(this.pinnedSessionSort === undefined
        ? {}
        : { pinnedSessionSort: this.pinnedSessionSort }),
      ...(this.pinnedSessionOrder && this.pinnedSessionOrder.length > 0
        ? { pinnedSessionOrder: [...this.pinnedSessionOrder] }
        : {}),
      ...(this.pinnedProjectSort === undefined
        ? {}
        : { pinnedProjectSort: this.pinnedProjectSort }),
      ...(this.pinnedProjectOrder && this.pinnedProjectOrder.length > 0
        ? { pinnedProjectOrder: [...this.pinnedProjectOrder] }
        : {}),
      ...(this.pinnedBotOrder && this.pinnedBotOrder.length > 0
        ? { pinnedBotOrder: [...this.pinnedBotOrder] }
        : {}),
      ...(this.followedMoves.length > 0 ? { followedMoves: [...this.followedMoves] } : {}),
      ...(this.spellingsToFollow
        ? { mergedSpellings: Object.fromEntries(this.identity.mergedSpellings()) }
        : {}),
      ...(this.botWorkspacesSorted ? { botWorkspacesSorted: true } : {}),
    })
  }

  private notify(snapshot?: ProjectActivitySnapshot): void {
    const effectiveSnapshot = snapshot ?? this.activityLookup?.()
    const projects = this.list(effectiveSnapshot)
    const noProject = this.noProject(effectiveSnapshot)
    const projectGroups = this.listGroups()
    for (const listener of this.listeners) listener(projects, noProject, projectGroups)
  }

  flush(): Promise<void> {
    return this.deps.file.flush()
  }

  /** Stops watching the projects' folders and cancels any in-flight deep scans. */
  dispose(): void {
    for (const active of this.activeDeepScans.values()) active.controller.abort()
    this.activeDeepScans.clear()
    this.repositories.dispose()
  }
}

const REMOTE_HOST_PATH_KEY = /^kettu-host:[0-9a-f]{32}:[\s\S]+$/
const REMOTE_NO_PROJECT_KEY = /^no-project:[0-9a-f]{32}$/
const PINNED_PROJECT_GROUP_KEY = /^project-group:(?:[0-9a-f]{32}:)?[^\s\0]{1,128}$/

function isSpecialPinnedKey(entry: string): boolean {
  return (
    entry === PINNED_NO_PROJECT_KEY ||
    REMOTE_NO_PROJECT_KEY.test(entry) ||
    REMOTE_HOST_PATH_KEY.test(entry) ||
    PINNED_PROJECT_GROUP_KEY.test(entry)
  )
}

function normalizeBoundedOrder(order: readonly string[], max: number): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of order) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= max) break
  }
  return out
}

function normalizeOrder(order: readonly string[]): string[] {
  return normalizeBoundedOrder(order, MAX_SESSION_ORDER)
}

function sameOrder(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const listA = a ?? []
  const listB = b ?? []
  if (listA.length !== listB.length) return false
  for (let i = 0; i < listA.length; i++) {
    if (listA[i] !== listB[i]) return false
  }
  return true
}

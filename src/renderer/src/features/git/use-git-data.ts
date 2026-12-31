import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  changedFileCount,
  estimateFileDiffBytes,
  type BranchList,
  type ChangedFile,
  type CommitDetails,
  type FileDiff,
  type LogCommit,
  type StashEntry,
} from '@shared/git'
import { BoundedMap } from '@renderer/lib/bounded-map'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { diffId, diffKey, useFilesStore } from '@renderer/stores/files'
import { useGitStore } from '@renderer/stores/git'
import { normalizeRepoPathKey } from '@renderer/stores/project-repos'
import { useEncodingChoices } from '@renderer/stores/text-encodings'

export interface Loaded<T> {
  data: T | null
  error: string | null
}

const EMPTY_LOADED: Loaded<never> = { data: null, error: null }

/**
 * Builds the repository identity key used to gate stale-data retention across switches.
 * Includes the normalized host-qualified `projectPath` plus the resolved `repoRoot` when known,
 * so different repositories, different hosts, and nested-repo root rebinds never share stale data.
 */
export function changesRepoKey(projectPath: string, repoRoot: string | null | undefined): string {
  const pathKey = normalizeRepoPathKey(projectPath)
  if (!repoRoot) return pathKey
  const hostId = hostOfPath(projectPath)
  const qualifiedRoot = hostOfPath(repoRoot) === null ? onHost(hostId, repoRoot) : repoRoot
  return `${pathKey}\0${normalizeRepoPathKey(qualifiedRoot)}`
}

export interface FileDiffState extends Loaded<FileDiff> {
  retry: () => void
}

// One git.changes request per project per git status update, shared across cards and side panes.
interface CachedChangesEntry {
  updatedAt: number
  load: Promise<ChangedFile[]>
  value?: ChangedFile[]
  /** The list it replaces, until `value` is there. */
  before?: ChangedFile[]
}
const changesCache = new BoundedMap<string, CachedChangesEntry>(64)

// One git.fileDiff request per working-tree file per status revision, bounded by both count and
// total retained byte size so large diffs across working-tree and commit caches stay light.
const MAX_CACHED_DIFFS = 64
export const DESKTOP_MAX_CACHED_DIFF_BYTES = 16 * 1024 * 1024
export const WEB_MAX_CACHED_DIFF_BYTES = 6 * 1024 * 1024

interface CachedFileDiff {
  revision: string
  load: Promise<FileDiff>
  value?: FileDiff
  bytes: number
  touchedAt: number
}
const fileDiffCache = new Map<string, CachedFileDiff>()
let diffCacheTouchSeq = 0
let totalCachedDiffBytes = 0
let maxCachedDiffBytesOverride: number | null = null

function isWebClient(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window as { kettu?: { client?: string } }).kettu?.client === 'web'
  )
}

function maxCachedDiffBytes(): number {
  if (maxCachedDiffBytesOverride !== null) return maxCachedDiffBytesOverride
  return isWebClient() ? WEB_MAX_CACHED_DIFF_BYTES : DESKTOP_MAX_CACHED_DIFF_BYTES
}

function deleteFileDiffEntry(key: string): void {
  const existing = fileDiffCache.get(key)
  if (!existing) return
  totalCachedDiffBytes = Math.max(0, totalCachedDiffBytes - existing.bytes)
  fileDiffCache.delete(key)
}

function deleteCommitFileDiffEntry(key: string): void {
  const existing = commitFileDiffCache.get(key)
  if (!existing) return
  totalCachedDiffBytes = Math.max(0, totalCachedDiffBytes - existing.bytes)
  commitFileDiffCache.delete(key)
}

function evictDiffCachesToByteBudget(
  protectedCache: 'working' | 'commit',
  protectedKey: string,
): void {
  const budget = maxCachedDiffBytes()
  while (totalCachedDiffBytes > budget) {
    let victimCache: 'working' | 'commit' | null = null
    let victimKey: string | null = null
    let victimTouch = Number.POSITIVE_INFINITY

    for (const [k, entry] of fileDiffCache) {
      if (entry.bytes <= 0) continue
      if (protectedCache === 'working' && k === protectedKey) continue
      if (entry.touchedAt < victimTouch) {
        victimTouch = entry.touchedAt
        victimCache = 'working'
        victimKey = k
      }
      break
    }
    for (const [k, entry] of commitFileDiffCache) {
      if (entry.bytes <= 0) continue
      if (protectedCache === 'commit' && k === protectedKey) continue
      if (entry.touchedAt < victimTouch) {
        victimCache = 'commit'
        victimKey = k
      }
      break
    }
    if (victimCache === null || victimKey === null) break
    if (victimCache === 'working') deleteFileDiffEntry(victimKey)
    else deleteCommitFileDiffEntry(victimKey)
  }
}

function recordResolvedDiffBytes(
  cache: 'working' | 'commit',
  key: string,
  entry: { value?: FileDiff; bytes: number; touchedAt: number },
  value: FileDiff,
): void {
  const bytes = estimateFileDiffBytes(value)
  if (bytes > maxCachedDiffBytes()) {
    // Do not retain a single oversized diff in cache or let it wipe smaller cached entries.
    if (cache === 'working') deleteFileDiffEntry(key)
    else deleteCommitFileDiffEntry(key)
    return
  }
  totalCachedDiffBytes = Math.max(0, totalCachedDiffBytes - entry.bytes) + bytes
  entry.value = value
  entry.bytes = bytes
  entry.touchedAt = ++diffCacheTouchSeq
  // Keep Map order aligned with ascending `touchedAt` so LRU scans inspect the oldest first.
  if (cache === 'working') {
    fileDiffCache.delete(key)
    fileDiffCache.set(key, entry as CachedFileDiff)
  } else {
    commitFileDiffCache.delete(key)
    commitFileDiffCache.set(key, entry as CachedCommitFileDiff)
  }
  evictDiffCachesToByteBudget(cache, key)
}

function fileDiffCacheKey(
  projectPath: string,
  file: Pick<ChangedFile, 'path' | 'oldPath'>,
): string {
  return `${projectPath}\0${file.path}\0${file.oldPath ?? ''}`
}

function fileDiffRevision(
  updatedAt: number,
  file: Pick<ChangedFile, 'status' | 'insertions' | 'deletions'>,
): string {
  const choices = useEncodingChoices.getState().count
  return `${updatedAt}\0${file.status}\0${file.insertions ?? ''}\0${file.deletions ?? ''}\0${choices}`
}

function rememberFileDiff(key: string, entry: CachedFileDiff): void {
  const prev = fileDiffCache.get(key)
  if (prev) {
    if (prev !== entry) {
      totalCachedDiffBytes = Math.max(0, totalCachedDiffBytes - prev.bytes)
    }
    fileDiffCache.delete(key)
  }
  entry.touchedAt = ++diffCacheTouchSeq
  fileDiffCache.set(key, entry)
  while (fileDiffCache.size > MAX_CACHED_DIFFS) {
    const oldest = fileDiffCache.keys().next().value
    if (oldest === undefined || oldest === key) break
    deleteFileDiffEntry(oldest)
  }
}

/** Loads one working-tree file diff, reusing the cached request while the file revision matches. */
export function loadFileDiff(
  projectPath: string,
  file: Pick<ChangedFile, 'path' | 'oldPath' | 'status' | 'insertions' | 'deletions'>,
  updatedAt: number,
  force = false,
): Promise<FileDiff> {
  const key = fileDiffCacheKey(projectPath, file)
  const revision = fileDiffRevision(updatedAt, file)
  const cached = fileDiffCache.get(key)
  if (!force && cached && cached.revision === revision) {
    rememberFileDiff(key, cached)
    return cached.load
  }
  const load = host('git.fileDiff', {
    projectPath,
    path: file.path,
    oldPath: file.oldPath,
    ref: null,
  })
  const entry: CachedFileDiff = { revision, load, bytes: 0, touchedAt: 0 }
  rememberFileDiff(key, entry)
  load.then(
    (value) => {
      if (fileDiffCache.get(key) === entry) {
        recordResolvedDiffBytes('working', key, entry, value)
      }
    },
    () => {
      if (fileDiffCache.get(key) === entry) deleteFileDiffEntry(key)
    },
  )
  return load
}

/** Returns the already-resolved cached working-tree diff for a file, if any. */
export function peekFileDiff(
  projectPath: string,
  file: Pick<ChangedFile, 'path' | 'oldPath'>,
): FileDiff | null {
  return fileDiffCache.get(fileDiffCacheKey(projectPath, file))?.value ?? null
}

/** Clears cached working-tree file diffs; intended for tests. */
export function clearFileDiffCache(): void {
  for (const entry of fileDiffCache.values()) {
    totalCachedDiffBytes = Math.max(0, totalCachedDiffBytes - entry.bytes)
  }
  fileDiffCache.clear()
}

/** Returns current retained byte estimate across working-tree and commit diff caches; intended for tests. */
export function getCachedDiffBytesForTests(): number {
  return totalCachedDiffBytes
}

/** Overrides the combined diff cache byte budget; intended for tests. */
export function setMaxCachedDiffBytesForTests(bytes: number | null): void {
  maxCachedDiffBytesOverride = bytes
}

/**
 * Loads one changed file's working-tree diff only while `enabled`, reusing cached results across
 * collapse/expand cycles and refreshing whenever the repository status or file summary updates.
 */
export function useFileDiff(
  projectPath: string,
  file: Pick<ChangedFile, 'path' | 'oldPath' | 'status' | 'insertions' | 'deletions'>,
  enabled: boolean,
): FileDiffState {
  const updatedAt = useGitStore((s) => s.status[projectPath]?.updatedAt ?? 0)
  // Part of the revision below: a chosen encoding reads the diff again.
  useEncodingChoices((s) => s.count)
  const storeKey = diffKey(projectPath, diffId({ path: file.path, ref: null }))
  const storeDiff = useFilesStore((s) => s.diffs[storeKey]?.result ?? null)
  const key = fileDiffCacheKey(projectPath, file)
  const revision = fileDiffRevision(updatedAt, file)
  const [attempt, setAttempt] = useState(0)
  const forceNext = useRef(false)
  const [state, setState] = useState<Loaded<FileDiff> & { key: string }>(() => ({
    data: fileDiffCache.get(key)?.value ?? storeDiff,
    error: null,
    key,
  }))

  useEffect(() => {
    if (!enabled) return
    let live = true
    const force = forceNext.current
    forceNext.current = false
    loadFileDiff(projectPath, file, updatedAt, force).then(
      (data) => live && setState({ data, error: null, key }),
      (error: unknown) =>
        live &&
        setState((s) => ({
          data: s.key === key ? s.data : (fileDiffCache.get(key)?.value ?? storeDiff),
          error: errorMessage(error),
          key,
        })),
    )
    return () => {
      live = false
    }
    // `file` fields are captured in `key` and `revision`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, revision, attempt])

  const retry = useCallback(() => {
    forceNext.current = true
    setState((s) => ({ ...s, error: null }))
    setAttempt((n) => n + 1)
  }, [])

  const cachedValue = fileDiffCache.get(key)?.value ?? null
  if (state.key !== key) {
    return { data: cachedValue ?? storeDiff, error: null, retry }
  }
  return {
    data: state.data ?? cachedValue ?? storeDiff,
    error: state.error,
    retry,
  }
}

/** Clears cached working-tree change lists; intended for tests. */
export function clearChangesCache(): void {
  changesCache.clear()
}

const changesReadListeners = new Set<() => void>()

function onChangesRead(listener: () => void): () => void {
  changesReadListeners.add(listener)
  return () => changesReadListeners.delete(listener)
}

/**
 * The project's change list as another view, such as the Git pane, last read it; null while none
 * did. It never asks for it, so it may lag behind the project's status.
 */
export function useKnownChanges(projectPath: string | null): ChangedFile[] | null {
  const root = useGitStore((s) => (projectPath ? s.status[projectPath]?.repo?.root : undefined))
  return useSyncExternalStore(onChangesRead, () => {
    const read = projectPath ? changesCache.get(changesRepoKey(projectPath, root)) : undefined
    return read?.value ?? read?.before ?? null
  })
}

function loadChanges(
  projectPath: string,
  cacheKey: string,
  updatedAt: number,
): Promise<ChangedFile[]> {
  const cached = changesCache.get(cacheKey)
  if (cached && cached.updatedAt === updatedAt) return cached.load
  const load = host('git.changes', { projectPath })
  const entry: CachedChangesEntry = { updatedAt, load, before: cached?.value ?? cached?.before }
  changesCache.set(cacheKey, entry)
  load.then(
    (value) => {
      if (changesCache.get(cacheKey) !== entry) return
      entry.value = value
      delete entry.before
      for (const listener of changesReadListeners) listener()
    },
    () => {
      if (changesCache.get(cacheKey) === entry) changesCache.delete(cacheKey)
    },
  )
  return load
}

/**
 * Loads while `enabled`, and again whenever the project's status changes, keeping what it had
 * until the new answer arrives -- strictly within the same repository `key`.
 */
function useLive<T>(
  projectPath: string,
  enabled: boolean,
  load: (updatedAt: number) => Promise<T>,
  key: string,
): Loaded<T> {
  const updatedAt = useGitStore((s) => s.status[projectPath]?.updatedAt ?? 0)
  const [state, setState] = useState<Loaded<T> & { key: string }>({ data: null, error: null, key })

  let current = state
  if (current.key !== key || (!enabled && (current.data !== null || current.error !== null))) {
    current = { data: null, error: null, key }
    setState(current)
  }

  useEffect(() => {
    if (!enabled) return
    let live = true
    load(updatedAt).then(
      (data) => live && setState({ data, error: null, key }),
      (error: unknown) =>
        live &&
        setState((s) => ({
          data: s.key === key ? s.data : null,
          error: errorMessage(error),
          key,
        })),
    )
    return () => {
      live = false
    }
    // `load` is rebuilt every render; `key` names what it loads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, updatedAt])

  return useMemo<Loaded<T>>(
    () =>
      enabled && current.key === key ? { data: current.data, error: current.error } : EMPTY_LOADED,
    [enabled, key, current.key, current.data, current.error],
  )
}

export function useChanges(projectPath: string, enabled: boolean): Loaded<ChangedFile[]> {
  const repoRoot = useGitStore((s) => s.status[projectPath]?.repo?.root ?? null)
  const key = changesRepoKey(projectPath, repoRoot)
  return useLive(projectPath, enabled, (updatedAt) => loadChanges(projectPath, key, updatedAt), key)
}

export interface RepoChangesTarget {
  key: string
  projectPath: string
}

export interface RepoChangesEntry {
  data: ChangedFile[] | null
  error: string | null
}

const EMPTY_REPO_CHANGES_MAP: Readonly<Record<string, RepoChangesEntry>> = {}

/**
 * Reads live working-tree change lists for one or more dirty Git repositories, sharing
 * `changesCache` with `useChanges` and triggering zero requests for clean repositories.
 */
export function useRepoChangesMap(
  targets: readonly RepoChangesTarget[],
): Readonly<Record<string, RepoChangesEntry>> {
  const planSig = useGitStore((s) => {
    const items: [string, string, string, number][] = []
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!
      const status = s.status[target.projectPath]
      if (!status?.repo || status.stale || changedFileCount(status.changes) === 0) continue
      items.push([
        target.key,
        target.projectPath,
        changesRepoKey(target.projectPath, status.repo.root),
        status.updatedAt,
      ])
    }
    return items.length === 0 ? '' : JSON.stringify(items)
  })

  const dirtyPlans = useMemo((): {
    key: string
    projectPath: string
    cacheKey: string
    updatedAt: number
  }[] => {
    if (!planSig) return []
    const parsed = JSON.parse(planSig) as [string, string, string, number][]
    return parsed.map(([key, projectPath, cacheKey, updatedAt]) => ({
      key,
      projectPath,
      cacheKey,
      updatedAt,
    }))
  }, [planSig])

  const [loaded, setLoaded] = useState<
    Record<
      string,
      { cacheKey: string; updatedAt: number; data: ChangedFile[] | null; error: string | null }
    >
  >({})

  useEffect(() => {
    if (dirtyPlans.length === 0) return
    let live = true
    for (const plan of dirtyPlans) {
      loadChanges(plan.projectPath, plan.cacheKey, plan.updatedAt).then(
        (data) => {
          if (!live) return
          setLoaded((prev) => {
            const existing = prev[plan.key]
            if (
              existing &&
              existing.cacheKey === plan.cacheKey &&
              existing.updatedAt === plan.updatedAt &&
              existing.data === data &&
              existing.error === null
            ) {
              return prev
            }
            return {
              ...prev,
              [plan.key]: {
                cacheKey: plan.cacheKey,
                updatedAt: plan.updatedAt,
                data,
                error: null,
              },
            }
          })
        },
        (error: unknown) => {
          if (!live) return
          const message = errorMessage(error)
          setLoaded((prev) => {
            const existing = prev[plan.key]
            return {
              ...prev,
              [plan.key]: {
                cacheKey: plan.cacheKey,
                updatedAt: plan.updatedAt,
                data: existing?.cacheKey === plan.cacheKey ? existing.data : null,
                error: message,
              },
            }
          })
        },
      )
    }
    return () => {
      live = false
    }
  }, [dirtyPlans])

  return useMemo(() => {
    if (dirtyPlans.length === 0) return EMPTY_REPO_CHANGES_MAP
    const out: Record<string, RepoChangesEntry> = {}
    for (const plan of dirtyPlans) {
      const cached = changesCache.get(plan.cacheKey)
      if (cached && cached.updatedAt === plan.updatedAt && cached.value !== undefined) {
        out[plan.key] = { data: cached.value, error: null }
        continue
      }
      const entry = loaded[plan.key]
      if (entry && entry.cacheKey === plan.cacheKey) {
        out[plan.key] = { data: entry.data, error: entry.error }
      } else {
        out[plan.key] = { data: null, error: null }
      }
    }
    return out
  }, [dirtyPlans, loaded])
}

/** Loads commits on the upstream that HEAD does not have yet while `enabled`. */
export function useIncoming(projectPath: string, enabled: boolean): Loaded<LogCommit[]> {
  const repoRoot = useGitStore((s) => s.status[projectPath]?.repo?.root ?? null)
  const key = changesRepoKey(projectPath, repoRoot)
  return useLive(
    projectPath,
    enabled,
    () => host('git.incoming', { projectPath, from: 'upstream' }),
    key,
  )
}

export interface StashListState extends Loaded<StashEntry[]> {
  refresh: () => void
}

/** Loads the repository's stash stack while `enabled`, refreshing on status or stash writes. */
export function useStashes(projectPath: string, enabled: boolean): StashListState {
  const updatedAt = useGitStore((s) => s.status[projectPath]?.updatedAt ?? 0)
  const repoRoot = useGitStore((s) => s.status[projectPath]?.repo?.root ?? null)
  const stashRevision = useGitStore((s) => s.stashRevision[projectPath] ?? 0)
  const key = changesRepoKey(projectPath, repoRoot)
  const [manualTick, setManualTick] = useState(0)
  const [state, setState] = useState<Loaded<StashEntry[]> & { key: string }>({
    data: null,
    error: null,
    key,
  })

  let current = state
  if (current.key !== key || (!enabled && (current.data !== null || current.error !== null))) {
    current = { data: null, error: null, key }
    setState(current)
  }

  useEffect(() => {
    if (!enabled) return
    let live = true
    host('git.stashes', { projectPath }).then(
      (data) => live && setState({ data, error: null, key }),
      (error: unknown) =>
        live &&
        setState((prev) => ({
          data: prev.key === key ? prev.data : null,
          error: errorMessage(error),
          key,
        })),
    )
    return () => {
      live = false
    }
  }, [enabled, projectPath, key, updatedAt, stashRevision, manualTick])

  const refresh = useCallback(() => {
    setManualTick((n) => n + 1)
  }, [])

  if (!enabled || current.key !== key) return { data: null, error: null, refresh }
  return { data: current.data, error: current.error, refresh }
}

/** The key of the repository `projectPath` has right now, outside of rendering. */
export function currentRepoKey(projectPath: string): string {
  const root = useGitStore.getState().status[projectPath]?.repo?.root ?? null
  return changesRepoKey(projectPath, root)
}

export interface BranchesState extends Loaded<BranchList> {
  /** The repository the branches belong to, as `currentRepoKey` names it. */
  key: string
}

/**
 * Reads the repository's branches each time `open` turns true (or `refreshKey` changes while open).
 * The last list stays while the same repository is read again; another repository's is never
 * returned, nor is a late answer kept.
 */
export function useBranches(
  projectPath: string,
  open: boolean,
  refreshKey?: string | number,
): BranchesState {
  const repoRoot = useGitStore((s) => s.status[projectPath]?.repo?.root ?? null)
  const key = changesRepoKey(projectPath, repoRoot)
  const [state, setState] = useState<BranchesState>({ data: null, error: null, key })

  useEffect(() => {
    if (!open) return
    let live = true
    host('git.branches', { projectPath }).then(
      (data) => live && setState({ data, error: null, key }),
      (error: unknown) => live && setState({ data: null, error: errorMessage(error), key }),
    )
    return () => {
      live = false
    }
  }, [open, projectPath, key, refreshKey])

  return useMemo(() => (state.key === key ? state : { data: null, error: null, key }), [state, key])
}

const NO_DELETED: ReadonlySet<string> = new Set()

/** Repository-relative paths currently marked deleted in git, shared across every card of a project. */
export function useDeletedGitPaths(projectPath: string): ReadonlySet<string> {
  const hasTrackedChanges = useGitStore((s) => {
    const status = s.status[projectPath]
    return !!status?.repo && status.changes.staged + status.changes.unstaged > 0
  })
  const { data } = useChanges(projectPath, hasTrackedChanges)
  return useMemo(() => {
    if (!hasTrackedChanges || !data) return NO_DELETED
    const deleted = data.filter((file) => file.status === 'deleted').map((file) => file.path)
    return deleted.length > 0 ? new Set(deleted) : NO_DELETED
  }, [hasTrackedChanges, data])
}

// 单个 commit 的详情缓存（限制 LRU 64 条，避免深度代码审查无限累积）。

// Immutable commit file diffs, bounded by both count and combined byte budget.
interface CachedCommitFileDiff {
  /** How many encodings had been chosen when it was read. */
  choices: number
  load: Promise<FileDiff>
  value?: FileDiff
  bytes: number
  touchedAt: number
}
const commitFileDiffCache = new Map<string, CachedCommitFileDiff>()

function commitFileDiffKey(
  projectPath: string,
  oid: string,
  file: Pick<ChangedFile, 'path' | 'oldPath'>,
  baseRef: string | null = null,
): string {
  return `${projectPath}\0${baseRef ?? ''}\0${oid}\0${file.path}\0${file.oldPath ?? ''}`
}

function rememberCommitFileDiff(key: string, entry: CachedCommitFileDiff): void {
  const prev = commitFileDiffCache.get(key)
  if (prev) {
    if (prev !== entry) {
      totalCachedDiffBytes = Math.max(0, totalCachedDiffBytes - prev.bytes)
    }
    commitFileDiffCache.delete(key)
  }
  entry.touchedAt = ++diffCacheTouchSeq
  commitFileDiffCache.set(key, entry)
  while (commitFileDiffCache.size > MAX_CACHED_DIFFS) {
    const oldest = commitFileDiffCache.keys().next().value
    if (oldest === undefined || oldest === key) break
    deleteCommitFileDiffEntry(oldest)
  }
}

/** Loads one file's diff in an immutable commit (against `baseRef` or its first parent), cached per session. */
export function loadCommitFileDiff(
  projectPath: string,
  oid: string,
  file: Pick<ChangedFile, 'path' | 'oldPath'>,
  force = false,
  baseRef: string | null = null,
): Promise<FileDiff> {
  const key = commitFileDiffKey(projectPath, oid, file, baseRef)
  const cached = commitFileDiffCache.get(key)
  const choices = useEncodingChoices.getState().count
  if (!force && cached?.choices === choices) {
    rememberCommitFileDiff(key, cached)
    return cached.load
  }
  const load = host('git.fileDiff', {
    projectPath,
    path: file.path,
    oldPath: file.oldPath,
    ref: oid,
    ...(baseRef ? { baseRef } : {}),
  })
  const entry: CachedCommitFileDiff = { choices, load, bytes: 0, touchedAt: 0 }
  rememberCommitFileDiff(key, entry)
  load.then(
    (value) => {
      if (commitFileDiffCache.get(key) === entry) {
        recordResolvedDiffBytes('commit', key, entry, value)
      }
    },
    () => {
      if (commitFileDiffCache.get(key) === entry) deleteCommitFileDiffEntry(key)
    },
  )
  return load
}

/** Clears cached commit details and commit file diffs; intended for tests. */
export function clearCommitCaches(): void {
  commitEntries.clear()
  for (const entry of commitFileDiffCache.values()) {
    totalCachedDiffBytes = Math.max(0, totalCachedDiffBytes - entry.bytes)
  }
  commitFileDiffCache.clear()
}

/** Loads one file's read-only diff for a specific commit (or `baseRef..oid`) while `enabled`. */
export function useCommitFileDiff(
  projectPath: string,
  oid: string,
  file: Pick<ChangedFile, 'path' | 'oldPath'>,
  enabled: boolean,
  baseRef: string | null = null,
): FileDiffState {
  const key = commitFileDiffKey(projectPath, oid, file, baseRef)
  const choices = useEncodingChoices((s) => s.count)
  const [attempt, setAttempt] = useState(0)
  const forceNext = useRef(false)
  const [state, setState] = useState<Loaded<FileDiff> & { key: string }>(() => ({
    data: commitFileDiffCache.get(key)?.value ?? null,
    error: null,
    key,
  }))

  useEffect(() => {
    if (!enabled) return
    let live = true
    const force = forceNext.current
    forceNext.current = false
    loadCommitFileDiff(projectPath, oid, file, force, baseRef).then(
      (data) => live && setState({ data, error: null, key }),
      (error: unknown) =>
        live &&
        setState((s) => ({
          data: s.key === key ? s.data : (commitFileDiffCache.get(key)?.value ?? null),
          error: errorMessage(error),
          key,
        })),
    )
    return () => {
      live = false
    }
    // `file` fields are captured in `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, attempt, choices])

  const retry = useCallback(() => {
    forceNext.current = true
    setState((s) => ({ ...s, error: null }))
    setAttempt((n) => n + 1)
  }, [])

  const cachedValue = commitFileDiffCache.get(key)?.value ?? null
  if (state.key !== key) {
    return { data: cachedValue, error: null, retry }
  }
  return {
    data: state.data ?? cachedValue,
    error: state.error,
    retry,
  }
}

// One state per commit for every place that shows it, so what one of them reads the others show too.
// Those on screen keep theirs; of the rest the latest stay.
const MAX_IDLE_COMMITS = 64
interface CommitEntry {
  /** The read under way or the one that succeeded; null before the first and after a failure. */
  load: Promise<CommitDetails> | null
  state: Loaded<CommitDetails>
  readers: Set<() => void>
}
const commitEntries = new Map<string, CommitEntry>()

function commitKey(projectPath: string, oid: string): string {
  return `${normalizeRepoPathKey(projectPath)}\0${oid}`
}

function commitEntry(key: string): CommitEntry {
  const entry = commitEntries.get(key) ?? { load: null, state: EMPTY_LOADED, readers: new Set() }
  // Moved to the end, as the latest one used.
  commitEntries.delete(key)
  commitEntries.set(key, entry)
  let idle = 0
  for (const [other, { readers }] of [...commitEntries].reverse()) {
    if (readers.size === 0 && ++idle > MAX_IDLE_COMMITS) commitEntries.delete(other)
  }
  return entry
}

function showCommit(entry: CommitEntry, state: Loaded<CommitDetails>): void {
  entry.state = state
  for (const reader of [...entry.readers]) reader()
}

/** Reads a commit's details once; after a failure the next call reads them again. */
export function loadCommit(projectPath: string, oid: string): Promise<CommitDetails> {
  const entry = commitEntry(commitKey(projectPath, oid))
  if (entry.load) return entry.load
  const load = host('git.commit', { projectPath, oid })
  entry.load = load
  load.then(
    (data) => showCommit(entry, { data, error: null }),
    (error: unknown) => {
      entry.load = null
      showCommit(entry, { data: null, error: errorMessage(error) })
    },
  )
  return load
}

/** Reads a commit whose details could not be read again, with its error gone meanwhile. */
export function retryCommit(projectPath: string, oid: string): void {
  const entry = commitEntry(commitKey(projectPath, oid))
  if (entry.state.error === null) return
  showCommit(entry, EMPTY_LOADED)
  loadCommit(projectPath, oid).catch(() => {})
}

export function useCommit(
  projectPath: string,
  oid: string,
  enabled: boolean,
): Loaded<CommitDetails> {
  const key = commitKey(projectPath, oid)
  const subscribe = useCallback(
    (reader: () => void) => {
      const { readers } = commitEntry(key)
      readers.add(reader)
      return () => void readers.delete(reader)
    },
    [key],
  )
  const state = useSyncExternalStore(subscribe, () => commitEntries.get(key)?.state ?? EMPTY_LOADED)

  useEffect(() => {
    if (enabled) loadCommit(projectPath, oid).catch(() => {})
    // `projectPath` and `oid` are captured in `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key])

  return enabled ? state : EMPTY_LOADED
}

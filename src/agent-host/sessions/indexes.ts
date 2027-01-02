// Incremental per-session indexes so single-session mutations avoid rescanning all sessions for
// folders, project activity timestamps, pull-request lookups, live activity cards, and idle
// archive candidates.

import path from 'node:path'
import type { Platform } from '@shared/platform'
import { absoluteKey, isAbsolutePath, pathKey } from '../paths'
import type { SessionRecord } from '../storage'

export interface SessionIndexState {
  listed: boolean
  inRecords: boolean
  prepared: boolean
}

export interface ProjectActivityLookup {
  /** Fingerprint of registered projects + shown bots; changing it invalidates cached buckets. */
  scopeKey: string
  allSessionIds(): Iterable<string>
  getRecord(sessionId: string): SessionRecord | undefined
  isPrepared(sessionId: string): boolean
  resolveRoot(record: SessionRecord): SessionRecord
  isExcluded(root: SessionRecord): boolean
  isScratch(root: SessionRecord): boolean
  owningProjectKey(root: SessionRecord): string
}

interface IndexedSession {
  folders: string[]
  projectPath: string
  projectPathKey: string | null
  wtExact: string[]
  wtPrefix: string[]
  listedProjectKey: string | null
  prUrls: string[]
  branchKey: { projectKey: string; branch: string } | null
  rootStructKey: string
}

interface ActivityContribution {
  /** '' stands for No project; null means excluded from project activity. */
  bucket: string | null
  activityAt: number
}

function addMember(map: Map<string, Set<string>>, key: string, id: string): void {
  let set = map.get(key)
  if (!set) {
    set = new Set()
    map.set(key, set)
  }
  set.add(id)
}

function removeMember(map: Map<string, Set<string>>, key: string, id: string): void {
  const set = map.get(key)
  if (!set) return
  set.delete(id)
  if (set.size === 0) map.delete(key)
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function recordFolderEntries(
  record: SessionRecord,
  platform: Platform,
): { keys: string[]; paths: Map<string, string> } {
  const paths = new Map<string, string>()
  const add = (dir: string | undefined): void => {
    if (!dir) return
    paths.set(pathKey(dir, platform), dir)
  }
  add(record.projectPath)
  const { worktree } = record
  if (worktree && worktree.path !== '' && worktree.removed === undefined) {
    add(worktree.path)
    add(worktree.cwd)
    for (const repo of worktree.repositories ?? []) add(repo.path)
  }
  return { keys: [...paths.keys()], paths }
}

type WtMap = Map<string, Map<string, string>>

function worktreeKeys(record: SessionRecord, platform: Platform): [string[], string[]] {
  const wt = record.worktree
  if (!wt || wt.path === '') return [[], []]
  const root = pathKey(wt.path, platform)
  const exact = new Set(wt.cwd ? [root, pathKey(wt.cwd, platform)] : [root])
  const prefix = new Set<string>()
  if (wt.repositories?.length) {
    prefix.add(root)
    for (const { path: p } of wt.repositories) {
      if (!p) continue
      const key = pathKey(p, platform)
      exact.add(key)
      prefix.add(key)
    }
  }
  return [[...exact], [...prefix]]
}

function syncWt(map: WtMap, prev: string[], next: string[], id: string, proj: string, f = false) {
  if (sameStrings(prev, next)) {
    if (f) for (const key of next) map.get(key)?.set(id, proj)
    return
  }
  for (const key of prev) {
    const e = map.get(key)
    if (e && e.delete(id) && e.size === 0) map.delete(key)
  }
  for (const key of next) {
    const e = map.get(key) ?? new Map<string, string>()
    e.set(id, proj)
    map.set(key, e)
  }
}

function rootStructuralKey(record: SessionRecord): string {
  return `${record.origin}\0${record.side ? '1' : '0'}\0${record.scratch ? '1' : '0'}\0${record.projectPath}\0${record.projectOwner ?? ''}\0${record.bot?.botId ?? ''}\0${record.bot?.visibility ?? ''}`
}

export class SessionIndexes {
  private readonly indexed = new Map<string, IndexedSession>()
  private readonly folderCounts = new Map<string, { path: string; count: number }>()
  private readonly projectPathCounts = new Map<string, number>()
  private readonly worktreeExact: WtMap = new Map()
  private readonly worktreePrefix: WtMap = new Map()
  private readonly unarchivedListed = new Set<string>()
  /** `unarchivedListed` in order, null once a session joined or left. */
  private unarchivedListedOrdered: readonly string[] | null = null
  private readonly unarchivedTopLevel = new Set<string>()
  private readonly listedByProject = new Map<string, Set<string>>()
  private readonly byPrUrl = new Map<string, Set<string>>()
  private readonly byProjectBranch = new Map<
    string,
    { projectPath: string; branches: Map<string, Set<string>> }
  >()
  private foldersDirty = false

  // Incremental project-activity state.
  private activityInitialized = false
  private activityScopeKey: string | null = null
  private readonly activityDirty = new Set<string>()
  private readonly activityBySession = new Map<string, ActivityContribution>()
  private readonly activityBuckets = new Map<string, Set<string>>()
  private readonly activityMax = new Map<string, number>()
  private noProjectMax = 0

  constructor(private readonly platform: Platform) {}

  /**
   * Incrementally updates every derived index for one session record.
   * Returns whether root-level fields changed (so subagent descendants' activity should be marked
   * dirty too).
   */
  upsert(record: SessionRecord, state: SessionIndexState): { rootStructChanged: boolean } {
    if (state.prepared) {
      const had = this.indexed.has(record.id)
      this.remove(record.id)
      return { rootStructChanged: had }
    }

    const id = record.id
    const prev = this.indexed.get(id)

    // 1. Folders
    const { keys: nextFolderKeys, paths: nextFolderPaths } = recordFolderEntries(
      record,
      this.platform,
    )
    if (!prev || !sameStrings(prev.folders, nextFolderKeys)) {
      if (prev) {
        for (const key of prev.folders) this.decrementFolder(key)
      }
      for (const key of nextFolderKeys) {
        this.incrementFolder(key, nextFolderPaths.get(key)!)
      }
    }

    // 2. Session projectPath counts (for O(1) isSessionProjectPath)
    const nextProjectPathKey = record.projectPath
      ? pathKey(record.projectPath, this.platform)
      : null
    if (prev?.projectPathKey !== nextProjectPathKey) {
      if (prev?.projectPathKey) this.decrementProjectPath(prev.projectPathKey)
      if (nextProjectPathKey) {
        this.projectPathCounts.set(
          nextProjectPathKey,
          (this.projectPathCounts.get(nextProjectPathKey) ?? 0) + 1,
        )
      }
    }

    // 3. Unarchived listed & unarchived top-level candidate sets
    const unarchived = record.archivedAt === undefined
    if (!unarchived || !state.listed) {
      if (this.unarchivedListed.delete(id)) this.unarchivedListedOrdered = null
    } else if (!this.unarchivedListed.has(id)) {
      this.unarchivedListed.add(id)
      this.unarchivedListedOrdered = null
    }

    const isTopLevelCandidate =
      state.inRecords &&
      unarchived &&
      record.parentId === null &&
      record.bot === undefined &&
      (record.origin === 'user' || record.origin === 'routine')
    if (isTopLevelCandidate) this.unarchivedTopLevel.add(id)
    else this.unarchivedTopLevel.delete(id)

    // 4. Listed sessions by project (for O(project sessions) pullRequestsChanged)
    const nextListedProjectKey = state.listed ? nextProjectPathKey : null
    if (prev?.listedProjectKey !== nextListedProjectKey) {
      if (prev?.listedProjectKey !== null && prev?.listedProjectKey !== undefined) {
        removeMember(this.listedByProject, prev.listedProjectKey, id)
      }
      if (nextListedProjectKey !== null) {
        addMember(this.listedByProject, nextListedProjectKey, id)
      }
    }

    // 5. Explicit PR URLs (for O(matching sessions) pullRequestLoaded)
    const nextPrUrls = record.pullRequests ? [...record.pullRequests] : []
    if (!prev || !sameStrings(prev.prUrls, nextPrUrls)) {
      if (prev) {
        for (const url of prev.prUrls) removeMember(this.byPrUrl, url, id)
      }
      for (const url of nextPrUrls) addMember(this.byPrUrl, url, id)
    }

    // 6. Project+branch index (for O(projects) pullRequestLoaded branch lookup)
    const nextBranch =
      record.branch && nextProjectPathKey !== null
        ? { projectKey: nextProjectPathKey, branch: record.branch }
        : null
    if (
      prev?.branchKey?.projectKey !== nextBranch?.projectKey ||
      prev?.branchKey?.branch !== nextBranch?.branch
    ) {
      if (prev?.branchKey) {
        this.removeProjectBranch(prev.branchKey.projectKey, prev.branchKey.branch, id)
      }
      if (nextBranch) {
        this.addProjectBranch(nextBranch.projectKey, record.projectPath, nextBranch.branch, id)
      }
    }

    // 7. Worktree reverse indexes (includes removed worktrees for usage attribution)
    const [wtExact, wtPrefix] = worktreeKeys(record, this.platform)
    const moved = prev?.projectPath !== record.projectPath
    syncWt(this.worktreeExact, prev?.wtExact ?? [], wtExact, id, record.projectPath, moved)
    syncWt(this.worktreePrefix, prev?.wtPrefix ?? [], wtPrefix, id, record.projectPath, moved)

    // 8. Mark this single session dirty for incremental project activity
    const nextRootKey = rootStructuralKey(record)
    const rootStructChanged = prev !== undefined && prev.rootStructKey !== nextRootKey
    this.indexed.set(id, {
      folders: nextFolderKeys,
      projectPath: record.projectPath,
      projectPathKey: nextProjectPathKey,
      wtExact,
      wtPrefix,
      listedProjectKey: nextListedProjectKey,
      prUrls: nextPrUrls,
      branchKey: nextBranch,
      rootStructKey: nextRootKey,
    })
    if (this.activityInitialized) this.activityDirty.add(id)

    return { rootStructChanged }
  }

  /** Removes one session from all incremental indexes. */
  remove(sessionId: string): void {
    const prev = this.indexed.get(sessionId)
    if (prev) {
      this.indexed.delete(sessionId)
      for (const key of prev.folders) this.decrementFolder(key)
      if (prev.projectPathKey) this.decrementProjectPath(prev.projectPathKey)
      syncWt(this.worktreeExact, prev.wtExact, [], sessionId, '')
      syncWt(this.worktreePrefix, prev.wtPrefix, [], sessionId, '')
      if (prev.listedProjectKey !== null) {
        removeMember(this.listedByProject, prev.listedProjectKey, sessionId)
      }
      for (const url of prev.prUrls) removeMember(this.byPrUrl, url, sessionId)
      if (prev.branchKey) {
        this.removeProjectBranch(prev.branchKey.projectKey, prev.branchKey.branch, sessionId)
      }
    }
    if (this.unarchivedListed.delete(sessionId)) this.unarchivedListedOrdered = null
    this.unarchivedTopLevel.delete(sessionId)
    if (this.activityInitialized) this.activityDirty.add(sessionId)
  }

  markActivityDirty(sessionId: string): void {
    if (this.activityInitialized) this.activityDirty.add(sessionId)
  }

  invalidateActivity(): void {
    this.activityInitialized = false
    this.activityScopeKey = null
    this.activityDirty.clear()
  }

  /** Returns true if the set of unique session folders changed since the last call. */
  takeFoldersDirty(): boolean {
    const dirty = this.foldersDirty
    this.foldersDirty = false
    return dirty
  }

  /** Every unique working folder across live and indexed sessions, in O(unique folders). */
  sessionFolders(): string[] {
    const out: string[] = []
    for (const entry of this.folderCounts.values()) out.push(entry.path)
    return out
  }

  isSessionProjectPath(canonical: string): boolean {
    return (this.projectPathCounts.get(pathKey(canonical, this.platform)) ?? 0) > 0
  }

  worktreeProject(folder: string): string | null {
    const exact = this.worktreeExact.get(pathKey(folder, this.platform))?.values().next().value
    if (exact !== undefined) return exact
    if (!isAbsolutePath(folder, this.platform) || this.worktreePrefix.size === 0) return null
    const p = this.platform === 'win32' ? path.win32 : path.posix
    let cur = absoluteKey(folder, this.platform)
    for (;;) {
      const parent = p.dirname(cur)
      if (parent === cur) return null
      const hit = this.worktreePrefix.get(pathKey(parent, this.platform))?.values().next().value
      if (hit !== undefined) return hit
      cur = parent
    }
  }

  /** In order, and one list until a session joins or leaves. */
  unarchivedListedIds(): readonly string[] {
    return (this.unarchivedListedOrdered ??= [...this.unarchivedListed].sort())
  }

  unarchivedListedSet(): ReadonlySet<string> {
    return this.unarchivedListed
  }

  unarchivedTopLevelIds(): string[] {
    return [...this.unarchivedTopLevel]
  }

  listedSessionsInProject(projectPath: string): string[] {
    const set = this.listedByProject.get(pathKey(projectPath, this.platform))
    return set ? [...set] : []
  }

  /**
   * Returns only the sessions associated with `url`, either via explicit `record.pullRequests` or
   * via a project branch whose cached PR matches `url` (querying each project once, never once per
   * session).
   */
  sessionsMatchingPrUrl(
    url: string,
    branchPrsForProject: ((projectPath: string) => ReadonlyMap<string, { url: string }>) | null,
  ): string[] {
    const matched = new Set<string>()
    const direct = this.byPrUrl.get(url)
    if (direct) {
      for (const id of direct) matched.add(id)
    }
    if (branchPrsForProject) {
      for (const { projectPath, branches } of this.byProjectBranch.values()) {
        const prs = branchPrsForProject(projectPath)
        if (prs.size === 0) continue
        for (const [branch, ids] of branches) {
          if (prs.get(branch)?.url === url) {
            for (const id of ids) matched.add(id)
          }
        }
      }
    }
    return [...matched]
  }

  /**
   * Computes project activity timestamps incrementally: on subsequent calls with the same project
   * & Bot scope, evaluates only sessions in `activityDirty` instead of walking every session.
   */
  projectActivitySnapshot(lookup: ProjectActivityLookup): {
    byProject: Map<string, number>
    noProject: number
  } {
    if (!this.activityInitialized || this.activityScopeKey !== lookup.scopeKey) {
      this.rebuildActivity(lookup)
    } else if (this.activityDirty.size > 0) {
      this.applyDirtyActivity(lookup)
    }
    return {
      byProject: new Map(this.activityMax),
      noProject: this.noProjectMax,
    }
  }

  private computeContribution(
    sessionId: string,
    lookup: ProjectActivityLookup,
  ): ActivityContribution | null {
    if (lookup.isPrepared(sessionId)) return null
    const record = lookup.getRecord(sessionId)
    if (!record) return null
    const root = record.origin === 'subagent' ? lookup.resolveRoot(record) : record
    if (lookup.isExcluded(root)) return { bucket: null, activityAt: 0 }
    const activityAt = Math.max(record.updatedAt || 0, record.interrupted?.at ?? 0)
    if (!(activityAt > 0)) return { bucket: null, activityAt: 0 }
    if (lookup.isScratch(root)) return { bucket: '', activityAt }
    return { bucket: lookup.owningProjectKey(root), activityAt }
  }

  private rebuildActivity(lookup: ProjectActivityLookup): void {
    this.activityBySession.clear()
    this.activityBuckets.clear()
    this.activityMax.clear()
    this.noProjectMax = 0
    this.activityDirty.clear()
    this.activityScopeKey = lookup.scopeKey
    this.activityInitialized = true

    for (const id of lookup.allSessionIds()) {
      const contrib = this.computeContribution(id, lookup)
      if (!contrib || contrib.bucket === null) continue
      this.activityBySession.set(id, contrib)
      addMember(this.activityBuckets, contrib.bucket, id)
      if (contrib.bucket === '') {
        if (contrib.activityAt > this.noProjectMax) this.noProjectMax = contrib.activityAt
      } else {
        const prev = this.activityMax.get(contrib.bucket) ?? 0
        if (contrib.activityAt > prev) this.activityMax.set(contrib.bucket, contrib.activityAt)
      }
    }
  }

  private applyDirtyActivity(lookup: ProjectActivityLookup): void {
    const dirty = [...this.activityDirty]
    this.activityDirty.clear()
    const recomputeBuckets = new Set<string>()

    for (const id of dirty) {
      const prev = this.activityBySession.get(id)
      const next = this.computeContribution(id, lookup)
      const nextBucket = next && next.bucket !== null ? next.bucket : null
      const nextAt = nextBucket !== null ? next!.activityAt : 0

      if (prev && prev.bucket === nextBucket && prev.activityAt === nextAt) continue

      if (prev && prev.bucket !== null) {
        const oldBucket = prev.bucket
        if (oldBucket !== nextBucket) {
          removeMember(this.activityBuckets, oldBucket, id)
        }
        const currentMax =
          oldBucket === '' ? this.noProjectMax : (this.activityMax.get(oldBucket) ?? 0)
        if (
          prev.activityAt >= currentMax &&
          (oldBucket !== nextBucket || nextAt < prev.activityAt)
        ) {
          recomputeBuckets.add(oldBucket)
        }
      }

      if (nextBucket === null) {
        this.activityBySession.delete(id)
        continue
      }

      this.activityBySession.set(id, { bucket: nextBucket, activityAt: nextAt })
      if (!prev || prev.bucket !== nextBucket) {
        addMember(this.activityBuckets, nextBucket, id)
      }
      if (nextBucket === '') {
        if (nextAt > this.noProjectMax) this.noProjectMax = nextAt
      } else {
        const cur = this.activityMax.get(nextBucket) ?? 0
        if (nextAt > cur) this.activityMax.set(nextBucket, nextAt)
      }
    }

    for (const bucket of recomputeBuckets) {
      const members = this.activityBuckets.get(bucket)
      let max = 0
      if (members) {
        for (const id of members) {
          const at = this.activityBySession.get(id)?.activityAt ?? 0
          if (at > max) max = at
        }
      }
      if (bucket === '') {
        this.noProjectMax = max
      } else if (max > 0) {
        this.activityMax.set(bucket, max)
      } else {
        this.activityMax.delete(bucket)
      }
    }
  }

  private incrementFolder(key: string, dir: string): void {
    const existing = this.folderCounts.get(key)
    if (existing) {
      existing.count += 1
      existing.path = dir
    } else {
      this.folderCounts.set(key, { path: dir, count: 1 })
      this.foldersDirty = true
    }
  }

  private decrementFolder(key: string): void {
    const existing = this.folderCounts.get(key)
    if (!existing) return
    if (existing.count <= 1) {
      this.folderCounts.delete(key)
      this.foldersDirty = true
    } else {
      existing.count -= 1
    }
  }

  private decrementProjectPath(key: string): void {
    const count = this.projectPathCounts.get(key)
    if (count === undefined) return
    if (count <= 1) this.projectPathCounts.delete(key)
    else this.projectPathCounts.set(key, count - 1)
  }

  private addProjectBranch(
    projectKey: string,
    projectPath: string,
    branch: string,
    id: string,
  ): void {
    let entry = this.byProjectBranch.get(projectKey)
    if (!entry) {
      entry = { projectPath, branches: new Map() }
      this.byProjectBranch.set(projectKey, entry)
    } else {
      entry.projectPath = projectPath
    }
    addMember(entry.branches, branch, id)
  }

  private removeProjectBranch(projectKey: string, branch: string, id: string): void {
    const entry = this.byProjectBranch.get(projectKey)
    if (!entry) return
    removeMember(entry.branches, branch, id)
    if (entry.branches.size === 0) this.byProjectBranch.delete(projectKey)
  }
}

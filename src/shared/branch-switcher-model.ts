// Pure search, ranking, highlight spans, keyboard stepping, and worktree-action resolution for
// the unified branch switcher.

import {
  resolveWorktreeBranchActions,
  sameWorktreeFolder,
  type WorktreeBranchSession,
  type WorktreeBranchTarget,
} from './existing-worktree'
import type { GitRemote, RemoteBranchInfo } from './git'
import type { DetailedBranchInfo } from './git-switch'

/** Half-open character range `[start, end)` within `displayName` that matched the search query. */
export interface MatchSpan {
  start: number
  end: number
}

export interface SwitcherLocalBranchItem {
  kind: 'local'
  id: string
  name: string
  displayName: string
  current: boolean
  merged: boolean
  worktree: string | null
  committedAt: number | null
  lastUsedAt: number | null
  highlights: MatchSpan[]
}

export interface SwitcherRemoteBranchItem {
  kind: 'remote'
  id: string
  /** Full remote-tracking name as returned by Git (e.g. `origin/feat/search`). */
  fullName: string
  remote: string
  /** Branch name on the remote (also the local branch name created on checkout). */
  branch: string
  /** Label shown in the switcher row: short name for a single remote, `<remote>/<branch>` when disambiguating. */
  displayName: string
  committedAt: number | null
  highlights: MatchSpan[]
}

export interface SwitcherSectionRow {
  kind: 'section'
  id: 'section:remote'
  section: 'remote'
}

export type SwitcherListRow =
  SwitcherLocalBranchItem | SwitcherRemoteBranchItem | SwitcherSectionRow

export interface SwitcherCreateRow {
  kind: 'create'
  id: 'action:create'
  /** Trimmed search query while typing, or `null` when the search field is empty. */
  name: string | null
}

export type SwitcherSelectableItem =
  SwitcherLocalBranchItem | SwitcherRemoteBranchItem | SwitcherCreateRow

export interface BranchSwitcherModel {
  rows: SwitcherListRow[]
  createRow: SwitcherCreateRow
  selectableIds: string[]
  byId: Map<string, SwitcherSelectableItem>
  branchCount: number
  filtering: boolean
  localNames: string[]
}

export interface BuildBranchSwitcherInput {
  branches: readonly DetailedBranchInfo[]
  remoteBranches: readonly RemoteBranchInfo[]
  remotes: readonly GitRemote[]
  currentBranch: string | null
  defaultBranch: string | null
  query: string
}

/** Splits `<remote>/<branch>` using known configured remote names (longest match first). */
export function splitRemoteBranchName(
  fullName: string,
  remotes: readonly Pick<GitRemote, 'name'>[],
): { remote: string; branch: string } | null {
  const ordered = [...remotes].sort((a, b) => b.name.length - a.name.length)
  for (const remote of ordered) {
    const prefix = `${remote.name}/`
    if (fullName.startsWith(prefix) && fullName.length > prefix.length) {
      return { remote: remote.name, branch: fullName.slice(prefix.length) }
    }
  }
  const slash = fullName.indexOf('/')
  if (slash <= 0 || slash === fullName.length - 1) return null
  return { remote: fullName.slice(0, slash), branch: fullName.slice(slash + 1) }
}

/**
 * Compares two non-current local branches for the unfiltered list:
 * 1. Most recently checked out (`lastUsedAt` descending) first.
 * 2. Among branches with no checkout history, `defaultBranch` first.
 * 3. Most recently committed (`committedAt` descending).
 * 4. Alphabetical by name for deterministic ordering.
 */
function compareLocalRecency(
  a: DetailedBranchInfo,
  b: DetailedBranchInfo,
  defaultBranch: string | null,
): number {
  const aUsed = a.lastUsedAt ?? null
  const bUsed = b.lastUsedAt ?? null
  if (aUsed !== null && bUsed !== null && aUsed !== bUsed) return bUsed - aUsed
  if (aUsed !== null && bUsed === null) return -1
  if (aUsed === null && bUsed !== null) return 1

  if (defaultBranch !== null) {
    const aDefault = a.name === defaultBranch
    const bDefault = b.name === defaultBranch
    if (aDefault !== bDefault) return aDefault ? -1 : 1
  }

  const aTime = a.committedAt ?? -1
  const bTime = b.committedAt ?? -1
  if (aTime !== bTime) return bTime - aTime
  return a.name.localeCompare(b.name)
}

const BOUNDARY_CHARS = new Set(['/', '-', '_', '.'])

interface MatchResult {
  /** Lower is better: 0 exact, 1 prefix, 2 segment-prefix, 3 substring. */
  tier: number
  spans: MatchSpan[]
}

/**
 * Case-insensitive substring match returning the match quality tier and exact highlight span, or
 * `null` when `text` does not contain `queryLower`.
 */
export function matchBranchLabel(text: string, queryLower: string): MatchResult | null {
  if (queryLower === '') return { tier: 0, spans: [] }
  const lower = text.toLowerCase()
  const idx = lower.indexOf(queryLower)
  if (idx === -1) return null
  if (lower.length === queryLower.length) {
    return { tier: 0, spans: [{ start: 0, end: text.length }] }
  }
  if (idx === 0) {
    return { tier: 1, spans: [{ start: 0, end: queryLower.length }] }
  }
  // Prefer a segment-boundary occurrence (e.g. `search` in `feat/search`) when one exists.
  let pos = idx
  while (pos !== -1) {
    if (pos > 0 && BOUNDARY_CHARS.has(lower[pos - 1]!)) {
      return { tier: 2, spans: [{ start: pos, end: pos + queryLower.length }] }
    }
    pos = lower.indexOf(queryLower, pos + 1)
  }
  return { tier: 3, spans: [{ start: idx, end: idx + queryLower.length }] }
}

/**
 * Builds remote-only branch entries: excludes any remote branch that already exists locally,
 * preserves `<remote>/<branch>` display names when multiple remotes could collide or differ from
 * the primary remote, and sorts newest commit first.
 */
function buildRemoteOnlyItems(
  remoteBranches: readonly RemoteBranchInfo[],
  remotes: readonly GitRemote[],
  localNames: ReadonlySet<string>,
): SwitcherRemoteBranchItem[] {
  const parsed: { remote: string; branch: string; info: RemoteBranchInfo }[] = []
  const branchRemoteCount = new Map<string, number>()

  for (const info of remoteBranches) {
    const split = splitRemoteBranchName(info.name, remotes)
    if (!split) continue
    if (localNames.has(split.branch)) continue
    parsed.push({ remote: split.remote, branch: split.branch, info })
    branchRemoteCount.set(split.branch, (branchRemoteCount.get(split.branch) ?? 0) + 1)
  }

  const primaryRemote = remotes.find((r) => r.name === 'origin')?.name ?? remotes[0]?.name ?? null
  const multipleRemotes = remotes.length > 1

  const items: SwitcherRemoteBranchItem[] = parsed.map(({ remote, branch, info }) => {
    const ambiguous =
      (branchRemoteCount.get(branch) ?? 0) > 1 ||
      (multipleRemotes && primaryRemote !== null && remote !== primaryRemote)
    return {
      kind: 'remote',
      id: `remote:${info.name}`,
      fullName: info.name,
      remote,
      branch,
      displayName: ambiguous ? info.name : branch,
      committedAt: info.committedAt,
      highlights: [],
    }
  })

  items.sort((a, b) => {
    const aTime = a.committedAt ?? -1
    const bTime = b.committedAt ?? -1
    if (aTime !== bTime) return bTime - aTime
    return a.displayName.localeCompare(b.displayName)
  })
  return items
}

/**
 * Computes the complete display and keyboard model for the branch switcher:
 * - Unfiltered: current branch first, recently used local branches next, then `Only on the remote`
 *   (omitted when empty), and `New branch…` pinned at the end.
 * - Filtered: matching local and remote-only branches ranked by match quality then recency with
 *   matching parts highlighted, and `Create branch "<query>"` always pinned at the end.
 */
export function buildBranchSwitcherModel({
  branches,
  remoteBranches,
  remotes,
  currentBranch,
  defaultBranch,
  query,
}: BuildBranchSwitcherInput): BranchSwitcherModel {
  const localNames = branches.map((b) => b.name)
  const localSet = new Set(localNames)

  const sortedLocal = [...branches].sort((a, b) => {
    const aCurrent = a.current || (currentBranch !== null && a.name === currentBranch)
    const bCurrent = b.current || (currentBranch !== null && b.name === currentBranch)
    if (aCurrent !== bCurrent) return aCurrent ? -1 : 1
    return compareLocalRecency(a, b, defaultBranch)
  })

  const localItems: SwitcherLocalBranchItem[] = sortedLocal.map((branch) => {
    const isCurrent = branch.current || (currentBranch !== null && branch.name === currentBranch)
    return {
      kind: 'local',
      id: `local:${branch.name}`,
      name: branch.name,
      displayName: branch.name,
      current: isCurrent,
      merged: !isCurrent && branch.worktree === null && branch.merged === true,
      worktree: branch.worktree,
      committedAt: branch.committedAt,
      lastUsedAt: branch.lastUsedAt ?? null,
      highlights: [],
    }
  })

  const remoteItems = buildRemoteOnlyItems(remoteBranches, remotes, localSet)
  const trimmed = query.trim()
  const filtering = trimmed !== ''
  const createRow: SwitcherCreateRow = {
    kind: 'create',
    id: 'action:create',
    name: filtering ? trimmed : null,
  }

  const byId = new Map<string, SwitcherSelectableItem>()
  const selectableIds: string[] = []
  const rows: SwitcherListRow[] = []

  if (!filtering) {
    for (const item of localItems) {
      rows.push(item)
      selectableIds.push(item.id)
      byId.set(item.id, item)
    }
    if (remoteItems.length > 0) {
      rows.push({ kind: 'section', id: 'section:remote', section: 'remote' })
      for (const item of remoteItems) {
        rows.push(item)
        selectableIds.push(item.id)
        byId.set(item.id, item)
      }
    }
  } else {
    const q = trimmed.toLowerCase()
    const ranked: {
      tier: number
      sourceOrder: number
      index: number
      item: SwitcherLocalBranchItem | SwitcherRemoteBranchItem
    }[] = []

    localItems.forEach((item, index) => {
      const match = matchBranchLabel(item.displayName, q)
      if (match) {
        ranked.push({
          tier: match.tier,
          sourceOrder: 0,
          index,
          item: { ...item, highlights: match.spans },
        })
      }
    })
    remoteItems.forEach((item, index) => {
      const displayMatch = matchBranchLabel(item.displayName, q)
      if (displayMatch) {
        ranked.push({
          tier: displayMatch.tier,
          sourceOrder: 1,
          index,
          item: { ...item, highlights: displayMatch.spans },
        })
        return
      }
      // Allow finding `origin/feat/search` even when the row displays `feat/search`.
      const fullMatch = matchBranchLabel(item.fullName, q)
      if (fullMatch) {
        ranked.push({
          tier: fullMatch.tier + 1,
          sourceOrder: 1,
          index,
          item: { ...item, highlights: [] },
        })
      }
    })

    ranked.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier
      if (a.sourceOrder !== b.sourceOrder) return a.sourceOrder - b.sourceOrder
      return a.index - b.index
    })

    for (const entry of ranked) {
      rows.push(entry.item)
      selectableIds.push(entry.item.id)
      byId.set(entry.item.id, entry.item)
    }
  }

  selectableIds.push(createRow.id)
  byId.set(createRow.id, createRow)

  return {
    rows,
    createRow,
    selectableIds,
    byId,
    branchCount: selectableIds.length - 1,
    filtering,
    localNames,
  }
}

/** Picks the initial highlighted item ID when opening the switcher or changing the search query. */
export function initialSwitcherActiveId(model: BranchSwitcherModel): string {
  if (model.filtering) return model.selectableIds[0] ?? model.createRow.id
  const first = model.rows[0]
  if (first?.kind === 'local' && first.current && model.selectableIds.length > 1) {
    // Highlight the first branch the user can actually switch to rather than the current one.
    const secondId = model.selectableIds[1]
    if (secondId && secondId !== model.createRow.id) return secondId
  }
  return model.selectableIds[0] ?? model.createRow.id
}

/** Moves the active item ID up (`-1`) or down (`+1`), clamped to the ends of `selectableIds`. */
export function stepSwitcherActiveId(
  selectableIds: readonly string[],
  activeId: string | null,
  delta: 1 | -1,
): string | null {
  if (selectableIds.length === 0) return null
  if (activeId === null) return delta > 0 ? selectableIds[0]! : selectableIds.at(-1)!
  const index = selectableIds.indexOf(activeId)
  if (index === -1) return selectableIds[0]!
  const next = Math.max(0, Math.min(selectableIds.length - 1, index + delta))
  return selectableIds[next]!
}

/** Shortens a path inside `homeDir` (or standard user home folders) to `~/...` for compact display. */
export function formatWorktreeDisplayPath(rawPath: string, homeDir?: string | null): string {
  if (!rawPath) return ''
  if (!homeDir) {
    return rawPath
      .replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
      .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, '~')
  }
  const windows =
    rawPath.includes('\\') ||
    homeDir.includes('\\') ||
    /^[a-z]:/i.test(rawPath) ||
    /^[a-z]:/i.test(homeDir)
  const normHome = homeDir.replace(/\\/g, '/').replace(/\/+$/, '')
  const normPath = rawPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const cmpHome = windows ? normHome.toLowerCase() : normHome
  const cmpPath = windows ? normPath.toLowerCase() : normPath
  if (cmpPath === cmpHome) return '~'
  if (cmpPath.startsWith(`${cmpHome}/`)) {
    return `~/${normPath.slice(normHome.length + 1)}`
  }
  return rawPath
}

export type SwitcherWorktreeNewSessionAction =
  { kind: 'worktree'; target: WorktreeBranchTarget } | { kind: 'local'; projectPath: string } | null

export interface SwitcherWorktreeActions {
  openSession: WorktreeBranchSession | null
  newSession: SwitcherWorktreeNewSessionAction
}

/**
 * Resolves the two actions shown when picking a branch checked out in another worktree:
 * - `openSession`: latest active session currently working in that folder, if any.
 * - `newSession`: starts a new session in that Kettu worktree, verified external linked worktree,
 *   or the owning project's main checkout (when switching from inside a linked worktree).
 */
export function resolveSwitcherWorktreeActions({
  branchName,
  qualifiedWorktreeFolder,
  ownerProjectPath,
  sessions,
  hostSupportsExistingWorktree,
}: {
  branchName: string
  qualifiedWorktreeFolder: string
  ownerProjectPath: string | null
  sessions: readonly WorktreeBranchSession[]
  hostSupportsExistingWorktree: boolean
}): SwitcherWorktreeActions {
  const base = resolveWorktreeBranchActions({
    branchName,
    qualifiedWorktreeFolder,
    sessions,
    hostSupportsExistingWorktree,
  })
  if (base.newSessionTarget) {
    return {
      openSession: base.openSession,
      newSession: { kind: 'worktree', target: base.newSessionTarget },
    }
  }
  if (ownerProjectPath && sameWorktreeFolder(qualifiedWorktreeFolder, ownerProjectPath)) {
    return {
      openSession: base.openSession,
      newSession: { kind: 'local', projectPath: ownerProjectPath },
    }
  }
  if (hostSupportsExistingWorktree && ownerProjectPath) {
    return {
      openSession: base.openSession,
      newSession: {
        kind: 'worktree',
        target: {
          projectPath: ownerProjectPath,
          worktreePath: qualifiedWorktreeFolder,
          branch: branchName,
        },
      },
    }
  }
  return { openSession: base.openSession, newSession: null }
}

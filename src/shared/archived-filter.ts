// Pure host-scoped project-filter normalization and navigation-intent reconciliation for
// Settings › Archived sessions. Keeps local and remote projects with identical native paths
// strictly isolated by host id.

const HOST_PREFIX = 'kettu-host:'
const HOST_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/

/** Synthetic project filter key matching scratch / bot_main ("No project") archived sessions. */
export const ARCHIVED_NO_PROJECT_KEY = '__no_project__'

/**
 * One-shot navigation intent for Settings › Archived's initial project filter.
 *
 * - `seq` increases monotonically on every Archived navigation so re-opening the same project or
 *   explicitly clearing back to all projects always takes effect even when `ArchivedSection`
 *   remains mounted.
 * - `hostId` scopes the intent to a specific host (`null` for this computer, or a remote host id).
 *   `undefined` represents a host-agnostic direct Settings entry point (e.g. Settings › Storage ›
 *   Archived sessions), which applies to whichever host is shown and always clears `projectFilter`
 *   to `null`.
 */
export interface ArchivedFilterNavigation {
  seq: number
  hostId?: string | null
  projectFilter: string | null
}

/** Whether a resolved Settings place targets Settings › Archived sessions (`storage/archived`). */
export function isArchivedSettingsPlace(place: {
  section: string | null
  item: string | null
}): boolean {
  return place.section === 'storage' && place.item === 'archived'
}

function splitArchivedHostPath(path: string): { hostId: string; nativePath: string } | null {
  if (!path.startsWith(HOST_PREFIX)) return null
  const matched = HOST_QUALIFIED.exec(path)
  if (matched) return { hostId: matched[1]!, nativePath: matched[2]! }
  const sep = path.indexOf(':', HOST_PREFIX.length)
  if (sep > HOST_PREFIX.length) {
    return { hostId: path.slice(HOST_PREFIX.length, sep), nativePath: path.slice(sep + 1) }
  }
  return null
}

function onArchivedHost(hostId: string | null, path: string): string {
  return hostId === null ? path : `${HOST_PREFIX}${hostId}:${path}`
}

/**
 * Normalizes a project path or `ARCHIVED_NO_PROJECT_KEY` into the `projectFilter` key format used
 * by `ArchivedSection`, scoped strictly to `hostId`:
 * - `null` / `undefined` / blank -> `null` (all projects)
 * - `ARCHIVED_NO_PROJECT_KEY` -> `ARCHIVED_NO_PROJECT_KEY`
 * - Local host (`hostId === null`): accepts bare local paths; rejects remote-qualified paths.
 * - Remote host (`hostId !== null`): keeps paths already qualified for `hostId`, qualifies bare
 *   native paths as `kettu-host:<hostId>:<path>`, and rejects paths qualified for another host.
 */
export function normalizeArchivedProjectFilter(
  hostId: string | null,
  projectPath: string | null | undefined,
): string | null {
  if (projectPath === null || projectPath === undefined) return null
  if (projectPath.trim().length === 0) return null
  if (projectPath === ARCHIVED_NO_PROJECT_KEY) return ARCHIVED_NO_PROJECT_KEY
  const qualified = splitArchivedHostPath(projectPath)
  if (qualified) {
    if (qualified.nativePath.trim().length === 0) return null
    if (hostId === null || qualified.hostId !== hostId) return null
    return projectPath
  }
  if (projectPath.startsWith(HOST_PREFIX)) return null
  return onArchivedHost(hostId, projectPath)
}

/** Whether `navigation` applies to an Archived view currently showing `hostId`. */
export function archivedNavigationMatchesHost(
  navigation: ArchivedFilterNavigation | null,
  hostId: string | null,
): navigation is ArchivedFilterNavigation {
  if (!navigation) return false
  return navigation.hostId === undefined || navigation.hostId === hostId
}

/** Computes initial `projectFilter` and `appliedSeq` when `ArchivedSection` mounts on `hostId`. */
export function resolveInitialArchivedFilter(
  navigation: ArchivedFilterNavigation | null,
  hostId: string | null,
): { projectFilter: string | null; appliedSeq: number } {
  if (!archivedNavigationMatchesHost(navigation, hostId)) {
    return { projectFilter: null, appliedSeq: 0 }
  }
  return {
    projectFilter: normalizeArchivedProjectFilter(hostId, navigation.projectFilter),
    appliedSeq: navigation.seq,
  }
}

export interface ArchivedSectionFilterSyncInput {
  prevHostId: string | null
  hostId: string | null
  appliedSeq: number
  navigation: ArchivedFilterNavigation | null
  currentProjectFilter: string | null
}

export interface ArchivedSectionFilterSyncResult {
  hostChanged: boolean
  navigationApplied: boolean
  nextAppliedSeq: number
  nextProjectFilter: string | null
  /** True when query, debouncedQuery, agentFilter, and selection should reset. */
  resetAuxFilters: boolean
}

/**
 * Reconciles `ArchivedSection`'s `projectFilter` across host switches and live Archived
 * navigation updates while mounted:
 * - A fresh navigation matching `hostId` (`seq !== appliedSeq`) applies its normalized
 *   `projectFilter` (even across a simultaneous host change or when clearing back to `null`) and
 *   resets search / agent filters / selection.
 * - A host change without a fresh matching navigation resets `projectFilter` to `null` and clears
 *   host-scoped UI state.
 * - Otherwise preserves the user's current `projectFilter`.
 */
export function reconcileArchivedSectionFilter(
  input: ArchivedSectionFilterSyncInput,
): ArchivedSectionFilterSyncResult {
  const hostChanged = input.prevHostId !== input.hostId
  const nav = input.navigation
  const hasFreshMatchingNav =
    archivedNavigationMatchesHost(nav, input.hostId) && nav.seq !== input.appliedSeq

  if (hasFreshMatchingNav) {
    return {
      hostChanged,
      navigationApplied: true,
      nextAppliedSeq: nav.seq,
      nextProjectFilter: normalizeArchivedProjectFilter(input.hostId, nav.projectFilter),
      resetAuxFilters: true,
    }
  }

  if (hostChanged) {
    return {
      hostChanged: true,
      navigationApplied: false,
      nextAppliedSeq: input.appliedSeq,
      nextProjectFilter: null,
      resetAuxFilters: true,
    }
  }

  return {
    hostChanged: false,
    navigationApplied: false,
    nextAppliedSeq: input.appliedSeq,
    nextProjectFilter: input.currentProjectFilter,
    resetAuxFilters: false,
  }
}

// Selection state helpers and sequential batch runner for the Artifacts page.

/** Which list on the Artifacts page currently owns multi-select mode. */
export type SelectionScope = 'live' | 'trash'

/** Visual checkbox state for a project or session group heading. */
export type GroupCheckState = 'off' | 'mixed' | 'on'

/** Result of toggling one artifact card or a Shift-click range inside an ordered list. */
export interface ArtifactSelectionUpdate {
  selected: Set<string>
  anchorId: string | null
}

/**
 * Toggles `targetId` in `selected`, or applies its toggled state across the contiguous range
 * between `anchorId` and `targetId` in `orderedIds` when `shiftKey` is held and `anchorId` is
 * present in `orderedIds`.
 */
export function toggleArtifactSelection(
  selected: ReadonlySet<string>,
  orderedIds: readonly string[],
  targetId: string,
  anchorId: string | null,
  shiftKey: boolean,
): ArtifactSelectionUpdate {
  const next = new Set(selected)
  const wantSelected = !selected.has(targetId)
  if (shiftKey && anchorId !== null) {
    const from = orderedIds.indexOf(anchorId)
    const to = orderedIds.indexOf(targetId)
    if (from >= 0 && to >= 0) {
      const start = Math.min(from, to)
      const end = Math.max(from, to)
      for (let i = start; i <= end; i++) {
        const id = orderedIds[i]!
        if (wantSelected) next.add(id)
        else next.delete(id)
      }
      return { selected: next, anchorId }
    }
  }
  if (wantSelected) next.add(targetId)
  else next.delete(targetId)
  return { selected: next, anchorId: targetId }
}

/**
 * Toggles every artifact in a group: deselects the whole group when all of its items are already
 * selected, and selects every item in the group otherwise.
 */
export function toggleGroupSelection(
  selected: ReadonlySet<string>,
  groupIds: readonly string[],
): Set<string> {
  const next = new Set(selected)
  if (groupIds.length === 0) return next
  const allSelected = groupIds.every((id) => next.has(id))
  for (const id of groupIds) {
    if (allSelected) next.delete(id)
    else next.add(id)
  }
  return next
}

/** Checkbox state and counts for one project or session group. */
export function groupSelectionState(
  groupIds: readonly string[],
  selected: ReadonlySet<string>,
): { state: GroupCheckState; selectedCount: number; total: number } {
  const total = groupIds.length
  let selectedCount = 0
  for (const id of groupIds) {
    if (selected.has(id)) selectedCount += 1
  }
  const state: GroupCheckState =
    selectedCount === 0 ? 'off' : selectedCount === total ? 'on' : 'mixed'
  return { state, selectedCount, total }
}

/** Selects every artifact id currently visible under the active filters. */
export function selectAllInView(visibleIds: readonly string[]): Set<string> {
  return new Set(visibleIds)
}

/** Inverts selection strictly within the currently visible filtered artifacts. */
export function invertSelectionInView(
  visibleIds: readonly string[],
  selected: ReadonlySet<string>,
): Set<string> {
  const next = new Set<string>()
  for (const id of visibleIds) {
    if (!selected.has(id)) next.add(id)
  }
  return next
}

/** Drops selected ids that are no longer visible after a filter, search, or list update. */
export function pruneArtifactSelection(
  selected: ReadonlySet<string>,
  visibleIds: readonly string[],
): Set<string> {
  if (selected.size === 0) return new Set()
  const visible = new Set(visibleIds)
  const next = new Set<string>()
  for (const id of selected) {
    if (visible.has(id)) next.add(id)
  }
  return next
}

/** Aggregated outcome of a sequential batch operation across artifacts. */
export interface BatchArtifactOpResult {
  succeededIds: string[]
  failedIds: string[]
  firstError: string | null
}

/**
 * Runs an async operation over each unique artifact sequentially so host SQLite writes do not
 * contend, skipping items rejected by `preflight` (such as offline remote hosts) and continuing
 * past individual failures without aborting the remaining items.
 */
export async function runBatchArtifactOp<T extends { id: string }>(
  items: readonly T[],
  op: (item: T) => Promise<void>,
  options: {
    preflight?: (item: T) => string | null
    formatError?: (reason: unknown) => string
  } = {},
): Promise<BatchArtifactOpResult> {
  const formatError =
    options.formatError ??
    ((reason: unknown) => (reason instanceof Error ? reason.message : String(reason)))
  const seen = new Set<string>()
  const succeededIds: string[] = []
  const failedIds: string[] = []
  let firstError: string | null = null

  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    const blocked = options.preflight?.(item) ?? null
    if (blocked !== null) {
      failedIds.push(item.id)
      if (firstError === null) firstError = blocked
      continue
    }
    try {
      await op(item)
      succeededIds.push(item.id)
    } catch (reason) {
      failedIds.push(item.id)
      if (firstError === null) firstError = formatError(reason)
    }
  }

  return { succeededIds, failedIds, firstError }
}

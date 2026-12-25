// Shared multi-selection helpers for Git lists (History commit lists/tables and Changes trees):
// single click, Shift range extend, Cmd/Ctrl toggle, Shift+Arrow keyboard extend, and right-click
// preservation when right-clicking an already-selected item.

export interface ListSelectionState {
  readonly selected: ReadonlySet<string>
  readonly anchor: string | null
  readonly focus: string | null
}

export const EMPTY_LIST_SELECTION: ListSelectionState = {
  selected: new Set(),
  anchor: null,
  focus: null,
}

export function singleListSelection(key: string): ListSelectionState {
  return {
    selected: new Set([key]),
    anchor: key,
    focus: key,
  }
}

export function toggleListSelection(state: ListSelectionState, key: string): ListSelectionState {
  const next = new Set(state.selected)
  if (next.has(key)) {
    next.delete(key)
    const nextAnchor =
      state.anchor === key ? (next.size > 0 ? [...next][next.size - 1]! : null) : state.anchor
    return { selected: next, anchor: nextAnchor, focus: key }
  }
  next.add(key)
  return { selected: next, anchor: key, focus: key }
}

export function extendListSelection(
  state: ListSelectionState,
  orderedKeys: readonly string[],
  targetKey: string,
  options?: { additive?: boolean; fallbackAnchor?: string | null },
): ListSelectionState {
  const targetIndex = orderedKeys.indexOf(targetKey)
  if (targetIndex < 0) return state
  const rawAnchor = state.anchor ?? options?.fallbackAnchor ?? state.focus ?? targetKey
  const anchorIndex = orderedKeys.indexOf(rawAnchor)
  const resolvedAnchor = anchorIndex >= 0 ? rawAnchor : targetKey
  const start = anchorIndex >= 0 ? Math.min(anchorIndex, targetIndex) : targetIndex
  const end = anchorIndex >= 0 ? Math.max(anchorIndex, targetIndex) : targetIndex
  const next = options?.additive ? new Set(state.selected) : new Set<string>()
  for (let i = start; i <= end; i++) {
    next.add(orderedKeys[i]!)
  }
  return {
    selected: next,
    anchor: resolvedAnchor,
    focus: targetKey,
  }
}

export function selectForContextMenu(state: ListSelectionState, key: string): ListSelectionState {
  if (state.selected.has(key)) return state
  return singleListSelection(key)
}

export function pruneListSelection(
  state: ListSelectionState,
  validKeys: ReadonlySet<string>,
): ListSelectionState {
  if (state.selected.size === 0 && state.anchor === null && state.focus === null) return state
  let changed = false
  const next = new Set<string>()
  for (const key of state.selected) {
    if (validKeys.has(key)) next.add(key)
    else changed = true
  }
  const anchor = state.anchor !== null && validKeys.has(state.anchor) ? state.anchor : null
  const focus = state.focus !== null && validKeys.has(state.focus) ? state.focus : null
  if (!changed && anchor === state.anchor && focus === state.focus) return state
  return { selected: next, anchor, focus }
}

export function orderedSelection<T>(
  orderedItems: readonly T[],
  keyOf: (item: T) => string,
  selected: ReadonlySet<string>,
): T[] {
  if (selected.size === 0) return []
  const result: T[] = []
  for (const item of orderedItems) {
    if (selected.has(keyOf(item))) result.push(item)
  }
  return result
}

// The rows picked in Activity's Completed section, sessions and workflow tasks alike, by row key.

export interface CompletedSelection {
  /** Whether the section shows its checkboxes. */
  active: boolean
  picked: readonly string[]
  /** Where a Shift-click range starts: the row picked last. */
  anchor: string | null
  /** Every row that can be picked, as the section lists them. */
  order: readonly string[]
}

export const NO_COMPLETED_SELECTION: CompletedSelection = {
  active: false,
  picked: [],
  anchor: null,
  order: [],
}

const SESSION = 'session:'
const TASK = 'task:'

export function completedKey(kind: 'session' | 'task', id: string): string {
  return (kind === 'task' ? TASK : SESSION) + id
}

export function splitCompletedKeys(keys: readonly string[]): {
  sessionIds: string[]
  taskIds: string[]
} {
  const sessionIds: string[] = []
  const taskIds: string[] = []
  for (const key of keys) {
    if (key.startsWith(TASK)) taskIds.push(key.slice(TASK.length))
    else if (key.startsWith(SESSION)) sessionIds.push(key.slice(SESSION.length))
  }
  return { sessionIds, taskIds }
}

/** The picked keys in the section's order. */
function inOrder(state: CompletedSelection, picked: ReadonlySet<string>): string[] {
  return state.order.filter((key) => picked.has(key))
}

/** Adds the row, or takes it out; the first one starts selecting. */
export function toggleCompleted(state: CompletedSelection, key: string): CompletedSelection {
  if (!state.order.includes(key)) return state
  const picked = new Set(state.picked)
  if (!picked.delete(key)) picked.add(key)
  return { ...state, active: true, picked: inOrder(state, picked), anchor: key }
}

/**
 * Adds every row from the anchor, or `current` when nothing was picked yet, to this one. Rows
 * picked before stay picked, as with any list of checkboxes.
 */
export function pickCompletedRange(
  state: CompletedSelection,
  key: string,
  current: string | null,
): CompletedSelection {
  const to = state.order.indexOf(key)
  if (to === -1) return state
  const anchor = state.anchor ?? current
  const at = anchor === null ? -1 : state.order.indexOf(anchor)
  const from = at === -1 ? to : at
  const range = state.order.slice(Math.min(from, to), Math.max(from, to) + 1)
  return {
    ...state,
    active: true,
    picked: inOrder(state, new Set([...state.picked, ...range])),
    anchor: key,
  }
}

/** Picks every row, or none when all of them are. */
export function toggleAllCompleted(state: CompletedSelection): CompletedSelection {
  const all = state.picked.length === state.order.length
  return { ...state, picked: all ? [] : [...state.order], anchor: null }
}

export function invertCompleted(state: CompletedSelection): CompletedSelection {
  const picked = new Set(state.picked)
  return { ...state, picked: state.order.filter((key) => !picked.has(key)), anchor: null }
}

/** Takes the section's rows as they are now: one that left drops out, and with none it ends. */
export function syncCompletedOrder(
  state: CompletedSelection,
  order: readonly string[],
): CompletedSelection {
  if (order.length === 0) return NO_COMPLETED_SELECTION
  if (
    order.length === state.order.length &&
    order.every((key, index) => key === state.order[index])
  ) {
    return state
  }
  const next = { ...state, order }
  return {
    ...next,
    picked: inOrder(next, new Set(state.picked)),
    anchor: state.anchor !== null && order.includes(state.anchor) ? state.anchor : null,
  }
}

export interface ActivityOrderNode {
  id: string
  /** The rows shown under it, none while it is folded. */
  children: readonly ActivityOrderNode[]
}

/** The rows of Activity's list from top to bottom, which a Shift-click range there follows. */
export function activityVisibleOrder(nodes: readonly ActivityOrderNode[]): string[] {
  return nodes.flatMap((node) => [node.id, ...activityVisibleOrder(node.children)])
}

import {
  arrangeSurfaceTabKeys,
  cleanupSurfaceRestoreKeys,
  mergeSurfaceTabOrder,
  replaceSurfaceKeyInOrder,
  stageSurfaceRestoreKeys,
} from '@shared/browser'
import { isAwayTab } from './tab-windows'
import {
  closeBottomTerminal,
  docKey,
  isBotBoardPanel,
  isDocKind,
  leaveEmptySidePanel,
  selectDoc,
  toggleSidePane,
  useViewStore,
  type DocKind,
  type SidePane,
  type SingleTab,
} from './view'

/** The kinds a session has several tabs of: terminals, browser pages and devices. */
export type SurfaceKind = 'terminal' | 'browser' | 'devices'

/** A tab's kind: one of the three, a doc/side tab, a kind a session has one of, or the blank tab. */
export type TabKind = SurfaceKind | DocKind | SingleTab | 'surfaces'

export function isSurfaceKind(pane: SidePane | null | undefined): pane is SurfaceKind {
  return pane === 'terminal' || pane === 'browser' || pane === 'devices'
}

/** A tab's place in the row: its kind and its id within that kind, empty for a kind of one. */
export function surfaceKey(kind: TabKind, id = ''): string {
  return `${kind}:${id}`
}

export function kindOfKey(key: string): TabKind {
  return key.slice(0, key.indexOf(':')) as TabKind
}

// Per panel, keys of tabs that are away for now and keep their place: pages a restart reopens.
const awaited = new Map<string, Set<string>>()

/** Keeps the place of tabs that will come back under other keys, until `replaceSurfaceKey`. */
export function awaitSurfaceKeys(panel: string, keys: readonly string[]): void {
  if (keys.length > 0) awaited.set(panel, new Set(keys))
  else awaited.delete(panel)
}

/**
 * Moves awaited keys in `panel`'s saved order into a disjoint temporary namespace before restoring
 * tabs, preventing newly allocated tab ids from colliding with pending old ids in `sideOrder`.
 */
export function stageSurfaceKeys(panel: string, keys: readonly string[]): string[] {
  let stagedKeys: string[] = []
  useViewStore.setState((s) => {
    const current = s.sideOrder[panel]
    const staged = stageSurfaceRestoreKeys(current, keys)
    stagedKeys = staged.stagedKeys
    if (!current || !staged.order) return s
    return { sideOrder: { ...s.sideOrder, [panel]: staged.order } }
  })
  awaitSurfaceKeys(panel, stagedKeys)
  return stagedKeys
}

/** Clears awaited placeholders and removes any unfulfilled temporary restore keys from `sideOrder`. */
export function finishSurfaceRestore(panel: string, stagedKeys: readonly string[]): void {
  awaitSurfaceKeys(panel, [])
  if (stagedKeys.length === 0) return
  const remove = new Set(stagedKeys)
  useViewStore.setState((s) => {
    const cleaned = cleanupSurfaceRestoreKeys(s.sideOrder[panel], remove)
    if (!cleaned) return s
    const sideOrder = { ...s.sideOrder }
    if (cleaned.length > 0) sideOrder[panel] = cleaned
    else delete sideOrder[panel]
    return { sideOrder }
  })
}

/** A tab came back under a new key: it takes the place its old key held. */
export function replaceSurfaceKey(panel: string, from: string, to: string): void {
  awaited.get(panel)?.delete(from)
  if (from === to) return
  useViewStore.setState((s) => {
    const next = replaceSurfaceKeyInOrder(s.sideOrder[panel], from, to)
    if (!next) return s
    return { sideOrder: { ...s.sideOrder, [panel]: next } }
  })
}

/** The keys in the row's order: those the row knows where it had them, new ones after them. */
export function arrangeSurfaceKeys(
  order: readonly string[] | undefined,
  keys: readonly string[],
): string[] {
  return arrangeSurfaceTabKeys(order, keys)
}

/** Keeps the row as shown, so a tab that opens later lands after every tab already there. */
export function recordSurfaceOrder(panel: string, keys: readonly string[]): void {
  useViewStore.setState((s) => {
    const before = s.sideOrder[panel] ?? []
    const next = mergeSurfaceTabOrder(before, keys, awaited.get(panel))
    if (before.length === next.length && before.every((key, index) => key === next[index])) {
      return s
    }
    const sideOrder = { ...s.sideOrder }
    delete sideOrder[panel]
    if (next.length > 0) sideOrder[panel] = next
    return { sideOrder }
  })
}

/** Moves a tab to another place in the row. */
export function moveSurfaceTab(
  panel: string,
  keys: readonly string[],
  key: string,
  to: number,
): void {
  const next = keys.filter((other) => other !== key)
  if (next.length === keys.length) return
  next.splice(Math.min(Math.max(to, 0), next.length), 0, key)
  recordSurfaceOrder(panel, next)
}

/**
 * Decides what the side panel should show when `item` is closed from `items`:
 * - `'keep'`: another tab stays selected (closing an unselected tab, or one side of a split
 *   terminal whose other side remains open).
 * - `{ select: T }`: hand the panel to the nearest unselected neighbor (after `item`, else before).
 * - `'empty'`: `item` was the last open tab, so collapse the panel or fall back to `'surfaces'`.
 */
export function nextAfterClose<T extends { key: string; selected: boolean }>(
  items: readonly T[],
  item: T,
): 'keep' | 'empty' | { select: T } {
  if (!item.selected) return 'keep'
  if (items.some((other) => other.key !== item.key && other.selected)) return 'keep'
  const index = items.findIndex((other) => other.key === item.key)
  const neighbor = [...items.slice(index + 1), ...items.slice(0, index).reverse()].find(
    (other) => !other.selected,
  )
  return neighbor ? { select: neighbor } : 'empty'
}

/**
 * A kind's last tab went while the panel shows it: the panel shows the nearest tab of another
 * kind, after where that kind's tabs were or else before, and collapses or shows the side panel's
 * list once the row is empty. A panel showing something else is left as it is.
 */
export function foldSurface(panel: string, kind: SurfaceKind): void {
  const view = useViewStore.getState()
  if (
    kind === 'terminal' &&
    (view.terminalPlacement === 'bottom' ||
      view.main.kind === 'bot' ||
      isBotBoardPanel(view, panel))
  ) {
    closeBottomTerminal(panel)
    return
  }
  if (view.sidePane[panel] !== kind) return
  showNearest(panel, (key) => kindOfKey(key) === kind)
}

/**
 * The tab the panel shows went to a window of its own: the panel goes on with the nearest. The
 * kinds a session has several of fold once their last tab is gone, with `foldSurface`.
 */
export function leaveAwayTab(panel: string): void {
  const { sidePane, sideDoc } = useViewStore.getState()
  const pane = sidePane[panel]
  if (!pane || isSurfaceKind(pane)) return
  const shown = pane === 'file' ? 'files:' : isDocKind(pane) ? sideDoc[panel] : `${pane}:`
  if (!shown || !isAwayTab(panel, shown)) return
  showNearest(panel, (key) => key === shown)
}

/** Shows the tab nearest to those that `left`, or an empty panel when the row has no other. */
function showNearest(panel: string, left: (key: string) => boolean): void {
  const view = useViewStore.getState()
  const order = view.sideOrder[panel] ?? []
  const last = order.findLastIndex(left)
  const singles = (view.sideTabs[panel] ?? []).filter((tab) => !isAwayTab(panel, `${tab}:`))
  const singleTabs = new Set<string>(singles)
  const docKeys = (view.sideDocs[panel] ?? []).map(docKey).filter((key) => !isAwayTab(panel, key))
  const others = order
    .map((key, index) => ({ key, kind: kindOfKey(key), index }))
    .filter((other) => {
      if (left(other.key) || other.kind === 'surfaces' || isAwayTab(panel, other.key)) return false
      if (isDocKind(other.kind)) return docKeys.includes(other.key)
      if (isSurfaceKind(other.kind)) return true
      return singleTabs.has(other.kind)
    })
  const next = others.find((other) => other.index > last) ?? others.at(-1)
  if (next && isDocKind(next.kind)) selectDoc(panel, next.key)
  else if (next) toggleSidePane(panel, next.kind, true)
  else if (docKeys[0]) selectDoc(panel, docKeys[0])
  else if (singles[0]) toggleSidePane(panel, singles[0], true)
  else leaveEmptySidePanel(panel)
}

// Title bar toolbar layout: movable button ids, defaults, validation and lenient normalization
// shared across main, preload and renderer.

/** Movable buttons that can sit in the toolbar's left or right group, in catalog order. */
export const TOOLBAR_ITEMS = [
  'pin',
  'search',
  'activity',
  'new-session',
  'overview',
  'all-history',
  'terminal',
  'settings',
] as const

export type ToolbarItem = (typeof TOOLBAR_ITEMS)[number]

/** Toolbar entries that can be hidden: Back and Forward (`history`) plus every movable button. */
export const TOOLBAR_HIDEABLE_ITEMS = ['history', ...TOOLBAR_ITEMS] as const
export type ToolbarHideableItem = (typeof TOOLBAR_HIDEABLE_ITEMS)[number]

export type ToolbarSide = 'left' | 'right'

export interface ToolbarLayout {
  toolbarLeft: ToolbarItem[]
  toolbarRight: ToolbarItem[]
  toolbarHidden: ToolbarHideableItem[]
}

export const DEFAULT_TOOLBAR_LEFT: readonly ToolbarItem[] = ['pin']

export const DEFAULT_TOOLBAR_RIGHT: readonly ToolbarItem[] = [
  'search',
  'activity',
  'new-session',
  'overview',
  'all-history',
  'terminal',
  'settings',
]

export const DEFAULT_TOOLBAR_HIDDEN: readonly ToolbarHideableItem[] = [
  'new-session',
  'overview',
  'all-history',
  'terminal',
  'settings',
]

const TOOLBAR_ITEM_SET = new Set<string>(TOOLBAR_ITEMS)
const TOOLBAR_HIDEABLE_SET = new Set<string>(TOOLBAR_HIDEABLE_ITEMS)

export function isToolbarItem(value: unknown): value is ToolbarItem {
  return typeof value === 'string' && TOOLBAR_ITEM_SET.has(value)
}

export function isToolbarHideableItem(value: unknown): value is ToolbarHideableItem {
  return typeof value === 'string' && TOOLBAR_HIDEABLE_SET.has(value)
}

/** Strict check for a list of distinct movable toolbar item ids. */
export function isToolbarItemList(value: unknown): value is ToolbarItem[] {
  if (!Array.isArray(value) || value.length > TOOLBAR_ITEMS.length) return false
  const seen = new Set<ToolbarItem>()
  for (const entry of value) {
    if (!isToolbarItem(entry) || seen.has(entry)) return false
    seen.add(entry)
  }
  return true
}

/** Strict check for a list of distinct hideable toolbar ids (including `history`). */
export function isToolbarHiddenList(value: unknown): value is ToolbarHideableItem[] {
  if (!Array.isArray(value) || value.length > TOOLBAR_HIDEABLE_ITEMS.length) return false
  const seen = new Set<ToolbarHideableItem>()
  for (const entry of value) {
    if (!isToolbarHideableItem(entry) || seen.has(entry)) return false
    seen.add(entry)
  }
  return true
}

/** Whether `left` and `right` partition `TOOLBAR_ITEMS` with every item appearing once. */
export function isToolbarPartition(
  left: readonly ToolbarItem[],
  right: readonly ToolbarItem[],
): boolean {
  if (left.length + right.length !== TOOLBAR_ITEMS.length) return false
  const seen = new Set<ToolbarItem>()
  for (const item of left) {
    if (seen.has(item)) return false
    seen.add(item)
  }
  for (const item of right) {
    if (seen.has(item)) return false
    seen.add(item)
  }
  return seen.size === TOOLBAR_ITEMS.length
}

function readUniqueItems(value: readonly unknown[]): ToolbarItem[] {
  const seen = new Set<ToolbarItem>()
  const out: ToolbarItem[] = []
  for (const entry of value) {
    if (isToolbarItem(entry) && !seen.has(entry)) {
      seen.add(entry)
      out.push(entry)
    }
  }
  return out
}

function readUniqueHideable(value: readonly unknown[]): ToolbarHideableItem[] {
  const seen = new Set<ToolbarHideableItem>()
  const out: ToolbarHideableItem[] = []
  for (const entry of value) {
    if (isToolbarHideableItem(entry) && !seen.has(entry)) {
      seen.add(entry)
      out.push(entry)
    }
  }
  return out
}

/**
 * Leniently normalizes stored toolbar lists: drops unknown ids, removes duplicates (with left
 * taking precedence if an id appears on both sides), and appends any missing catalog items to the
 * end of the right list as hidden.
 */
export function normalizeToolbarSettings(
  rawLeft: unknown,
  rawRight: unknown,
  rawHidden: unknown,
): ToolbarLayout {
  const hasLeft = Array.isArray(rawLeft)
  const hasRight = Array.isArray(rawRight)
  const hidden = Array.isArray(rawHidden)
    ? readUniqueHideable(rawHidden)
    : [...DEFAULT_TOOLBAR_HIDDEN]

  if (!hasLeft && !hasRight) {
    return {
      toolbarLeft: [...DEFAULT_TOOLBAR_LEFT],
      toolbarRight: [...DEFAULT_TOOLBAR_RIGHT],
      toolbarHidden: hidden,
    }
  }

  const left = hasLeft ? readUniqueItems(rawLeft) : []
  const seen = new Set<ToolbarItem>(left)
  const right: ToolbarItem[] = []
  const sourceRight = hasRight ? rawRight : DEFAULT_TOOLBAR_RIGHT
  for (const entry of sourceRight) {
    if (isToolbarItem(entry) && !seen.has(entry)) {
      seen.add(entry)
      right.push(entry)
    }
  }

  const hiddenSet = new Set<ToolbarHideableItem>(hidden)
  for (const item of TOOLBAR_ITEMS) {
    if (seen.has(item)) continue
    seen.add(item)
    right.push(item)
    if (!hiddenSet.has(item)) {
      hiddenSet.add(item)
      hidden.push(item)
    }
  }

  return { toolbarLeft: left, toolbarRight: right, toolbarHidden: hidden }
}

/** Whether a toolbar layout matches the default for the current platform's available items. */
export function isDefaultToolbar(
  layout: {
    toolbarLeft: readonly ToolbarItem[]
    toolbarRight: readonly ToolbarItem[]
    toolbarHidden: readonly ToolbarHideableItem[]
  },
  options: { includePin?: boolean } = {},
): boolean {
  const includePin = options.includePin ?? true
  const keep = (item: ToolbarHideableItem): boolean => includePin || item !== 'pin'
  const left = layout.toolbarLeft.filter(keep)
  const right = layout.toolbarRight.filter(keep)
  const hidden = layout.toolbarHidden.filter(keep)
  const defaultLeft = DEFAULT_TOOLBAR_LEFT.filter(keep)
  const defaultRight = DEFAULT_TOOLBAR_RIGHT.filter(keep)
  const defaultHidden = DEFAULT_TOOLBAR_HIDDEN.filter(keep)
  if (left.length !== defaultLeft.length || right.length !== defaultRight.length) return false
  if (hidden.length !== defaultHidden.length) return false
  if (!left.every((item, i) => item === defaultLeft[i])) return false
  if (!right.every((item, i) => item === defaultRight[i])) return false
  const defaultHiddenSet = new Set<ToolbarHideableItem>(defaultHidden)
  return hidden.every((item) => defaultHiddenSet.has(item))
}

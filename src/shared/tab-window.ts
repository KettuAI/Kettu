// One tab of a side panel in a window of its own: a page of the built-in browser, a terminal or an
// artifact. The tab stays in its panel's row, which leads to the window while there is one.

export const TAB_WINDOW_KINDS = ['browser', 'terminal', 'artifact'] as const

export type TabWindowKind = (typeof TAB_WINDOW_KINDS)[number]

/** The tab a window shows. */
export interface TabWindowTarget {
  kind: TabWindowKind
  /** The page's tab, the terminal or the artifact, by its id. */
  id: string
  /** The session whose panel has the tab; null for an artifact that was open in the main area. */
  sessionId: string | null
  projectPath: string | null
  /** The terminal that is split with it, which its window shows too. */
  beside?: string
}

/** One open window, as every page hears of it. */
export interface TabWindowState extends TabWindowTarget {
  /** Whether it stays above other apps' windows, which each window has for itself. */
  pinned: boolean
}

/** Where an artifact's window opens it: a canvas page's id, or a deck's slide from 1. */
export type TabWindowPage = string | number

export interface TabWindowsPart {
  /** Tabs in windows of their own, which only the desktop app has. */
  tabWindows?: TabWindowsApi
}

/** What a page does with these windows, as `window.kettu.tabWindows`. */
export interface TabWindowsApi {
  /** The tab this window is for; null in every other window. */
  own: TabWindowTarget | null
  list(): Promise<TabWindowState[]>
  onChanged(listener: (windows: TabWindowState[]) => void): () => void
  /** Opens a window for the tab, or shows the one it has; `at` is where the tab was dropped. */
  open(target: TabWindowTarget, at?: ScreenPoint): void
  /** Shows the window, an artifact's at one of its pages when given: a page's id or a slide. */
  show(key: string, page?: TabWindowPage): void
  /** In an artifact's window: another window asked for one of its pages. */
  onPage(listener: (page: TabWindowPage) => void): () => void
  /** Closes the window, which leaves the tab in its panel; false when unsaved edits kept it. */
  close(key: string): Promise<boolean>
  /** Closes the window and shows the tab where it came from. */
  putBack(key: string): void
  pin(key: string, pinned: boolean): void
  /** From a tab's window: shows its session. */
  showSession(): void
  /**
   * From a tab's window: puts `text`, or the tab itself without one, into its session's composer
   * in whichever window has it, and leaves that window where it is.
   */
  compose(text: string | null): void
  /** From a terminal's window: the terminal that took the place of the one that ended. */
  renewed(id: string): void
  /** From a terminal's window: the terminal it shows beside its own, null once there is none. */
  split(beside: string | null): void
  /** Draws the window a dragged tab would open, under the pointer and over the desktop. */
  outline(look: TabOutline | null): void
}

/** What the outline shows of a tab that is dragged outside its window. */
export interface TabOutline {
  kind: TabWindowKind
  name: string
  /** What letting go there does. */
  hint: string
  /** The theme's own, as `#rrggbb` or `rgba()`. */
  colors: Record<(typeof OUTLINE_COLORS)[number], string>
}

export interface TabWindowInvokes {
  'tab-windows:list': { args: []; result: TabWindowState[] }
  'tab-window:close': { args: [key: string]; result: boolean }
}

export interface TabWindowEvents {
  'tab-windows:changed': TabWindowState[]
  'tab-window:page': TabWindowPage
}

export interface TabWindowSends {
  'tab-window:open': [target: TabWindowTarget, at: ScreenPoint | null]
  'tab-window:show': [key: string, page: TabWindowPage | null]
  'tab-window:put-back': [key: string]
  'tab-window:pin': [key: string, pinned: boolean]
  'tab-window:show-session': []
  'tab-window:compose': [text: string | null]
  'tab-window:renewed': [id: string]
  'tab-window:split': [beside: string | null]
  'tab-window:outline': [look: TabOutline | null]
}

/** A point on the user's screens, in device-independent pixels. */
export interface ScreenPoint {
  x: number
  y: number
}

/** The argument that tells a window's preload which tab it is for. */
export const TAB_WINDOW_ARG = '--kettu-tab-window='

const OUTLINE_COLORS = ['back', 'edge', 'text', 'accent'] as const

const ID_LIMIT = 512
const WORDS_LIMIT = 512
const PATH_LIMIT = 8192
const KEY_LIMIT = ID_LIMIT + 16
/** A terminal's whole scrollback may be quoted, and a page cannot send on more than that. */
const TEXT_LIMIT = 1_000_000
const COLOR = /^(#[0-9a-f]{6}|rgba\([\d., ]{1,40}\))$/i
/** Further than any arrangement of displays reaches. */
const POINT_LIMIT = 1_000_000

/** What names a tab's window: an artifact has one, however many panels show it. */
export function tabWindowKey({ kind, id }: Pick<TabWindowTarget, 'kind' | 'id'>): string {
  return `${kind}:${id}`
}

function isKind(value: unknown): value is TabWindowKind {
  return (TAB_WINDOW_KINDS as readonly unknown[]).includes(value)
}

/** An id a page sent for a tab, or null when it is none. */
export function parseTabWindowId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' && value.length <= ID_LIMIT ? value : null
}

/** What names a window, as a page sent it, or null when it is no such name. */
export function parseTabWindowKey(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > KEY_LIMIT) return null
  const at = value.indexOf(':')
  return at > 0 && isKind(value.slice(0, at)) && parseTabWindowId(value.slice(at + 1)) !== null
    ? value
    : null
}

/** What a page sent to open a window for, or null when it does not hold together. */
export function parseTabWindowTarget(value: unknown): TabWindowTarget | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, id, sessionId, projectPath, beside } = value as Record<string, unknown>
  const tab = parseTabWindowId(id)
  if (!isKind(kind) || tab === null) return null
  const session = sessionId === null ? null : parseTabWindowId(sessionId)
  // Only an artifact has a place outside a session.
  if (session === null && (sessionId !== null || kind !== 'artifact')) return null
  if (projectPath !== null && typeof projectPath !== 'string') return null
  if (projectPath !== null && projectPath.length > PATH_LIMIT) return null
  const other = kind === 'terminal' ? parseTabWindowId(beside) : null
  return {
    kind,
    id: tab,
    sessionId: session,
    projectPath,
    ...(other !== null && other !== tab ? { beside: other } : {}),
  }
}

/** The page of an artifact that was asked for, or null when it names none. */
export function parseTabWindowPage(value: unknown): TabWindowPage | null {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null
  return parseTabWindowId(value)
}

/** The text a tab's window puts into the composer, or null when it is none. */
export function parseComposerText(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value.slice(0, TEXT_LIMIT) : null
}

/** Where a page says the tab was dropped, or null when it is no point of a screen. */
export function parseScreenPoint(value: unknown): ScreenPoint | null {
  if (typeof value !== 'object' || value === null) return null
  const { x, y } = value as Record<string, unknown>
  const on = (at: unknown): at is number =>
    typeof at === 'number' && Number.isFinite(at) && Math.abs(at) < POINT_LIMIT
  return on(x) && on(y) ? { x: Math.round(x), y: Math.round(y) } : null
}

/** How a dragged tab's outline looks, or null when what a page sent is no such thing. */
export function parseTabOutline(value: unknown): TabOutline | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, name, hint, colors } = value as Record<string, unknown>
  if (!isKind(kind) || typeof name !== 'string' || typeof hint !== 'string') return null
  const given = (colors ?? {}) as Record<string, unknown>
  const safe = OUTLINE_COLORS.map((part) => [part, given[part]] as const)
  if (!safe.every(([, color]) => typeof color === 'string' && COLOR.test(color))) return null
  return {
    kind,
    name: name.slice(0, WORDS_LIMIT),
    hint: hint.slice(0, WORDS_LIMIT),
    colors: Object.fromEntries(safe) as TabOutline['colors'],
  }
}

/** The preload argument for a tab's window. */
export function tabWindowArg(target: TabWindowTarget): string {
  return TAB_WINDOW_ARG + encodeURIComponent(JSON.stringify(target))
}

/** The tab a window's arguments name, or null in every other window. */
export function readTabWindowArg(args: readonly string[]): TabWindowTarget | null {
  const arg = args.find((a) => a.startsWith(TAB_WINDOW_ARG))
  if (!arg) return null
  try {
    return parseTabWindowTarget(JSON.parse(decodeURIComponent(arg.slice(TAB_WINDOW_ARG.length))))
  } catch {
    return null
  }
}

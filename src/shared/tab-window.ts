// One tab of a side panel in a window of its own. The tab stays in its panel's row, which leads to
// the window while there is one.

import type { ComposerContent } from './composer-content'

export const TAB_WINDOW_KINDS = [
  'browser',
  'terminal',
  'artifact',
  'files',
  'diff',
  'git',
  'board',
  'side',
  'devices',
  'requests',
  'swarm',
  'artifacts',
] as const

export type TabWindowKind = (typeof TAB_WINDOW_KINDS)[number]

/** The kinds a session has one tab of, whose window goes by the session's id. */
export const SINGLE_TAB_WINDOWS: ReadonlySet<TabWindowKind> = new Set([
  'files',
  'git',
  'board',
  'requests',
  'swarm',
  'artifacts',
])

/** The change a diff's window shows, as its tab names it. */
export interface TabWindowDiff {
  path: string
  oldPath: string | null
  ref: string | null
  projectFile: string | null
  toWorkingTree?: boolean
  baseRef?: string | null
  prUrl?: string
  prBase?: string
  prHead?: string
  repoPath?: string
}

/** The tab a window shows. */
export interface TabWindowTarget {
  kind: TabWindowKind
  /** The tab's id, or what `tabWindowId` makes of it where several sessions have one alike. */
  id: string
  /** The session whose panel has the tab; null for an artifact that was open in the main area. */
  sessionId: string | null
  projectPath: string | null
  /** The terminal that is split with it, which its window shows too. */
  beside?: string
  diff?: TabWindowDiff
  /** A side chat that floated over its session, where Put back returns it. */
  floated?: true
}

/** One open window, as every page hears of it. */
export interface TabWindowState extends TabWindowTarget {
  /** Whether it stays above other apps' windows, which each window has for itself. */
  pinned: boolean
}

/** A file or a folder that the window of a session's files is asked for. */
export interface TabWindowFile {
  projectPath: string
  path: string
  line: number | null
  root?: string
  folder?: true
  preview?: true
  /** For a file of a session's agent, the session it is read through. */
  agent?: { sessionId: string; agentId: string }
}

/**
 * What a window shows of its tab: of an artifact a canvas page's id or a deck's slide from 1, of a
 * session's files one of them.
 */
export type TabWindowPage = string | number | TabWindowFile

/** How a device's window keeps the proportions of its screen: that, and the room around it. */
export interface TabWindowShape {
  width: number
  height: number
  around: { width: number; height: number }
}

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
  /** Shows the window, at `page` when given. */
  show(key: string, page?: TabWindowPage): void
  /** Another window asked for a page of this window's artifact, or for one of its files. */
  onPage(listener: (page: TabWindowPage) => void): () => void
  /** Closes the window, which leaves the tab in its panel; false when unsaved edits kept it. */
  close(key: string): Promise<boolean>
  /** Closes the window and shows the tab where it came from. */
  putBack(key: string): void
  pin(key: string, pinned: boolean): void
  /** From a tab's window: shows its session. */
  showSession(): void
  /**
   * From a tab's window: puts `content`, or the tab itself without one, into its session's
   * composer in whichever window has it, and leaves that window where it is.
   */
  compose(content: ComposerContent | null): void
  /** From the window of a terminal or a side chat: the other one of its session it shows now. */
  renewed(id: string): void
  /** From a terminal's window: the terminal it shows beside its own, null once there is none. */
  split(beside: string | null): void
  /** From a device's window: the proportions to keep, which change as the device turns. */
  shape(shape: TabWindowShape): void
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
  'tab-window:compose': [content: ComposerContent | null]
  'tab-window:renewed': [id: string]
  'tab-window:split': [beside: string | null]
  'tab-window:shape': [shape: TabWindowShape]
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
/** A diff's id names two paths and a commit besides its session. */
const DIFF_ID_LIMIT = 3 * PATH_LIMIT
const KEY_LIMIT = DIFF_ID_LIMIT + 16
/** Further than any screen is wide or tall. */
const SIZE_LIMIT = 100_000
const COLOR = /^(#[0-9a-f]{6}|rgba\([\d., ]{1,40}\))$/i
/** Further than any arrangement of displays reaches. */
const POINT_LIMIT = 1_000_000

/**
 * What a tab's window goes by: a session has one of some kinds, and two sessions may each show the
 * same change.
 */
export function tabWindowId(kind: TabWindowKind, sessionId: string, id: string): string {
  if (SINGLE_TAB_WINDOWS.has(kind)) return sessionId
  return kind === 'diff' ? `${sessionId}\n${id}` : id
}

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

function parseIdOf(kind: TabWindowKind, value: unknown): string | null {
  if (kind !== 'diff') return parseTabWindowId(value)
  return typeof value === 'string' && value.length <= DIFF_ID_LIMIT && value.includes('\n')
    ? value
    : null
}

/** What names a window, as a page sent it, or null when it is no such name. */
export function parseTabWindowKey(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > KEY_LIMIT) return null
  const at = value.indexOf(':')
  const kind = value.slice(0, Math.max(at, 0))
  return isKind(kind) && parseIdOf(kind, value.slice(at + 1)) !== null ? value : null
}

const isPath = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= PATH_LIMIT

/** The entries of `from` that hold text, and nothing when one of them holds anything else. */
function texts<K extends string>(
  from: Record<string, unknown>,
  keys: readonly K[],
): Partial<Record<K, string>> | null {
  const found: Partial<Record<K, string>> = {}
  for (const key of keys) {
    const value = from[key]
    if (value === undefined || value === null) continue
    if (!isPath(value)) return null
    found[key] = value
  }
  return found
}

function parseDiff(value: unknown): TabWindowDiff | null {
  if (typeof value !== 'object' || value === null) return null
  const from = value as Record<string, unknown>
  const named = texts(from, ['oldPath', 'ref', 'projectFile'])
  const more = texts(from, ['baseRef', 'prUrl', 'prBase', 'prHead', 'repoPath'])
  if (!isPath(from['path']) || from['path'] === '' || !named || !more) return null
  return {
    path: from['path'],
    oldPath: named.oldPath ?? null,
    ref: named.ref ?? null,
    projectFile: named.projectFile ?? null,
    ...(from['toWorkingTree'] === true ? { toWorkingTree: true } : {}),
    ...more,
  }
}

/** What a page sent to open a window for, or null when it does not hold together. */
export function parseTabWindowTarget(value: unknown): TabWindowTarget | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, id, sessionId, projectPath, beside, diff, floated } = value as Record<
    string,
    unknown
  >
  if (!isKind(kind)) return null
  const tab = parseIdOf(kind, id)
  const session = sessionId === null ? null : parseTabWindowId(sessionId)
  if (tab === null || (projectPath !== null && !isPath(projectPath))) return null
  // Only an artifact has a place outside a session.
  if (session === null && (sessionId !== null || kind !== 'artifact')) return null
  if (SINGLE_TAB_WINDOWS.has(kind) && tab !== session) return null
  const target: TabWindowTarget = { kind, id: tab, sessionId: session, projectPath }
  if (kind === 'diff') {
    const change = parseDiff(diff)
    if (!change || !tab.startsWith(`${session}\n`)) return null
    return { ...target, diff: change }
  }
  const other = kind === 'terminal' ? parseTabWindowId(beside) : null
  if (other !== null && other !== tab) return { ...target, beside: other }
  return kind === 'side' && floated === true ? { ...target, floated } : target
}

function parseFile(value: object): TabWindowFile | null {
  const { projectPath, path, line, root, folder, preview, agent } = value as Record<string, unknown>
  if (!isPath(projectPath) || !isPath(path) || (root !== undefined && !isPath(root))) return null
  const { sessionId, agentId } = (agent ?? {}) as Record<string, unknown>
  const [through, by] = [parseTabWindowId(sessionId), parseTabWindowId(agentId)]
  return {
    projectPath,
    path,
    line: typeof line === 'number' && Number.isSafeInteger(line) && line > 0 ? line : null,
    ...(root !== undefined ? { root } : {}),
    ...(folder === true ? { folder } : {}),
    ...(preview === true ? { preview } : {}),
    ...(through !== null && by !== null ? { agent: { sessionId: through, agentId: by } } : {}),
  }
}

/** What a window was asked to show of its tab, or null when it names nothing. */
export function parseTabWindowPage(value: unknown): TabWindowPage | null {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null
  if (typeof value === 'object' && value !== null) return parseFile(value)
  return parseTabWindowId(value)
}

/** The proportions a device's window asks to keep, or null when they are none. */
export function parseTabWindowShape(value: unknown): TabWindowShape | null {
  const size = (from: unknown, least: number): { width: number; height: number } | null => {
    const { width, height } = (from ?? {}) as Record<string, unknown>
    const fits = (side: unknown): side is number =>
      typeof side === 'number' && side >= least && side <= SIZE_LIMIT
    return fits(width) && fits(height) ? { width, height } : null
  }
  const screen = size(value, 1)
  const around = size((value as { around?: unknown } | null)?.around, 0)
  return screen && around && { ...screen, around }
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
